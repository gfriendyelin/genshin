/** 星铁国服五星汇总同步编排：锁 -> 授权 -> 抓取 -> 合并 -> 原子写入。 */
import { openActivitySession } from './api.js'
import { collectSummary, mergePoolSummary } from './summary.js'
import { readSummary, summaryFile, tryLock, writeJsonAtomic } from './store.js'
import {
  CN_REGIONS,
  POOLS,
  StarRailAutoError,
  resolveRegion,
  sanitizeError,
  sleep
} from './utils.js'

export function defaultSummary(uid, region, at = new Date().toISOString()) {
  return {
    schema: 1,
    game: 'sr',
    uid: String(uid),
    region,
    createdAt: at,
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastError: null,
    lastResult: null,
    brief: null,
    pools: {}
  }
}

/** 纯合并步骤：生成新的汇总文档，不修改入参。 */
export function mergeSummarySnapshot(existing, snapshot, { startedAt, finishedAt, durationMs }) {
  const pools = {}
  const perPool = {}
  let totalAdded = 0
  for (const pool of POOLS) {
    const latest = snapshot.pools.find(item => String(item.type) === pool.type)
    if (!latest) {
      throw new StarRailAutoError(`汇总结果缺少卡池 ${pool.name}`, { code: 'BAD_RESPONSE', stage: 'merge' })
    }
    const { pool: merged, added } = mergePoolSummary(existing?.pools?.[pool.type], latest, finishedAt)
    pools[pool.type] = merged
    perPool[pool.type] = {
      name: pool.name,
      added,
      cards: merged.cards.length,
      fiveStars: merged.fiveStars.length,
      totalDraws: merged.totalDraws,
      pity: merged.pity
    }
    totalAdded += added
  }
  /** 保留既有但本次未知的卡池键（正常情况下不会出现），避免误删历史。 */
  for (const [type, pool] of Object.entries(existing?.pools || {})) {
    if (!pools[type]) pools[type] = pool
  }
  return {
    doc: {
      ...(existing || defaultSummary(snapshot.uid, snapshot.region, startedAt)),
      schema: 1,
      game: 'sr',
      uid: String(snapshot.uid),
      region: snapshot.region,
      brief: snapshot.brief,
      pools,
      lastAttemptAt: startedAt,
      lastSuccessAt: finishedAt,
      lastError: null,
      lastResult: {
        at: finishedAt,
        durationMs,
        added: totalAdded,
        pools: perPool
      }
    },
    added: totalAdded,
    pools: perPool
  }
}

export async function syncSummary({
  userId,
  uid,
  region,
  cookie,
  baseDir = './data/starRailAuto',
  deviceId,
  fetchImpl,
  intervalMs = 300,
  timeoutMs = 20000,
  sleepImpl = sleep,
  onProgress
}) {
  const startedAt = new Date().toISOString()
  const startedMs = Date.now()
  let file
  let resolvedRegion
  try {
    resolvedRegion = region || resolveRegion(uid)
    if (!CN_REGIONS.includes(resolvedRegion)) {
      throw new StarRailAutoError('仅支持星铁国服区服', { code: 'INVALID_REGION', stage: 'input' })
    }
    file = summaryFile(baseDir, userId, uid)
  } catch (error) {
    return {
      ok: false,
      code: error?.code || 'INVALID_INPUT',
      message: sanitizeError(error),
      added: 0
    }
  }

  const unlock = tryLock(file)
  if (!unlock) {
    return {
      ok: false,
      code: 'BUSY',
      message: '该 UID 的五星汇总正在更新中，请稍后再试',
      added: 0
    }
  }

  try {
    let existing
    try {
      existing = readSummary({ baseDir, userId, uid })
    } catch (error) {
      return {
        ok: false,
        code: error?.code || 'STORE_ERROR',
        message: sanitizeError(error),
        added: 0
      }
    }

    try {
      const session = await openActivitySession({
        uid,
        region: resolvedRegion,
        cookie,
        deviceId,
        fetchImpl,
        timeoutMs,
        intervalMs
      })
      const snapshot = await collectSummary(session, { intervalMs, sleepImpl, onProgress })
      const finishedAt = new Date().toISOString()
      const durationMs = Date.now() - startedMs
      const merged = mergeSummarySnapshot(existing, { ...snapshot, uid: String(uid), region: resolvedRegion }, {
        startedAt,
        finishedAt,
        durationMs
      })
      writeJsonAtomic(file, merged.doc)
      return {
        ok: true,
        code: 'OK',
        added: merged.added,
        pools: merged.pools,
        durationMs,
        doc: merged.doc
      }
    } catch (error) {
      const failure = {
        at: new Date().toISOString(),
        code: error?.code || 'ERROR',
        stage: error?.stage || '',
        retcode: Number.isSafeInteger(error?.retcode) ? error.retcode : null,
        httpStatus: Number.isSafeInteger(error?.httpStatus) ? error.httpStatus : null,
        message: sanitizeError(error)
      }
      const base = existing || defaultSummary(uid, resolvedRegion, startedAt)
      const failedDoc = {
        ...base,
        lastAttemptAt: startedAt,
        lastError: failure
      }
      try {
        writeJsonAtomic(file, failedDoc)
      } catch (writeError) {
        return {
          ok: false,
          code: 'STORE_ERROR',
          message: `更新失败且状态写入失败：${sanitizeError(writeError)}`,
          added: 0,
          error: failure
        }
      }
      return {
        ok: false,
        code: failure.code,
        message: failure.message,
        stage: failure.stage,
        retcode: failure.retcode,
        httpStatus: failure.httpStatus,
        added: 0,
        error: failure
      }
    }
  } finally {
    unlock()
  }
}

/** 只读查询某 UID 的已保存汇总。 */
export function getSavedSummary({ userId, uid, baseDir = './data/starRailAuto' }) {
  return readSummary({ baseDir, userId, uid })
}
