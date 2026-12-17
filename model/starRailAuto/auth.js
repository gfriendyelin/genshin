/** 星铁国服小程序活动侧授权：米游社 Cookie -> badge 登录 -> e_hkrpg_token 会话。 */
import {
  BADGE_URL,
  ACTIVITY_ORIGIN,
  ACTIVITY_REFERER,
  DEFAULT_USER_AGENT,
  GAME_BIZ,
  TOKEN_COOKIE,
  StarRailAutoError,
  isPlainObject,
  sanitizeError,
  toRetcode
} from './utils.js'

/** 兼容 node-fetch v2（raw()）、undici/Node 18+（getSetCookie()）及测试用普通对象。 */
export function collectSetCookies(headers) {
  if (!headers) return []
  const lists = []
  try {
    if (typeof headers.getSetCookie === 'function') lists.push(headers.getSetCookie())
    else if (typeof headers.raw === 'function') lists.push(headers.raw()['set-cookie'] || [])
    else if (typeof headers.get === 'function') {
      const raw = headers.get('set-cookie')
      if (raw) lists.push(String(raw).split(/,(?=\s*[^;,]+=)/))
    } else if (Array.isArray(headers['set-cookie'])) lists.push(headers['set-cookie'])
    else if (typeof headers['set-cookie'] === 'string') lists.push(headers['set-cookie'].split(/,(?=\s*[^;,]+=)/))
  } catch {
    return []
  }
  return lists.flat().filter(item => typeof item === 'string' && item.trim())
}

export function createCookieJar(initialCookie = '') {
  const jar = new Map()
  const add = pair => {
    const text = String(pair || '').trim()
    const index = text.indexOf('=')
    if (index <= 0) return
    const key = text.slice(0, index).trim()
    const value = text.slice(index + 1).trim()
    if (!/^[\w-]+$/.test(key) || /[;\r\n\0]/.test(value)) return
    if (value) jar.set(key, value)
    else jar.delete(key)
  }
  for (const part of String(initialCookie || '').split(';')) add(part)
  /** 旧会话 token 不跨实例复用，避免服务端回显已作废 token。 */
  jar.delete(TOKEN_COOKIE)
  return {
    add,
    apply(headers) {
      for (const line of collectSetCookies(headers)) {
        const first = line.split(';', 1)[0]
        if (first) add(first)
      }
      return this
    },
    get(name) {
      return jar.get(name) || ''
    },
    has(name) {
      return jar.has(name)
    },
    toString() {
      return [...jar].map(([key, value]) => `${key}=${value}`).join('; ')
    }
  }
}

export function stripTokenCookie(cookie = '') {
  return String(cookie || '').split(';')
    .map(part => part.trim())
    .filter(part => part && !new RegExp(`^${TOKEN_COOKIE}=`, 'i').test(part))
    .join('; ')
}

function parseBody(text) {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * 使用米游社登录 Cookie 换取星铁小程序活动 token。
 * token 仅保存在 Cookie jar（内存）中，不写入本地文件或日志。
 */
export async function loginBadge({
  uid,
  region,
  cookie,
  jar,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
  userAgent = DEFAULT_USER_AGENT
}) {
  if (typeof fetchImpl !== 'function') {
    throw new StarRailAutoError('当前运行环境不支持 fetch', { code: 'ENV_ERROR', stage: 'badge-login' })
  }
  const cookieJar = jar || createCookieJar(cookie)
  if (!cookieJar.toString()) {
    throw new StarRailAutoError('缺少米游社 Cookie，请先绑定登录', { code: 'CK_MISSING', stage: 'badge-login' })
  }
  const body = JSON.stringify({ uid: String(uid), region, game_biz: GAME_BIZ, lang: 'zh-cn' })
  let response
  try {
    response = await fetchImpl(BADGE_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        Cookie: cookieJar.toString(),
        Origin: ACTIVITY_ORIGIN,
        Referer: `${ACTIVITY_ORIGIN}/`,
        'User-Agent': userAgent
      },
      body,
      redirect: 'error',
      signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(timeoutMs)
        : undefined
    })
  } catch (error) {
    throw new StarRailAutoError(`badge 登录网络请求失败：${sanitizeError(error)}`, {
      code: 'NETWORK', stage: 'badge-login', cause: error
    })
  }
  const status = Number(response?.status || 0)
  let text = ''
  try {
    text = await response.text()
  } catch {
    text = ''
  }
  const payload = parseBody(text)
  cookieJar.apply(response?.headers)
  if (!response?.ok) {
    const message = String(payload?.message || payload?.msg || `HTTP ${status}`)
    throw new StarRailAutoError(`badge 登录失败：${sanitizeError(message)}`, {
      code: status === 401 ? 'CK_INVALID' : 'HTTP',
      stage: 'badge-login', retcode: payload?.retcode != null ? Number(payload.retcode) : null, httpStatus: status
    })
  }
  if (!isPlainObject(payload)) {
    throw new StarRailAutoError('badge 登录返回内容无法解析', { code: 'BAD_RESPONSE', stage: 'badge-login', httpStatus: status })
  }
  let retcode = null
  try {
    retcode = payload.retcode == null ? null : toRetcode(payload.retcode)
  } catch {
    throw new StarRailAutoError('badge 登录返回 retcode 异常', { code: 'BAD_RESPONSE', stage: 'badge-login', httpStatus: status })
  }
  if (retcode !== 0) {
    const message = String(payload.message || payload.msg || 'badge 登录失败')
    const loginError = retcode === -100 && /未登录|请先登录|login/i.test(message)
    throw new StarRailAutoError(`badge 登录失败：${sanitizeError(message)}`, {
      code: loginError ? 'CK_INVALID' : 'BADGE_REJECTED',
      stage: 'badge-login', retcode, httpStatus: status
    })
  }
  const token = cookieJar.get(TOKEN_COOKIE)
  if (!token) {
    throw new StarRailAutoError('badge 登录未返回活动授权，请确认账号已登录米游社且国服角色有效', {
      code: 'NO_TOKEN', stage: 'badge-login', retcode: 0, httpStatus: status
    })
  }
  return { ok: true, token, jar: cookieJar, retcode: 0, httpStatus: status }
}
