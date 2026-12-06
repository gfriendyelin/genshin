import plugin from '../../../lib/plugins/plugin.js'
import crypto from 'node:crypto'
import botCfg from '../../../lib/config/config.js'
import common from '../../../lib/common/common.js'
import Cfg from '../model/Cfg.js'
import MysApi from '../model/mys/mysApi.js'
import MysInfo from '../model/mys/mysInfo.js'
import MysUtil from '../model/mys/MysUtil.js'
import { getCnCodes } from '../model/CnCodes.js'
import { getLiveCodes, hasLiveCodes } from '../model/LiveCodes.js'
import { sendSignTaskNotice } from '../model/SignTaskNotice.js'
import { classifyResult, resultMessage, STATUS_TEXT } from '../model/CdkStatus.js'

// ============================================================
// 常量与键值设计
// ============================================================

// 兑换码账本去重：同一账号+游戏+码 只兑换一次（30 天）
const LEDGER_TTL = 60 * 60 * 24 * 30
// 总尝试次数默认值：首次兑换 1 次 + 失败后重试 3 次；实际值可由配置覆盖
const DEFAULT_MAX_ATTEMPTS = 4
// 默认失败重试间隔（分钟）：首次失败后 5 分钟、第二次后 10 分钟、第三次后 15 分钟
const DEFAULT_RETRY_INTERVALS = [5, 10, 15]
// 尝试计数/任务保留时间
const TASK_TTL = 60 * 60 * 24 * 30 // 30 天，保证 Redis 重启后可恢复未完成任务
// 单账号并发数默认值；实际值可在配置中覆盖
const DEFAULT_ACCOUNT_CONCURRENCY = 3
// 单码兑换的最小间隔，包含随机抖动后也不低于该值，降低风控概率
const MIN_REDEEM_INTERVAL = 5200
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
// 当前码源仍提供的兑换码（含原始码），供新账号补兑使用；不依赖历史任务
const CURRENT_CODES_KEY = 'genshin:autoExchange:currentCodes'
// 打码配置哈希：变化时自动重置失败码重试次数
const API_HASH_KEY = 'genshin:autoExchange:apiHash'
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
let taskWrite = Promise.resolve()

const GAME_NAME = { gs: '原神', sr: '崩坏：星穹铁道', zzz: '绝区零', pet: '星布谷地' }
const AUTO_GAMES = ['gs', 'sr', 'zzz', 'pet']
// 明确终态：成功后无需重试；used/expired/not_eligible/no_role 是账号+码维度的终态
const TERMINAL_STATUSES = new Set(['success', 'used', 'expired', 'invalid', 'not_eligible', 'no_role'])
// 任务状态
const TASK_PENDING = 'pending'
const TASK_RETRY_WAIT = 'retry_wait'
const TASK_DEVICE_WAIT = 'device_wait'
const TASK_DONE = 'done'
const TASK_FAILED = 'failed'

function normalizeCode (code) {
  return String(code || '').trim()
}

function codeKey (code) {
  return normalizeCode(code).toLowerCase()
}

/**
 * 明确识别「设备 ID 无效」的业务错误。
 * 必须结合 MysApi 的实际返回结构：只有拿到正常的业务 JSON 响应，且 retcode/message
 * 明确指向设备无效时才返回 true。以下情况一律不判定为设备错误：
 *  - 接口无返回 false（HTTP 401/403、网络错误、超时等由 MysApi.getData 返回 false）
 *  - CK 登录失效（MysApi.isLoginError）
 *  - 验证码（1034/10035）
 *  - 风控响应（res.aigis）
 */
function isDeviceInvalidError (res) {
  if (!res || typeof res !== 'object') return false
  if (res.aigis) return false
  if (MysApi.isLoginError(res)) return false
  let retcode = Number(res.retcode)
  if ([1034, 10035].includes(retcode)) return false
  let message = resultMessage(res)
  if (!message) return false
  // 必须同时出现「设备/device_id」与「无效/失效/非法/异常/不存在」语义
  return /(设备|device[\s_-]*id|uuid).{0,16}(无效|失效|不合法|非法|异常|错误|不存在|invalid|illegal|expired|not\s*(valid|found|exist))|(无效|失效|不合法|非法|异常|错误|不存在|invalid|illegal).{0,16}(设备|device[\s_-]*id|uuid)/i.test(message)
}

/**
 * 替换 cookie 里的 _MHYUUID 值，返回新的 cookie 字符串。
 */
function replaceDeviceInCk (ck, newDeviceId) {
  if (!ck) return ck
  if (/;\s*_MHYUUID=/.test(ck)) {
    return ck.replace(/(;\s*_MHYUUID=)[^;]*(;?)/, `$1${newDeviceId}$2`)
  }
  return `${ck.trim()}${ck.trim().endsWith(';') ? '' : ';'} _MHYUUID=${newDeviceId}; `
}

export class autoExchange extends plugin {
  constructor () {
    super({
      name: 'genshin·自动兑换码',
      dsc: '前瞻直播兑换码自动兑换',
      event: 'message',
      priority: Cfg.getConfig('config').priority,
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
          reg: /^#?重试自动兑换失败$/,
          fnc: 'retryFailed'
        }
      ]
    })
    this.config = Cfg.getConfig('config')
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

  deviceAutoGenerate () {
    return (this.config || {}).autoExchangeDeviceAutoGenerate !== false
  }

  deviceAutoReplace () {
    return (this.config || {}).autoExchangeDeviceAutoReplace !== false
  }

  getDeviceReplaceLimit () {
    let n = Number((this.config || {}).autoExchangeDeviceReplaceLimit)
    return Number.isFinite(n) && n >= 0 ? Math.min(5, Math.floor(n)) : 1
  }

  /** 设备异常检查间隔（毫秒），配置单位为分钟，默认 10 分钟 */
  getDeviceCheckInterval () {
    let n = Number((this.config || {}).autoExchangeDeviceCheckInterval)
    return (Number.isFinite(n) && n > 0 ? n : 10) * 60 * 1000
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
    let config = Cfg.getConfig('config')
    config.autoExchangeEnable = enabled
    await Cfg.setConfig('config', config)
    this.config = Cfg.getConfig('config')
    scanAborted = !enabled
    if (enabled) {
      hasPendingQueue = true
      lastRetryPollAt = 0
    }
    return this.e.reply(`自动兑换码已${enabled ? '开启' : '关闭'}`)
  }

  /** 展示重试耗尽的失败列表（仅主人）；含原始兑换码，便于手动重试 */
  async showFailedList () {
    if (!this.e.isMaster) return this.e.reply('该命令仅主人可用')
    try {
      let records = await this.getFailedRecords()
      if (!Array.isArray(records) || !records.length) return this.e.reply('当前没有重试耗尽的兑换记录')
      let lines = ['【自动兑换失败列表】']
      for (let item of records.slice(-50)) {
        lines.push(`【${GAME_NAME[item.game] || item.game}】QQ:${item.qq || '未知'} UID:${item.uid} 兑换码:${item.code}`)
        lines.push(`原因：${item.message || STATUS_TEXT[item.status] || item.status}（${item.attempts}/${this.getMaxAttempts()} 次）`)
      }
      if (records.length > 50) lines.push(`仅显示最近 50 条，共 ${records.length} 条`)
      return this.e.reply(lines.join('\n'))
    } catch (error) {
      return this.e.reply(`读取失败列表失败：${error?.message || error}`)
    }
  }

  /** 手动重试失败任务：直接使用 Redis 中保存的原始兑换码，不依赖码源 */
  async retryFailed () {
    if (!this.e.isMaster) return this.e.reply('该命令仅主人可用')
    if (scanning) return this.e.reply('自动兑换任务正在执行，请稍后再试')
    try {
      let records = await this.getFailedRecords()
      if (!Array.isArray(records) || !records.length) return this.e.reply('当前没有可重试的失败记录')
      await this.reopenAndClearFailed(records)
      hasPendingQueue = true
      lastRetryPollAt = 0
      return this.e.reply(`已重新加入 ${records.length} 条失败兑换任务，将使用保存的原始兑换码重试`)
    } catch (error) {
      return this.e.reply(`重新加入失败任务失败：${error?.message || error}`)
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
      let records = await this.getFailedRecords()
      await this.reopenAndClearFailed(records)
      if (resetCount > 0 || records.length > 0) {
        hasPendingQueue = true
        lastRetryPollAt = 0
      }
      return this.e.reply(`已重置 ${resetCount} 条在途任务的重试次数${records.length ? `，重新开放 ${records.length} 条失败任务` : ''}`)
    } catch (error) {
      return this.e.reply(`重置失败：${error?.message || error}`)
    }
  }

  /** 真正重置在途任务（retry_wait/device_wait/pending）的次数与等待；失败列表由 reopenAndClearFailed 处理 */
  async resetInFlightTasks () {
    let reset = 0
    try {
      let fields = await redis.zRangeByScore(TASK_DUE_KEY, '-inf', '+inf')
      if (!fields.length) return 0
      let raws = await redis.hmget(TASK_HASH_KEY, ...fields)
      for (let raw of raws) {
        if (!raw) continue
        let task
        try { task = JSON.parse(raw) } catch (error) { continue }
        if (task.status === TASK_DONE || task.status === TASK_FAILED) continue
        task.attempts = 0
        task.nextAt = 0
        task.status = TASK_PENDING
        task.lastMessage = ''
        await this.saveTask(task, 0)
        reset++
      }
    } catch (error) {
      logger.warn(`[自动兑换码] 重置在途任务失败：${error?.message || error}`)
    }
    return reset
  }

  /** 打码配置变化时重新开放失败任务（首次运行不触发） */
  async checkApiConfigChanged () {
    let hash = crypto.createHash('sha256').update(JSON.stringify(Cfg.getConfig('api') || {})).digest('hex')
    try {
      let prev = await redis.get(API_HASH_KEY)
      if (prev && prev !== hash) {
        let failed = await this.getFailedRecords()
        await this.reopenAndClearFailed(failed)
        if (failed.length) {
          hasPendingQueue = true
          lastRetryPollAt = 0
        }
        logger.info('[自动兑换码] 打码配置已变化，失败任务已重新开放')
      }
      if (prev !== hash) await redis.set(API_HASH_KEY, hash)
    } catch (error) {
      logger.warn(`[自动兑换码] 检查打码配置变化失败：${error?.message || error}`)
    }
  }

  /** 检查队列中是否仍有未完成（非 done/failed）的在途任务 */
  async hasActiveQueueTasks () {
    let allActive = await redis.zRangeByScore(TASK_DUE_KEY, '-inf', '+inf')
    if (!allActive.length) return false
    let raws = await redis.hmget(TASK_HASH_KEY, ...allActive)
    return raws.some(raw => {
      if (!raw) return false
      try {
        let t = JSON.parse(raw)
        return t.status !== TASK_DONE && t.status !== TASK_FAILED
      } catch {
        return false
      }
    })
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
    this.config = Cfg.getConfig('config')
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
        logger.warn(`[自动兑换码] Redis 不可用，跳过本时段码源检测：${error?.message || error}`)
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
      logger.warn(`[自动兑换码] 读取到期任务失败，本轮跳过：${error?.message || error}`)
      return
    }

    // 5. 没有新时段检测、也没有到期任务：不读 CK、不扫账号、不起 worker
    if (!shouldDetect && !dueTasks.length) return

    scanning = true
    scanAborted = false
    try {
      await this.checkApiConfigChanged()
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
      logger.error(`[自动兑换码] 任务执行异常：${error?.message || error}`)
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
      let cnSuccess = false
      let fetchError = null

      try {
        let result = await getCnCodes(game)
        cnSuccess = Boolean(result)
        let unverified = new Set((result?.unverified || []).map(codeKey))
        let allowUnverified = this.config.autoExchangeAllowUnverified !== false
        for (let code of (result?.codes || []).map(normalizeCode).filter(Boolean)) {
          if (!allowUnverified && unverified.has(codeKey(code))) continue
          rawMap[codeKey(code)] = code
        }
        codes = Object.keys(rawMap)
        if (!allowUnverified && unverified.size) {
          logger.info(`[自动兑换码] ${GAME_NAME[game]} 已跳过 ${unverified.size} 个未验证兑换码`)
        }
      } catch (error) {
        fetchError = error
        logger.warn(`[自动兑换码] ${GAME_NAME[game]} 国服兑换码获取失败：${error?.message || error}`)
      }

      // 星布谷地暂无官方前瞻直播码，hasLiveCodes 会自动跳过。
      if (hasLiveCodes(game)) {
        try {
          let live = await getLiveCodes(game)
          if (live?.codes?.length) {
            logger.info(`[自动兑换码] ${GAME_NAME[game]} 官方前瞻码 ${live.codes.length} 个${live.title ? `（${live.title}）` : ''}`)
            for (let code of live.codes.map(normalizeCode).filter(Boolean)) rawMap[codeKey(code)] = code
            codes = Object.keys(rawMap)
          }
        } catch (error) {
          logger.warn(`[自动兑换码] ${GAME_NAME[game]} 官方前瞻码获取失败：${error?.message || error}`)
        }
      }

      let knownCodes
      try {
        knownCodes = await this.getBaseline(game)
      } catch (error) {
        logger.error(`[自动兑换码] ${GAME_NAME[game]} 读取兑换码基线失败：${error?.message || error}`)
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
        logger.error(`[自动兑换码] ${GAME_NAME[game]} 读取待处理兑换码失败：${error?.message || error}`)
        detection[game] = { codes, rawMap, knownCodes, newCodes: [], unavailable: true }
        return
      }

      // 保存当前码源仍提供的兑换码（含原始码），供新账号补兑使用
      try {
        await this.saveCurrentCodes(game, rawMap)
      } catch (error) {
        logger.warn(`[自动兑换码] ${GAME_NAME[game]} 保存当前码源失败：${error?.message || error}`)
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
        knownCodes,
        // 新码统一用原始兑换码（保存原始码，不依赖码源后续是否继续返回）
        newCodes: [...freshKeys, ...pendingKeys].map(k => rawMap[k] || k).filter(Boolean),
        unavailable: false,
        fetchError
      }
    }))
    return detection
  }

  /**
   * 工作流程：按需读取 CK -> 账号迁移/CK 变更 -> 生成任务 -> 执行到期任务 -> 汇总通知。
   * 只有存在新码或到期任务时才会进入本方法，因此不会定时扫描全部 CK。
   */
  async runWorkflow (dueTasks, detection) {
    const games = AUTO_GAMES
    let cks
    try {
      ({ cks } = await Cfg.getcks(true, '', false, games))
      // 账号快照只在功能实际运行时建立，并复用本轮已读取的 CK
      if (!this.accountSnapshotReady) this.accountSnapshotReady = this.loadAccountSnapshot(cks)
    } catch (error) {
      logger.error(`[自动兑换码] 读取 CK 列表失败：${error?.message || error}`)
      return
    }

    let summary = []
    let biliSkips = {}

    for (let game of games) {
      if (scanAborted) break
      let detect = detection[game]
      let gameCks = cks[game] || {}
      let allUidList = Object.keys(gameCks)
      let uidList = allUidList.filter(uid => this.isCnAccount(game, uid, gameCks[uid]))
      if (uidList.length !== allUidList.length) {
        logger.info(`[自动兑换码] ${GAME_NAME[game]} 已跳过 ${allUidList.length - uidList.length} 个国际服账号`)
      }
      let biliCount = uidList.filter(uid => this.isBilibiliAccount(game, uid, gameCks[uid])).length
      if (biliCount) {
        biliSkips[game] = biliCount
        uidList = uidList.filter(uid => !this.isBilibiliAccount(game, uid, gameCks[uid]))
        logger.info(`[自动兑换码] ${GAME_NAME[game]} 已跳过 ${biliCount} 个B服账号（网页接口不支持，请游戏内兑换）`)
      }

      // 首次基线初始化的游戏只记录历史码，不在本轮兑换
      if (detect && detect.knownCodes === null) continue

      let accountsInitialized = await this.ensureAccountsInitialized(game, uidList)
      if (!accountsInitialized) {
        logger.warn(`[自动兑换码] ${GAME_NAME[game]} 账号就绪状态初始化失败，本轮跳过`)
        continue
      }

      // CK 更新：重置重试计数、恢复失败任务、重置 device_wait；CK 删除：取消未完成任务
      await this.syncCkChanges(game, uidList, gameCks)
      await this.cancelTasksForRemovedUids(game, uidList)

      // 新码 -> 为每个现有账号生成持久化的待执行任务（含原始兑换码）
      if (detect && detect.newCodes && detect.newCodes.length) {
        for (let code of detect.newCodes) {
          for (let uid of uidList) {
            await this.ensureTask(game, uid, gameCks[uid], code)
          }
        }
        logger.info(`[自动兑换码] ${GAME_NAME[game]} 已将 ${detect.newCodes.length} 个新码写入 ${uidList.length} 个账号的兑换任务`)
      }

      // 新账号补兑：只补兑当前码源仍提供的码；迁移老账号已标记就绪，不会被历史码补兑
      for (let uid of uidList) {
        if (await this.isAccountReady(game, uid)) continue
        let current = await this.getCurrentCodes(game)
        let created = 0
        for (let code of current) {
          if (await this.isDone(game, uid, code) === true) continue
          if (await this.ensureTask(game, uid, gameCks[uid], code)) created++
        }
        await this.markAccountReady(game, uid)
        logger.info(`[自动兑换码] ${GAME_NAME[game]} UID:${uid} 首次纳入自动兑换，补兑 ${created} 个当前可用码`)
      }
    }

    if (scanAborted) return

    // 取所有到期任务（含本轮刚创建的 pending 任务），按账号分组并发执行，账号内串行并限速
    let tasks = await this.getDueTasks()
    if (!tasks.length) {
      logger.info('[自动兑换码] 本轮无到期兑换任务')
      return
    }

    let baseInterval = Math.max(MIN_REDEEM_INTERVAL, Number(this.config.autoExchangeInterval) || 6000)
    let concurrency = Math.max(1, Math.min(8, Number(this.config.autoExchangeConcurrency) || DEFAULT_ACCOUNT_CONCURRENCY))
    let groups = new Map()
    for (let task of tasks) {
      let k = `${task.game}:${task.uid}`
      if (!groups.has(k)) groups.set(k, [])
      groups.get(k).push(task)
    }
    let groupKeys = [...groups.keys()]
    let cursor = 0
    let workerCount = Math.min(concurrency, groupKeys.length)
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (!scanAborted) {
        let index = cursor++
        if (index >= groupKeys.length) break
        let key = groupKeys[index]
        let [game, uid] = key.split(':')
        let list = groups.get(key)
        let ckInfo = (cks[game] || {})[uid]
        if (!ckInfo) {
          // CK 已删除：取消该账号未完成任务
          await this.cancelTasksForUids(game, [uid])
          continue
        }
        for (let i = 0; i < list.length; i++) {
          if (scanAborted) break
          let item = await this.processTask(list[i], ckInfo)
          if (item) summary.push(item)
          if (!scanAborted && i < list.length - 1) {
            let jitter = baseInterval * (0.7 + Math.random() * 0.6)
            await common.sleep(Math.max(MIN_REDEEM_INTERVAL, Math.round(jitter)))
          }
        }
      }
    }))

    if (scanAborted) {
      logger.info('[自动兑换码] 任务已关闭，本轮中止，未完成的码保留到下次任务')
      return
    }
    if (summary.length) {
      await this.sendSummary(summary, biliSkips)
      logger.info('[自动兑换码] 本轮结束，汇总已推送')
    } else {
      logger.info('[自动兑换码] 本轮结束，无需要推送的结果')
    }
  }

  // ============================================================
  // 任务持久化（Redis Hash + 有序集合，支持重启恢复、并发锁）
  // ============================================================

  taskField (game, uid, code) {
    return crypto.createHash('sha256').update(`${game}:${uid}:${codeKey(code)}`).digest('hex')
  }

  async getTask (game, uid, code) {
    try {
      let raw = await redis.hget(TASK_HASH_KEY, this.taskField(game, uid, code))
      return raw ? JSON.parse(raw) : null
    } catch (error) {
      logger.warn(`[自动兑换码] 读取兑换任务失败：${error?.message || error}`)
      return null
    }
  }

  /** 读取所有到期任务；Redis 不可用由调用方安全处理 */
  async getDueTasks () {
    let fields = await redis.zRangeByScore(TASK_DUE_KEY, '-inf', Date.now())
    if (!fields.length) return []
    let raws = await redis.hmget(TASK_HASH_KEY, ...fields)
    let tasks = []
    for (let raw of raws) {
      if (!raw) continue
      try {
        let task = JSON.parse(raw)
        // 终态任务保留在 Hash 中作为已处理标记，避免下一轮被 ensureTask 重建
        if (task.status === TASK_DONE || task.status === TASK_FAILED) continue
        tasks.push(task)
      } catch (error) {
        logger.warn(`[自动兑换码] 解析兑换任务失败：${error?.message || error}`)
      }
    }
    return tasks
  }

  /** 写入任务并设置到期时间；TTL 保证长期不活跃任务自动清理，Redis 重启后仍可恢复 */
  async saveTask (task, dueAt = 0) {
    let field = this.taskField(task.game, task.uid, task.code)
    task.updatedAt = Date.now()
    await redis.hset(TASK_HASH_KEY, field, JSON.stringify(task))
    await redis.zAdd(TASK_DUE_KEY, { score: Number(dueAt), value: field })
    await redis.expire(TASK_HASH_KEY, TASK_TTL)
    await redis.expire(TASK_DUE_KEY, TASK_TTL)
  }

  async removeTask (task) {
    let field = this.taskField(task.game, task.uid, task.code)
    await redis.hdel(TASK_HASH_KEY, field)
    await redis.zRem(TASK_DUE_KEY, field)
  }

  /** 确保任务存在（新码/新账号补兑），已存在则复用，不消耗已有尝试次数 */
  async ensureTask (game, uid, ckInfo, code) {
    let existing = await this.getTask(game, uid, code)
    if (existing) return false
    let task = {
      game,
      uid: String(uid),
      qq: ckInfo?.qq,
      code: normalizeCode(code), // 保存原始兑换码
      status: TASK_PENDING,
      attempts: 0,
      nextAt: 0,
      deviceId: '',
      deviceReplaced: 0,
      lastMessage: '',
      createdAt: Date.now()
    }
    await this.saveTask(task, 0)
    return true
  }

  /** 单任务分布式锁；Redis 不可用返回 false（不执行兑换，不消耗次数） */
  async acquireTaskLock (task) {
    let field = this.taskField(task.game, task.uid, task.code)
    let token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`
    try {
      let ok = await redis.set(`${TASK_LOCK_PREFIX}${field}`, token, { NX: true, EX: TASK_LOCK_TTL })
      return ok ? token : false
    } catch (error) {
      logger.warn(`[自动兑换码] 获取任务锁失败，跳过本任务：${error?.message || error}`)
      return false
    }
  }

  async releaseTaskLock (task, token) {
    if (!token) return
    try {
      let field = this.taskField(task.game, task.uid, task.code)
      let key = `${TASK_LOCK_PREFIX}${field}`
      if (String(await redis.get(key)) === token) await redis.del(key)
    } catch (error) {
      // 锁超时自动过期，释放失败不影响正确性
    }
  }

  // ============================================================
  // 单个任务执行
  // ============================================================

  /** 处理单条任务：加锁 -> 判断终态/重试时间 -> 选择设备 -> 兑换 -> 状态迁移 */
  async processTask (task, ckInfo) {
    let token = await this.acquireTaskLock(task)
    if (!token) return null
    try {
      // 重新读取最新任务，避免与并发写入冲突导致的状态回退
      let fresh = await this.getTask(task.game, task.uid, task.code)
      if (!fresh || fresh.status === TASK_DONE) return null
      task = fresh

      // 账本终态：直接清理，不重复兑换
      let done = await this.isDone(task.game, task.uid, task.code)
      if (done === true) {
        task.status = TASK_DONE
        await this.saveTask(task, Date.now() + TASK_TTL * 1000)
        return null
      }
      if (done === null) return null // Redis 不可用，不执行兑换

      // 设备异常等待：未到检查时间不处理
      if (task.status === TASK_DEVICE_WAIT && Number(task.nextAt) > Date.now()) return null
      // 重试等待：未到期不处理
      if (task.status === TASK_RETRY_WAIT && Number(task.nextAt) > Date.now()) return null

      // 已耗尽次数但仍在队列（异常兜底）：转入失败列表
      if (Number(task.attempts) >= this.getMaxAttempts()) {
        await this.failTask(task, task.lastMessage || '重试次数已用尽')
        return null
      }

      // 设备获取：CK 优先复用，必要时生成并写回 CK；Redis 不可用则暂缓
      let deviceId = await this.getPreferredDeviceId(ckInfo, task.uid)
      if (!deviceId) {
        await this.deferTask(task, '设备不可用', true)
        return this.buildTaskResult(task, 'device_unavailable', Number(task.attempts))
      }

      // 兑换，尝试次数 +1（设备异常导致的更换不计入，见下方分支）
      let attempts = Number(task.attempts) + 1
      let outcome
      try {
        outcome = await this.redeemOne(task.game, task.uid, task.code, ckInfo, deviceId)
      } catch (error) {
        logger.error(`[自动兑换码] ${GAME_NAME[task.game]} UID:${task.uid} 兑换 ${task.code} 异常：${error?.message || error}`)
        outcome = { status: 'unknown', message: error?.message || '兑换异常', raw: null }
      }
      task.deviceId = deviceId

      // 设备 ID 无效：只自动更换有限次数，且更换不消耗兑换次数
      if (outcome.deviceInvalid) {
        let replaced = await this.handleDeviceInvalid(task, ckInfo, outcome)
        if (replaced) return null // 已更换设备并重新排队，本次不计入失败
        await this.deferTask(task, '设备 ID 无效，等待检查', true)
        return this.buildTaskResult(task, 'device_unavailable', Number(task.attempts))
      }

      let result = this.buildTaskResult(task, outcome.status, attempts, outcome.message)

      if (result.terminal) {
        let saved = await this.markDone(task.game, task.uid, task.code)
        if (saved) {
          task.status = TASK_DONE
          task.attempts = attempts
          await this.saveTask(task, Date.now() + TASK_TTL * 1000)
          await this.removeFailedRecord(task.game, task.uid, task.code)
        } else {
          // 账本写入失败（Redis 异常）保留任务，下次重试
          await this.deferTask(task, outcome.message || '账本写入失败', false)
        }
        return result
      }

      task.attempts = attempts
      task.lastMessage = outcome.message || ''
      if (attempts >= this.getMaxAttempts()) {
        // 达到上限：进入失败列表，保留原始兑换码与失败原因，不再自动重试
        await this.failTask(task, outcome.message || '')
      } else {
        let delay = this.getRetryDelay(attempts)
        task.status = TASK_RETRY_WAIT
        task.nextAt = Date.now() + delay
        await this.saveTask(task, task.nextAt)
      }
      return result
    } finally {
      await this.releaseTaskLock(task, token)
    }
  }

  /** 构造任务结果：terminal 决定是否写账本；notify 控制只推送必要通知 */
  buildTaskResult (task, status, attempts, message = '') {
    let terminal = TERMINAL_STATUSES.has(status)
    let max = this.getMaxAttempts()
    let exhausted = !terminal && attempts >= max
    return {
      code: task.code,
      status,
      message,
      attempts,
      terminal,
      exhausted,
      qq: task.qq,
      uid: task.uid,
      game: task.game,
      gameName: GAME_NAME[task.game],
      notify: terminal || attempts === 1 || exhausted
    }
  }

  /** 非终态失败：按配置延迟重试，不进入失败列表 */
  async deferTask (task, message, deviceWait) {
    task.lastMessage = message || ''
    if (deviceWait) {
      // 设备异常不消耗兑换次数，等待设备检查周期
      task.status = TASK_DEVICE_WAIT
      task.nextAt = Date.now() + this.getDeviceCheckInterval()
    } else {
      task.status = TASK_RETRY_WAIT
      task.nextAt = Date.now() + this.getRetryDelay(Math.max(1, Number(task.attempts)))
    }
    await this.saveTask(task, task.nextAt)
  }

  /** 达到尝试上限：写入失败列表并从待执行队列移除 */
  async failTask (task, message) {
    task.status = TASK_FAILED
    task.lastMessage = message || ''
    await this.addFailedRecord({
      game: task.game,
      uid: task.uid,
      qq: task.qq,
