import { COMPLETED } from './AutoExchangeResult.js'
import { exchangePolicy, games } from './AutoExchangePolicy.js'

const prefix = game => `genshin:autoExchange:service:${game}`
const pauseKey = game => `${prefix(game)}:pause`
const lockKey = game => `${prefix(game)}:lock`
const fallbackKey = game => `${prefix(game)}:fallback`
const minute = 60_000
const clock = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium' })
export const localTime = ms => Number.isSafeInteger(ms) && ms > 0 && ms <= 8640000000000000 ? clock.format(ms) : '未知'
export const gameAlias = { 原神: 'gs', 星铁: 'sr', 崩铁: 'sr', 绝区零: 'zzz', 星布: 'pet', 星布谷地: 'pet' }
const shortName = { gs: '原神', sr: '崩铁', zzz: '绝区零', pet: '星布谷地' }

// 参与游戏由面板多选决定。旧配置没有该字段时视为全部参与，行为与旧版一致。
const selectedGames = config => Array.isArray(config?.autoExchangeGames) ? config.autoExchangeGames : Object.keys(games)

// 每个游戏一个小快照。* 表示全游戏暂停，其他键为原有账号摘要。
// 始终同时检查两种范围，改配置/重启不能绕过已生效的保护。
export async function readService (game) {
  const raw = await redis.get(prefix(game))
  if (raw == null) return { scopes: {}, recent: [], history: [] }
  const state = JSON.parse(raw)
  if (!state?.scopes || typeof state.scopes !== 'object' || Array.isArray(state.scopes) ||
    !Array.isArray(state.recent) || !Array.isArray(state.history)) throw Error('限流状态异常')
  if (state.inFlight) {
    // 提交后主快照写入失败时，手动恢复也必须保留已获知的服务端冷却。
    const backup = await redis.get(fallbackKey(game))
    if (backup) {
      const scope = JSON.parse(backup)
      if (scope.until > Date.now()) state.scopes['*'] = scope
    }
  }
  return state
}

export function restriction (state, account) {
  const shared = state.scopes['*']
  const own = state.scopes[account]
  return {
    until: Math.max(shared?.until || 0, own?.until || 0),
    manual: Boolean(shared?.manual || own?.manual),
    count: Math.max(shared?.count || 0, own?.count || 0)
  }
}

// 占位和暂停检查原子执行。过期执行者不能覆盖新租约下的结果。
const update = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  if ARGV[3] == 'start' and redis.call('EXISTS', KEYS[3]) == 1 then return 0 end
  redis.call('SET', KEYS[2], ARGV[2])
  if ARGV[3] == 'resume' then redis.call('DEL', KEYS[3]) end
  return 1
`

function save (game, token, state, action) {
  return redis.eval(update, {
    keys: [lockKey(game), prefix(game), pauseKey(game)], arguments: [token, JSON.stringify(state), action]
  })
}

export async function controlService (app, game, pause) {
  if (pause) {
    await redis.set(pauseKey(game), '1')
    return `${games[game]}已暂停自动提交，已发出的请求无法撤回。`
  }
  const key = lockKey(game)
  const token = await app.acquireLock(key)
  if (!token) return '正在处理该游戏的任务，请稍后再恢复。'
  try {
    const state = await readService(game)
    // 恢复只授权再试，绝不抹掉连续次数和冷却截止时间。
    for (const scope of Object.values(state.scopes)) scope.manual = false
    delete state.inFlight
    if (!await save(game, token, state, 'resume')) throw Error('租约失效')
    return `${games[game]}已解除手动暂停和熔断，不提前结束冷却。`
  } finally {
    await app.releaseLock(key, token)
  }
}

export async function serviceStatus (game, config, state, pending) {
  const parts = []
  if (!selectedGames(config).includes(game)) parts.push('锅巴未勾选')
  if (await redis.get(pauseKey(game))) parts.push('主人暂停')
  if (state.inFlight) parts.push(await redis.get(lockKey(game)) ? '提交中' : '提交中断，核对后手动恢复')
  const shared = state.scopes['*']
  if (shared) {
    parts.push(`连续限流 ${shared.count} 次`)
    if (shared.manual) parts.push('已熔断，需手动恢复')
    if (shared.until > Date.now()) parts.push(`冷却至 ${localTime(shared.until)}`)
    else if (!shared.manual) parts.push('等待单项试兑')
  }
  const own = Object.entries(state.scopes).filter(([id]) => id !== '*').map(([, scope]) => scope)
  if (own.length) {
    const until = own.reduce((last, s) => Math.max(last, s.until), 0)
    parts.push(`账号级限流 ${own.length} 个，其中熔断 ${own.filter(s => s.manual).length} 个${until > Date.now() ? `，最晚冷却至 ${localTime(until)}` : ''}`)
  }
  return `${games[game]}：${parts.join(' · ') || (config.autoExchangeEnable ? '正常' : '随总开关关闭')} · 队列 ${pending} 项`
}

export function limitText (game, event, details) {
  const { at, count, manual, shared, until, challenge } = event
  const lines = [
    `${localTime(at)} ${games[game]} · 兑换提交 HTTP 429${challenge ? '（需要安全验证）' : ''}`,
    `${shared ? '游戏' : '账号'}连续限流 ${count} 次，冷却至 ${localTime(until)}（北京时间）`,
    manual ? `已熔断，核查后发送 #恢复${shortName[game]}自动兑换` : '冷却结束后用一项待兑任务确认恢复'
  ]
  if (details && event.kind) {
    const retry = event.retryAfterMs == null ? event.hasRetryAfter ? '无效' : '未提供' : `${Math.ceil(event.retryAfterMs / 1000)} 秒`
    lines.push(`响应 ${event.kind} · Retry-After：${retry} · 实际退避 ${Math.ceil((until - at) / 1000)} 秒`,
      `预检${event.role} · 同游戏并发 1 · 本轮第 ${event.round} 次 · 近一小时 ${event.hour} 次 · 距上次提交 ${event.gap == null ? '未知' : `${Math.floor(event.gap / 1000)} 秒`}`)
  }
  return lines.join('\n')
}

// 一个扫描批次一份。不同游戏可并行；同游戏的本地 worker 排队而不是抢锁失败后丢到下一轮。
export class ExchangeGuard {
  constructor (app, baseInterval) {
    this.app = app
    this.policy = exchangePolicy(app.config)
    this.baseInterval = baseInterval
    this.tails = new Map()
    this.round = new Map()
    this.verified = new Set()
  }

  async run (game, account, paceKey, sleep, work) {
    const previous = this.tails.get(game) || Promise.resolve()
    const next = previous.then(async () => {
      // 面板取消勾选后本轮不再提交该游戏，已入队的任务保留到重新勾选。
      if (!selectedGames(this.app.config).includes(game)) return
      const key = lockKey(game)
      const token = await this.app.acquireLock(key)
      if (!token) return
      try {
        const state = await readService(game)
        const limit = restriction(state, account)
        if (state.inFlight || limit.manual || limit.until > Date.now() || await redis.get(pauseKey(game))) return
        const wait = Math.max(state.next || 0, Number(await redis.get(paceKey)) || 0) - Date.now()
        if (wait > minute) return
        if (wait > 0) await sleep(wait)
        if (!await this.app.renewLock(key, token) || await redis.get(pauseKey(game))) return
        const ticket = { state, limit, game, account, token, paceKey }
        return await work(ticket)
      } finally {
        await this.app.releaseLock(key, token)
      }
    })
    this.tails.set(game, next.catch(() => {}))
    return next
  }

  // 先持久化保护占位；若响应落盘时存储不可用，下一次扫描不能继续整批提交。
  async start ({ game, state, token, paceKey }) {
    const now = Date.now()
    const interval = game === 'sr' ? Math.max(this.policy.autoExchangeSrInterval, this.baseInterval) : this.baseInterval
    await redis.set(paceKey, String(now + this.baseInterval), { PX: this.baseInterval })
    state.inFlight = now
    state.next = now + interval
    return Boolean(await save(game, token, state, 'start'))
  }

  async stillAllowed ({ game, token }) {
    return await this.app.renewLock(lockKey(game), token) && !await redis.get(pauseKey(game))
  }

  // 提交间隔按实际交给客户端的时刻计算，不让占位和设备复核消耗间隔。
  markSubmitted ({ state }) {
    const interval = state.next - state.inFlight
    state.inFlight = Date.now()
    state.next = state.inFlight + interval
  }

  // 只用于已成功写占位、尚未发出 HTTP 的任务。保留现有间隔、冷却和熔断状态。
  async cancel ({ game, state, token }) {
    delete state.inFlight
    if (!await save(game, token, state, 'cancel')) throw Error('租约失效')
  }

  async finish ({ game, state, token, account, limit, paceKey }, result, role) {
    const now = Date.now()
    const policy = this.policy
    const round = (this.round.get(game) || 0) + 1
    this.round.set(game, round)
    const start = state.inFlight
    delete state.inFlight
    const gap = state.last == null ? undefined : start - state.last
    if (policy.autoExchangeDiagnostics) {
      state.last = start
      state.recent = state.recent.filter(at => at > now - 60 * minute).slice(-599)
      state.recent.push(start)
    } else {
      delete state.last
      state.recent = []
    }
    const minutes = policy.autoExchangeBackoffMinutes.split(',').map(Number)
    const backoff = n => minutes[Math.min(n - 1, minutes.length - 1)] * minute
    let event
    if (result.http === 429) {
      const count = limit.count + 1
      const shared = policy.autoExchangeServiceCooldown || !!state.scopes['*']
      const manual = count >= policy.autoExchangeBreakerThreshold || !policy.autoExchangeProbe
      result.cooldown = Math.max(result.cooldown || 0, backoff(count))
      const until = now + result.cooldown
      state.scopes[shared ? '*' : account] = { count, until, manual }
      if (shared) delete state.scopes[account]
      event = { at: now, count, shared, manual, until, challenge: result.status === 'verification' }
      if (policy.autoExchangeDiagnostics) {
        Object.assign(event, { kind: result.responseKind, retryAfterMs: result.retryAfterMs, hasRetryAfter: result.hasRetryAfter,
          role, round, hour: state.recent.length, gap })
        logger.warn(`[自动兑换码] ${limitText(game, event, true).replaceAll('\n', ' | ')}`)
      }
      state.history = [event, ...state.history].slice(0, 10)
    } else if (limit.count) {
      // 只有正常的业务结果才证实接口恢复。断网、验证和业务冷却均不放行后续整批。
      if (COMPLETED.has(result.status) || result.status === 'not_started') {
        delete state.scopes['*']
        delete state.scopes[account]
      } else {
        const scope = state.scopes['*'] || state.scopes[account]
        scope.until = now + Math.max(backoff(limit.count), result.cooldown || 0)
        scope.manual = !policy.autoExchangeProbe
      }
    }
    try {
      const remaining = start + this.baseInterval - Date.now()
      if (remaining > 0) await redis.set(paceKey, String(start + this.baseInterval), { PX: remaining })
      if (!await save(game, token, state, 'finish')) throw Error('租约失效')
    } catch {
      // 保留提交占位，继续让调用方记录实际 HTTP 结果，不能改写成网络错误或重投。
      if (event) {
        const { count, until } = event
        try { await redis.set(fallbackKey(game), JSON.stringify({ count, until, manual: true }), { PX: result.cooldown }) } catch {}
      }
      logger.error(`[自动兑换码] ${games[game]}限流状态写入失败，请核对提交结果和 Redis 后手动恢复`)
    }
    return event
  }
}
