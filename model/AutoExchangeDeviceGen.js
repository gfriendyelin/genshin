import { createHash, randomInt, randomUUID } from 'node:crypto'
import fetch from 'node-fetch'
import { exchangeCookie } from './AutoExchangeIdentity.js'

// 无绑定账号的临时设备资料。只服务自动兑换，不写入设备绑定键，不影响签到与登录。
// device_id 与 device_fp 必须同源成对：拿不到服务器签发的指纹就整套不带，绝不用随机串顶替。
// 首次随机选机型后固化，重复兑换不会更换设备——频繁换设备反而会抬高风控评分。
const FP_URL = 'https://public-data-api.mihoyo.com/device-fp/api/getFp'
const KEY = ltuid => `genshin:autoExchange:deviceGen:${ltuid}`
const FAIL_KEY = ltuid => `genshin:autoExchange:deviceGenFail:${ltuid}`
const LOCK_KEY = ltuid => `genshin:autoExchange:deviceGenLock:${ltuid}`
const TTL = 60 * 60 * 24 * 90
const FAIL_COOLDOWN = 60_000
const LOCK_TTL = 30

// board 为该机型真实 SoC 平台代号；getFp 要求它非空，内容服务器不校验。
const PRESETS = [
  { label: 'Xiaomi 14', brand: 'Xiaomi', model: '23127PN0CC', os: '14', board: 'pineapple' },
  { label: 'Xiaomi 13', brand: 'Xiaomi', model: '2211133C', os: '13', board: 'kalama' },
  { label: 'Redmi K70', brand: 'Redmi', model: '2311DRK48C', os: '14', board: 'kalama' },
  { label: 'Redmi K60', brand: 'Redmi', model: '23013RK75C', os: '13', board: 'cape' },
  { label: 'OnePlus 12', brand: 'OnePlus', model: 'PJD110', os: '14', board: 'pineapple' },
  { label: 'OPPO Find X7', brand: 'OPPO', model: 'PHZ110', os: '14', board: 'mt6989' },
  { label: 'vivo X100', brand: 'vivo', model: 'V2309A', os: '14', board: 'mt6989' },
  { label: 'Samsung Galaxy S23', brand: 'samsung', model: 'SM-S9110', os: '13', board: 'kalama' }
]
const MANUFACTURERS = { Redmi: 'Xiaomi', POCO: 'Xiaomi' }
const BBS_VERSION = '2.106.2'
const FP_RE = /^[0-9a-fA-F]{13}$/
const ID_RE = /^[0-9A-Za-z-]{16,64}$/
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,63}$/

// RFC 4122 v5：Node 没有内置实现。种子与 oaid 必须对同一 device_id 稳定，
// 否则每次请求的种子都变，等于每次换设备。
const NS_URL = '6ba7b8119dad11d180b400c04fd430c8'
function uuid5 (name) {
  const hash = createHash('sha1').update(Buffer.concat([Buffer.from(NS_URL, 'hex'), Buffer.from(name)])).digest()
  hash[6] = (hash[6] & 0x0f) | 0x50
  hash[8] = (hash[8] & 0x3f) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
const seedDeviceId = id => uuid5(`android_id:${id}`).replace(/-/g, '').slice(0, 16)
const deviceOaid = id => uuid5(`oaid:${id}`)
const sdkFor = os => { const major = Number(os); return Number.isInteger(major) && major >= 13 ? major + 20 : major + 19 }

// 只放设备标识类字段。不生成传感器、电量、内存等遥测数据——真机的这类数据只能来自抓包导入。
// 实测服务器要求 oaid 和 board 都非空，缺任何一个都会回 code 500。
function extFields (profile) {
  const brand = profile.brand
  return {
    oaid: deviceOaid(profile.id),
    board: profile.board,
    brand,
    manufacturer: MANUFACTURERS[brand] || brand,
    model: profile.model,
    osVersion: profile.os,
    sdkVersion: String(sdkFor(profile.os)),
    packageName: 'com.mihoyo.hyperion',
    packageVersion: BBS_VERSION
  }
}

const randomHex = length => Array.from({ length }, () => randomInt(16).toString(16)).join('')

// 申请一次。失败返回 null，绝不抛给调用方——兑换流程不该为设备生成中断。
async function requestFp (profile) {
  const body = {
    device_id: seedDeviceId(profile.id),
    seed_id: randomUUID(),
    seed_time: String(Date.now()),
    platform: '2',
    // 请求里自带的 device_fp 只是种子，服务器会另给一个。
    device_fp: randomHex(13),
    app_name: 'bbs_cn',
    ext_fields: JSON.stringify(extFields(profile)),
    bbs_device_id: profile.id
  }
  let res
  try {
    res = await fetch(FP_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      size: 64 * 1024
    })
  } catch {
    return null
  }
  if (res.status !== 200) { res.body?.destroy?.(); return null }
  let data
  try { data = await res.json() } catch { return null }
  const raw = data?.data
  const fp = typeof raw?.device_fp === 'string' ? raw.device_fp.trim() : ''
  // 三重校验。code 非 200 时 device_fp 会原样回显我们自己生成的种子，拒收后才能避免随机串顶替。
  if (data?.retcode !== 0 || String(raw?.code) !== '200' || !FP_RE.test(fp)) return null
  return fp
}

function validProfile (profile) {
  return Boolean(profile) && typeof profile === 'object' && !Array.isArray(profile) &&
    typeof profile.id === 'string' && ID_RE.test(profile.id) &&
    typeof profile.fp === 'string' && FP_RE.test(profile.fp) &&
    typeof profile.brand === 'string' && LABEL_RE.test(profile.brand) &&
    typeof profile.model === 'string' && LABEL_RE.test(profile.model) &&
    typeof profile.board === 'string' && profile.board.length > 0 &&
    typeof profile.os === 'string' && /^\d{1,2}$/.test(profile.os)
}

async function readProfile (ltuid) {
  let raw
  try { raw = await redis.get(KEY(ltuid)) } catch { return null }
  if (typeof raw !== 'string' || raw.length > 4096) return null
  try {
    const profile = JSON.parse(raw)
    return validProfile(profile) ? profile : null
  } catch {
    return null
  }
}

/**
 * 读取或生成一套可用的设备资料。返回 null 表示本次不带设备字段，调用方须按无设备路径提交。
 * 生成失败、校验不过、抢不到单飞锁都返回 null，绝不让兑换因此中断或暂停账号。
 */
export async function resolveGeneratedDevice ({ ltuid }) {
  const id = String(ltuid ?? '')
  if (!/^\d{1,20}$/.test(id)) return null

  const cached = await readProfile(id)
  if (cached) return cached

  // 刚失败过就不再重试，避免登录与任务连续触发时每次都白等一轮。
  try { if (await redis.get(FAIL_KEY(id))) return null } catch { /* 存储不可用时继续尝试 */ }

  const token = randomUUID()
  let locked = false
  try { locked = Boolean(await redis.set(LOCK_KEY(id), token, { NX: true, EX: LOCK_TTL })) } catch { /* 同上 */ }
  if (!locked) return null

  try {
    // 排队期间别人可能已经写好了。
    const again = await readProfile(id)
    if (again) return again

    const preset = PRESETS[randomInt(PRESETS.length)]
    const profile = { id: randomUUID(), ...preset }
    const fp = await requestFp(profile)
    if (!fp) {
      try { await redis.set(FAIL_KEY(id), '1', { PX: FAIL_COOLDOWN }) } catch { /* 冷却写失败不影响本次退化 */ }
      return null
    }
    profile.fp = fp
    // 写失败仍用内存中的资料提交，只记日志；下次会重新申请。
    try { await redis.set(KEY(id), JSON.stringify(profile), { EX: TTL }) } catch {
      logger?.warn?.('[自动兑换码] 生成设备写入失败，本次仅内存使用')
    }
    return profile
  } finally {
    try {
      await redis.eval("if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0", {
        keys: [LOCK_KEY(id)], arguments: [token]
      })
    } catch { /* 锁到期自动释放 */ }
  }
}

/** 生成资料的请求头。机型头不可用时只省略机型，device_id 与 device_fp 仍成对保留。 */
export function generatedHeaders (profile) {
  const headers = { 'x-rpc-device_id': profile.id, 'x-rpc-device_fp': profile.fp }
  if (LABEL_RE.test(profile.model)) headers['x-rpc-device_model'] = profile.model
  if (LABEL_RE.test(profile.brand) && LABEL_RE.test(profile.model)) headers['x-rpc-device_name'] = `${profile.brand} ${profile.model}`
  return headers
}

/** 核对独立键里的资料是否仍是这套。绑定键不存在不影响生成设备。 */
export async function generatedCurrent ({ ltuid }, profile) {
  const current = await readProfile(String(ltuid ?? ''))
  if (!current) return false
  return current.id === profile.id && current.fp === profile.fp
}

export { exchangeCookie, validProfile }
