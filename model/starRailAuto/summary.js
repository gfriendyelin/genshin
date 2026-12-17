/** 小程序五星汇总数据的解析、合并与抓取编排（纯逻辑，可在 Node 中离线测试）。 */
import {
  POOLS,
  StarRailAutoError,
  isPlainObject,
  sanitizePlain,
  sleep,
  toCount,
  toId
} from './utils.js'

const MAX_PAGES = 500
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function requiredArray(value, label) {
  if (!Array.isArray(value)) {
    throw new StarRailAutoError(`接口返回的${label}格式异常`, { code: 'BAD_RESPONSE', stage: 'parse' })
  }
  return value
}

function cleanItem(value) {
  if (!isPlainObject(value)) return null
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key)) continue
    if (item === null || item === undefined) continue
    if (typeof item === 'string') out[key] = item.slice(0, 200)
    else if (typeof item === 'number' && Number.isFinite(item)) out[key] = item
    else if (typeof item === 'boolean') out[key] = item
  }
  return Object.keys(out).length ? out : null
}

export function parseBrief(data) {
  if (!isPlainObject(data)) {
    throw new StarRailAutoError('brief 返回格式异常', { code: 'BAD_RESPONSE', stage: 'parse' })
  }
  const items = requiredArray(data.items, ' brief.items ').map(entry => {
    if (!isPlainObject(entry)) {
      throw new StarRailAutoError('brief.items 记录格式异常', { code: 'BAD_RESPONSE', stage: 'parse' })
    }
    return {
      item: sanitizePlain(entry.item, { depth: 1 }),
      count: toCount(entry.count, ' brief.count ')
    }
  })
  return { version_id: toId(data.version_id), items }
}

export function parseCards(data) {
  if (!isPlainObject(data)) {
    throw new StarRailAutoError('pool_stat 返回格式异常', { code: 'BAD_RESPONSE', stage: 'parse' })
  }
  return requiredArray(data.cards, ' pool_stat.cards ').map(card => {
    if (!isPlainObject(card)) {
      throw new StarRailAutoError('pool_stat.cards 记录格式异常', { code: 'BAD_RESPONSE', stage: 'parse' })
    }
    const gachaId = toId(card.gacha_id)
    if (!gachaId) {
      throw new StarRailAutoError('pool_stat.cards 缺少 gacha_id', { code: 'BAD_RESPONSE', stage: 'parse' })
    }
    return {
      ...(sanitizePlain(card, { depth: 1 }) || {}),
      gacha_id: gachaId,
      total_count: toCount(card.total_count, ' total_count '),
      up_count: toCount(card.up_count ?? 0, ' up_count ')
    }
  })
}

/** 返回占位行（item === null，携带垫抽数）或标准化五星记录。 */
export function parseFiveStarRow(row) {
  if (!isPlainObject(row)) {
    throw new StarRailAutoError('five_star_list 记录格式异常', { code: 'BAD_RESPONSE', stage: 'parse' })
  }
  if (row.item === null) {
    return { placeholder: true, gacha_count: toCount(row.gacha_count ?? 0, '垫抽数') }
  }
  const item = cleanItem(row.item)
  const itemId = toId(row.item?.item_id)
  if (!item || !itemId) {
    throw new StarRailAutoError('five_star_list 的 item 缺少 item_id', { code: 'BAD_RESPONSE', stage: 'parse' })
  }
  const id = toId(row.id)
  const uuid = toId(row.uuid)
  if (!id && !uuid) {
    throw new StarRailAutoError('five_star_list 记录缺少 id 和 uuid', { code: 'BAD_RESPONSE', stage: 'parse' })
  }
  const parsed = {
    id,
    uuid,
    item,
    got_item: sanitizePlain(row.got_item, { depth: 2 }),
    gacha_count: toCount(row.gacha_count, ' gacha_count ')
  }
  if (typeof row.is_up === 'boolean') parsed.is_up = row.is_up
  if (typeof row.time === 'string' && row.time.trim()) parsed.time = row.time.trim().slice(0, 40)
  return parsed
}

function normalizeStoredFiveStar(value) {
  if (!isPlainObject(value)) {
    throw new StarRailAutoError('本地五星记录格式异常', { code: 'STORE_DATA', stage: 'store' })
  }
  const id = toId(value.id)
  const uuid = toId(value.uuid)
  if (!id && !uuid) {
    throw new StarRailAutoError('本地五星记录缺少 id 和 uuid', { code: 'STORE_DATA', stage: 'store' })
  }
  return {
    ...value,
    id,
    uuid,
    item: value.item == null ? null : cleanItem(value.item),
    got_item: value.got_item == null ? null : sanitizePlain(value.got_item, { depth: 2 }),
    ...(typeof value.is_up === 'boolean' ? { is_up: value.is_up } : {}),
    gacha_count: toCount(value.gacha_count ?? 0, ' gacha_count ')
  }
}

function compareNewest(left, right) {
  const a = String(left.id || left.uuid || '')
  const b = String(right.id || right.uuid || '')
  const aNum = /^\d+$/.test(a)
  const bNum = /^\d+$/.test(b)
  if (aNum && bNum) {
    if (a.length !== b.length) return b.length - a.length
    return b.localeCompare(a)
  }
  return b.localeCompare(a, 'en')
}

export function mergeFiveStars(previous, incoming) {
  const before = requiredArray(previous, '本地五星记录').map(normalizeStoredFiveStar)
  const next = requiredArray(incoming, '接口五星记录').map(normalizeStoredFiveStar)
  const byUuid = new Map()
  for (const row of [...before, ...next]) {
    if (!row.id || !row.uuid) continue
    const mapped = byUuid.get(row.uuid)
    if (mapped !== undefined && mapped !== row.id) {
      throw new StarRailAutoError('五星记录 uuid 对应多个不同 id，已停止合并', { code: 'STORE_DATA', stage: 'merge' })
    }
    byUuid.set(row.uuid, row.id)
  }
  const merged = new Map()
  const include = row => {
    const id = row.id || byUuid.get(row.uuid) || ''
    const key = id ? `id:${id}` : `uuid:${row.uuid}`
    const known = merged.get(key)
    merged.set(key, {
      ...known,
      ...row,
      id,
      uuid: row.uuid || known?.uuid || '',
      item: row.item ?? known?.item ?? null,
      got_item: row.got_item ?? known?.got_item ?? null
    })
  }
  for (const row of before) include(row)
  const originalCount = merged.size
  for (const row of next) include(row)
  return { fiveStars: [...merged.values()].sort(compareNewest), added: merged.size - originalCount }
}

function updateCounters(counters, cards) {
  for (const card of cards) {
    const total = toCount(card.total_count, ' total_count ')
    const id = toId(card.gacha_id)
    if (!id && total > 0) {
      throw new StarRailAutoError('卡池统计缺少 gacha_id', { code: 'BAD_RESPONSE', stage: 'parse' })
    }
    if (id) counters.set(id, Math.max(counters.get(id) ?? 0, total))
  }
}

function mergeCards(previous, incoming) {
  const cards = new Map()
  for (const card of requiredArray(previous, '本地卡池统计')) {
    if (isPlainObject(card) && card.gacha_id) cards.set(String(card.gacha_id), card)
  }
  for (const card of incoming) cards.set(String(card.gacha_id), card)
  return [...cards.values()]
}

export function mergePoolSummary(previous, latest, updatedAt) {
  if (!isPlainObject(latest) || !latest.type || !Array.isArray(latest.cards) || !Array.isArray(latest.fiveStars)) {
    throw new StarRailAutoError('待合并卡池数据格式异常', { code: 'BAD_RESPONSE', stage: 'merge' })
  }
  const prev = isPlainObject(previous) ? previous : {}
  const counters = new Map()
  if (isPlainObject(prev.cardCounters)) {
    for (const [id, total] of Object.entries(prev.cardCounters)) {
      if (FORBIDDEN_KEYS.has(id) || !id.trim()) continue
      counters.set(id, toCount(total, ' cardCounters '))
    }
  } else if (Array.isArray(prev.cards)) {
    updateCounters(counters, prev.cards)
  }
  const knownByCard = [...counters.values()].reduce((sum, value) => sum + value, 0)
  const historicalTotal = toCount(prev.totalDraws ?? knownByCard, ' totalDraws ')
  const cards = mergeCards(prev.cards || [], latest.cards)
  updateCounters(counters, latest.cards)
  const updatedByCard = [...counters.values()].reduce((sum, value) => sum + value, 0)
  const totalDraws = Math.max(historicalTotal, knownByCard) + (updatedByCard - knownByCard)
  const { fiveStars, added } = mergeFiveStars(prev.fiveStars || [], latest.fiveStars)
  const pity = toCount(latest.pity ?? prev.pity ?? 0, ' pity ')
  const pool = {
    ...prev,
    type: String(latest.type),
    name: latest.name,
    gachaType: latest.gachaType,
    cards,
    cardCounters: Object.fromEntries(counters),
    fiveStars,
    totalDraws,
    pity,
    updatedAt
  }
  return { pool, added }
}

/**
 * 读取 brief、六池 pool_stat 与 five_star_list（含分页）。
 * session 由 api.js 的 openActivitySession 创建；可在测试中注入 mock session。
 */
export async function collectSummary(session, {
  intervalMs = session?.intervalMs ?? 300,
  sleepImpl = sleep,
  onProgress,
  maxPages = MAX_PAGES
} = {}) {
  if (!session || typeof session.request !== 'function') {
    throw new StarRailAutoError('活动会话无效', { code: 'ENV_ERROR', stage: 'collect' })
  }
  let requestCount = 0
  const pause = async () => {
    if (requestCount > 0 && intervalMs > 0) await sleepImpl(intervalMs)
    requestCount++
  }
  await pause()
  const brief = parseBrief(await session.request('brief'))
  const pools = []
  for (const pool of POOLS) {
    if (onProgress) await onProgress({ stage: 'pool-start', pool })
    await pause()
    const cards = parseCards(await session.request('pool_stat', { gacha_type: pool.gachaType }))
    const fiveStars = []
    let pity = null
    let cursor = {}
    const seen = new Set()
    let done = false
    for (let page = 0; page < maxPages; page++) {
      await pause()
      const data = await session.request('five_star_list', { gacha_type: pool.gachaType, ...cursor })
      if (!isPlainObject(data) || typeof data.has_more !== 'boolean') {
        throw new StarRailAutoError('five_star_list 缺少 has_more', { code: 'BAD_RESPONSE', stage: 'parse' })
      }
      for (const row of requiredArray(data.list, ' five_star_list.list ')) {
        const parsed = parseFiveStarRow(row)
        if (parsed.placeholder) {
          if (pity === null) pity = parsed.gacha_count
        } else {
          fiveStars.push(parsed)
        }
      }
      if (!data.has_more) {
        done = true
        break
      }
      const versionId = toId(data.version_id)
      const nextMaxId = toId(data.next_max_id)
      const key = JSON.stringify([versionId, nextMaxId])
      if (!versionId || !nextMaxId || nextMaxId === '0' || seen.has(key)) {
        throw new StarRailAutoError('five_star_list 分页游标异常', { code: 'BAD_RESPONSE', stage: 'parse' })
      }
      seen.add(key)
      cursor = { version_id: versionId, max_id: nextMaxId }
    }
    if (!done) {
      throw new StarRailAutoError('five_star_list 分页数量超过上限', { code: 'BAD_RESPONSE', stage: 'parse' })
    }
    pools.push({ type: pool.type, name: pool.name, gachaType: pool.gachaType, cards, fiveStars, pity })
    if (onProgress) await onProgress({ stage: 'pool-done', pool, fiveStars: fiveStars.length, pity })
  }
  return { brief, pools }
}
