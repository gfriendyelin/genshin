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
import { classifyResult, STATUS_TEXT } from '../model/CdkStatus.js'

// 兑换码账本去重：同一账号+游戏+码 只兑换一次
const LEDGER_TTL = 60 * 60 * 24 * 30 // 30 天
// 总尝试次数：首次兑换 1 次 + 失败后重试 3 次
const MAX_RETRY_ATTEMPTS = 4
// 失败重试间隔：首次失败后 5 分钟、第二次后 10 分钟、第三次后 15 分钟（与检测周期对齐）
const RETRY_DELAYS = [300_000, 600_000, 900_000]
// 失败记录与下一次重试时间
const FAILED_LIST_KEY = 'genshin:autoExchange:failedList'
const NEXT_RETRY_KEY = 'genshin:autoExchange:nextRetryAt'
const ACCOUNT_CHECK_KEY = 'genshin:autoExchange:lastAccountCheck'
const ACCOUNT_CHECK_INTERVAL = 30 * 60 * 1000
// 尝试计数保留时间
const ATTEMPT_TTL = 60 * 60 * 24 * 7 // 7 天
// 账号级并发数默认值；实际值可在配置中覆盖
const DEFAULT_ACCOUNT_CONCURRENCY = 3
// 单码兑换的最小间隔，包含随机抖动后也不低于该值，降低风控概率
const MIN_REDEEM_INTERVAL = 5200
// 打码配置哈希：变化时自动重置失败码重试次数
const API_HASH_KEY = 'genshin:autoExchange:apiHash'
// 重试纪元：递增后旧的重试计数全部失效（配置变化或主人手动重置）
const RETRY_EPOCH_KEY = 'genshin:autoExchange:retryEpoch'
// 启动账号快照（首次写入后不再覆盖，避免重启导致窗口期账号被误收录）
const SNAPSHOT_KEY = 'genshin:autoExchange:snapshot'
// 当前扫描使用的新纪元；每次扫描开始时从 Redis 读取
let attemptEpoch = ''
// 扫描任务是否正在运行，防止并发
let scanning = false
// 关闭开关后立即中止当前扫描
let scanAborted = false
// 多账号并发写失败列表时串行化读改写，避免互相覆盖
let failedListWrite = Promise.resolve()

const GAME_NAME = { gs: '原神', sr: '崩坏：星穹铁道', zzz: '绝区零', pet: '星布谷地' }
const AUTO_GAMES = ['gs', 'sr', 'zzz', 'pet']
// 明确终态：成功后无需重试；used/expired/not_eligible/no_role 是账号+码维度的终态
const TERMINAL_STATUSES = new Set(['success', 'used', 'expired', 'not_eligible', 'no_role'])

function normalizeCode (code) {
  return String(code || '').trim()
}

function codeKey (code) {
  return normalizeCode(code).toLowerCase()
}

/**
 * 替换 cookie 里的 _MHYUUID 值，返回新的 cookie 字符串。
 * 原 cookie 形如 "xxx; _MHYUUID=旧值; "，这里把旧值换成指定设备。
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
    this.task = [
      {
        cron: this.config.autoExchangeDetectTime || '0 */5 * * * ?',
        name: '自动兑换码轻量检测任务',
        fnc: () => this.autoRedeemTask()
      }
    ]
    // 延迟到自动兑换实际启用并读取 CK 后再建立账号快照，关闭功能时不额外读取 CK。
    this.accountSnapshot = null
    this.accountSnapshotReady = null
  }

  /**
   * 读取首次实际运行时的账号快照；返回 null 表示快照不可用，迁移时回退为按当前账号全量标记。
   * 快照首次写入 Redis 后不再覆盖，避免升级后再次重启把窗口期新账号也收录进去。
   * 空快照无法区分“本来没有账号”和“数据库读取失败”，按不可用处理。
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
      logger.warn(`[自动兑换码] 读取启动快照失败，将重新抓取：${error?.message || error}`)
    }

    let snapshot = null
    try {
      let cks = currentCks
      if (!cks) ({ cks } = await Cfg.getcks(true, '', false, AUTO_GAMES))
      let captured = {}
      let total = 0
      for (let game of AUTO_GAMES) {
        captured[game] = Object.keys(cks[game] || {})
        total += captured[game].length
      }
      if (total > 0) {
        snapshot = captured
        try {
          await redis.set(SNAPSHOT_KEY, JSON.stringify(captured), { NX: true })
          // 并发启动时以先写入的快照为准
          let stored = await redis.get(SNAPSHOT_KEY)
          if (stored) {
            try {
              let parsed = JSON.parse(stored)
              if (parsed && typeof parsed === 'object') snapshot = parsed
            } catch (error) {
              // 已有快照损坏时保留本次抓取结果
            }
          }
        } catch (error) {
          logger.warn(`[自动兑换码] 保存启动快照失败，本轮使用内存快照：${error?.message || error}`)
        }
      }
    } catch (error) {
      logger.warn(`[自动兑换码] 账号快照读取失败，首次迁移按当前账号处理：${error?.message || error}`)
    }
    this.accountSnapshot = snapshot
    return snapshot
  }

  /** 开关命令 */
  async toggle () {
    if (!this.e.isMaster) {
      return this.e.reply('该命令仅主人可用')
    }
    // e.msg 保留 # 前缀，用 includes 判断，避免 ^ 锚定失效
    let enabled = this.e.msg.includes('开启') || this.e.msg.includes('启用')
    // 读取整份配置，改字段后整份写回（setConfig 第二个参数是完整数据对象）
    let config = Cfg.getConfig('config')
    config.autoExchangeEnable = enabled
    await Cfg.setConfig('config', config)
    this.config = Cfg.getConfig('config')
    // 关闭时让正在执行的扫描尽快结束
    scanAborted = !enabled
    return this.e.reply(`自动兑换码已${enabled ? '开启' : '关闭'}`)
  }

  /** 展示重试耗尽的失败列表（仅主人） */
  async showFailedList () {
    if (!this.e.isMaster) return this.e.reply('该命令仅主人可用')
    try {
      let records = await this.getFailedRecords()
      if (!Array.isArray(records) || !records.length) return this.e.reply('当前没有重试耗尽的兑换记录')
      let lines = ['【自动兑换失败列表】']
      for (let item of records.slice(-50)) {
        lines.push(`【${GAME_NAME[item.game] || item.game}】QQ:${item.qq || '未知'} UID:${item.uid} 兑换码:${item.code}`)
        lines.push(`原因：${item.message || STATUS_TEXT[item.status] || item.status}（${item.attempts}/${MAX_RETRY_ATTEMPTS} 次）`)
      }
      if (records.length > 50) lines.push(`仅显示最近 50 条，共 ${records.length} 条`)
      return this.e.reply(lines.join('\n'))
    } catch (error) {
      return this.e.reply(`读取失败列表失败：${error?.message || error}`)
    }
  }

  /** 将失败记录重新放回待处理状态（仅主人）；下一轮码源检测会重新发现 */
  async retryFailed () {
    if (!this.e.isMaster) return this.e.reply('该命令仅主人可用')
    if (scanning) return this.e.reply('自动兑换任务正在执行，请稍后再试')
    try {
      attemptEpoch = await this.getRetryEpoch()
      let records = await this.getFailedRecords()
      if (!Array.isArray(records) || !records.length) return this.e.reply('当前没有可重试的失败记录')
      await this.reopenAndClearFailed(records, { clearKeys: true })
      return this.e.reply(`已重新加入 ${records.length} 条失败兑换任务，下一轮检测后尝试`)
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
      await redis.incr(RETRY_EPOCH_KEY)
      attemptEpoch = await this.getRetryEpoch()
      let records = await this.getFailedRecords()
      await this.reopenAndClearFailed(records)
      return this.e.reply(`已重置全部重试计数（含在途重试）${records.length ? `，重新开放 ${records.length} 条失败任务` : ''}，下一轮检测会重新尝试`)
    } catch (error) {
      return this.e.reply(`重置失败：${error?.message || error}`)
    }
  }

  /** 打码配置变化时递增重试纪元，让旧的重试计数失效（首次运行不触发） */
  async checkApiConfigChanged () {
    let hash = crypto.createHash('sha256').update(JSON.stringify(Cfg.getConfig('api') || {})).digest('hex')
    try {
      let prev = await redis.get(API_HASH_KEY)
      if (prev && prev !== hash) {
        await redis.incr(RETRY_EPOCH_KEY)
        let failed = await this.getFailedRecords()
        await this.reopenAndClearFailed(failed)
        logger.info('[自动兑换码] 打码配置已变化，失败任务已重新开放')
      }
      if (prev !== hash) await redis.set(API_HASH_KEY, hash)
    } catch (error) {
      logger.warn(`[自动兑换码] 检查打码配置变化失败：${error?.message || error}`)
    }
  }

  /** 读取当前重试纪元；Redis 异常时按空纪元处理 */
  async getRetryEpoch () {
    try {
      return String(await redis.get(RETRY_EPOCH_KEY) || '')
    } catch (error) {
      logger.warn(`[自动兑换码] 读取重试纪元失败，本轮沿用旧纪元：${error?.message || error}`)
      return attemptEpoch
    }
  }

  /** 定时任务入口：每 5 分钟轻量检查码源，只有新码或到期重试才进入兑换流程 */
  async autoRedeemTask () {
    // 每次重新读取配置，避免开关命令修改后仍用缓存旧值
    this.config = Cfg.getConfig('config')
    if (!this.config.autoExchangeEnable) {
      logger.info('[自动兑换码] 开关未开启，跳过本轮')
      return
    }
    if (scanning) {
      logger.info('[自动兑换码] 上一轮扫描尚未完成，跳过本轮')
      return
    }
    scanning = true
    scanAborted = false
    logger.info('[自动兑换码] 开始检查兑换码来源')
    try {
      await this.scanAndRedeem()
    } catch (error) {
      logger.error(`[自动兑换码] 任务执行异常：${error?.message || error}`)
    } finally {
      scanning = false
    }
  }

  /** 码源检测 -> 按需加载账号 -> 兑换任务 -> 汇总通知 */
  async scanAndRedeem () {
    const games = AUTO_GAMES
    const sourceData = {}
    const now = Date.now()
    let hasFreshCode = false
    let hasPendingCode = false
    let summary = []
    let biliSkips = {}

    await this.checkApiConfigChanged()
    attemptEpoch = await this.getRetryEpoch()

    const baseInterval = Math.max(MIN_REDEEM_INTERVAL, Number(this.config.autoExchangeInterval) || 6000)
    logger.info(`[自动兑换码] 单码间隔 ${baseInterval}ms（最低 ${MIN_REDEEM_INTERVAL}ms）`)

    // 第一阶段只检查码源和 Redis 状态，不读取 CK、不启动账号兑换 worker。
    // 并行抓取各游戏码源，总耗时取最慢一个而非串行求和；各游戏写各自的 sourceData/Redis key，互不干扰。
    await Promise.all(games.map(async game => {
      if (scanAborted) return
      let codes = []
      let cnSuccess = false
      let fetchError = null

      try {
        let result = await getCnCodes(game)
        cnSuccess = Boolean(result)
        let unverified = new Set((result?.unverified || []).map(codeKey))
        let allowUnverified = this.config.autoExchangeAllowUnverified !== false
        codes = [...new Set((result?.codes || []).map(normalizeCode).filter(code =>
          Boolean(code) && (allowUnverified || !unverified.has(codeKey(code)))
        ))]
        if (!allowUnverified && unverified.size) {
          logger.info(`[自动兑换码] ${GAME_NAME[game]} 已跳过 ${unverified.size} 个未验证兑换码`)
        }
      } catch (error) {
        fetchError = error
        logger.warn(`[自动兑换码] ${GAME_NAME[game]} 国服兑换码获取失败：${error?.message || error}`)
      }

      // 星布谷地暂无官方前瞻直播码，hasLiveCodes 会自动跳过；
      // 以后在 LiveCodes.js 的 GAME_INFO 补上 pet 即可自动启用，无需改这里。
      if (hasLiveCodes(game)) {
        try {
          let live = await getLiveCodes(game)
          if (live?.codes?.length) {
            logger.info(`[自动兑换码] ${GAME_NAME[game]} 官方前瞻码 ${live.codes.length} 个${live.title ? `（${live.title}）` : ''}`)
            codes = [...new Set([...codes, ...live.codes.map(normalizeCode).filter(Boolean)])]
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
        sourceData[game] = { codes, fetchError, knownCodes: null, newCodes: [], unavailable: true }
        return
      }

      // 首次初始化必须等主码源成功，避免只拿到部分官方直播码就建立不完整基线。
      if (knownCodes === null) {
        if (cnSuccess) {
          let saved = await this.saveBaseline(game, codes)
          if (saved) {
            await this.saveDiscoveredCodes(game, new Set())
            logger.info(`[自动兑换码] ${GAME_NAME[game]} 首次运行，已记录 ${codes.length} 个现有兑换码，不兑换历史码`)
          } else {
            logger.warn(`[自动兑换码] ${GAME_NAME[game]} 首次运行基线写入失败，下次检测重试`)
          }
        } else {
          logger.warn(`[自动兑换码] ${GAME_NAME[game]} 首次运行时主码源不可用，暂不初始化基线`)
        }
        sourceData[game] = { codes, fetchError, knownCodes: null, newCodes: [], unavailable: false }
        return
      }

      let discovered
      try {
        discovered = await this.getDiscoveredCodes(game)
      } catch (error) {
        logger.error(`[自动兑换码] ${GAME_NAME[game]} 读取待处理兑换码失败：${error?.message || error}`)
        sourceData[game] = { codes, fetchError, knownCodes, newCodes: [], unavailable: true }
        return
      }

      let freshCodes = codes.filter(code => !knownCodes.has(codeKey(code)) && !discovered.has(codeKey(code)))
      let pendingCodes = codes.filter(code => !knownCodes.has(codeKey(code)) && discovered.has(codeKey(code)))
      if (freshCodes.length) {
        for (let code of freshCodes) discovered.add(codeKey(code))
        if (!await this.saveDiscoveredCodes(game, discovered)) {
          logger.warn(`[自动兑换码] ${GAME_NAME[game]} 新码发现状态保存失败，本轮仍继续处理`)
        }
        hasFreshCode = true
        logger.info(`[自动兑换码] ${GAME_NAME[game]} 检测到 ${freshCodes.length} 个新兑换码`)
      }
      if (pendingCodes.length) hasPendingCode = true
      sourceData[game] = {
        codes,
        fetchError,
        knownCodes,
        newCodes: [...freshCodes, ...pendingCodes],
        unavailable: false
      }
    }))

    // 重试任务按各账号独立计时；全局只保存最早的下一次重试时间，避免重试未到期时读取 CK。
    let nextRetryAt = 0
    try {
      nextRetryAt = Number(await redis.get(NEXT_RETRY_KEY)) || 0
    } catch (error) {
      logger.warn(`[自动兑换码] 读取下次重试时间失败：${error?.message || error}`)
    }
    // 缓存本轮全局最早重试时间，供 setNextRetryAt 复用，避免每个未到期码都读一次 Redis
    this._scanNextRetry = nextRetryAt
    let retryDue = hasPendingCode && (!nextRetryAt || nextRetryAt <= now)
    if (retryDue) {
      try { await redis.del(NEXT_RETRY_KEY) } catch (error) { /* 下次检测会再次校准 */ }
      this._scanNextRetry = 0
    }

    let lastAccountCheck = 0
    try {
      lastAccountCheck = Number(await redis.get(ACCOUNT_CHECK_KEY)) || 0
    } catch (error) {
      logger.warn(`[自动兑换码] 读取账号检查时间失败：${error?.message || error}`)
    }
    let accountCheckDue = !lastAccountCheck || now - lastAccountCheck >= ACCOUNT_CHECK_INTERVAL

    if (!hasFreshCode && !retryDue && !accountCheckDue) {
      logger.info('[自动兑换码] 没有新兑换码，重试尚未到期，跳过账号加载与兑换任务')
      return
    }

    // 只有新码、到期重试，或每 30 分钟一次的新账号补兑检查才读取 CK。
    let cks
    try {
      ({ cks } = await Cfg.getcks(true, '', false, games))
      // 账号快照只在功能实际运行时建立，并复用本轮已读取的 CK，避免启动时/同轮重复读取。
      if (!this.accountSnapshotReady) this.accountSnapshotReady = this.loadAccountSnapshot(cks)
      if (accountCheckDue) await redis.set(ACCOUNT_CHECK_KEY, String(now))
    } catch (error) {
      logger.error(`[自动兑换码] 读取 CK 列表失败：${error?.message || error}`)
      return
    }

    for (let game of games) {
      if (scanAborted) {
        logger.info('[自动兑换码] 任务已关闭，中止本轮扫描')
        return
      }
      let data = sourceData[game]
      if (!data || data.unavailable) continue
      let { codes, fetchError, knownCodes, newCodes } = data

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
      logger.info(`[自动兑换码] ${GAME_NAME[game]} 当前可用码 ${codes.length} 个，国服账号 ${uidList.length} 个${fetchError ? '（第三方码源读取失败）' : ''}`)

      let accountsInitialized = await this.ensureAccountsInitialized(game, uidList)
      if (!accountsInitialized) {
        logger.warn(`[自动兑换码] ${GAME_NAME[game]} 账号就绪状态初始化失败，本轮跳过`)
        continue
      }

      // 每 30 分钟顺便检查 CK 是否变化；有失败记录的账号换 CK 后自动重新开放对应任务。
      if (accountCheckDue) {
        for (let uid of uidList) {
          await this.resetAttemptsIfCkChanged(game, uid, gameCks[uid], codes)
        }
      }

      // 首次基线初始化的游戏只记录历史码，不在本轮兑换。
      if (knownCodes === null) continue
      if (!codes.length) continue
      if (!uidList.length) {
        if (newCodes.length) await this.setNextRetryAt(Date.now() + ACCOUNT_CHECK_INTERVAL)
        continue
      }

      if (!newCodes.length) {
        let hasPendingAccount = false
        for (let uid of uidList) {
          if (!(await this.isAccountReady(game, uid))) {
            hasPendingAccount = true
            break
          }
        }
        if (!hasPendingAccount) {
          logger.info(`[自动兑换码] ${GAME_NAME[game]} 无待处理兑换码或新账号，跳过`)
          continue
        }
        logger.info(`[自动兑换码] ${GAME_NAME[game]} 无新码，但存在待补兑的新账号`)
      } else {
        logger.info(`[自动兑换码] ${GAME_NAME[game]} 启动 ${newCodes.length} 个兑换码任务，${uidList.length} 个国服账号`)
      }

      let unfinishedCodes = new Set()
      let newCodeKeys = new Set(newCodes.map(codeKey))
      let ctx = { codes, newCodes, newCodeKeys, unfinishedCodes, baseInterval, accountCheckDue }
      let concurrency = Math.max(1, Math.min(8, Number(this.config.autoExchangeConcurrency) || DEFAULT_ACCOUNT_CONCURRENCY))
      let cursor = 0
      let workerCount = Math.min(concurrency, uidList.length)
      await Promise.all(Array.from({ length: workerCount }, async () => {
        while (!scanAborted) {
          try {
            if (!Cfg.getConfig('config').autoExchangeEnable) {
              scanAborted = true
              break
            }
          } catch (error) {
            logger.warn(`[自动兑换码] 读取开关配置失败，继续本轮：${error?.message || error}`)
          }
          let index = cursor++
          if (index >= uidList.length) break
          let uid = uidList[index]
          try {
            let item = await this.processAccount(game, uid, gameCks[uid], ctx)
            if (item) summary.push(item)
          } catch (error) {
            logger.error(`[自动兑换码] ${GAME_NAME[game]} UID:${uid} 处理异常：${error?.message || error}`)
            for (let code of newCodes) {
              // 已成功兑换（账本命中）的码不再排重试，也不加入未完成集合，避免阻塞本轮基线写入
              if (await this.isDone(game, uid, code) === true) continue
              unfinishedCodes.add(codeKey(code))
              let attempts = await this.getAttempts(game, uid, code)
              await this.scheduleRetry(game, uid, code, Math.max(1, attempts))
            }
          }
        }
      }))
      if (scanAborted) {
        logger.info('[自动兑换码] 任务已关闭，本轮中止，未完成的码保留到下次任务')
        return
      }

      let completedCodes = newCodes.filter(code => !unfinishedCodes.has(codeKey(code)))
      if (completedCodes.length) {
        let saved = await this.saveBaseline(game, new Set([...knownCodes, ...completedCodes.map(codeKey)]))
        if (saved) {
          let discovered = await this.getDiscoveredCodes(game)
          for (let code of completedCodes) discovered.delete(codeKey(code))
          await this.saveDiscoveredCodes(game, discovered)
          logger.info(`[自动兑换码] ${GAME_NAME[game]} 已完成 ${completedCodes.length} 个新码任务并写入基线`)
        }
      } else if (newCodes.length) {
        logger.info(`[自动兑换码] ${GAME_NAME[game]} 有 ${newCodes.length} 个兑换码任务等待下次重试`)
      }
    }

    if (scanAborted) return
    if (summary.length) {
      await this.sendSummary(summary, biliSkips)
      logger.info('[自动兑换码] 本轮结束，汇总已推送')
    } else {
      logger.info('[自动兑换码] 本轮结束，无需要推送的结果')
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
      logger.error(`[自动兑换码] ${GAME_NAME[game]} 保存待处理兑换码失败：${error?.message || error}`)
      return false
    }
  }

  /** 单个账号兑换；首次接入的账号会补兑当前所有可用码 */
  async processAccount (game, uid, ckInfo, ctx) {
    let qq = ckInfo.qq
    let perCodeResults = []
    let accountReady = await this.isAccountReady(game, uid)
    // CK 更新后重置失败码的重试计数，避免修好 CK 后仍因达到重试上限而无法补兑；
    // accountCheckDue 轮次已在 scanAndRedeem 对全量账号做过检查，此处跳过避免重复读 Redis（该方法本身幂等）
    if (!ctx.accountCheckDue) {
      await this.resetAttemptsIfCkChanged(game, uid, ckInfo, ctx.codes)
    }
    let candidates = accountReady ? ctx.newCodes : ctx.codes
    if (!candidates.length) return null
    if (!accountReady) {
      logger.info(`[自动兑换码] ${GAME_NAME[game]} UID:${uid} 首次纳入自动兑换，补兑当前 ${candidates.length} 个可用码`)
    }
    let catchupSettled = true
    // 本轮因账本命中直接跳过的码数量，用于判断账号是否“全部已处理”
    let ledgerSkipped = 0

    // 设备优先级：明确绑定ID > 绑定资料 > 已有固定设备 > CK原设备 > 新建固定设备
    let deviceId = await this.getPreferredDeviceId(ckInfo, uid)
    logger.info(`[自动兑换码] ${GAME_NAME[game]} UID:${uid} 开始处理 ${candidates.length} 个码（${accountReady ? '仅新码' : '首次补兑'}，设备 ${deviceId || '不可用'}）`)
    if (!deviceId) {
      // 无法得到与绑定资料一致的设备ID时宁可暂缓，避免混搭设备触发风控
      let unavailableResults = []
      let devicePending = false
      for (let code of candidates) {
        if (scanAborted) {
          catchupSettled = false
          break
        }
        let done = await this.isDone(game, uid, code)
        if (done === true) {
          await this.clearRetryAt(game, uid, code)
          await this.removeFailedRecord(game, uid, code)
          continue
        }
        if (done === null) {
          devicePending = true
          catchupSettled = false
          if (ctx.newCodeKeys.has(codeKey(code))) ctx.unfinishedCodes.add(codeKey(code))
          continue
        }
        // 设备不可用无法确认结果，未耗尽的任务保持未就绪，等待设备恢复
        if (!(await this.isRetryDue(game, uid, code))) {
          devicePending = true
          if (ctx.newCodeKeys.has(codeKey(code))) ctx.unfinishedCodes.add(codeKey(code))
          continue
        }
        let previousAttempts = await this.getAttempts(game, uid, code)
        if (previousAttempts >= MAX_RETRY_ATTEMPTS && await this.hasFailedRecord(game, uid, code)) continue
        let attempts = await this.bumpAttempts(game, uid, code)
        let result = this.buildRedeemResult(code, 'device_unavailable', attempts)
        if (result.exhausted) {
          let saved = await this.addFailedRecord({ game, uid, qq, code, status: result.status, message: result.message || '设备不可用', attempts })
          if (saved) await this.clearRetryAt(game, uid, code)
          else {
            devicePending = true
            catchupSettled = false
            if (ctx.newCodeKeys.has(codeKey(code))) ctx.unfinishedCodes.add(codeKey(code))
          }
        } else {
          devicePending = true
          await this.scheduleRetry(game, uid, code, attempts)
          if (ctx.newCodeKeys.has(codeKey(code))) ctx.unfinishedCodes.add(codeKey(code))
        }
        if (result.notify) unavailableResults.push(result)
      }
      if (devicePending) {
        catchupSettled = false
        logger.warn(`[自动兑换码] ${GAME_NAME[game]} UID:${uid} 设备不可用，本轮暂缓 ${candidates.length} 个码`)
      }
      await this.finishAccountCatchup(game, uid, accountReady, candidates, catchupSettled)
      if (!unavailableResults.length) return null
      return {
        qq,
        uid,
        game,
        gameName: GAME_NAME[game],
        results: unavailableResults,
        failed: unavailableResults.filter(result => !result.terminal)
      }
    }

    for (let i = 0; i < candidates.length; i++) {
      if (scanAborted) {
        catchupSettled = false
        break
      }
      let code = candidates[i]
      // 账本去重：已兑换过则跳过
      let done = await this.isDone(game, uid, code)
      if (done === true) {
        ledgerSkipped++
        await this.clearRetryAt(game, uid, code)
        await this.removeFailedRecord(game, uid, code)
        continue
      }
      if (done === null) {
        catchupSettled = false
        if (ctx.newCodeKeys.has(codeKey(code))) ctx.unfinishedCodes.add(codeKey(code))
        continue
      }
      if (!(await this.isRetryDue(game, uid, code))) {
        catchupSettled = false
        if (ctx.newCodeKeys.has(codeKey(code))) ctx.unfinishedCodes.add(codeKey(code))
        continue
      }
      let previousAttempts = await this.getAttempts(game, uid, code)
      if (previousAttempts >= MAX_RETRY_ATTEMPTS && await this.hasFailedRecord(game, uid, code)) continue
      let attempts = await this.bumpAttempts(game, uid, code)
      let outcome
      try {
        outcome = await this.redeemOne(game, uid, code, ckInfo, deviceId)
      } catch (error) {
        logger.error(`[自动兑换码] ${GAME_NAME[game]} UID:${uid} 兑换 ${code} 异常：${error?.message || error}`)
        outcome = { status: 'unknown', message: error?.message || '兑换异常' }
      }
      let result = this.buildRedeemResult(code, outcome.status, attempts, outcome.message)
      if (result.terminal) {
        let saved = await this.markDone(game, uid, code)
        if (saved) {
          await this.clearRetryAt(game, uid, code)
          await this.removeFailedRecord(game, uid, code)
        } else if (ctx.newCodeKeys.has(codeKey(code))) ctx.unfinishedCodes.add(codeKey(code))
      } else if (result.exhausted) {
        let saved = await this.addFailedRecord({ game, uid, qq, code, status: result.status, message: result.message, attempts })
        if (saved) await this.clearRetryAt(game, uid, code)
        else {
          catchupSettled = false
          if (ctx.newCodeKeys.has(codeKey(code))) ctx.unfinishedCodes.add(codeKey(code))
        }
      } else {
        await this.scheduleRetry(game, uid, code, attempts)
        if (ctx.newCodeKeys.has(codeKey(code))) ctx.unfinishedCodes.add(codeKey(code))
      }
      // 未到重试上限的失败任务仍待处理；耗尽后进入失败列表，不再阻塞基线
      if (!result.terminal && !result.exhausted) catchupSettled = false
      // 只把需要通知的结果放进汇总：首次失败、终态、或达到重试上限时通知一次
      if (result.notify) perCodeResults.push(result)
      // 单码间隔 + 随机抖动（±30%），最终不低于 MIN_REDEEM_INTERVAL，降低请求频率、规避节奏识别；最后一个码不再等待
      if (!scanAborted && i < candidates.length - 1) {
        let jitter = ctx.baseInterval * (0.7 + Math.random() * 0.6)
        await common.sleep(Math.max(MIN_REDEEM_INTERVAL, Math.round(jitter)))
      }
    }

    await this.finishAccountCatchup(game, uid, accountReady, candidates, catchupSettled)

    if (perCodeResults.length) {
      let okCount = perCodeResults.filter(result => result.status === 'success').length
      let failCount = perCodeResults.filter(result => !result.terminal).length
      logger.info(`[自动兑换码] ${GAME_NAME[game]} UID:${uid} 本轮完成：成功 ${okCount} 个，失败 ${failCount} 个`)
    }

    // 汇总该账号结果；全部码都已被账本跳过时也返回一条“跳过”记录用于统计
    if (!perCodeResults.length) {
      if (scanAborted || ledgerSkipped !== candidates.length) return null
      return { qq, uid, game, gameName: GAME_NAME[game], results: [], failed: [], skipped: true }
    }
    return {
      qq,
      uid,
      game,
      gameName: GAME_NAME[game],
      results: perCodeResults,
      failed: perCodeResults.filter(result => !result.terminal)
    }
  }

  /** 首次接入账号的补兑全部落定后，标记为已就绪，后续只看全局新码 */
  async finishAccountCatchup (game, uid, accountReady, candidates, settled) {
    if (accountReady || !candidates.length || !settled || scanAborted) return
    await this.markAccountReady(game, uid)
    logger.info(`[自动兑换码] ${GAME_NAME[game]} UID:${uid} 补兑完成，已标记为就绪`)
  }

  /** 构造兑换结果：terminal 决定是否写账本/进基线，notify 决定是否推送 */
  buildRedeemResult (code, status, attempts, message = '') {
    let terminal = TERMINAL_STATUSES.has(status)
    let exhausted = !terminal && attempts >= MAX_RETRY_ATTEMPTS
    return {
      code,
      status,
      message,
      attempts,
      terminal,
      exhausted,
      notify: terminal || attempts === 1 || exhausted
    }
  }

  /** 失败原因文案（群汇总与私聊明细共用） */
  failureReason (failed) {
    let reason = failed.status === 'captcha' ? '验证码未过'
      : failed.status === 'ck_expired' ? 'CK失效'
      : failed.status === 'unknown' ? '结果未知'
      : failed.status === 'device_unavailable' ? '设备不可用'
      : failed.status === 'invalid' ? '无效码待确认'
      : '兑换失败'
    if (failed.exhausted) reason += '（已停止重试）'
    return reason
  }

  /** 判断账号是否为国服；这里只推断区服，不发起请求 */
  isCnAccount (game, uid, ckInfo) {
    let mysApi = new MysApi(uid, ckInfo.ck, { game, device: ckInfo.device_id, log: false })
    return /cn_|_cn/.test(mysApi.server)
  }

  /** B服（渠道服）网页兑换接口不认角色，跳过避免无效请求；用 server 判断与手动兑换（exchange.js）保持一致，避免 uid 首字符误判 */
  isBilibiliAccount (game, uid, ckInfo) {
    if (game !== 'gs' && game !== 'sr') return false
    let mysApi = new MysApi(uid, ckInfo.ck, { game, device: ckInfo.device_id, log: false })
    return (game === 'gs' && mysApi.server === 'cn_qd01') || (game === 'sr' && mysApi.server === 'prod_qd_cn')
  }

  /** 兑换单个码，返回状态 */
  async redeemOne (game, uid, code, ckInfo, deviceId) {
    // 用账号固定设备替换 cookie 里的 _MHYUUID
    let ck = replaceDeviceInCk(ckInfo.ck, deviceId)
    // 构造 MysInfo 需要的伪事件对象（checkCode 会用到 e.game 判断游戏类型）
    let fakeE = { game, uid, user_id: ckInfo.qq, noTips: true }
    let mysInfo = new MysInfo(fakeE)
    mysInfo.uid = uid
    mysInfo.ckUser = {
      ck,
      device: deviceId
    }
    mysInfo.ckInfo = { ck, uid }

    let mysApi = new MysApi(uid, ck, { game, device: deviceId })
    try {
      // 显式传入 deviceId，避免被账号已绑定的 Redis 设备 ID 覆盖
      let res = await mysApi.getData('useCdk', { cdk: code, deviceId })
      if (res === false || !res) {
        logger.info(`[自动兑换码] UID:${uid} 兑换 ${code}：接口无返回`)
        return { status: 'unknown', message: '接口无返回' }
      }
      // checkCode 内部会处理 CK 失效刷新、验证码（geetest/test-nine）等，
      // 遇到 1034/10035 会自动走打码流程（api.yaml 配置 type=0 即 test_nine）
      res = await mysInfo.checkCode(res, 'useCdk', mysApi, { cdk: code, deviceId }, true)
      if (res === false) {
        logger.info(`[自动兑换码] UID:${uid} 兑换 ${code}：验证码或校验未通过`)
        return { status: 'unknown', message: '验证码或校验未通过' }
      }

      let { status, message } = classifyResult(res)

      // 终态判断、账本写入和重试次数由上层 scanAndRedeem 统一处理
      logger.info(`[自动兑换码] UID:${uid} 兑换 ${code}：${STATUS_TEXT[status] || status}${message ? `（${String(message).slice(0, 80)}）` : ''}`)
      return { status, message }
    } finally {
      // CK 自动刷新成功后，本轮后续兑换码复用新 CK，避免反复拿旧 CK 请求和刷新
      if (mysApi.cookie && mysApi.cookie !== ck) {
        ckInfo.ck = mysApi.cookie
        logger.info(`[自动兑换码] UID:${uid} CK 已自动刷新`)
      }
      ckInfo.device_id = deviceId
    }
  }

  /** 账号固定设备 key：同一米游社账号跨游戏共用一个设备 */
  deviceKey (ckInfo, uid) {
    let identity = String(ckInfo.ltuid || `${ckInfo.qq || ''}:${uid}`)
    let hash = crypto.createHash('sha256').update(identity).digest('hex')
    return `genshin:autoExchange:device:${hash}`
  }

  /** 标记该固定设备由自动兑换生成，避免其生成的指纹被误判为用户绑定指纹 */
  deviceSourceKey (ckInfo, uid) {
    return `${this.deviceKey(ckInfo, uid)}:source`
  }

  /** 读取用户通过“绑定设备”写入的 ID、资料、指纹以及指纹对应的设备 */
  async getBoundDeviceState (ckInfo) {
    let ltuid = String(ckInfo.ltuid || MysApi.getLtuid(ckInfo.ck) || '')
    if (!ltuid) return { ltuid: '', id: '', profile: '', fp: '', fpDevice: '' }
    let [genshinId, zzzId, genshinProfile, zzzProfile, genshinFp, zzzFp, genshinFpDevice, zzzFpDevice] = await Promise.all([
      redis.get(`genshin:device_fp:${ltuid}:id`),
      redis.get(`ZZZ:DEVICE_FP:${ltuid}:ID`),
      redis.get(`genshin:device_fp:${ltuid}:bind`),
      redis.get(`ZZZ:DEVICE_FP:${ltuid}:BIND`),
      redis.get(`genshin:device_fp:${ltuid}:fp`),
      redis.get(`ZZZ:DEVICE_FP:${ltuid}:FP`),
      redis.get(`genshin:device_fp:${ltuid}:fp_device`),
      redis.get(`ZZZ:DEVICE_FP:${ltuid}:FP_DEVICE`)
    ])
    return {
      ltuid,
      id: genshinId || zzzId || '',
      profile: genshinProfile || zzzProfile || '',
      fp: genshinFp || zzzFp || '',
      // 指纹来源与 fp 保持一致：genshin 有指纹时用 genshin 的映射，否则用 ZZZ 的
      fpDevice: String((genshinFp ? genshinFpDevice : zzzFpDevice) || '')
    }
  }

  /**
   * 设备优先级（与签到、手动兑换保持一致）：
   * 1. 用户明确绑定的 device_id（配套绑定 device_fp）；
   * 2. 用户绑定资料（包含 device_id 时直接使用，否则使用 CK 原设备 ID）；
   * 3. 自动兑换已生成的固定设备（保持既有账号设备不变）；
   * 4. CK 原设备 ID（插件其它功能也在使用，避免同账号设备不一致）；
   * 5. 以上都没有时生成并保存固定随机设备。
   */
  async getPreferredDeviceId (ckInfo, uid) {
    let state
    try {
      state = await this.getBoundDeviceState(ckInfo)
    } catch (error) {
      // 无法确认绑定状态时不能贸然随机，优先使用 CK 原设备
      logger.warn(`[自动兑换码] UID:${uid} 读取绑定设备失败，使用CK原设备：${error?.message || error}`)
      return ckInfo.device_id || null
    }

    if (!state.ltuid) return ckInfo.device_id || null
    if (state.id) return state.id

    let profileDeviceId = ''
    if (state.profile) {
      try {
        let profile = JSON.parse(state.profile)
        profileDeviceId = String(profile?.device_id || profile?.deviceId || '').trim()
      } catch (error) {
        logger.warn(`[自动兑换码] UID:${uid} 绑定设备资料无法解析：${error?.message || error}`)
      }
    }

    // 用户明确绑定的资料优先于自动兑换生成的固定随机设备，
    // 否则先跑过自动兑换再绑定设备时，会继续用旧随机设备搭配新绑定指纹。
    if (state.profile) {
      if (profileDeviceId) return profileDeviceId
      if (ckInfo.device_id) return ckInfo.device_id
      logger.warn(`[自动兑换码] UID:${uid} 存在绑定设备资料但没有可用device_id，本轮暂缓兑换`)
      return null
    }

    let sourceKey = this.deviceSourceKey(ckInfo, uid)
    let randomSource = ''
    let randomDeviceId = ''
    try {
      [randomSource, randomDeviceId] = await Promise.all([
        redis.get(sourceKey),
        redis.get(this.deviceKey(ckInfo, uid))
      ])
    } catch (error) {
      logger.warn(`[自动兑换码] UID:${uid} 读取自动设备标记失败，使用CK原设备：${error?.message || error}`)
      return ckInfo.device_id || null
    }

    // 自动兑换自己生成的固定设备及其指纹，保持整套随机设备，不与绑定资料混搭。
    // 标记中同时记录设备ID，避免设备 key 被单独删除后复用旧指纹。
    // Redis 没有标记时 get 返回 null，必须先转成字符串再判断。
    let sourceMark = String(randomSource || '')
    let sourceDeviceId = sourceMark.startsWith('random:') ? sourceMark.slice('random:'.length) : ''
    if (randomDeviceId && sourceDeviceId === randomDeviceId) return randomDeviceId

    // source 与设备 key 暂时不一致时，以指纹实际绑定的设备为准
    if (state.fp && state.fpDevice && sourceDeviceId && state.fpDevice === sourceDeviceId) {
      return sourceDeviceId
    }

    // 设备 key 被清理但 source 仍在：继续使用 source 中记录的设备
    if (sourceDeviceId && !randomDeviceId && !state.fpDevice) return sourceDeviceId

    // 指纹/设备 key 能对应上但 source 标记丢失时，恢复标记并继续使用同一设备
    if (state.fp && randomDeviceId && (!state.fpDevice || state.fpDevice === randomDeviceId)) {
      try {
        await redis.set(sourceKey, `random:${randomDeviceId}`)
      } catch (error) {
        logger.warn(`[自动兑换码] UID:${uid} 恢复自动设备标记失败：${error?.message || error}`)
      }
      return randomDeviceId
    }

    // 只有指纹、没有绑定资料和自动设备记录时，沿用 CK 原设备
    if (state.fp) {
      if (ckInfo.device_id) return ckInfo.device_id
      logger.warn(`[自动兑换码] UID:${uid} 存在设备指纹但没有可用device_id，本轮暂缓兑换`)
      return null
    }

    // 没有绑定、没有历史指纹和固定设备时，优先使用 CK 原设备，与签到/手动兑换保持一致
    if (ckInfo.device_id) return ckInfo.device_id

    return await this.getStableDeviceId(ckInfo, uid)
  }

  /** 获取账号固定随机设备；只有确认无绑定信息且 Redis 可用时才使用 */
  async getStableDeviceId (ckInfo, uid) {
    let key = this.deviceKey(ckInfo, uid)
    let sourceKey = this.deviceSourceKey(ckInfo, uid)
    try {
      let saved = await redis.get(key)
      if (saved) {
        await redis.set(sourceKey, `random:${saved}`)
        return saved
      }
      let deviceId = MysUtil.getDeviceGuid()
      let claimed = await redis.set(key, deviceId, { NX: true })
      let current = claimed ? deviceId : await redis.get(key)
      if (!current) return null
      await redis.set(sourceKey, `random:${current}`)
      return current
    } catch (error) {
      // Redis 不可用时无法保证设备固定，本轮不使用一次性随机设备
      logger.warn(`[自动兑换码] UID:${uid} 无法保存固定设备，本轮暂缓兑换：${error?.message || error}`)
      return null
    }
  }

  /** 兑换码基线 key */
  baselineKey (game) {
    return `genshin:autoExchange:baseline:${game}`
  }

  /** 返回已见过的兑换码集合；null 表示尚未建立基线 */
  async getBaseline (game) {
    let raw = await redis.get(this.baselineKey(game))
    if (raw === null) return null
    let codes = JSON.parse(raw)
    if (!Array.isArray(codes)) throw new Error('基线数据格式错误')
    return new Set(codes.map(codeKey).filter(Boolean))
  }

  /** 保存兑换码基线 */
  async saveBaseline (game, codes) {
    try {
      let keys = [...new Set([...codes].map(codeKey).filter(Boolean))]
      await redis.set(this.baselineKey(game), JSON.stringify(keys))
      return true
    } catch (error) {
      logger.error(`[自动兑换码] ${GAME_NAME[game]} 保存兑换码基线失败：${error?.message || error}`)
      return false
    }
  }

  /** 账本 key */
  ledgerKey (game, uid, code) {
    let hash = crypto.createHash('sha256').update(`${game}:${uid}:${codeKey(code)}`).digest('hex')
    return `genshin:autoExchange:done:${hash}`
  }

  async isDone (game, uid, code) {
    try {
      return !!(await redis.get(this.ledgerKey(game, uid, code)))
    } catch (error) {
      logger.warn(`[自动兑换码] 读取兑换账本失败：${error?.message || error}`)
      return null
    }
  }

  async markDone (game, uid, code) {
    try {
      await redis.set(this.ledgerKey(game, uid, code), '1', { EX: LEDGER_TTL })
      return true
    } catch (error) {
      logger.error(`[自动兑换码] 记录账本失败：${error?.message || error}`)
      return false
    }
  }

  /** 单账号兑换任务的下次重试时间 key */
  retryAtKey (game, uid, code) {
    let hash = crypto.createHash('sha256').update(`${game}:${uid}:${codeKey(code)}`).digest('hex')
    return `genshin:autoExchange:retryAt:v2:${attemptEpoch ? `${attemptEpoch}:` : ''}${hash}`
  }

  async getAttempts (game, uid, code) {
    try {
      return Number(await redis.get(this.attemptKey(game, uid, code))) || 0
    } catch (error) {
      logger.warn(`[自动兑换码] UID:${uid} 读取尝试次数失败：${error?.message || error}`)
      return 0
    }
  }

  async isRetryDue (game, uid, code) {
    try {
      let nextAt = Number(await redis.get(this.retryAtKey(game, uid, code))) || 0
      if (nextAt > Date.now()) {
        await this.setNextRetryAt(nextAt)
        return false
      }
      return true
    } catch (error) {
      logger.warn(`[自动兑换码] UID:${uid} 读取重试时间失败，暂缓本次兑换：${error?.message || error}`)
      return false
    }
  }

  async setNextRetryAt (timestamp) {
    try {
      // 优先用本轮缓存值（scanAndRedeem 已读取）；仅在非扫描上下文缓存缺失时回退读 Redis
      let current = this._scanNextRetry !== undefined
        ? this._scanNextRetry
        : (Number(await redis.get(NEXT_RETRY_KEY)) || 0)
      if (!current || timestamp < current) {
        await redis.set(NEXT_RETRY_KEY, String(timestamp))
        this._scanNextRetry = timestamp
      }
    } catch (error) {
      logger.warn(`[自动兑换码] 保存下次重试时间失败：${error?.message || error}`)
    }
  }

  async scheduleRetry (game, uid, code, attempts) {
    let delay = RETRY_DELAYS[Math.min(Math.max(attempts - 1, 0), RETRY_DELAYS.length - 1)]
    let nextAt = Date.now() + delay
    try {
      await redis.set(this.retryAtKey(game, uid, code), String(nextAt), { EX: ATTEMPT_TTL })
      await this.setNextRetryAt(nextAt)
    } catch (error) {
      logger.warn(`[自动兑换码] UID:${uid} 保存重试计划失败：${error?.message || error}`)
    }
  }

  async clearRetryAt (game, uid, code) {
    try {
      await redis.del(this.retryAtKey(game, uid, code))
    } catch (error) {
      logger.warn(`[自动兑换码] 清理重试时间失败：${error?.message || error}`)
    }
  }

  async getFailedRecords () {
    let list = JSON.parse(await redis.get(FAILED_LIST_KEY) || '[]')
    return Array.isArray(list) ? list : []
  }

  async updateFailedRecords (mutator) {
    let operation = failedListWrite.then(async () => {
      let list = await this.getFailedRecords()
      let next = mutator(list)
      await redis.set(FAILED_LIST_KEY, JSON.stringify(next))
      return next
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
      logger.error(`[自动兑换码] 保存失败记录失败：${error?.message || error}`)
      return false
    }
  }

  async hasFailedRecord (game, uid, code) {
    try {
      let list = await this.getFailedRecords()
      return list.some(item => item.game === game && String(item.uid) === String(uid) && codeKey(item.code) === codeKey(code))
    } catch (error) {
      logger.warn(`[自动兑换码] 检查失败记录失败：${error?.message || error}`)
      return false
    }
  }

  async removeFailedRecord (game, uid, code) {
    try {
      await this.updateFailedRecords(list => list.filter(item =>
        !(item.game === game && String(item.uid) === String(uid) && codeKey(item.code) === codeKey(code))
      ))
    } catch (error) {
      logger.warn(`[自动兑换码] 清理失败记录失败：${error?.message || error}`)
    }
  }

  /** 重试计数 key：同一账号+游戏+码；带上纪元，重置后旧计数自动失效 */
  attemptKey (game, uid, code) {
    let hash = crypto.createHash('sha256').update(`${game}:${uid}:${codeKey(code)}`).digest('hex')
    return `genshin:autoExchange:attempt:v2:${attemptEpoch ? `${attemptEpoch}:` : ''}${hash}`
  }

  /** 累计尝试次数；Redis 异常时按首次处理，避免直接放弃 */
  async bumpAttempts (game, uid, code) {
    let key = this.attemptKey(game, uid, code)
    try {
      let count = Number(await redis.incr(key)) || 1
      if (count === 1) await redis.expire(key, ATTEMPT_TTL)
      return count
    } catch (error) {
      logger.warn(`[自动兑换码] 读取重试次数失败，按首次尝试处理：${error?.message || error}`)
      return 1
    }
  }

  /** 从全局基线中移除耗尽失败的兑换码，使其能被下一轮检测重新发现。 */
  async reopenFailedCodes (records) {
    let byGame = new Map()
    for (let item of records) {
      if (!item?.game || !item?.code) continue
      if (!byGame.has(item.game)) byGame.set(item.game, new Set())
      byGame.get(item.game).add(codeKey(item.code))
    }
    for (let [game, codes] of byGame) {
      let baseline = await this.getBaseline(game)
      if (!baseline) continue
      for (let code of codes) baseline.delete(code)
      if (!await this.saveBaseline(game, baseline)) {
        throw new Error(`${GAME_NAME[game] || game} 失败兑换码重新开放时，基线写入失败`)
      }
    }
  }

  /**
   * 重新开放失败任务：从基线移除码、清空失败列表、删除全局重试时间。
   * @param clearKeys 是否同时删除每条记录的 attempt/retryAt 计数键；
   *   若已通过递增 RETRY_EPOCH 让旧计数失效（resetRetry / 打码配置变化），则无需传。
   */
  async reopenAndClearFailed (records, { clearKeys = false } = {}) {
    await this.reopenFailedCodes(records)
    if (clearKeys) {
      await Promise.all(records.flatMap(item => [
        redis.del(this.attemptKey(item.game, item.uid, item.code)),
        redis.del(this.retryAtKey(item.game, item.uid, item.code))
      ]))
    }
    await this.updateFailedRecords(() => [])
    await redis.del(NEXT_RETRY_KEY)
  }

  /**
   * CK 变化（或首次记录）时清空该账号当前的兑换尝试计数：
   * CK 失效/刷新后重新获得重试机会，已耗尽次数的旧码也能再次补兑。
   */
  async resetAttemptsIfCkChanged (game, uid, ckInfo, codes) {
    let ckHash = crypto.createHash('sha256').update(String(ckInfo?.ck || '')).digest('hex')
    let key = `genshin:autoExchange:ck:${game}:${uid}`
    try {
      let prev = await redis.get(key)
      if (prev === ckHash) return
      await Promise.all(codes.flatMap(code => [redis.del(this.attemptKey(game, uid, code)), redis.del(this.retryAtKey(game, uid, code))]))
      if (prev) {
        let failed = await this.getFailedRecords()
        let reopened = failed.filter(item => item.game === game && String(item.uid) === String(uid))
        if (reopened.length) {
          await this.reopenFailedCodes(reopened)
          await this.updateFailedRecords(list => list.filter(item => !(item.game === game && String(item.uid) === String(uid))))
          await Promise.all(reopened.flatMap(item => [
            redis.del(this.attemptKey(game, uid, item.code)),
            redis.del(this.retryAtKey(game, uid, item.code))
          ]))
          logger.info(`[自动兑换码] ${GAME_NAME[game]} UID:${uid} CK 已更新，重新开放 ${reopened.length} 条失败兑换任务`)
        } else {
          logger.info(`[自动兑换码] ${GAME_NAME[game]} UID:${uid} CK 已更新，失败码重试次数已重置`)
        }
      }
      // CK 变化会清除该账号的重试时间，旧的全局最早时间也必须失效，避免阻塞新任务。
      await redis.del(NEXT_RETRY_KEY)
      await redis.set(key, ckHash)
    } catch (error) {
      logger.warn(`[自动兑换码] UID:${uid} 检查 CK 变化失败：${error?.message || error}`)
    }
  }

  accountKey (game, uid) {
    return `genshin:autoExchange:account:${game}:${uid}`
  }

  /** 账号是否已完成首次接入；Redis 异常时按已就绪处理，避免重复补兑历史码 */
  async isAccountReady (game, uid) {
    try {
      return !!(await redis.get(this.accountKey(game, uid)))
    } catch (error) {
      logger.warn(`[自动兑换码] UID:${uid} 读取账号就绪标记失败，按已就绪处理：${error?.message || error}`)
      return true
    }
  }

  async markAccountReady (game, uid) {
    try {
      await redis.set(this.accountKey(game, uid), '1')
      return true
    } catch (error) {
      logger.warn(`[自动兑换码] UID:${uid} 写入账号就绪标记失败：${error?.message || error}`)
      return false
    }
  }

  async markAccountsReady (game, uids) {
    if (!uids.length) return true
    let results = await Promise.all(uids.map(uid => this.markAccountReady(game, uid)))
    return results.every(Boolean)
  }

  /**
   * 每个游戏只执行一次账号状态迁移：
   * 升级/首次运行时把首次启用时快照里已有的账号标记为已就绪，避免它们补兑历史码；
   * 快照之后才绑定的账号不标记，会补兑当前可用码。
   * 快照读取失败时回退为按当前账号全量标记，避免误伤大量老账号。
   */
  async ensureAccountsInitialized (game, uids) {
    let key = `genshin:autoExchange:accounts:${game}`
    try {
      if (await redis.get(key)) return true
    } catch (error) {
      logger.warn(`[自动兑换码] ${GAME_NAME[game]} 读取账号迁移标记失败：${error?.message || error}`)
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
      logger.warn(`[自动兑换码] ${GAME_NAME[game]} 写入账号迁移标记失败：${error?.message || error}`)
      return false
    }
  }

  /** 群聊汇总通知 */
  async sendSummary (summary, biliSkips = {}) {
    // 成功次数按“账号 × 兑换码”统计，同时单独统计涉及多少个码
    let successCount = 0
    let successCodes = new Set()
    let failedAccounts = summary.filter(item => item.failed.length > 0)
    let terminalCounts = { used: 0, expired: 0, invalid: 0 }
    for (let item of summary) {
      for (let result of item.results) {
        if (result.status === 'success') {
          successCount++
          successCodes.add(result.code)
        }
        if (!result.terminal) continue
        if (Object.hasOwn(terminalCounts, result.status)) terminalCounts[result.status]++
      }
    }

    // 按游戏统计账号维度：完成 / 跳过 / 验证码失败 / 账号异常 / 兑换失败
    let gameStats = {}
    for (let item of summary) {
      let game = item.game || 'unknown'
      if (!gameStats[game]) {
        gameStats[game] = { completed: 0, skipped: 0, captcha: 0, accountError: 0, failed: 0 }
      }
      let stats = gameStats[game]
      if (item.skipped) {
        stats.skipped++
        continue
      }
      let statuses = item.results.map(result => result.status)
      if (statuses.includes('success')) {
        stats.completed++
      } else if (statuses.includes('captcha')) {
        stats.captcha++
      } else if (statuses.some(status => ['ck_expired', 'no_role', 'not_eligible'].includes(status))) {
        stats.accountError++
      } else if (statuses.length && statuses.every(status => ['used', 'expired'].includes(status))) {
        stats.skipped++
      } else if (statuses.length) {
        stats.failed++
      }
    }

    let publicLines = ['【自动兑换码】兑换结果汇总']
    publicLines.push(`成功兑换 ${successCount} 次${successCodes.size ? `（涉及 ${successCodes.size} 个兑换码）` : ''}`)
    let terminalParts = []
    if (terminalCounts.used) terminalParts.push(`${terminalCounts.used} 次已兑换`)
    if (terminalCounts.expired) terminalParts.push(`${terminalCounts.expired} 次已过期`)
    if (terminalParts.length) publicLines.push(`另有 ${terminalParts.join('、')}（未计入失败）`)

    publicLines.push('')
    for (let game of AUTO_GAMES) {
      let stat = gameStats[game] || { completed: 0, skipped: 0, captcha: 0, accountError: 0, failed: 0 }
      let biliCount = Number(biliSkips[game]) || 0
      let parts = [
        `完成 ${stat.completed} 个账号`,
        `跳过 ${stat.skipped} 个`,
        `验证码失败 ${stat.captcha} 个`,
        `账号异常 ${stat.accountError} 个`
      ]
      if (stat.failed) parts.push(`兑换失败 ${stat.failed} 个`)
      let bili = biliCount ? `（另有B服账号 ${biliCount} 个已跳过）` : ''
      publicLines.push(`【${GAME_NAME[game]}】${parts.join('，')}${bili}`)
    }

    // 失败按 游戏 -> 原因 归类，群消息直接展示游戏和原因，便于定位
    let byGame = {}
    for (let item of failedAccounts) {
      let gameName = item.gameName || GAME_NAME[item.game] || item.game || '未知游戏'
      if (!byGame[gameName]) byGame[gameName] = {}
      for (let failed of item.failed) {
        let reason = this.failureReason(failed)
        byGame[gameName][reason] = byGame[gameName][reason] || new Set()
        byGame[gameName][reason].add(item.qq)
      }
    }

    if (failedAccounts.length) {
      publicLines.push('')
      publicLines.push('兑换失败明细：')
      for (let gameName of Object.keys(byGame)) {
        publicLines.push(`【${gameName}】`)
        for (let reason of Object.keys(byGame[gameName])) {
          let qqs = [...byGame[gameName][reason]].filter(qq => qq != null && qq !== '').map(String)
          publicLines.push(`${reason}：${qqs.join('、')}`)
        }
      }
    }

    let cfg = Cfg.getConfig('config')
    let groups = cfg.autoExchangePushGroup
    if (!Array.isArray(groups)) groups = groups == null || groups === '' ? [] : [groups]
    let masterQQ = botCfg.masterQQ
    let master = botCfg.master
    let masterList = Array.isArray(masterQQ) ? masterQQ : [masterQQ].filter(Boolean)
    let hasMaster = masterList.length > 0 || Object.keys(master || {}).length > 0

    let publicMsg = publicLines.join('\n')

    // 主人私聊明细：在汇总基础上补充账号 UID、兑换码和接口原文
    let detailLines = [...publicLines]
    if (failedAccounts.length) {
      detailLines.push('')
      detailLines.push('失败明细（账号/兑换码）：')
      for (let item of failedAccounts) {
        let gameName = item.gameName || GAME_NAME[item.game] || item.game || '未知游戏'
        for (let failed of item.failed) {
          let message = failed.message ? `：${String(failed.message).slice(0, 80)}` : ''
          detailLines.push(`【${gameName}】UID:${item.uid}（QQ:${item.qq}）${failed.code}：${this.failureReason(failed)}${message}`)
        }
      }
    }
    let detailMsg = detailLines.join('\n')

    if (groups.length) {
      await sendSignTaskNotice(publicMsg, {
        manual: false,
        groups,
        label: '自动兑换码群推送',
        waitForGroup: () => common.sleep(1000)
      })
      if (hasMaster && failedAccounts.length) {
        await sendSignTaskNotice(detailMsg, {
          manual: false,
          groups: [],
          masterQQ,
          master,
          label: '自动兑换码明细推送'
        })
      }
    } else {
      await sendSignTaskNotice(detailMsg, {
        manual: false,
        groups: [],
        masterQQ,
        master,
        label: '自动兑换码推送'
      })
    }
  }
}
