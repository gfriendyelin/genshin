/** 星铁国服小程序活动接口客户端（brief / pool_stat / five_star_list）。 */
import { randomUUID } from 'node:crypto'
import { createCookieJar, loginBadge } from './auth.js'
import {
  ACTIVITY_ORIGIN,
  ACTIVITY_REFERER,
  ACTIVITY_ROOT,
  DEFAULT_USER_AGENT,
  GAME_BIZ,
  StarRailAutoError,
  isPlainObject,
  sanitizeError,
  toRetcode
} from './utils.js'

const ENDPOINTS = new Set(['brief', 'pool_stat', 'five_star_list'])
const RATE_LIMIT_RE = /visit too frequently|too frequent|rate limit|too many requests|请求过于频繁|操作频繁|访问频繁/i

function classify(message, retcode, httpStatus) {
  if (httpStatus === 429 || retcode === 429 || RATE_LIMIT_RE.test(message)) return 'RATE_LIMITED'
  if (httpStatus === 401) return 'AUTH_EXPIRED'
  if (retcode === -100 || retcode === -101) {
    if (/未登录|请先登录|login/i.test(message)) return 'CK_INVALID'
    if (/游戏内|参与活动|authkey|token|登录|授权/i.test(message)) return 'AUTH_EXPIRED'
    return 'API_ERROR'
  }
  return 'API_ERROR'
}

function parseJson(text) {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function readMessage(payload, fallback = '') {
  return String(payload?.message ?? payload?.msg ?? fallback ?? '')
}

async function readResponseBody(response) {
  try {
    return await response.text()
  } catch {
    return ''
  }
}

/**
 * 建立一次活动会话：使用现有 Cookie 做 badge 登录，之后所有请求携带会话 Cookie。
 * 会话 token 只存在内存 Cookie jar 中。
 */
export async function openActivitySession({
  uid,
  region,
  cookie,
  deviceId,
  fetchImpl = globalThis.fetch,
  timeoutMs = 20000,
  intervalMs = 300,
  userAgent = DEFAULT_USER_AGENT
}) {
  if (typeof fetchImpl !== 'function') {
    throw new StarRailAutoError('当前运行环境不支持 fetch', { code: 'ENV_ERROR', stage: 'input' })
  }
  const jar = createCookieJar(cookie)
  await loginBadge({ uid, region, cookie, jar, fetchImpl, timeoutMs, userAgent })
  const device = String(deviceId || randomUUID().replaceAll('-', '')).slice(0, 128)

  async function request(endpoint, extra = {}) {
    if (!ENDPOINTS.has(endpoint)) {
      throw new StarRailAutoError('不支持的活动接口', { code: 'INVALID_ENDPOINT', stage: 'input' })
    }
    const url = new URL(endpoint, ACTIVITY_ROOT)
    url.search = new URLSearchParams({
      badge_region: region,
      badge_uid: String(uid),
      game_biz: GAME_BIZ,
      region,
      uid: String(uid),
      ...extra
    }).toString()
    const stage = `activity:${endpoint}`
    let response
    try {
      response = await fetchImpl(url.toString(), {
        method: 'GET',
        headers: {
          Accept: 'application/json, text/plain, */*',
          Cookie: jar.toString(),
          Origin: ACTIVITY_ORIGIN,
          Referer: ACTIVITY_REFERER,
          'User-Agent': userAgent,
          'x-rpc-device_id': device,
          'x-rpc-jump_source': 'wechatmp',
          'x-rpc-platform': '4'
        },
        redirect: 'error',
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(timeoutMs)
          : undefined
      })
    } catch (error) {
      throw new StarRailAutoError(`活动接口请求失败：${sanitizeError(error)}`, {
        code: 'NETWORK', stage, cause: error
      })
    }
    const status = Number(response?.status || 0)
    const text = await readResponseBody(response)
    const payload = parseJson(text)
    jar.apply(response?.headers)
    if (!response?.ok) {
      const message = readMessage(payload, `HTTP ${status}`)
      const retcode = payload?.retcode == null ? null : toRetcodeSafe(payload.retcode)
      throw new StarRailAutoError(`活动接口返回错误：${sanitizeError(message)}`, {
        code: status === 429 ? 'RATE_LIMITED' : status === 401 ? 'AUTH_EXPIRED' : 'HTTP',
        stage, retcode, httpStatus: status
      })
    }
    if (!isPlainObject(payload)) {
      throw new StarRailAutoError('活动接口返回内容无法解析', { code: 'BAD_RESPONSE', stage, httpStatus: status })
    }
    const retcode = payload.retcode == null
      ? null
      : toRetcodeOrThrow(payload.retcode, stage, status)
    if (retcode !== 0) {
      const message = sanitizeError(readMessage(payload, `retcode ${retcode}`))
      throw new StarRailAutoError(`活动接口返回错误：${message}`, {
        code: classify(message, retcode, status),
        stage, retcode, httpStatus: status
      })
    }
    if (!isPlainObject(payload.data)) {
      throw new StarRailAutoError('活动接口缺少 data 数据', { code: 'BAD_RESPONSE', stage, httpStatus: status })
    }
    return payload.data
  }

  return { request, jar, deviceId: device, intervalMs }
}

function toRetcodeSafe(value) {
  try {
    return toRetcode(value)
  } catch {
    return null
  }
}

function toRetcodeOrThrow(value, stage, httpStatus) {
  try {
    return toRetcode(value)
  } catch (error) {
    throw new StarRailAutoError('活动接口返回的 retcode 异常', {
      code: 'BAD_RESPONSE', stage, httpStatus, cause: error
    })
  }
}
