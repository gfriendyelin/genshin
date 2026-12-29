import MysApi from './mys/mysApi.js'

/** 兑换接口的提示信息可能在不同层级，统一取出来用于分类 */
export function resultMessage (res) {
  return String(res?.data?.msg || res?.data?.message || res?.message || '').replace(/\s+/g, ' ').trim()
}

/**
 * CK/登录失效判断。
 * 同时兼容 message 与 data.message 里的登录失效提示，
 * 且必须配合登录类 retcode，避免把普通“系统错误”误判为 CK 失效。
 */
export function isLoginFailure (res, retcode, message) {
  if (MysApi.isLoginError(res)) return true
  if (![-1, -100, 1001, 10001, 10103].includes(retcode)) return false
  return /(登录|login|未登录|ck|cookie).{0,12}(失效|过期|无效|错误|失败)|请先登录|未登录|login\s*(failed|required|expired)/i.test(message)
}

export function isUsedMessage (message) {
  return /(兑换码|cdk|cdkey|礼包码|激活码|兑换).{0,12}(已经|已|重复).{0,6}(使用|兑换|领取|用过)|已(使用|兑换|领取)过?|重复领取|already\s*(used|redeemed)|has\s*been\s*(used|redeemed)/i.test(message)
}

export function isExpiredMessage (message) {
  return /(兑换码|cdk|cdkey|礼包码|激活码|兑换).{0,12}(已|已经)?(过期|失效|到期)|^(已|已经)?(过期|失效|到期)$|(cdk|cdkey|code).{0,12}expired|expired.{0,12}(cdk|cdkey|code)/i.test(message)
}

export function isInvalidMessage (message) {
  return /(兑换码|cdk|cdkey|礼包码|激活码).{0,12}(不存在|无效|错误|不正确|格式)|(不存在|无效|错误|不正确|格式).{0,6}(兑换码|cdk|cdkey|礼包码|激活码)|^(不存在|无效|错误|格式错误|不正确)$|invalid\s*(cdk|cdkey|code)/i.test(message)
}

/** 只返回毫秒数，不保存原始响应头。区分有效的 60 秒和缺省的 60 秒。 */
export function parseCdkRetryAfter (retryAfter, now = Date.now()) {
  const value = String(retryAfter ?? '').trim()
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now
  if (Number.isSafeInteger(now + delay) && delay >= 0) return delay
}

export function getCdkRetryDelay (retryAfter, now = Date.now()) {
  return Math.max(1000, parseCdkRetryAfter(retryAfter, now) ?? 60_000)
}

function parseRetcode (value) {
  const parsed = typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value) : value
  return Number.isSafeInteger(parsed) ? parsed : null
}

/** 通用检查会修改 retcode 并创建按钮。保留原始的空值和限流状态，避免 Number(null) 变成成功。 */
export async function checkCdkResponse (mysInfo, res, mysApi, params) {
  const code = parseRetcode(res?.retcode)
  if (code === null || code === 0 || code === 429 || Number(res?.httpStatus) >= 400) return res
  if (typeof segment === 'undefined' || typeof segment.button !== 'function') return res
  return mysInfo.checkCode(res, 'useCdk', mysApi, params, true)
}

/** 状态中文说明（日志与图片渲染共用） */
export const STATUS_TEXT = {
  success: '兑换成功',
  rate_limited: '接口限流（429）',
  not_started: '尚未生效',
  used: '已兑换过',
  expired: '已过期',
  invalid: '兑换码无效',
  not_eligible: '等级不足，无法兑换',
  no_role: '该区服无角色',
  captcha: '验证码未通过',
  ck_expired: 'CK失效',
  failed: '兑换失败',
  unknown: '结果未知',
  device_unavailable: '设备不可用'
}

/**
 * 统一分类兑换接口返回。
 * 返回 { status, statusText, message, retcode, raw }。
 * 区分限流、未生效和返回异常，只有明确的业务成功码才表示兑换成功。
 */
export function classifyResult (res) {
  const retcode = parseRetcode(res?.retcode)
  let message = resultMessage(res)

  let status = 'failed'
  if (Number(res?.httpStatus) === 429 || retcode === 429) {
    status = 'rate_limited'
  } else if (retcode === null || Number(res?.httpStatus) >= 400) {
    status = 'unknown'
  } else if (retcode === 0) {
    status = 'success'
  } else if ([1034, 10035].includes(retcode)) {
    // 验证码流程后仍返回验证码错误：打码失败/未配打码服务
    status = 'captcha'
  } else if (isLoginFailure(res, retcode, message)) {
    status = 'ck_expired'
  } else if (/未生效|未到.{0,4}兑换时间|(?:兑换|活动).{0,6}未开始|not yet (?:active|valid)|not active yet|has not (?:yet )?started/i.test(message)) {
    status = 'not_started'
  } else if (retcode === -2011) {
    // 冒险等阶不足属于账号级永久限制，重试无意义
    status = 'not_eligible'
  } else if (retcode === -1073) {
    // 该区服没有角色，属于账号级永久限制，重试无意义
    status = 'no_role'
  } else if (isUsedMessage(message) || retcode === -2017) {
    status = 'used'
  } else if (isExpiredMessage(message) || [-2018, -2020].includes(retcode)) {
    status = 'expired'
  } else if (isInvalidMessage(message) || [-2016, -2001, -2002].includes(retcode)) {
    status = 'invalid'
  }

  return { status, statusText: STATUS_TEXT[status] || STATUS_TEXT.failed, message, retcode, raw: res || null }
}
