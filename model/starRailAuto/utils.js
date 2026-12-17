/** 星铁国服自动汇总：公共常量与无副作用工具（不依赖 Yunzai 运行时，便于离线测试）。 */

export const GAME_BIZ = 'hkrpg_cn'
export const BADGE_URL = 'https://api-takumi.mihoyo.com/common/badge/v1/login/account'
export const ACTIVITY_ROOT = 'https://act-api-takumi.mihoyo.com/event/rpg_gacha_record/'
export const ACTIVITY_ORIGIN = 'https://act.mihoyo.com'
export const ACTIVITY_REFERER = 'https://act.mihoyo.com/sr/event/gt-aio/gacha-records/index.html'
export const TOKEN_COOKIE = 'e_hkrpg_token'
export const CN_REGIONS = Object.freeze(['prod_gf_cn', 'prod_qd_cn'])
export const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** 六种国服卡池：本地 gacha_type 与小程序活动接口 gacha_type 一一对应。 */
export const POOLS = Object.freeze([
  Object.freeze({ type: '11', name: '角色活动跃迁', shortName: '角色', gachaType: 'GachaType_AvatarUp' }),
  Object.freeze({ type: '12', name: '光锥活动跃迁', shortName: '光锥', gachaType: 'GachaType_EquipmentUp' }),
  Object.freeze({ type: '21', name: '角色联动跃迁', shortName: '角色联动', gachaType: 'GachaType_CollabAvatarUp' }),
  Object.freeze({ type: '22', name: '光锥联动跃迁', shortName: '光锥联动', gachaType: 'GachaType_CollabEquipmentUp' }),
  Object.freeze({ type: '1', name: '常驻跃迁', shortName: '常驻', gachaType: 'GachaType_Standard' }),
  Object.freeze({ type: '2', name: '新手跃迁', shortName: '新手', gachaType: 'GachaType_Newbie' })
])

export const POOL_BY_TYPE = Object.freeze(Object.fromEntries(POOLS.map(pool => [pool.type, pool])))
export const POOL_BY_GACHA_TYPE = Object.freeze(Object.fromEntries(POOLS.map(pool => [pool.gachaType, pool])))

export class StarRailAutoError extends Error {
  constructor(message, { code = 'ERROR', stage = '', retcode = null, httpStatus = null, cause = null } = {}) {
    super(message)
    this.name = 'StarRailAutoError'
    this.code = code
    this.stage = stage
    this.retcode = retcode
    this.httpStatus = httpStatus
    if (cause) this.cause = cause
  }
}

/** 仅接受国服 9 位 UID（1/2 官服，5 B 服/渠道服），拒绝国际服前缀。 */
export function normalizeUid(value) {
  const uid = String(value ?? '').trim()
  if (!/^[125]\d{8}$/.test(uid)) {
    throw new StarRailAutoError('仅支持星铁国服 UID（1/2/5 开头的 9 位数字）', { code: 'INVALID_UID', stage: 'input' })
  }
  return uid
}

export function resolveRegion(uid, gameBiz = '') {
  const normalized = normalizeUid(uid)
  if (gameBiz && gameBiz !== GAME_BIZ) {
    throw new StarRailAutoError('仅支持星铁国服（hkrpg_cn）', { code: 'INVALID_REGION', stage: 'input' })
  }
  return normalized.startsWith('5') ? 'prod_qd_cn' : 'prod_gf_cn'
}

export function isCnRegion(region) {
  return CN_REGIONS.includes(String(region || ''))
}

export function toId(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value)
  throw new StarRailAutoError('接口返回的标识字段格式异常', { code: 'BAD_RESPONSE', stage: 'parse' })
}

export function toCount(value, label = '数值') {
  const number = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 0) {
    throw new StarRailAutoError(`接口返回的${label}异常`, { code: 'BAD_RESPONSE', stage: 'parse' })
  }
  return number
}

export function toRetcode(value) {
  const number = typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value.trim()) : value
  if (typeof number !== 'number' || !Number.isSafeInteger(number)) {
    throw new StarRailAutoError('接口返回的 retcode 异常', { code: 'BAD_RESPONSE', stage: 'parse' })
  }
  return number
}

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 仅保留浅层基础类型字段，避免把不可信对象原样写入本地 JSON。 */
export function sanitizePlain(value, { depth = 2, maxString = 300, maxKeys = 40 } = {}) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value.slice(0, maxString)
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value
  if (depth <= 0) return null
  if (Array.isArray(value)) {
    return value.slice(0, maxKeys).map(item => sanitizePlain(item, { depth: depth - 1, maxString, maxKeys }))
  }
  if (!isPlainObject(value)) return null
  const out = {}
  for (const [key, item] of Object.entries(value).slice(0, maxKeys)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) continue
    if (item === null || item === undefined) continue
    const clean = ['string', 'number', 'boolean'].includes(typeof item)
      ? sanitizePlain(item, { depth: 0, maxString, maxKeys })
      : sanitizePlain(item, { depth: depth - 1, maxString, maxKeys })
    if (clean !== null && clean !== undefined) out[key] = clean
  }
  return Object.keys(out).length ? out : null
}

/** 日志/状态中不保留 Cookie、token、authkey 或带查询参数的 URL。 */
export function sanitizeError(error) {
  let text = typeof error === 'string' ? error : (error?.message || String(error ?? '未知错误'))
  text = text
    .replace(/((?:authkey|stoken|ltoken|cookie|token|e_hkrpg_token|e_hyg_token)\s*[=:]\s*)[^;,\s&]+/gi, '$1[redacted]')
    .replace(/https?:\/\/\S+/gi, '[url]')
  return text.slice(0, 200)
}

export function sleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve()
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function formatDuration(ms) {
  const value = Number(ms)
  if (!Number.isFinite(value) || value < 0) return '0 秒'
  if (value < 1000) return `${Math.round(value)} 毫秒`
  const seconds = Math.round(value / 100) / 10
  return `${seconds} 秒`
}

export function formatTime(value) {
  if (!value) return '从未'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  const pad = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}
