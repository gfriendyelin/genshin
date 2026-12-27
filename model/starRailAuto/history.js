/**
 * 星铁国服完整逐抽同步（P2）。
 * 授权仍来自用户手动提供的官方跃迁链接（authkey），本模块不生成 AuthKey；
 * 分页/请求/去重尽量复用现有 GachaLog，写入改为按 UID 互斥 + 原子替换。
 */
import path from 'node:path'
import { POOLS, resolveRegion, sanitizeError, StarRailAutoError, toRetcode } from './utils.js'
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
  const list = added.concat(local)
  // 补回的缺页也可能比本地首条更旧。长 ID 用字符串比较，避免超出安全整数精度。
  if (added.length) list.sort((a, b) => {
    const x = String(a.id)
    const y = String(b.id)
    return y.length - x.length || y.localeCompare(x)
  })
  return { list, added: added.length }
}

/** 将现有 GachaLog.logApi 返回值分类为同步错误。 */
export function classifyProbe(res) {
  if (!res || typeof res !== 'object') {
    return { ok: false, code: 'NETWORK', message: '抽卡记录接口请求失败', retcode: null }
  }
  let retcode
  try {
    retcode = toRetcode(res.retcode)
  } catch {
    return { ok: false, code: 'BAD_RESPONSE', message: '缺少有效的逐抽返回码', retcode: null }
  }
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

// GachaLog 负责分页、间隔和遇到旧 ID 停止。仅在本次读取实例上检查每页返回，
// 让异常页不能被上游当作最后一页，避免污染手动更新所用的实例与原型。
function checkedReader(gacha, uid, full) {
  const reader = Object.create(gacha)
  reader.fetchFullLog = full
  const cursors = new Set()
  reader.logApi = async params => {
    const response = await gacha.logApi(params)
    const result = classifyProbe(response)
    if (!result.ok) throw new StarRailAutoError(result.message, result)
    const rows = response?.data?.list
    if (!Array.isArray(rows) || rows.some(row => !row || !/^\d+$/.test(String(row.id)))) {
      throw new StarRailAutoError('逐抽分页缺少有效的记录列表', { code: 'BAD_RESPONSE' })
    }
    if (rows.some(row => row.uid != null && String(row.uid) !== String(uid))) {
      throw new StarRailAutoError('官方记录与当前星铁角色不匹配', { code: 'UID_MISMATCH' })
    }
    if (rows.length) {
      const cursor = String(rows[rows.length - 1].id)
      if (cursors.has(cursor)) throw new StarRailAutoError('逐抽分页重复，已中止本池更新', { code: 'BAD_RESPONSE' })
      cursors.add(cursor)
    }
    return response
  }
  return reader
}

function readPool(gacha, uid) {
  const local = gacha.readJson()
  if (!Array.isArray(local?.list) || local.list.some(row =>
    !row || row.id == null || (row.uid != null && String(row.uid) !== String(uid)))) {
    throw new Error('本地逐抽记录格式或角色异常')
  }
  return local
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
  full = false,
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
      gacha = null
      errors.push({ code: 'ENV_ERROR', stage: 'init', retcode: null, message: sanitizeError(error) })
    }

    // 旧版中断后可能已经写入首段记录。下次只对受影响的池跳过增量终止条件。
    const previousRepairs = Array.isArray(previousStatus?.repairPools) ? previousStatus.repairPools : []
    const repair = new Set(previousRepairs.filter(id => POOLS.some(p => p.type === id)))
    for (const { type } of POOLS) {
      const last = previousStatus?.lastResult?.pools?.[type]
      if (full || (last?.ok === false && last.added > 0)) repair.add(type)
    }
    let stopAll = false
    if (gacha) {
      for (const pool of POOLS) {
        const type = pool.type
        if (stopAll) {
          poolsResult[type] = { name: pool.name, ok: false, skipped: true, added: 0, fetched: 0, total: 0 }
          continue
        }
        gacha.type = Number(type) // 联动池的判断使用数字 21/22
        gacha.typeName = pool.name
        let stage = 'read'
        let total = 0
        let fetched = 0
        try {
          const local = readPool(gacha, uid)
          total = local.list.length
          const ids = local.ids instanceof Map ? local.ids : new Map(local.list.map(row => [String(row.id), row.id]))
          stage = 'fetch'
          const reader = checkedReader(gacha, uid, repair.has(type))
          const logRes = await reader.getAllLog(ids, authkey)
          if (logRes?.hasErr || !Array.isArray(logRes?.list)) {
            throw new StarRailAutoError('分页获取中断，本池保留原记录，下次重新获取', { code: 'NETWORK' })
          }
          fetched = logRes.list.length
          // 网络请求期间可能有手动导入。重新读取、合并、原子替换之间不再让出事件循环。
          stage = 'read'
          const current = readPool(gacha, uid).list
          total = current.length
          const { list, added } = mergeHistoryRows(current, logRes.list)
          if (added) {
            stage = 'write'
            writeJsonAtomic(path.join(gacha.path, String(uid), `${type}.json`), list)
          }
          repair.delete(type)
          totalAdded += added
          poolsResult[type] = { name: pool.name, ok: true, added, fetched, total: list.length }
        } catch (error) {
          const code = stage === 'read' ? 'STORE_CORRUPT' : stage === 'write' ? 'STORE_ERROR' : error?.code || 'NETWORK'
          const message = stage === 'read' ? '本地逐抽记录异常，保留原文件'
            : stage === 'write' ? '逐抽记录写入失败'
              : sanitizeError(error?.message || error) || '逐抽分页请求失败'
          const failure = { code, stage: `${stage}:${type}`, retcode: error?.retcode ?? null, message: `${pool.name}：${message}` }
          errors.push(failure)
          poolsResult[type] = { name: pool.name, ok: false, added: 0, fetched, total, error: failure }
          // 只隔离卡池本身的异常。链接失效、限流、网络错误等不应重复请求其余卡池。
          stopAll = !['STORE_CORRUPT', 'BAD_RESPONSE'].includes(code)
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
      repairPools: [...repair],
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
