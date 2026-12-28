import { getCdkRetryDelay, isExpiredMessage, isInvalidMessage, isUsedMessage, resultMessage } from './CdkStatus.js'

// 自动兑换只持久化固定分类，不把响应原文、请求地址或凭据写入日志和通知。
export const STATUS_TEXT = {
  success: '兑换成功', used: '已兑换过', invalid: '兑换码无效', expired: '兑换码已过期',
  not_eligible: '等级不足', no_role: '该区服无角色', not_started: '尚未生效',
  rate_limited: '兑换冷却或限流', busy: '服务繁忙', check_failed: '角色或绑定信息暂时无法核实',
  renewed: '登录已刷新，等待重新核实角色', ck_expired: '登录已失效，请重新登录',
  verification: '需要本人在官方客户端完成安全验证', forbidden: '访问被拒绝，请本人核查',
  device_unavailable: '设备资料不一致或已失效，请重新绑定',
  account_mismatch: '账号或绑定已变化，请核对登录账号', role_mismatch: '未匹配到唯一的本服绑定角色',
  unknown: '提交结果不明，请先核对游戏内领取记录', failed: '兑换失败'
}

export const COMPLETED = new Set(['success', 'used', 'invalid', 'expired', 'not_eligible', 'no_role'])
export const RETRYABLE = new Set(['rate_limited', 'busy', 'not_started', 'check_failed', 'renewed'])
export const ACCOUNT_HOLDS = new Set(['verification', 'forbidden', 'device_unavailable', 'ck_expired'])

export function maskUid (uid) {
  const value = String(uid)
  return /^\d{8,12}$/.test(value) ? `${value.slice(0, 2)}****${value.slice(-3)}` : '****'
}

function cooldown (retryAfter, message) {
  const match = message.match(/(\d{1,8})\s*(秒|分钟|小时|seconds?|minutes?|hours?)/i)
  const unit = /小时|hour/i.test(match?.[2]) ? 3600 : /分钟|minute/i.test(match?.[2]) ? 60 : 1
  return Math.max(getCdkRetryDelay(retryAfter), Number(match?.[1] || 0) * unit * 1000)
}

// 只读查询可以延后重试；写请求一旦交给网络，断线、重定向、非 JSON 等均不能证明未兑换。
export function exchangeResult (phase, { http, challenge, payload, retryAfter } = {}) {
  const checking = phase === 'roles'
  const uncertain = { status: checking ? 'check_failed' : 'unknown' }
  if (challenge) return { status: 'verification' }
  if (http === 403) return { status: 'forbidden' }
  if (http === 429) return { status: 'rate_limited', cooldown: cooldown(retryAfter, '') }
  if (http === 401) return { status: 'ck_expired' }
  if (!(http >= 200 && http < 300)) return uncertain
  const raw = payload?.retcode
  const code = typeof raw === 'string' && /^-?\d+$/.test(raw.trim()) ? Number(raw) : raw
  if (!Number.isSafeInteger(code)) return uncertain
  const msg = resultMessage(payload).slice(0, 512)
  if ([1034, 10035, 10041, 5003, -1033, -1035, -3101].includes(code) || /安全验证|验证码|人机校验|验证失败|captcha/i.test(msg)) return { status: 'verification' }
  if (/(?:设备|device[ _-]*(?:id|fp)|uuid).{0,16}(?:异常|无效|错误|失效|非法|不存在|不合法|invalid|expired)|(?:invalid|非法|无效).{0,12}(?:设备|device|uuid)/i.test(msg)) return { status: 'device_unavailable' }
  if ([-100, -1071].includes(code) || ([-1, 1001, 10001, 10101, 10102, 10103].includes(code) && /请先登录|未登录|登录.{0,5}(?:失效|过期)|login required|not logged in|cookie.{0,6}(?:失效|过期|expired)/i.test(msg))) return { status: 'ck_expired' }
  if (code === 429 || /冷却|过于频繁|操作频繁|请求频繁|too many requests|cooldown/i.test(msg)) return { status: 'rate_limited', cooldown: cooldown(retryAfter, msg) }
  if (checking) return code === 0 && Array.isArray(payload?.data?.list) ? { status: 'roles', roles: payload.data.list } : uncertain
  // 不同游戏的错误码有重叠，优先识别明确的业务提示。
  if (isUsedMessage(msg) || /已(?:经)?被(?:使用|兑换|领取)/.test(msg) || code === -2017) return { status: 'used' }
  if (/未生效|未到.{0,4}兑换时间|(?:兑换|活动).{0,6}未开始|not (?:yet )?(?:active|valid)|has not (?:yet )?started/i.test(msg)) return { status: 'not_started' }
  if (isExpiredMessage(msg)) return { status: 'expired' }
  if (isInvalidMessage(msg)) return { status: 'invalid' }
  if (code === -2016) return { status: 'rate_limited', cooldown: cooldown(retryAfter, msg) }
  if (code === -2011) return { status: 'not_eligible' }
  if (code === -1073) return { status: 'no_role' }
  if (code === -2020) return { status: 'expired' }
  if (code === -2002) return { status: 'invalid' }
  if (code !== 0 && /(?:系统|服务(?:器)?)繁忙|server busy|维护中/i.test(msg)) return { status: 'busy' }
  if (code === 0 && !/失败|异常|错误|拒绝|failed|error/i.test(msg)) return { status: 'success' }
  return uncertain
}
