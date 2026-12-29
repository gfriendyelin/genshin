import plugin from '../../../lib/plugins/plugin.js'
import crypto from 'node:crypto'
import botCfg from '../../../lib/config/config.js'
import common from '../../../lib/common/common.js'
import { getGenshinConfig, saveExtra } from '../model/GenshinExtras.js'
import MysApi from '../model/mys/mysApi.js'
import { getCnCodes } from '../model/CnCodes.js'
import { getLiveCodes, hasLiveCodes } from '../model/LiveCodes.js'
import { sendSignTaskNotice } from '../model/SignTaskNotice.js'
import { readExchangeAccounts, bindingCurrent } from '../model/AutoExchangeAccounts.js'
import { exchangeCookie, readBoundDevice, regionType } from '../model/AutoExchangeIdentity.js'
import { verifyExchangeRole, submitExchange } from '../model/AutoExchangeClient.js'
import { exchangePolicy } from '../model/AutoExchangePolicy.js'
import {
  ExchangeGuard, controlService, gameAlias, limitText, localTime, readService, serviceStatus
} from '../model/AutoExchangeLimits.js'
import { ACCOUNT_HOLDS, COMPLETED, RETRYABLE, STATUS_TEXT, maskUid } from '../model/AutoExchangeResult.js'
import {
  archiveIncident, closeIncident, fromRecord, games as GAME_NAME, readIncidents, recordFailure, reopenIncident, taskId
} from '../model/AutoExchangeIncidents.js'
import {
  maintenanceTarget, noticeLog, privateImage, privateText, reportPages, safeDigest, traceIncident, traceRound
} from '../model/AutoExchangeReport.js'

// ============================================================
// 常量与键值设计
// ============================================================

// 兑换码账本去重：同一账号+游戏+码 只兑换一次（30 天）
const LEDGER_TTL = 60 * 60 * 24 * 30
// 已有锅巴设置优先，缺省为首次提交一次、最多重试两次。
const DEFAULT_MAX_ATTEMPTS = 3
const DEFAULT_RETRY_INTERVALS = [5, 10]
// 码源等临时数据的保留时间；未解决的任务和失败列表不能随历史过期。
const TASK_TTL = 60 * 60 * 24 * 30
// 单账号并发数默认值；实际值可在配置中覆盖
const DEFAULT_ACCOUNT_CONCURRENCY = 3
// 同账号的不同游戏也要串行，遵守兑换冷却。
const MIN_REDEEM_INTERVAL = 6000
// 非检测时段下，检查在途重试队列的节流间隔（5 分钟，避免每分钟轮询 Redis）
const RETRY_POLL_INTERVAL = 5 * 60 * 1000

// ---- 码源检测时段（固定 Asia/Shanghai 时区，绝不依赖系统时区） ----
const DETECT_TIMEZONE = 'Asia/Shanghai'
const DEFAULT_CHECK_SLOTS = ['10:30', '14:30', '22:30']
// 时段抢占 key：genshin:autoExchange:slot:<date>:<HHmm>；SET NX 保证每天每时段仅一次
const SLOT_KEY_PREFIX = 'genshin:autoExchange:slot'
// 时段 key 保留 2 天，避免无限膨胀，同时覆盖跨日边界
const SLOT_KEY_TTL = 60 * 60 * 48

// ---- 兑换任务持久化 ----
// Hash：field=taskField(game,uid,code)，value=任务 JSON（含原始兑换码）
const TASK_HASH_KEY = 'genshin:autoExchange:tasks'
// 有序集合：member=taskField，score=下次可执行时间（毫秒）；仅到期任务会被处理
const TASK_DUE_KEY = 'genshin:autoExchange:taskDue'
// 单任务分布式锁：避免多个定时任务/多进程同时处理同一条任务
const TASK_LOCK_PREFIX = 'genshin:autoExchange:taskLock:'
const TASK_LOCK_TTL = 15 * 60 // 15 分钟，超过则视为死锁自动过期

// ---- 失败列表 / 兜底状态 ----
const FAILED_LIST_KEY = 'genshin:autoExchange:failedList'
// 旧版失败列表是 JSON 数组。跨进程比较原文再写入，避免 A 成功清理时覆盖 B 的失败。
const replaceFailedList = `
  if (redis.call('GET', KEYS[1]) or '[]') ~= ARGV[1] then return 0 end
  redis.call('SET', KEYS[1], ARGV[2])
  return 1
`
// 当前码源仍提供的兑换码（含原始码），供新账号补兑使用；不依赖历史任务
const CURRENT_CODES_KEY = 'genshin:autoExchange:currentCodes'
// 启动账号快照（首次写入后不再覆盖，避免重启导致窗口期账号被误收录）
const SNAPSHOT_KEY = 'genshin:autoExchange:snapshot'

// 扫描任务是否正在运行，防止并发
let scanning = false
// 关闭开关后立即中止当前扫描
let scanAborted = false
// 是否有未完成的在途任务（重启后初始为 true，首轮检查无任务后置为 false，空闲期零 Redis 查询）
let hasPendingQueue = true
// 上次非检测时段轮询在途重试队列的时间戳
let lastRetryPollAt = 0
// 多账号并发写任务/失败列表时串行化读改写，避免互相覆盖
let failedListWrite = Promise.resolve()

const AUTO_GAMES = ['gs', 'sr', 'zzz', 'pet']
const gameNames = Object.keys(gameAlias).join('|')
const serviceCommand = new RegExp(`^#?(?:(${gameNames})?自动兑换状态|(暂停|恢复)(${gameNames})自动兑换|自动兑换限流记录)$`)
// 任务状态
const TASK_PENDING = 'pending'
const TASK_RETRY_WAIT = 'retry_wait'
const TASK_DONE = 'done'
const TASK_FAILED = 'failed'

function normalizeCode (code) {
  return String(code || '').trim()
}

function codeKey (code) {
  return normalizeCode(code).toLowerCase()
}

function accountKey (info) {
  return crypto.createHash('sha256').update(String(info.ltuid)).digest('hex')
}

export class autoExchange extends plugin {
  constructor () {
    const config = getGenshinConfig()
    super({
      name: 'genshin·自动兑换码',
      dsc: '前瞻直播兑换码自动兑换',
      event: 'message',
      priority: config.priority,
      rule: [
        {
          reg: /^#?(开启|关闭|启用|禁用)自动兑换$/,
          fnc: 'toggle'
        },
        {
          reg: /^#?重置兑换重试$/,
          fnc: 'resetRetry'
        },
        {
          reg: /^#?自动兑换失败列表$/i,
          fnc: 'showFailedList'
        },
        {
          reg: /^#?重试自动兑换失败(?:\s*已核对)?$/,
          fnc: 'retryFailed'
        },
        {
          reg: serviceCommand,
          fnc: 'manageService'
        }
      ]
    })
    this.config = config
    // 定时任务需在 super 之后挂到实例上，Miao-Yunzai 只读取 this.task
    // 每分钟触发一次入口：非检测时段且无在途重试任务时直接内存返回（零 Redis 查询）；
    // 有在途重试任务时按 5 分钟节流检查；检测时段由 Asia/Shanghai 的三个时段 + Redis 抢占严格控制。
    this.task = [
      {
        cron: '0 * * * * ?',
        name: '自动兑换码定时任务',
        fnc: () => this.autoRedeemTask()
      }
    ]
    // 延迟到自动兑换实际启用并读取 CK 后再建立账号快照，关闭功能时不额外读取 CK。
    this.accountSnapshot = null
    this.accountSnapshotReady = null
  }

  // ============================================================
  // 配置读取（默认值与实际代码保持一致；旧配置不再用于调度）
  // ============================================================

  /** 三个检测时段（Asia/Shanghai），旧配置 autoExchangeDetectTime 不再参与调度 */
  getCheckSlots () {
    let c = this.config || {}
    return [
      String(c.autoExchangeMorning || DEFAULT_CHECK_SLOTS[0]),
      String(c.autoExchangeAfternoon || DEFAULT_CHECK_SLOTS[1]),
      String(c.autoExchangeEvening || DEFAULT_CHECK_SLOTS[2])
    ]
  }

  getMaxAttempts () {
    let n = Number((this.config || {}).autoExchangeMaxAttempts)
    return Number.isFinite(n) && n >= 1 ? Math.min(10, Math.floor(n)) : DEFAULT_MAX_ATTEMPTS
  }

  /** 重试间隔（毫秒），配置单位为分钟 */
  getRetryDelays () {
    let raw = (this.config || {}).autoExchangeRetryIntervals
    let arr = Array.isArray(raw)
      ? raw
      : String(raw || '').split(',').map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n > 0)
    arr = arr.map(n => Number(n)).filter(n => Number.isFinite(n) && n > 0)
    return arr.length ? arr : DEFAULT_RETRY_INTERVALS
  }

  getRetryDelay (attempts) {
    let delays = this.getRetryDelays()
    let minutes = delays[Math.min(Math.max(attempts - 1, 0), delays.length - 1)]
    return minutes * 60 * 1000
  }

  // ============================================================
  // 时区与时段（固定 Asia/Shanghai）
  // ============================================================

  /** 取 Asia/Shanghai 当前日期与 HH:mm；不依赖服务器系统时区 */
  getDetectTimeNow (date = new Date()) {
    let fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: DETECT_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    })
    let parts = {}
    for (let p of fmt.formatToParts(date)) parts[p.type] = p.value
    let hour = parts.hour === '24' ? '00' : parts.hour
    let minute = parts.minute
    return {
      date: `${parts.year}-${parts.month}-${parts.day}`,
      hm: `${hour}:${minute}`,
      hhmm: `${hour}${minute}`
    }
  }

  /** 判断当前是否命中某个检测时段；命中则返回用于 Redis 抢占的 slot key */
  currentSlotKey () {
    let now = this.getDetectTimeNow()
    if (!this.getCheckSlots().includes(now.hm)) return null
    return `${SLOT_KEY_PREFIX}:${now.date}:${now.hhmm}`
  }

  /**
   * 抢占本时段检测权：SET NX 原子操作，保证同一时段每天只请求一次码源。
   * Redis 不可用时抛出错误，由调用方安全退出，绝不重复请求码源。
   * 重启后若已错过该时段（当前 HH:mm 不再等于任一 slot），根本不会进入这里，也就不会补做。
   */
  async claimDetectSlot (slotKey) {
    let claimed = await redis.set(slotKey, '1', { NX: true, EX: SLOT_KEY_TTL })
    return Boolean(claimed)
  }

  // ============================================================
  // 命令入口
  // ============================================================

  /** 开关命令 */
  async toggle () {
    if (!this.e.isMaster) {
      return this.e.reply('该命令仅主人可用')
    }
    let enabled = this.e.msg.includes('开启') || this.e.msg.includes('启用')
    saveExtra('autoExchangeEnable', enabled)
    this.config = getGenshinConfig()
    scanAborted = !enabled
    if (enabled) {
      hasPendingQueue = true
      lastRetryPollAt = 0
    }
    return this.e.reply(`自动兑换码已${enabled ? '开启' : '关闭'}`)
  }

  privateOwner () {
    if (this.e.isGroup || this.e.group_id || this.e.guild_id || this.e.channel_id ||
      (this.e.message_type && this.e.message_type !== 'private')) return false
    const target = maintenanceTarget(botCfg)
    return target && String(this.e.user_id) === String(target.masterQQ[0]) &&
      String(this.e.originalUserId ?? this.e.user_id) === String(target.masterQQ[0])
  }

  async manageService () {
    if (!this.e.isMaster) return this.e.reply('该命令仅主人可用')
    const match = serviceCommand.exec(this.e.msg)
    if (!match) return false
    const [, name, action, target] = match
    const game = gameAlias[target || name]
    const history = this.e.msg.endsWith('限流记录')
    if (history && !this.privateOwner()) return this.e.reply('仅限首位维护主人私聊查看限流记录')
    try {
      const config = getGenshinConfig()
      if (history) {
        const events = []
        for (const key of AUTO_GAMES) {
          for (const item of (await readService(key)).history) events.push({ game: key, ...item })
        }
        if (!events.length) return this.e.reply('暂无自动兑换提交 HTTP 429 记录')
        const details = exchangePolicy(config).autoExchangeDiagnostics
        const rows = events.sort((a, b) => b.at - a.at).slice(0, 10)
        return this.e.reply(rows.map(row => limitText(row.game, row, details)).join('\n\n'))
      }
      const lines = [`自动兑换总开关：${config.autoExchangeEnable ? '开启' : '关闭'}`]
      if (action) {
        lines.push(await controlService(this, game, action === '暂停'))
        if (action === '恢复') {
          hasPendingQueue = true
          lastRetryPollAt = 0
        }
      }
      const tasks = await this.getDueTasks('+inf')
      for (const key of game ? [game] : AUTO_GAMES) {
        lines.push(await serviceStatus(key, config, await readService(key), tasks.filter(t => t.game === key).length))
      }
      return this.e.reply(lines.join('\n'))
    } catch {
      return this.e.reply('自动兑换状态暂不可用，请检查 Redis 后重新查询')
    }
  }

  /** 与重试入口分开：查询同时看在途、待补写、终止和已恢复的任务，绝不重新入队。 */
  async showFailedList () {
    if (!this.e.isMaster) return this.e.reply('该命令仅主人可用')
    if (!this.privateOwner()) return this.e.reply('仅限首位维护主人私聊查看完整记录')
    try {
      const rows = await readIncidents(this, TASK_HASH_KEY, TASK_DUE_KEY)
      if (!rows.length) return this.e.reply('当前没有失败、待核对或近 30 天已处理的异常记录')
      const pages = reportPages(rows)
      // 大列表分批合并，避免一次构建大量图片。仅授权的主动私聊可以回退到明文详情。
      let sent
      for (let i = 0; i < pages.length; i += 8) {
        const parts = []
        for (const page of pages.slice(i, i + 8)) parts.push(await privateImage(page) || privateText(page))
        if (parts.length === 1) sent = await this.e.reply(parts[0])
        else {
          let forward
          try { forward = await common.makeForwardMsg(this.e, parts, '自动兑换异常记录 · 仅供本人维护') } catch {}
          if (forward) sent = await this.e.reply(forward)
          else for (const part of parts) sent = await this.e.reply(part)
        }
      }
      return sent
    } catch {
      logger.error('[自动兑换码] 异常记录读取或发送失败，请检查存储和私聊通道')
      return this.e.reply('异常记录暂不可用，请检查任务存储或消息发送状态')
    }
  }

  /** 手动重试失败任务：直接使用 Redis 中保存的原始兑换码，不依赖码源 */
  async retryFailed () {
    if (!this.e.isMaster) return this.e.reply('该命令仅主人可用')
    if (scanning) return this.e.reply('自动兑换任务正在执行，请稍后再试')
    try {
      const all = await this.getFailedRecords()
      const confirmed = !this.e.isGroup && !this.e.group_id && /已核对$/.test(this.e.msg || '')
      const records = all.filter(item => confirmed || item.status !== 'unknown')
      const skipped = all.length - records.length
      if (!all.length) return this.e.reply('当前没有可重试的失败记录')
      await this.reopenAndClearFailed(records)
      hasPendingQueue = true
      lastRetryPollAt = 0
      return this.e.reply(`已重新加入 ${records.length} 条失败兑换任务。${skipped ? `另有 ${skipped} 条结果不明，未重投。请私聊查看 #自动兑换失败列表。` : ''}`)
    } catch (error) {
      return this.e.reply('重新加入失败任务失败，请检查任务存储')
    }
  }

  /** 手动重置全部重试计数（含在途重试）并重新开放失败任务（仅主人） */
  async resetRetry () {
    if (!this.e.isMaster) {
      return this.e.reply('该命令仅主人可用')
    }
    if (scanning) return this.e.reply('自动兑换任务正在执行，请稍后再试')
    try {
      let resetCount = await this.resetInFlightTasks()
      const all = await this.getFailedRecords()
      const records = all.filter(item => item.status !== 'unknown')
      await this.reopenAndClearFailed(records)
      if (resetCount > 0 || records.length > 0) {
        hasPendingQueue = true
        lastRetryPollAt = 0
      }
      return this.e.reply(`已重置 ${resetCount} 条在途任务的重试次数，重新开放 ${records.length} 条失败任务。${all.length > records.length ? '结果不明的记录仍需私聊核对。' : ''}`)
    } catch (error) {
      return this.e.reply('重置失败，请检查任务存储')
    }
  }

  /** 真正重置在途任务（retry_wait/device_wait/pending）的次数与等待；失败列表由 reopenAndClearFailed 处理 */
  async resetInFlightTasks () {
    let reset = 0
    try {
      let fields = await redis.zRangeByScore(TASK_DUE_KEY, '-inf', '+inf')
      if (!fields.length) return 0
      let raws = await redis.hmGet(TASK_HASH_KEY, fields)
      for (let raw of raws) {
        if (!raw) continue
        let task
        try { task = JSON.parse(raw) } catch (error) { continue }
        if (task.status === TASK_DONE || task.status === TASK_FAILED || task.ledgerPending || task.submitting || task.failurePending || task.lastMessage === '上次兑换未确认结果') continue
        task.attempts = 0
        task.checks = 0
        task.refreshTried = false
        task.nextAt = 0
        task.status = TASK_PENDING
        task.lastMessage = ''
        reopenIncident(task)
        await this.saveTask(task, 0)
        reset++
      }
    } catch (error) {
      logger.warn('[自动兑换码] 重置在途任务失败')
    }
    return reset
  }

  /** 检查队列中是否仍有未完成（非 done/failed）的在途任务 */
  async hasActiveQueueTasks () {
    let allActive = await redis.zRangeByScore(TASK_DUE_KEY, '-inf', '+inf')
    if (!allActive.length) return false
    let raws = await redis.hmGet(TASK_HASH_KEY, allActive)
    let active = false
    for (let i = 0; i < raws.length; i++) {
      if (!raws[i]) continue
      let task
      try { task = JSON.parse(raws[i]) } catch { continue }
      if (task.status !== TASK_DONE && task.status !== TASK_FAILED) {
        active = true
        continue
      }
      // 清理旧版留在调度集合中的终态，保留账本及失败列表。并发重开后不能误删。
      if (task.status === TASK_FAILED && !await this.hasFailedRecord(task.game, task.uid, task.code)) continue
      await redis.eval(`
        if redis.call('HGET', KEYS[1], ARGV[1]) ~= ARGV[2] then return 0 end
        redis.call('HDEL', KEYS[1], ARGV[1])
        return redis.call('ZREM', KEYS[2], ARGV[1])
      `, { keys: [TASK_HASH_KEY, TASK_DUE_KEY], arguments: [allActive[i], raws[i]] })
    }
    return active
  }

  // ============================================================
  // 定时入口：时段检测 + 到期任务处理（空闲零 Redis 轮询）
  // ============================================================

  /**
   * 每分钟触发的统一入口：
   *  1) 非检测时段且无在途重试任务时，纯内存返回（零 Redis 查询、零 CK 读取）；
   *  2) 有在途重试任务时，按 RETRY_POLL_INTERVAL（5 分钟）节流检查队列；
   *  3) 命中 Asia/Shanghai 三个检测时段且抢占成功时，请求一次码源；
   *  4) 全部任务处理完后自动关闭轮询标记，恢复空闲零轮询。
   */
  async autoRedeemTask () {
    this.config = getGenshinConfig(true)
    if (!this.config.autoExchangeEnable) return
    if (scanning) {
      logger.info('[自动兑换码] 上一轮任务尚未完成，跳过本轮')
      return
    }

    // 1. 纯内存时段判定（不命中时段且无在途任务时零 Redis 查询）
    let slotKey = this.currentSlotKey()
    let shouldDetect = false
    if (slotKey) {
      try {
        shouldDetect = await this.claimDetectSlot(slotKey)
      } catch (error) {
        logger.warn('[自动兑换码] Redis 不可用，跳过本时段码源检测')
        return
      }
    }

    // 2. 非检测时段且无在途重试任务：直接退出
    if (!shouldDetect && !hasPendingQueue) return

    // 3. 非检测时段但有在途重试任务：按 5 分钟节流，避免每分钟查 Redis
    let now = Date.now()
    if (!shouldDetect && now - lastRetryPollAt < RETRY_POLL_INTERVAL) return
    lastRetryPollAt = now

    // 4. 读取到期任务；若队列已无在途任务则关闭轮询标记
    let dueTasks = []
    try {
      dueTasks = await this.getDueTasks()
      if (!dueTasks.length) {
        hasPendingQueue = await this.hasActiveQueueTasks()
      }
    } catch (error) {
      logger.warn('[自动兑换码] 读取到期任务失败，本轮跳过')
      return
    }

    // 5. 没有新时段检测、也没有到期任务：不读 CK、不扫账号、不起 worker
    if (!shouldDetect && !dueTasks.length) return

    scanning = true
    scanAborted = false
    try {
      let detection = shouldDetect ? await this.detectNewCodes() : {}
      let gotNewCodes = Object.values(detection || {}).some(d => d?.newCodes?.length > 0)
      if (gotNewCodes) hasPendingQueue = true

      await this.runWorkflow(dueTasks, detection)

      // 本轮执行后刷新一次在途任务标记，若全部完成则切回零轮询空闲状态
      try {
        hasPendingQueue = await this.hasActiveQueueTasks()
      } catch (error) {
        hasPendingQueue = true
      }
    } catch (error) {
      hasPendingQueue = true
      logger.error('[自动兑换码] 任务执行异常，未完成的任务已保留，请检查任务存储与网络状态')
    } finally {
      scanning = false
    }
  }

  /**
   * 码源检测（仅在抢占到时段时调用）：并行抓取各游戏码源，
   * 与新码发现状态对比，保存原始兑换码并写入待执行任务。此阶段不读取 CK。
   */
  async detectNewCodes () {
    const games = AUTO_GAMES
    const detection = {}
    await Promise.all(games.map(async game => {
      if (scanAborted) return
      let codes = []
      let rawMap = {} // codeKey -> 原始兑换码
      const deadlines = Object.create(null)
      let cnSuccess = false
      let fetchError = null

      try {
        let result = await getCnCodes(game)
        if (!Array.isArray(result?.codes)) throw new Error('缺少可用兑换码列表')
        cnSuccess = true
        let unverified = new Set((result?.unverified || []).map(codeKey))
        let allowUnverified = this.config.autoExchangeAllowUnverified !== false
        for (let code of (result?.codes || []).map(normalizeCode).filter(Boolean)) {
          if (!allowUnverified && unverified.has(codeKey(code))) continue
          rawMap[codeKey(code)] = code
          const at = result.deadlines?.[codeKey(code)]
          if (Number.isSafeInteger(at)) deadlines[codeKey(code)] = at
        }
        codes = Object.keys(rawMap)
        if (!allowUnverified && unverified.size) {
          logger.info(`[自动兑换码] ${GAME_NAME[game]} 已跳过 ${unverified.size} 个未验证兑换码`)
        }
      } catch (error) {
        fetchError = error
        logger.warn(`[自动兑换码] ${GAME_NAME[game]} 国服兑换码获取失败`)
      }

      // 星布谷地暂无官方前瞻直播码，hasLiveCodes 会自动跳过。
      if (hasLiveCodes(game)) {
        try {
          let live = await getLiveCodes(game)
          if (live?.codes?.length) {
            logger.info(`[自动兑换码] ${GAME_NAME[game]} 官方前瞻码 ${live.codes.length} 个`)
            for (let code of live.codes.map(normalizeCode).filter(Boolean)) rawMap[codeKey(code)] = code
            codes = Object.keys(rawMap)
          }
        } catch (error) {
          logger.warn(`[自动兑换码] ${GAME_NAME[game]} 官方前瞻码获取失败`)
        }
      }

      let knownCodes
      try {
        knownCodes = await this.getBaseline(game)
      } catch (error) {
        logger.error(`[自动兑换码] ${GAME_NAME[game]} 读取兑换码基线失败`)
        detection[game] = { codes: [], rawMap, knownCodes: null, newCodes: [], unavailable: true }
        return
      }

      // 首次初始化必须等主码源成功，避免只拿到部分官方直播码就建立不完整基线。
      if (knownCodes === null) {
        if (cnSuccess) {
          let saved = await this.saveBaseline(game, Object.keys(rawMap))
          if (saved) {
            await this.saveDiscoveredCodes(game, new Set())
            logger.info(`[自动兑换码] ${GAME_NAME[game]} 首次运行，已记录 ${codes.length} 个现有兑换码，不兑换历史码`)
          } else {
            logger.warn(`[自动兑换码] ${GAME_NAME[game]} 首次运行基线写入失败，下次检测重试`)
          }
        } else {
          logger.warn(`[自动兑换码] ${GAME_NAME[game]} 首次运行时主码源不可用，暂不初始化基线`)
        }
        detection[game] = { codes, rawMap, knownCodes: null, newCodes: [], unavailable: false }
        return
      }

      let discovered
      try {
        discovered = await this.getDiscoveredCodes(game)
      } catch (error) {
        logger.error(`[自动兑换码] ${GAME_NAME[game]} 读取待处理兑换码失败`)
        detection[game] = { codes, rawMap, knownCodes, newCodes: [], unavailable: true }
        return
      }

      // 主码源短暂失败时，直播新码仍可入队，但不能覆盖最近一次完整的可用码列表。
      let currentReady = false
      if (cnSuccess) {
        try {
          await this.saveCurrentCodes(game, rawMap)
          currentReady = true
        } catch (error) {
          logger.warn(`[自动兑换码] ${GAME_NAME[game]} 保存当前码源失败`)
        }
      }

      let freshKeys = codes.filter(k => !knownCodes.has(k) && !discovered.has(k))
      let pendingKeys = codes.filter(k => !knownCodes.has(k) && discovered.has(k))
      if (freshKeys.length) {
        for (let k of freshKeys) discovered.add(k)
        if (!await this.saveDiscoveredCodes(game, discovered)) {
          logger.warn(`[自动兑换码] ${GAME_NAME[game]} 新码发现状态保存失败，本轮仍继续处理`)
        }
        logger.info(`[自动兑换码] ${GAME_NAME[game]} 检测到 ${freshKeys.length} 个新兑换码`)
      }
      detection[game] = {
        codes,
        rawMap,
        deadlines,
        knownCodes,
        // 新码统一用原始兑换码（保存原始码，不依赖码源后续是否继续返回）
        newCodes: [...freshKeys, ...pendingKeys].map(k => rawMap[k] || k).filter(Boolean),
        unavailable: false,
        currentReady,
        fetchError
      }
    }))
    return detection
  }

  /**
   * 工作流程：按需读取 CK -> 账号迁移/解绑清理 -> 生成任务 -> 执行到期任务 -> 汇总通知。
   * 仅在检测时段或有到期任务时进入。即使没有新码，也需要识别新绑定账号。
   */
  async runWorkflow (dueTasks, detection) {
    const games = AUTO_GAMES
    let cks
    try {
      cks = await readExchangeAccounts(games)
      // 账号快照只在功能实际运行时建立，并复用本轮已读取的 CK
      if (!this.accountSnapshotReady) this.accountSnapshotReady = this.loadAccountSnapshot(cks)
    } catch (error) {
      logger.error('[自动兑换码] 绑定角色列表读取失败，本轮暂缓并保留任务。请检查数据库或角色列表格式。')
      return
    }

    let summary = []
    let biliSkips = {}
    const added = new Set()

    for (let game of games) {
      if (scanAborted) break
      let detect = detection[game]
      let gameCks = cks[game] || {}
      let allUidList = Object.keys(gameCks)
      let uidList = allUidList.filter(uid => ['cn', 'bili'].includes(regionType(game, uid)))
      if (uidList.length !== allUidList.length) {
        logger.info(`[自动兑换码] ${GAME_NAME[game]} 已跳过 ${allUidList.length - uidList.length} 个国际服账号`)
      }
      let biliCount = uidList.filter(uid => regionType(game, uid) === 'bili').length
      if (biliCount) {
        biliSkips[game] = biliCount
        uidList = uidList.filter(uid => regionType(game, uid) === 'cn')
        logger.info(`[自动兑换码] ${GAME_NAME[game]} 已跳过 ${biliCount} 个B服账号（网页接口不支持，请游戏内兑换）`)
      }

      // 首次基线初始化的游戏只记录历史码，不在本轮兑换
      if (detect?.unavailable || detect?.knownCodes === null) continue

      let accountsInitialized = await this.ensureAccountsInitialized(game, uidList)
      if (!accountsInitialized) {
        logger.warn(`[自动兑换码] ${GAME_NAME[game]} 账号就绪状态初始化失败，本轮跳过`)
        continue
      }

      // 到期时使用最新绑定信息；自动刷新和配置变化不清零计数，只有主人命令能重开失败任务。
      await this.cancelTasksForRemovedUids(game, uidList)

      // 新码 -> 为每个现有账号生成持久化的待执行任务（含原始兑换码）
      if (detect && detect.newCodes && detect.newCodes.length) {
        for (let code of detect.newCodes) {
          for (let uid of uidList) {
            if (await this.ensureTask(game, uid, gameCks[uid], code, detect.deadlines?.[codeKey(code)])) added.add(game)
          }
        }
        // 全部账号入队后才推进基线。中途失败时，下次由 ensureTask 去重补齐。
        if (await this.saveBaseline(game, [...detect.knownCodes, ...detect.newCodes])) {
          await this.saveDiscoveredCodes(game, new Set())
        }
        logger.info(`[自动兑换码] ${GAME_NAME[game]} 已处理 ${detect.newCodes.length} 个新码、${uidList.length} 个账号`)
      }

      // 补兑只能依据本次成功的检测。不能把错误、缓存缺失或纯重试轮次当成空列表。
      if (!detect?.currentReady) continue
      const current = await this.getCurrentCodes(game)
      if (current === null) continue
      for (let uid of uidList) {
        if (await this.isAccountReady(game, uid)) continue
        let created = 0
        for (let code of current) {
          if (await this.ensureTask(game, uid, gameCks[uid], code, detect.deadlines?.[codeKey(code)])) created++
        }
        if (created) added.add(game)
        if (await this.markAccountReady(game, uid)) {
          logger.info(`[自动兑换码] ${GAME_NAME[game]} UID:${maskUid(uid)} 首次纳入自动兑换，补兑 ${created} 个当前可用码`)
        }
      }
    }

    if (scanAborted) return

    // 取所有到期任务（含本轮刚创建的 pending 任务），按账号分组并发执行，账号内串行并限速
    let tasks = await this.getDueTasks()
    if (!tasks.length) {
      logger.info('[自动兑换码] 本轮无到期兑换任务')
      return
    }

    const baseInterval = Math.max(MIN_REDEEM_INTERVAL, Math.round(Number(this.config.autoExchangeInterval) || 6000))
    const guard = new ExchangeGuard(this, baseInterval)
    let concurrency = Math.max(1, Math.min(8, Number(this.config.autoExchangeConcurrency) || DEFAULT_ACCOUNT_CONCURRENCY))
    const groups = new Map()
    for (const task of tasks) {
      const info = cks[task.game]?.[task.uid]
      if (!info || regionType(task.game, task.uid) !== 'cn') continue
      const key = accountKey(info)
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push({ task, info })
    }
    const holds = new Map()
    for (const record of await this.getFailedRecords()) {
      if (record.account && ACCOUNT_HOLDS.has(record.status)) holds.set(record.account, record.status)
    }
    const iterator = groups.entries()
    const worker = async () => {
      for (const [account, list] of iterator) {
        if (scanAborted) return
        const cooldownKey = `genshin:autoExchange:accountCooldown:${account}`
        const lockKey = `${TASK_LOCK_PREFIX}account:${account}`
        const token = await this.acquireLock(lockKey)
        if (!token) continue
        try {
          if (Number(await redis.get(cooldownKey)) > Date.now()) continue
          let hold = holds.get(account)
          const paceKey = `genshin:autoExchange:nextSubmit:${account}`
          for (const { task, info } of list) {
            if (scanAborted) break
            if (Number(await redis.get(this.cooldownKey(task.game, task.uid))) > Date.now()) continue
            const execute = async ticket => {
              if (scanAborted || !await this.renewLock(lockKey, token)) return
              return this.processTask(task, info, hold, guard, ticket)
            }
            // 纯补写和中断核对不发请求，不应被暂停或冷却挡住。
            const localOnly = task.failurePending || task.ledgerPending || task.submitting || task.lastMessage === '上次兑换未确认结果'
            const item = localOnly ? await execute(null)
              : await guard.run(task.game, account, paceKey, ms => common.sleep(ms), execute)
            if (!item) continue
            summary.push(item)
            if (ACCOUNT_HOLDS.has(item.status)) hold = item.status
            if (item.limit && item.status === 'rate_limited') continue // 仅暂停对应游戏，不阻塞其余游戏
            if (['rate_limited', 'renewed', 'unknown', 'check_failed'].includes(item.status)) break
          }
        } finally {
          await this.releaseLock(lockKey, token)
        }
      }
    }
    const results = await Promise.allSettled(Array.from({ length: Math.min(concurrency, groups.size) }, worker))
    const error = results.find(r => r.status === 'rejected')

    if (scanAborted) logger.info('[自动兑换码] 任务已关闭，未完成的码保留到下次任务')
    if (summary.length) traceRound(summary)
    if (guard.policy.autoExchangeLimitNotify && (added.size || summary.some(item => item.limit))) {
      try { await this.sendLimits(summary, added, guard.policy) } catch { noticeLog.warn() }
    }
    if (summary.some(item => item?.notify)) {
      await this.sendSummary(summary, biliSkips)
      logger.info('[自动兑换码] 本轮结束，已处理汇总')
    } else {
      logger.info('[自动兑换码] 本轮结束，无需要推送的结果')
    }
    if (error) throw error.reason
  }

  // ============================================================
  // 任务持久化（Redis Hash + 有序集合，支持重启恢复、并发锁）
  // ============================================================

  cooldownKey (game, uid) {
    return `genshin:autoExchange:cooldown:${game}:${uid}`
  }

  taskField (game, uid, code) {
    return crypto.createHash('sha256').update(`${game}:${uid}:${codeKey(code)}`).digest('hex')
  }

  async getTask (game, uid, code) {
    try {
      let raw = await redis.hGet(TASK_HASH_KEY, this.taskField(game, uid, code))
      return raw ? JSON.parse(raw) : null
    } catch (error) {
      logger.warn('[自动兑换码] 读取兑换任务失败')
      throw error
    }
  }

  /** 读取所有到期任务；Redis 不可用由调用方安全处理 */
  async getDueTasks (through = Date.now()) {
    let fields = await redis.zRangeByScore(TASK_DUE_KEY, '-inf', through)
    if (!fields.length) return []
    let raws = await redis.hmGet(TASK_HASH_KEY, fields)
    let tasks = []
    for (let raw of raws) {
      if (!raw) continue
      try {
        let task = JSON.parse(raw)
        // 兼容旧版曾留在队列中的终态任务。
        if (task.status === TASK_DONE || task.status === TASK_FAILED) continue
        tasks.push(task)
      } catch (error) {
        logger.warn('[自动兑换码] 解析兑换任务失败，跳过损坏的记录')
      }
    }
    return tasks
  }

  /** 任务与异常快照原子写入。移除旧队列的共享 TTL，按任务完成/取消逐项清理。 */
  async saveTask (task, dueAt = 0) {
    let field = this.taskField(task.game, task.uid, task.code)
    task.updatedAt = Date.now()
    await redis.multi()
      .hSet(TASK_HASH_KEY, field, JSON.stringify(task))
      .zAdd(TASK_DUE_KEY, { score: Number(dueAt), value: field })
      .persist(TASK_HASH_KEY)
      .persist(TASK_DUE_KEY)
      .exec()
  }

  async removeTask (task) {
    let field = this.taskField(task.game, task.uid, task.code)
    await redis.multi().hDel(TASK_HASH_KEY, field).zRem(TASK_DUE_KEY, field).exec()
  }

  /** 确保任务存在（新码/新账号补兑），已存在则复用，不消耗已有尝试次数 */
  async ensureTask (game, uid, ckInfo, code, expiresAt) {
    let existing = await this.getTask(game, uid, code)
    if (existing) return false
    const done = await this.isDone(game, uid, code)
    if (done === null) throw new Error('读取兑换账本失败，保留待处理状态')
    if (done || await this.hasFailedRecord(game, uid, code)) return false
    let task = {
      game,
      uid: String(uid),
      qq: ckInfo?.qq,
      qqs: ckInfo?.qqs,
      reportId: taskId(),
      code: normalizeCode(code), // 保存原始兑换码
      expiresAt,
      status: TASK_PENDING,
      attempts: 0,
      nextAt: 0,
      account: accountKey(ckInfo),
      lastMessage: '',
      createdAt: Date.now()
    }
    await this.saveTask(task, 0)
    return true
  }

  async acquireLock (key) {
    const token = crypto.randomUUID()
    return await redis.set(key, token, { NX: true, EX: TASK_LOCK_TTL }) ? token : null
  }

  async renewLock (key, token) {
    return redis.eval("if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('EXPIRE', KEYS[1], ARGV[2]) end return 0", {
      keys: [key], arguments: [token, String(TASK_LOCK_TTL)]
    })
  }

  async releaseLock (key, token) {
    try {
      await redis.eval("if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0", {
        keys: [key], arguments: [token]
      })
    } catch { /* 锁到期自动释放 */ }
  }

  // 只读预检和兑换提交分开计数，预检不会消耗实际提交次数，也不能无限重试。
  async prepare (task, info, verified) {
    const cookie = exchangeCookie(info)
    if (!cookie || info.conflict || (task.account && task.account !== accountKey(info)) ||
      (task.qq && String(task.qq) !== String(info.qq)) || regionType(task.game, task.uid) !== 'cn') {
      return { status: 'account_mismatch' }
    }
    if (!/^[\p{L}\p{N}_-]{1,64}$/u.test(task.code)) return { status: 'invalid' }
    try {
      if (!await bindingCurrent(task, info)) return { status: 'account_mismatch' }
      const device = await readBoundDevice(info)
      if (!device || (task.game === 'pet' && device.incomplete)) return { status: 'device_unavailable' }
      let check = '关闭'
      if (this.config.autoExchangeVerifyRole !== false || task.refreshTried) {
        // 仅本轮内、同一角色及同一份绑定资料复用。每个码仍实时复核本地登录和设备。
        const key = crypto.createHash('sha256').update(JSON.stringify([task.game, task.uid, info.ltuid, info.qq, cookie, device])).digest('hex')
        if (verified.has(key) && !task.refreshTried) check = '复用'
        else {
          const role = await verifyExchangeRole(task, cookie)
          if (role.status !== 'ready') return role
          if (JSON.stringify(await readBoundDevice(info)) !== JSON.stringify(device)) return { status: 'device_unavailable' }
          verified.add(key)
          check = '通过'
        }
      }
      if (!await bindingCurrent(task, info)) return { status: 'account_mismatch' }
      return { status: 'ready', cookie, device, check }
    } catch {
      return { status: 'check_failed' }
    }
  }

  // 只调用原有登录续期服务，不让其发兑换请求。刷新标志先落盘，重启也不会反复刷新。
  async renewLogin (task, info) {
    if (task.refreshTried || this.config.autoExchangeRefreshCk === false) return 'ck_expired'
    task.refreshTried = true
    await this.deferTask(task, 'ck_expired')
    try {
      if (!await bindingCurrent(task, info)) return 'account_mismatch'
      const fresh = await MysApi.refreshCk(exchangeCookie(info), task.uid, task.game)
      if (!fresh?.ok || !fresh.ck) return 'ck_expired'
      const updated = { ...info, ck: fresh.ck }
      if ((fresh.ltuid && String(fresh.ltuid) !== String(info.ltuid)) || !exchangeCookie(updated)) return 'account_mismatch'
      if (exchangeCookie(updated) === exchangeCookie(info)) return 'ck_expired'
      // 下一轮重新读取持久化的 CK 并核实目标角色，不在本轮直接重发。
      return 'renewed'
    } catch {
      return 'ck_expired'
    }
  }

  async processTask (item, info, hold, guard, ticket) {
    const { game, uid, code } = item
    const key = TASK_LOCK_PREFIX + this.taskField(game, uid, code)
    const token = await this.acquireLock(key)
    if (!token) return null
    try {
      const task = await this.getTask(game, uid, code)
      if (!task || [TASK_DONE, TASK_FAILED].includes(task.status) || Number(task.nextAt) > Date.now()) return null
      if (task.game !== game || String(task.uid) !== String(uid) || task.code !== code) return null
      if (task.ledgerPending) {
        await this.finishTask(task)
        return null
      }
      const done = await this.isDone(game, uid, code)
      if (done === null) return null
      if (done) {
        if (task.incident) {
          closeIncident(task, 'used')
          await archiveIncident(task.incident)
        }
        await this.removeTask(task)
        return null
      }
      const max = this.getMaxAttempts()
      task.attempts = Number(task.attempts ?? 0)
      task.checks = Number(task.checks ?? 0)
      if (!Number.isSafeInteger(task.attempts) || task.attempts < 0) task.attempts = max
      if (!Number.isSafeInteger(task.checks) || task.checks < 0) task.checks = max
      if (task.failurePending) {
        const saved = await this.failTask(task, task.failurePending)
        if (task.incident) traceIncident(task.incident, saved ? '已补写' : '待补写')
        return null
      }
      // 上次进程可能在服务端已受理、但结果尚未落盘时中断。旧修复版也有相同的占位提示。
      const uncertain = task.submitting || task.lastMessage === '上次兑换未确认结果'
      if (!uncertain && !task.incident && task.lastStatus && task.status === TASK_RETRY_WAIT) {
        task.incident = fromRecord({ ...task, status: task.lastStatus }, max, this.taskField(game, uid, code))
      }
      if (!uncertain && (task.attempts >= max || task.checks >= max)) {
        if (task.incident) task.incident.state = 'stopped'
        await this.failTask(task, task.lastStatus || 'failed')
        return null
      }
      // 数据库行顺序不固定。只在原 QQ 仍绑定同一通行证时沿用它，随后仍执行实时核验。
      if (task.qq && info.qqs?.includes(String(task.qq))) info = { ...info, qq: task.qq }
      if (!ticket && !uncertain) return null
      let outcome = uncertain ? { status: 'unknown' } : hold ? { status: hold } : await this.prepare(task, info, guard.verified)
      if (scanAborted) return null
      task.account ||= accountKey(info)
      delete task.deviceId
      delete task.deviceReplaced
      let submitted = false
      let limit
      if (outcome.status === 'ready') {
        const before = structuredClone(task)
        // 单次写入前持久化占位。失败时不提交；意外中断时仅提示核对，不盲目重投。
        task.attempts++
        task.checks = 0
        task.submitting = true
        await this.deferTask(task, 'unknown')
        try {
          submitted = !scanAborted && Boolean(await guard.start(ticket))
        } finally {
          if (!submitted) await this.saveTask(before, before.nextAt || 0)
        }
        if (!submitted) return null
        const { check } = outcome
        outcome = await submitExchange(task, outcome.cookie, outcome.device)
        limit = await guard.finish(ticket, outcome, check)
      }
      delete task.submitting
      if (outcome.status === 'ck_expired' && !hold && task.attempts < max) {
        outcome.status = await this.renewLogin(task, info)
      }
      const { status, cooldown = 0 } = outcome
      if (!submitted && RETRYABLE.has(status) && status !== 'renewed') task.checks++
      const terminal = COMPLETED.has(status)
      const exhausted = task.attempts >= max || task.checks >= max
      const retry = !terminal && !exhausted && RETRYABLE.has(status)
      const phase = submitted ? 'submit' : uncertain ? 'interrupted' : hold ? 'hold' : outcome.phase || 'local'
      if (status !== 'success' && status !== 'used') {
        const state = terminal ? 'skipped' : retry ? 'retry' : status === 'unknown' ? 'verify' : 'stopped'
        const conflict = info.conflict || task.account !== accountKey(info) || (task.qq && String(task.qq) !== String(info.qq))
        recordFailure(task, { qqs: info.qqs, conflict }, outcome, phase, max, state)
      }
      let stored = true
      try {
        if (cooldown && !limit) {
          const until = String(Date.now() + cooldown)
          // 单个冷却键写失败也不能丢掉本次 429 的原始阶段和计数；本轮仍会停止此账号。
          const writes = await Promise.allSettled([
            `genshin:autoExchange:accountCooldown:${accountKey(info)}`, this.cooldownKey(game, uid)
          ].map(async k => redis.set(k, until, { PX: cooldown })))
          if (writes.some(r => r.status === 'rejected')) logger.error(`[自动兑换码][${task.incident.id}] 限流冷却存储异常，请检查 Redis`)
        }
        if (terminal) {
          closeIncident(task, status)
          stored = await this.finishTask(task)
        } else if (retry) await this.deferTask(task, status, cooldown)
        else stored = await this.failTask(task, status)
      } catch (error) {
        if (task.incident) traceIncident(task.incident, '写入失败')
        throw error
      }
      if (task.incident) {
        if (!stored) task.incident.pendingWrite = true
        traceIncident(task.incident, stored ? '保存成功' : '待补写')
      } else if (this.config.autoExchangeDebug === true) {
        logger.info(`[自动兑换码] ${GAME_NAME[game]} UID:${maskUid(uid)} ${submitted ? '提交' : '预检'} HTTP:${outcome.http ?? '-'} retcode:${outcome.retcode ?? '-'} ${status} 提交:${task.attempts}/${max}`)
      }
      return { game, uid, status, notify: !retry, incident: task.incident, limit }
    } finally {
      await this.releaseLock(key, token)
    }
  }

  /** 已收到终态时仅补记账本，不再向兑换接口提交，也不重复通知。 */
  async finishTask (task) {
    if (task.incident && !task.ledgerPending) {
      // 先保存已结束的结果，再写历史。即使归档中途重启也只能补写。
      task.ledgerPending = true
      await this.saveTask(task)
    }
    try {
      await archiveIncident(task.incident)
      if (!await this.markDone(task.game, task.uid, task.code)) throw new Error('ledger')
    } catch {
      logger.error('[自动兑换码] 归档或账本写入失败，仅补写，不重新提交')
      task.ledgerPending = true
      await this.deferTask(task, 'failed')
      return false
    }
    await this.removeTask(task)
    await this.removeFailedRecord(task.game, task.uid, task.code)
    return true
  }

  async deferTask (task, status, cooldown = 0) {
    task.lastStatus = status
    task.lastMessage = STATUS_TEXT[status]
    task.status = TASK_RETRY_WAIT
    const delay = this.getRetryDelay(Math.max(1, task.attempts, task.checks || 0))
    task.nextAt = Date.now() + Math.max(delay, cooldown)
    if (task.incident?.state === 'retry') task.incident.nextAt = task.nextAt
    await this.saveTask(task, task.nextAt)
  }

  async failTask (task, status) {
    if (!task.failurePending) {
      task.failurePending = status
      await this.deferTask(task, status)
    }
    const recorded = await this.addFailedRecord({
      game: task.game, uid: task.uid, qq: task.qq, account: task.account, code: task.code,
      status, message: STATUS_TEXT[status] || STATUS_TEXT.failed, attempts: task.attempts, incident: task.incident
    })
    if (recorded) await this.removeTask(task)
    else await this.deferTask(task, status)
    return recorded
  }

  // ============================================================
  // 码源当前码 / 基线 / 账本
  // ============================================================

  currentCodesKey (game) {
    return `${CURRENT_CODES_KEY}:${game}`
  }

  /** 保存当前码源仍提供的兑换码：value 为 { codeKey: 原始兑换码 } */
  async saveCurrentCodes (game, rawMap) {
    await redis.set(this.currentCodesKey(game), JSON.stringify(rawMap || {}), { EX: TASK_TTL })
  }

  /** 当前码源仍提供的原始兑换码列表 */
  async getCurrentCodes (game) {
    try {
      let raw = await redis.get(this.currentCodesKey(game))
      const obj = raw && JSON.parse(raw)
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
      return Object.values(obj).map(normalizeCode).filter(Boolean)
    } catch (error) {
      logger.warn(`[自动兑换码] ${GAME_NAME[game]} 读取当前码源失败`)
      return null
    }
  }

  discoveredKey (game) {
    return `genshin:autoExchange:discovered:${game}`
  }

  async getDiscoveredCodes (game) {
    let raw = await redis.get(this.discoveredKey(game))
    if (!raw) return new Set()
    let codes = JSON.parse(raw)
    if (!Array.isArray(codes)) throw new Error('待处理兑换码数据格式错误')
    return new Set(codes.map(codeKey).filter(Boolean))
  }

  async saveDiscoveredCodes (game, codes) {
    try {
      let normalized = [...new Set([...codes].map(codeKey).filter(Boolean))]
      await redis.set(this.discoveredKey(game), JSON.stringify(normalized))
      return true
    } catch (error) {
      logger.error(`[自动兑换码] ${GAME_NAME[game]} 保存待处理兑换码失败`)
      return false
    }
  }

  baselineKey (game) {
    return `genshin:autoExchange:baseline:${game}`
  }

  async getBaseline (game) {
    let raw = await redis.get(this.baselineKey(game))
    if (raw === null) return null
    let codes = JSON.parse(raw)
    if (!Array.isArray(codes)) throw new Error('基线数据格式错误')
    return new Set(codes.map(codeKey).filter(Boolean))
  }

  async saveBaseline (game, codes) {
    try {
      let keys = [...new Set([...codes].map(codeKey).filter(Boolean))]
      await redis.set(this.baselineKey(game), JSON.stringify(keys))
      return true
    } catch (error) {
      logger.error(`[自动兑换码] ${GAME_NAME[game]} 保存兑换码基线失败`)
      return false
    }
  }

  ledgerKey (game, uid, code) {
    let hash = crypto.createHash('sha256').update(`${game}:${uid}:${codeKey(code)}`).digest('hex')
    return `genshin:autoExchange:done:${hash}`
  }

  async isDone (game, uid, code) {
    try {
      return !!(await redis.get(this.ledgerKey(game, uid, code)))
    } catch (error) {
      logger.warn('[自动兑换码] 读取兑换账本失败')
      return null
    }
  }

  async markDone (game, uid, code) {
    try {
      await redis.set(this.ledgerKey(game, uid, code), '1', { EX: LEDGER_TTL })
      return true
    } catch (error) {
      logger.error('[自动兑换码] 记录账本失败')
      return false
    }
  }

  // ============================================================
  // 失败列表（串行化读改写）
  // ============================================================

  async getFailedRecords () {
    const list = JSON.parse(await redis.get(FAILED_LIST_KEY) || '[]')
    if (!Array.isArray(list)) throw new Error('失败列表格式异常')
    return list
  }

  async updateFailedRecords (mutator) {
    let operation = failedListWrite.then(async () => {
      for (let i = 0; i < 5; i++) {
        const before = await redis.get(FAILED_LIST_KEY) || '[]'
        const list = JSON.parse(before)
        if (!Array.isArray(list)) throw new Error('失败列表格式异常')
        const next = mutator(list)
        const after = JSON.stringify(next)
        if (after === before || await redis.eval(replaceFailedList, {
          keys: [FAILED_LIST_KEY], arguments: [before, after]
        })) return next
      }
      throw new Error('失败列表正被其他进程更新')
    })
    failedListWrite = operation.catch(() => {})
    return operation
  }

  async addFailedRecord (record) {
    try {
      await this.updateFailedRecords(list => {
        let key = `${record.game}:${record.uid}:${codeKey(record.code)}`
        let index = list.findIndex(item => `${item.game}:${item.uid}:${codeKey(item.code)}` === key)
        let entry = { ...record, failedAt: Date.now() }
        if (index >= 0) list[index] = entry
        else list.push(entry)
        return list
      })
      return true
    } catch (error) {
      logger.error('[自动兑换码] 保存失败记录失败，任务中保留快照待补写')
      return false
    }
  }

  async hasFailedRecord (game, uid, code) {
    try {
      let list = await this.getFailedRecords()
      return list.some(item => item.game === game && String(item.uid) === String(uid) && codeKey(item.code) === codeKey(code))
    } catch (error) {
      logger.warn('[自动兑换码] 检查失败记录失败')
      throw error
    }
  }

  async removeFailedRecord (game, uid, code) {
    try {
      await this.updateFailedRecords(list => list.filter(item =>
        !(item.game === game && String(item.uid) === String(uid) && codeKey(item.code) === codeKey(code))
      ))
    } catch (error) {
      logger.warn('[自动兑换码] 清理失败记录失败')
    }
  }

  /** 主人手动重试：用失败记录中的原始兑换码重建任务 */
  async reopenFailedRecords (records) {
    for (let item of records) {
      if (!item?.game || !item?.uid || !item?.code) continue
      let task = await this.getTask(item.game, item.uid, item.code)
      if (task && task.status !== TASK_FAILED) continue
      let rebuilt = task || {
        game: item.game,
        uid: String(item.uid),
        qq: item.qq,
        code: normalizeCode(item.code),
        account: item.account,
        createdAt: Date.now()
      }
      rebuilt.status = TASK_PENDING
      rebuilt.incident = fromRecord(item, this.getMaxAttempts(), this.taskField(item.game, item.uid, item.code))
      reopenIncident(rebuilt)
      rebuilt.attempts = 0
      rebuilt.checks = 0
      rebuilt.refreshTried = false
      delete rebuilt.failurePending
      delete rebuilt.submitting
      rebuilt.nextAt = 0
      rebuilt.lastMessage = ''
      await this.saveTask(rebuilt, 0)
    }
  }

  /** 只清除本次重建的记录，保留未核对的结果和新产生的失败。 */
  async reopenAndClearFailed (records) {
    if (!records.length) return
    await this.reopenFailedRecords(records)
    const id = item => `${this.taskField(item.game, item.uid, item.code)}:${item.failedAt}`
    const reopened = new Set(records.map(id))
    await this.updateFailedRecords(list => list.filter(item => !reopened.has(id(item))))
  }

  // ============================================================
  // CK 删除：取消未完成任务
  // ============================================================

  /** CK 删除：取消该账号所有未完成任务（从 Hash 和队列移除） */
  async cancelTasksForRemovedUids (game, uidList) {
    let alive = new Set(uidList.map(String))
    try {
      let fields = await redis.zRangeByScore(TASK_DUE_KEY, '-inf', '+inf')
      if (!fields.length) return
      let raws = await redis.hmGet(TASK_HASH_KEY, fields)
      for (let i = 0; i < fields.length; i++) {
        if (!raws[i]) continue
        let task
        try { task = JSON.parse(raws[i]) } catch (error) { continue }
        if (task.game !== game || alive.has(String(task.uid))) continue
        if (task.ledgerPending) {
          await this.finishTask(task)
          continue
        }
        if (task.failurePending) {
          await this.failTask(task, task.failurePending)
          continue
        }
        if (task.incident) {
          closeIncident(task, 'cancelled')
          await archiveIncident(task.incident)
        }
        await redis.hDel(TASK_HASH_KEY, fields[i])
        await redis.zRem(TASK_DUE_KEY, fields[i])
        await redis.del(`genshin:autoExchange:ck:${game}:${task.uid}`)
      }
    } catch (error) {
      logger.warn(`[自动兑换码] ${GAME_NAME[game]} 清理已删除CK任务失败`)
    }
  }

  // ============================================================
  // 新账号迁移（保留原有快照机制）
  // ============================================================

  /**
   * 读取首次实际运行时的账号快照；返回 null 表示快照不可用，迁移时回退为按当前账号全量标记。
   */
  async loadAccountSnapshot (currentCks = null) {
    try {
      let saved = await redis.get(SNAPSHOT_KEY)
      if (saved) {
        let snapshot = JSON.parse(saved)
        if (snapshot && typeof snapshot === 'object') {
          this.accountSnapshot = snapshot
          return snapshot
        }
      }
    } catch (error) {
      logger.warn('[自动兑换码] 读取启动快照失败，将重新抓取')
    }

    // 即使首次检测时没有任何绑定，也要保留空快照，后续首位用户才能补兑。
    const cks = currentCks || await readExchangeAccounts(AUTO_GAMES)
    let snapshot = Object.fromEntries(AUTO_GAMES.map(game => [game, Object.keys(cks[game])]))
    try {
      const saved = await redis.set(SNAPSHOT_KEY, JSON.stringify(snapshot), { NX: true })
      if (!saved) {
        const stored = JSON.parse(await redis.get(SNAPSHOT_KEY))
        if (stored && typeof stored === 'object') snapshot = stored
      }
    } catch (error) {
      logger.warn('[自动兑换码] 保存启动快照失败，本轮使用内存快照')
    }
    this.accountSnapshot = snapshot
    return snapshot
  }

  accountKey (game, uid) {
    return `genshin:autoExchange:account:${game}:${uid}`
  }

  async isAccountReady (game, uid) {
    try {
      return !!(await redis.get(this.accountKey(game, uid)))
    } catch (error) {
      logger.warn(`[自动兑换码] UID:${maskUid(uid)} 读取账号就绪标记失败，按已就绪处理`)
      return true
    }
  }

  async markAccountReady (game, uid) {
    try {
      await redis.set(this.accountKey(game, uid), '1')
      return true
    } catch (error) {
      logger.warn(`[自动兑换码] UID:${maskUid(uid)} 写入账号就绪标记失败`)
      return false
    }
  }

  async markAccountsReady (game, uids) {
    if (!uids.length) return true
    let results = await Promise.all(uids.map(uid => this.markAccountReady(game, uid)))
    return results.every(Boolean)
  }

  /** 每个游戏只执行一次账号状态迁移，避免升级后老账号被大量补兑历史兑换码 */
  async ensureAccountsInitialized (game, uids) {
    let key = `genshin:autoExchange:accounts:${game}`
    try {
      if (await redis.get(key)) return true
    } catch (error) {
      logger.warn(`[自动兑换码] ${GAME_NAME[game]} 读取账号迁移标记失败`)
      return false
    }

    let snapshot = this.accountSnapshot
    if (this.accountSnapshotReady) {
      try {
        snapshot = await this.accountSnapshotReady
      } catch (error) {
        snapshot = null
      }
    }

    let toMark = uids
    if (snapshot) {
      let existing = new Set(snapshot[game] || [])
      toMark = uids.filter(uid => existing.has(uid))
      let lateCount = uids.length - toMark.length
      if (lateCount > 0) {
        logger.info(`[自动兑换码] ${GAME_NAME[game]} 检测到 ${lateCount} 个升级后新绑定账号，将补兑当前可用码`)
      }
    }

    let marked = await this.markAccountsReady(game, toMark)
    if (!marked) return false
    try {
      await redis.set(key, '1')
      return true
    } catch (error) {
      logger.warn(`[自动兑换码] ${GAME_NAME[game]} 写入账号迁移标记失败`)
      return false
    }
  }

  // ============================================================
  // 每项任务只在终态或耗尽次数后汇总，避免把重试过程重复推送给群友。
  // ============================================================

  async sendLimits (summary, added, policy) {
    const target = maintenanceTarget(botCfg)
    if (!target) return logger.warn('[自动兑换码] 未配置维护主人，未发送限流私聊')
    const events = summary.filter(item => item.limit)
    const tasks = await this.getDueTasks('+inf')
    for (const game of new Set([...added, ...events.map(item => item.game)])) {
      const rows = events.filter(item => item.game === game)
      const state = await readService(game)
      const manual = Object.values(state.scopes).some(scope => scope.manual)
      if (!rows.length && !manual) continue
      const pending = tasks.filter(t => t.game === game && !t.ledgerPending && !t.failurePending && !t.submitting)
      const lines = rows.map(({ limit }) => limitText(game, limit, policy.autoExchangeDiagnostics))
      if (!lines.length) lines.push(`${GAME_NAME[game]}自动兑换仍有熔断，新任务已保留。`)
      lines.push(`队列待处理 ${pending.length} 项。`)
      if (manual) {
        // 只给首位维护主人，按码去重，不附带任何玩家身份或凭据。
        const candidates = pending.filter(t => state.scopes['*']?.manual || state.scopes[t.account]?.manual)
        for (const item of rows) if (item.limit.manual && item.incident) candidates.push(item.incident)
        const codes = new Map()
        for (const { code, expiresAt } of candidates) {
          if (!/^[\p{L}\p{N}_-]{1,64}$/u.test(code) || codes.has(codeKey(code))) continue
          codes.set(codeKey(code), `${code} · 有效期：${localTime(expiresAt)}`)
        }
        if (codes.size) lines.push('请在游戏内或官方兑换页面核对领取，以下时间以官方为准（北京时间）：', ...codes.values())
      }
      let message = ''
      for (const line of lines) {
        if (message.length + line.length > 1500) {
          await sendSignTaskNotice(message, { groups: [], ...target, log: noticeLog, label: '自动兑换限流提醒' })
          message = ''
        }
        message += `${line}\n`
      }
      await sendSignTaskNotice(message, { groups: [], ...target, log: noticeLog, label: '自动兑换限流提醒' })
    }
  }

  async sendSummary (summary, biliSkips = {}) {
    const items = summary.filter(item => item.notify)
    const failures = items.filter(item => !COMPLETED.has(item.status))
    if (!items.length || (failures.length === items.length && this.config.autoExchangeNotifyFailure === false)) return
    const totals = rows => {
      const success = rows.filter(row => row.status === 'success').length
      const used = rows.filter(row => row.status === 'used').length
      const failed = rows.filter(row => !COMPLETED.has(row.status)).length
      return `成功 ${success} 项，已兑换 ${used} 项，跳过 ${rows.length - success - used - failed} 项，失败 ${failed} 项`
    }
    const lines = ['【自动兑换码】兑换结果']
    for (const game of AUTO_GAMES) {
      const rows = items.filter(item => item.game === game)
      if (rows.length) lines.push(`【${GAME_NAME[game]}】${totals(rows)}${biliSkips[game] ? `（另跳过 B 服 ${biliSkips[game]} 个）` : ''}`)
    }
    if (lines.length > 2) lines.push(`合计 ${items.length} 项：${totals(items)}`)
    const targets = this.config.autoExchangePushGroup
    const groups = [...new Set([].concat(targets || []).map(id => String(id ?? '').trim()).filter(Boolean))]
    const msg = lines.join('\n')
    if (groups.length) {
      await sendSignTaskNotice(msg, { groups, label: '自动兑换码群推送', log: noticeLog, waitForGroup: () => common.sleep(1000) })
    }
    if (!groups.length || failures.length) {
      const target = maintenanceTarget(botCfg)
      if (!target) {
        logger.warn('[自动兑换码] 未找到维护主人，未发送私聊报告')
        return
      }
      const send = content => sendSignTaskNotice(content, { groups: [], ...target, log: noticeLog, label: '自动兑换码主人通知' })
      if (!failures.length) return send(msg)
      const rows = failures.map(item => item.incident)
      const pages = reportPages(rows, msg)
      for (const page of pages) {
        const image = await privateImage(page)
        if (!image) {
          await send(`${msg}\n【自动兑换异常 · 已停止重试】\n${safeDigest(rows)}`)
          break
        }
        await send(image)
      }
    }
  }
}
