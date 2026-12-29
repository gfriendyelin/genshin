import fetch from 'node-fetch'
import { games, matchesRole, regionType } from './AutoExchangeIdentity.js'
import { exchangeResult } from './AutoExchangeResult.js'
import { parseCdkRetryAfter } from './CdkStatus.js'

// 单次 HTTP 操作，不内嵌刷新、重发、设备注册或验证流程。响应原文不离开此层。
async function request (phase, url, cookie, options = {}) {
  const headers = { Accept: 'application/json', Cookie: cookie, ...options.headers }
  try {
    const res = await fetch(url.toString(), {
      method: options.body ? 'POST' : 'GET', headers, body: options.body,
      redirect: 'error', signal: AbortSignal.timeout(15_000), size: 256 * 1024
    })
    if (res.redirected || (res.url && res.url !== url.toString())) return { ...exchangeResult(phase), issue: 'redirect' }
    const challenge = res.headers.get('x-rpc-aigis')?.trim()
    const meta = { http: res.status, retryAfter: res.headers.get('retry-after'), challenge: challenge && challenge !== '{}' }
    if (res.ok && !meta.challenge) {
      try { meta.payload = await res.json() } catch { return { ...exchangeResult(phase), http: res.status, issue: 'response' } }
    } else res.body?.destroy?.()
    const outcome = exchangeResult(phase, meta)
    if (res.status === 429) {
      const mime = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
      outcome.responseKind = mime === 'application/json' || mime?.endsWith('+json') ? 'JSON' : mime === 'text/html' ? 'HTML' : '其他或未知'
      outcome.retryAfterMs = parseCdkRetryAfter(meta.retryAfter)
      outcome.hasRetryAfter = Boolean(meta.retryAfter?.trim())
      // 同时要求安全验证的 429 仍须遵守等待时间，分类保持 verification。
      outcome.cooldown ??= Math.max(1000, outcome.retryAfterMs ?? 60_000)
    }
    const raw = meta.payload?.retcode
    const retcode = typeof raw === 'string' && /^-?\d+$/.test(raw.trim()) ? Number(raw) : raw
    return { ...outcome, http: res.status, retcode: Number.isSafeInteger(retcode) ? retcode : undefined }
  } catch {
    return { ...exchangeResult(phase), issue: 'network' }
  }
}

export async function verifyExchangeRole (task, cookie) {
  const url = new URL('https://api-takumi.mihoyo.com/binding/api/getUserGameRolesByCookie')
  url.searchParams.set('game_biz', games[task.game].biz)
  const result = await request('roles', url, cookie)
  if (result.status !== 'roles') return { ...result, phase: 'roles' }
  return matchesRole(result.roles, task) ? { status: 'ready' }
    : { status: 'role_mismatch', phase: 'roles', http: result.http, retcode: result.retcode }
}

export async function submitExchange ({ game, uid, code }, cookie, device) {
  if (!cookie || regionType(game, uid) !== 'cn') return { status: 'account_mismatch' }
  if (!/^[\p{L}\p{N}_-]{1,64}$/u.test(code)) return { status: 'invalid' }
  const { host, biz, region } = games[game]
  const fields = { cdkey: code, game_biz: biz, lang: 'zh-cn', region, uid: String(uid) }
  const url = new URL(`https://${host}/common/apicdkey/api/webExchangeCdkey`)
  const headers = { Referer: 'https://webstatic.mihoyo.com/' }
  if (game === 'sr') {
    // 有副作用的 GET 不应缓存；时间戳只用于国服星铁自动兑换。
    fields.t = String(Date.now())
    headers['Cache-Control'] = 'no-store'
  }
  if (game === 'pet') {
    url.pathname += 'Risk'
    headers['Content-Type'] = 'application/json'
    if (device.id && device.fp) {
      headers['x-rpc-device_id'] = device.id
      headers['x-rpc-device_fp'] = device.fp
    }
    return request('submit', url, cookie, { headers, body: JSON.stringify(fields) })
  }
  url.search = new URLSearchParams(fields).toString()
  return request('submit', url, cookie, { headers })
}
