import { randomBytes } from 'node:crypto'
import { STATUS_TEXT } from './AutoExchangeResult.js'
import { readService, restriction } from './AutoExchangeLimits.js'
export { games } from './AutoExchangePolicy.js'

// 活跃异常随原任务/失败记录一起提交。只有已经结束的历史使用 30 天窗口，查询不参与调度。
const ARCHIVE = 'genshin:autoExchange:closed:v1'
const DAYS_30 = 30 * 86400
const historyStart = () => Date.now() - DAYS_30 * 1000
export const phases = { roles: '角色预检', local: '绑定核对', submit: '兑换提交', hold: '账号暂停，未提交', interrupted: '上次提交中断', legacy: '旧版记录', wait: '暂缓，尚未提交' }
export const states = { retry: '等待重试', stopped: '已停止重试', verify: '等待核对', recovered: '已恢复', skipped: '已跳过', cancelled: '绑定移除，已取消', deferred: '等待冷却或恢复' }
const issues = { network: '网络异常或超时', response: '响应无法解析', redirect: '响应发生跳转' }
const number = n => Number.isSafeInteger(n) ? n : undefined
const counter = n => Math.max(0, number(Number(n)) || 0)
const known = (map, key, fallback) => Object.hasOwn(map, key) ? key : fallback
const qqList = values => [...new Set(values.map(String).filter(v => /^[1-9]\d{4,11}$/.test(v)))]

export function taskId () {
  return `AE-${randomBytes(5).toString('hex').toUpperCase()}`
}

export function reason (event) {
  const text = STATUS_TEXT[known(STATUS_TEXT, event.status, 'failed')]
  if (event.status === 'rate_limited') {
    if (event.phase === 'wait') return event.service ? '兑换接口限流' : '同账号其他任务限流'
    if (event.phase === 'legacy') return '限流或冷却，旧版未记录状态码'
    if (event.http === 429) return 'HTTP 429 接口限流'
    return event.retcode === 429 || event.phase === 'roles' ? '业务限流' : '兑换业务冷却或限流'
  }
  return Object.hasOwn(issues, event.issue) ? `${issues[event.issue]} · ${text}` : text
}

function snapshot (task, info, at) {
  return {
    id: task.reportId || taskId(), game: task.game, uid: String(task.uid),
    code: /^[\p{L}\p{N}_-]{1,64}$/u.test(task.code) ? task.code : '（格式异常，不展示）', expiresAt: number(task.expiresAt),
    qqs: info?.conflict ? [] : qqList(info?.qqs ?? task.qqs ?? [task.qq]),
    firstAt: at, events: [], count: 0
  }
}

// 设备状态只保存固定枚举，不保存 device_id、指纹或机型原值。
const deviceStates = { paired: '已配对', incomplete: '资料不完整', absent: '未绑定', generated: '已生成', changed: '绑定已变化', invalid: '资料冲突或无效' }

// 只允许固定枚举、数值和绑定快照入库，不能保存响应体、异常对象、请求 URL 或 CK。
export function recordFailure (task, info, result, phase, max, state) {
  const at = Date.now()
  const incident = task.incident ||= snapshot(task, info, at)
  const event = {
    at, phase: known(phases, phase, 'local'), status: known(STATUS_TEXT, result.status, 'failed'),
    http: number(result.http), retcode: number(result.retcode), issue: known(issues, result.issue),
    attempts: counter(task.attempts), checks: counter(task.checks), max, state
  }
  // 设备状态与是否附带设备字段分开记录：未到提交阶段时没有后者。
  if (Object.hasOwn(deviceStates, result.deviceState)) event.deviceState = result.deviceState
  if (typeof result.deviceAttached === 'boolean') event.deviceAttached = result.deviceAttached
  if (Number.isSafeInteger(result.elapsed)) event.elapsed = result.elapsed
  incident.count++
  incident.events = incident.events.filter(e => e.at > historyStart())
  incident.events.push(event)
  incident.state = state
  incident.nextAt = 0
  return incident
}

export function fromRecord (row, max, field) {
  if (row.incident) return row.incident
  const at = number(row.failedAt) || number(row.updatedAt) || number(row.createdAt) || 0
  const state = row.status === 'unknown' ? 'verify' : 'stopped'
  const event = { at, phase: 'legacy', status: known(STATUS_TEXT, row.status, 'failed'), attempts: counter(row.attempts), checks: 0, max, state }
  const item = snapshot(row, null, at)
  if (!row.reportId && field) item.id = `AE-${field.slice(0, 10).toUpperCase()}`
  return { ...item, state, events: [event], count: 1 }
}

export function reopenIncident (task) {
  if (!task.incident) return
  task.incident.state = 'retry'
  task.incident.nextAt = 0
  task.incident.reopenedAt = Date.now()
}

export function closeIncident (task, status) {
  const item = task.incident
  if (!item || item.closedAt) return
  item.state = status === 'cancelled' ? 'cancelled' : ['success', 'used'].includes(status) ? 'recovered' : 'skipped'
  item.closedAt = Date.now()
  item.resolution = status
  item.nextAt = 0
  item.finalAttempts = task.attempts
}

// 记录用固定的 closedAt 序列化，重启补写同一成员不会重复计数。
export async function archiveIncident (item) {
  if (!item?.closedAt || item.closedAt <= historyStart()) return
  await redis.multi().zRemRangeByScore(ARCHIVE, '-inf', historyStart())
    .zAdd(ARCHIVE, { value: JSON.stringify(item), score: item.closedAt })
    .expire(ARCHIVE, DAYS_30).exec()
}

export async function readIncidents (app, taskHash, dueKey) {
  const max = app.getMaxAttempts()
  const services = new Map()
  const field = row => app.taskField(row.game, row.uid, row.code)
  // 先取任务，再取终态，避免查询恰逢任务从队列转入失败表时出现空窗。
  const items = new Map()
  const keys = await redis.zRangeByScore(dueKey, '-inf', '+inf')
  const cooldowns = new Map()
  for (let i = 0; i < keys.length; i += 200) {
    const raws = await redis.hmGet(taskHash, keys.slice(i, i + 200))
    for (const raw of raws) {
      if (!raw) continue
      const task = JSON.parse(raw)
      let incident = task.incident
      if (!incident && task.lastStatus && !task.submitting && !task.ledgerPending) {
        incident = fromRecord({ ...task, status: task.failurePending || task.lastStatus }, max, field(task))
        if (!task.failurePending) incident.state = 'retry'
      }
      if (task.account && (incident?.state === 'retry' || (!incident && task.status === 'pending' && !task.attempts))) {
        if (!services.has(task.game)) services.set(task.game, await readService(task.game))
        const limit = restriction(services.get(task.game), task.account)
        if (!cooldowns.has(task.account)) cooldowns.set(task.account, Number(await redis.get(`genshin:autoExchange:accountCooldown:${task.account}`)))
        const until = Math.max(cooldowns.get(task.account) || 0, limit.until)
        if (!incident && (until > Date.now() || limit.manual)) {
          incident = { ...snapshot(task, null, 0), state: 'deferred',
            events: [{ at: 0, phase: 'wait', status: 'rate_limited', service: !!limit.count, attempts: 0, checks: 0, max }] }
        }
        if (incident) Object.assign(incident, { nextAt: Math.max(task.nextAt || 0, until), manual: limit.manual })
      }
      if (!incident) continue
      if (incident.state === 'retry' && !task.account) incident.nextAt = task.nextAt
      if (task.failurePending || task.ledgerPending) incident.pendingWrite = true
      items.set(field(task), incident)
    }
  }
  for (const row of await app.getFailedRecords()) {
    const key = field(row)
    const current = items.get(key)
    if (!current || current.pendingWrite) items.set(key, fromRecord(row, max, key))
  }
  const archived = await redis.zRangeByScore(ARCHIVE, historyStart() + 1, '+inf')
  for (const raw of archived) {
    const row = JSON.parse(raw)
    const key = field(row)
    const current = items.get(key)
    if (row.closedAt > historyStart() && (!current || current.closedAt && !current.pendingWrite)) items.set(key, row)
  }
  return [...items.values()].sort((a, b) => Number(!!a.closedAt) - Number(!!b.closedAt) ||
    (b.closedAt || b.events.at(-1).at) - (a.closedAt || a.events.at(-1).at))
}
