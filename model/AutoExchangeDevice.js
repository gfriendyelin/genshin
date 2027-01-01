import { createHash } from 'node:crypto'
import { exchangeCookie } from './AutoExchangeIdentity.js'

// 仅供自动兑换。只读现有绑定，不调用通用客户端、注册设备、刷新指纹或发起 HTTP 请求。
// 任务只拿到状态和本次核对用的摘要；实际字段不会随 JSON、异常记录或任务快照被序列化。
const bindings = new WeakMap()
const invalid = Object.freeze({ state: 'invalid' })
const incomplete = Object.freeze({ state: 'incomplete' })
const identifier = value => typeof value === 'string' && /^[\w.-]{1,128}$/.test(value)
const label = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,63}$/.test(value)

function snapshot (ltuid, source, headers) {
  const state = source ? 'paired' : 'absent'
  const key = createHash('sha256').update(JSON.stringify([ltuid, source, headers])).digest('hex')
  const device = Object.freeze({ state, key })
  bindings.set(device, { ltuid, source, headers: Object.freeze(headers) })
  return device
}

/**
 * 生成设备的快照。仅供 AutoExchangeDeviceGen 使用，来源与绑定快照天然区分。
 * 调用方提供独立缓存校验器，deviceCurrent 同时检查是否出现真实绑定。
 */
export function generatedSnapshot (ltuid, headers, verify) {
  const key = createHash('sha256').update(JSON.stringify([ltuid, 'generated', headers])).digest('hex')
  const device = Object.freeze({ state: 'generated', key })
  bindings.set(device, { ltuid, source: 'generated', headers: Object.freeze(headers), verify })
  return device
}

// 与手动兑换一样从绑定资料提取品牌、型号。只读取品牌段，不转发系统构建串、OAID 或整份资料。
function modelHeaders (profile) {
  const { deviceModel: model, deviceFingerprint: build } = profile
  if (!label(model)) return {}
  const headers = { 'x-rpc-device_model': model }
  const brand = typeof build === 'string' && build.includes('/') ? build.split('/', 1)[0] : ''
  if (label(brand)) headers['x-rpc-device_name'] = `${brand} ${model}`
  return headers
}

export async function readBoundDevice ({ ltuid, device_id: saved }) {
  if (!/^\d{1,20}$/.test(String(ltuid))) return invalid
  // 同一来源整组读取。主绑定存在但不完整时不从另一组拼接，也不静默改成未绑定。
  for (const [prefix, names] of [
    [`genshin:device_fp:${ltuid}:`, ['id', 'bind', 'fp', 'fp_device']],
    [`ZZZ:DEVICE_FP:${ltuid}:`, ['ID', 'BIND', 'FP', 'FP_DEVICE']]
  ]) {
    const keys = names.map(name => prefix + name)
    const [id, raw, fp, owner] = typeof redis.mGet === 'function'
      ? await redis.mGet(keys) : await Promise.all(keys.map(key => redis.get(key)))
    if (id == null && raw == null) continue // 孤立的历史指纹缓存不等于用户绑定。
    let profile = {}
    if (raw != null) {
      if (typeof raw !== 'string' || raw.length > 16384) return invalid
      try { profile = JSON.parse(raw) } catch { return invalid }
      if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return invalid
    }
    // 两种绑定正常互斥。重绑途中同组 ID 与旧档案并存时，不把旧机型拼到新设备上。
    if (id != null && raw != null && profile.device_id == null && profile.deviceId == null) return invalid
    const explicit = [id, profile.device_id, profile.deviceId].filter(v => v != null)
    if (new Set(explicit).size > 1) return invalid
    // 绑定方式一以用户明确指定的 ID 为准；方式二才使用本账号数据库的固定 ID。
    if (!explicit.length && ![profile.deviceModel, profile.deviceFingerprint].every(v => typeof v === 'string' && v.trim())) return invalid
    const bound = explicit[0] ?? saved
    if (bound == null || fp == null || owner == null) return incomplete
    if (!identifier(bound) || !identifier(fp) || owner !== bound) return invalid
    if (profile.device_fp != null && profile.device_fp !== fp) return invalid
    return snapshot(ltuid, prefix, {
      'x-rpc-device_id': bound, 'x-rpc-device_fp': fp, ...modelHeaders(profile)
    })
  }
  return snapshot(ltuid, '', {})
}

export async function deviceCurrent (info, device) {
  const entry = bindings.get(device)
  if (!entry || String(entry.ltuid) !== String(info.ltuid)) return false
  if (entry.source === 'generated') {
    // 先核对独立缓存，最后核对真实绑定。绑定中、资料冲突也不再使用生成设备。
    if (!await entry.verify?.()) return false
    return (await readBoundDevice(info)).state === 'absent'
  }
  return (await readBoundDevice(info)).key === device.key
}

// 仅接受本模块生成且与本次已过滤登录信息属于同一账号的快照，不接受任意请求头对象。
export function exchangeDeviceHeaders (device, cookie) {
  const entry = bindings.get(device)
  if (!entry || !cookie || exchangeCookie({ ltuid: entry.ltuid, ck: cookie }) !== cookie) return null
  return entry.headers
}
