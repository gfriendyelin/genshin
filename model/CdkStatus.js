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
  return /(兑换码|cdk|cdkey|礼包码|激活码).{0,12}(不存在|无效|错误|不正确|格式|未生效|尚未生效)|(不存在|无效|错误|不正确|格式).{0,6}(兑换码|cdk|cdkey|礼包码|激活码)|^(不存在|无效|错误|格式错误|不正确)$|invalid\s*(cdk|cdkey|code)/i.test(message)
}

/** 状态中文说明（日志与图片渲染共用） */
export const STATUS_TEXT = {
  success: '兑换成功',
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
 * status 取值：success / captcha / ck_expired / not_eligible / no_role /
 *              used / expired / invalid / failed。
 * 接口无返回、验证码流程未通过等流程级异常由调用方自行补充 unknown 等状态。
 */
export function classifyResult (res) {
  let retcode = Number(res?.retcode)
  let message = resultMessage(res)

  let status = 'failed'
  if (retcode === 0) {
    status = 'success'
  } else if ([1034, 10035].includes(retcode)) {
    // 验证码流程后仍返回验证码错误：打码失败/未配打码服务
    status = 'captcha'
  } else if (isLoginFailure(res, retcode, message)) {
    status = 'ck_expired'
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
