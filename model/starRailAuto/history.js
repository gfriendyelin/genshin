/**
 * 星铁国服完整逐抽同步（P2）。
 * 授权仍来自用户手动提供的官方跃迁链接（authkey），本模块不生成 AuthKey；
 * 分页/请求/去重尽量复用现有 GachaLog，写入改为按 UID 互斥 + 原子替换。
 */
import path from 'node:path'
import { POOLS, resolveRegion, sanitizeError } from './utils.js'
import { historyStatusFile, readHistoryStatus, tryLock, writeJsonAtomic } from './store.js'

/** 合并新增与本地记录：按 id 去重，新记录在前，绝不删除本地已有记录。 */
export function mergeHistoryRows(localList, incomingList) {
  const local = Array.isArray(localList) ? localList : []
  const existing = new Set()
  for (const row of local) {
    if (row && row.id != null) existing.add(String(row.id))
  }
  const seen = new Set()
  const added = []
  for (const row of Array.isArray(incomingList) ? incomingList : []) {
    if (!row || row.id == null) continue
    const id = String(row.id)
    if (!id || existing.has(id) || seen.has(id)) continue
    seen.add(id)
    added.push(row)
  }
  return { list: added.concat(local), added: added.length }
}

/** 将现有 GachaLog.logApi 返回值分类为同步错误。 */
export function classifyProbe(res) {
  if (!res || typeof res !== 'object') {
    return { ok: false, code: 'NETWORK', message: '抽卡记录接口请求失败', retcode: null }
  }
  const numeric = Number(res.retcode)
  const retcode = Number.isFinite(numeric) ? numeric : null
  const rawMessage = String(res.message ?? res.msg ?? res.data?.message ?? '')
  const message = sanitizeError(rawMessage)
  if (retcode === 0) return { ok: true }
  if (retcode === -101 || retcode === -100 || retcode === -109) {
    return { ok: false, code: 'AUTHKEY_EXPIRED', message: message || '抽卡链接已失效，请重新发送官方跃迁链接', retcode }
  }
  if (retcode === 400) {
    return { ok: false, code: 'NETWORK', message: message || '网络异常或抽卡记录接口无响应', retcode }
  }
  if (retcode === 429 || /频繁|too frequent|rate limit/i.test(rawMessage)) {
    return { ok: false, code: 'RATE_LIMITED', message: message || '请求过于频繁，请稍后再试', retcode }
  }
  return { ok: false, code: 'API_ERROR', message: message || `抽卡记录接口异常（retcode ${retcode ?? '未知'}）`, retcode }
}

async function defaultGachaFactory({ userId }) {
  const { default: GachaLog } = await import('../gachaLog.js')
  return new GachaLog({ user_id: userId, isSr: true, game: 'sr' })
}

function statusError(code, message, extra = {}) {
  return {
    ok: false,
    code,
    message: sanitizeError(message),
    added: 0,
    pools: {},
    ...extra
  }
}

export async function syncHistory({
  userId,
  uid,
  authkey,
  baseDir = './data/starRailAuto',
  gachaFactory = defaultGachaFactory
}) {
  const startedAt = new Date().toISOString()
  const startedMs = Date.now()
  if (!authkey) {
    return statusError('NO_AUTHKEY', '未找到有效的官方跃迁抽卡链接，请先发送带 authkey 的官方链接', { skipped: true })
  }
  try {
    resolveRegion(uid)
  } catch (error) {
    return statusError(error?.code || 'INVALID_UID', error?.message || 'UID 无效')
  }
  let statusFile
  try {
    statusFile = historyStatusFile(baseDir, userId, uid)
  } catch (error) {
    return statusError(error?.code || 'INVALID_INPUT', error?.message || '参数异常')
  }
  const unlock = tryLock(statusFile)
  if (!unlock) {
    return statusError('BUSY', '该 UID 的完整逐抽记录正在更新中，请稍后再试')
  }
  try {
    let previousStatus = null
    try {
      previousStatus = readHistoryStatus({ baseDir, userId, uid })
    } catch (error) {
      return statusError(error?.code || 'STORE_ERROR', error?.message || '读取逐抽同步状态失败')
    }

    const poolsResult = {}
    const errors = []
    let totalAdded = 0
    let gacha = null
    try {
      gacha = await gachaFactory({ userId, uid })
      if (!gacha) throw new Error('无法创建 GachaLog 实例')
      if (!gacha.e) gacha.e = {}
      gacha.e.isSr = true
      gacha.uid = String(uid)
      gacha.fetchFullLog = false
    } catch (error) {
      errors.push({ code: 'ENV_ERROR', stage: 'init', retcode: null, message: sanitizeError(error) })
    }

    if (gacha) {
      for (const pool of POOLS) {
        const type = pool.type
        if (errors.length) {
          poolsResult[type] = { name: pool.name, ok: false, skipped: true, added: 0, fetched: 0, total: 0 }
          continue
        }
        /** GachaLog.logApi 通过 [21, 22].includes(gacha_type) 判断联动池，必须传数字类型。 */
        const numericType = Number(type)
        gacha.type = numericType
        let probe = null
        try {
          probe = await gacha.logApi({
            gacha_type: numericType,
            page: 1,
            size: 1,
            end_id: 0,
            authkey,
            region: gacha.getServer()
          })
        } catch (error) {
          probe = { retcode: 400, message: sanitizeError(error) }
        }
        const probeResult = classifyProbe(probe)
        if (!probeResult.ok) {
          const failure = {
            code: probeResult.code,
            stage: `auth:${type}`,
            retcode: probeResult.retcode,
            message: probeResult.message
          }
          errors.push(failure)
          poolsResult[type] = { name: pool.name, ok: false, added: 0, fetched: 0, total: 0, error: failure }
          continue
        }

        let local
        try {
          local = gacha.readJson()
        } catch (error) {
          const failure = {
            code: 'STORE_CORRUPT',
            stage: `read:${type}`,
            retcode: null,
            message: sanitizeError(error) || '本地逐抽记录读取失败'
          }
          errors.push(failure)
          poolsResult[type] = { name: pool.name, ok: false, added: 0, fetched: 0, total: 0, error: failure }
          continue
        }
        const localList = Array.isArray(local?.list) ? local.list : []
        const ids = local?.ids instanceof Map
          ? local.ids
          : new Map(localList.filter(row => row?.id != null).map(row => [String(row.id), row.id]))

        let logRes = null
        try {
          logRes = await gacha.getAllLog(ids, authkey)
        } catch (error) {
          logRes = { hasErr: true, list: [], message: sanitizeError(error) }
        }
        const fetchedRows = Array.isArray(logRes?.list) ? logRes.list : []
        const { list: merged, added } = mergeHistoryRows(localList, fetchedRows)
        if (added > 0) {
          const poolFile = path.join(gacha.path, String(uid), `${type}.json`)
          try {
            writeJsonAtomic(poolFile, merged)
          } catch (error) {
            const failure = {
              code: 'STORE_ERROR',
              stage: `write:${type}`,
              retcode: null,
              message: `写入 ${pool.name} 逐抽记录失败：${sanitizeError(error)}`
            }
            errors.push(failure)
            poolsResult[type] = { name: pool.name, ok: false, added: 0, fetched: fetchedRows.length, total: localList.length, error: failure }
            continue
          }
        }
        totalAdded += added
        const partial = Boolean(logRes?.hasErr)
        poolsResult[type] = {
          name: pool.name,
          ok: !partial,
          added,
          fetched: fetchedRows.length,
          total: merged.length
        }
        if (partial) {
          const failure = {
            code: 'NETWORK',
            stage: `fetch:${type}`,
            retcode: null,
            message: added > 0 ? '分页获取中断，已保存已获取的新增记录' : '分页获取中断'
          }
          errors.push(failure)
          poolsResult[type].error = failure
        }
      }
    }

    const finishedAt = new Date().toISOString()
    const durationMs = Date.now() - startedMs
    const ok = errors.length === 0
    const status = {
      ...(previousStatus || {}),
      schema: 1,
      game: 'sr',
      kind: 'history-status',
      uid: String(uid),
      createdAt: previousStatus?.createdAt || startedAt,
      lastAttemptAt: startedAt,
      lastSuccessAt: ok ? finishedAt : (previousStatus?.lastSuccessAt || null),
      lastError: errors[0]
        ? {
            at: finishedAt,
            code: errors[0].code,
            stage: errors[0].stage || '',
            retcode: Number.isSafeInteger(errors[0].retcode) ? errors[0].retcode : null,
            message: sanitizeError(errors[0].message || '')
          }
        : null,
      lastResult: {
        at: finishedAt,
        durationMs,
        added: totalAdded,
        partial: !ok && totalAdded > 0,
        pools: poolsResult
      }
    }
    try {
      writeJsonAtomic(statusFile, status)
    } catch (error) {
      return {
        ok: false,
        code: 'STORE_ERROR',
        message: `逐抽同步状态写入失败：${sanitizeError(error)}`,
        added: totalAdded,
        pools: poolsResult,
        durationMs
      }
    }
    if (!ok) {
      return {
        ok: false,
        code: errors[0].code,
        stage: errors[0].stage || '',
        retcode: Number.isSafeInteger(errors[0].retcode) ? errors[0].retcode : null,
        message: errors[0].message,
        added: totalAdded,
        pools: poolsResult,
        durationMs,
        error: status.lastError,
        partial: totalAdded > 0
      }
    }
    return { ok: true, code: 'OK', added: totalAdded, pools: poolsResult, durationMs }
  } finally {
    unlock()
  }
}
