import plugin from '../../../lib/plugins/plugin.js'
import crypto from 'node:crypto'
从 '../../../lib/config/config.js' 导入 botCfg
import common from '../../../lib/common/common.js'
import Cfg from '../model/Cfg.js'
从 '../model/mys/mysApi.js' 导入 MysApi
从 '../model/mys/mysInfo.js' 导入 MysInfo
从 '../model/mys/MysUtil.js' 导入 MysUtil
import { getCnCodes } from '../model/CnCodes.js'
import { getLiveCodes, hasLiveCodes } from '../model/LiveCodes.js'
import { sendSignTaskNotice } from '../model/SignTaskNotice.js'
import { classifyResult, resultMessage, STATUS_TEXT } from '../model/CdkStatus.js'

// =============================================================
// 常量与键值设计
// =============================================================

// 兑换码本账去重：相同账号+游戏+码 只兑换一次（30天）
const LEDGER_TTL = 60 * 60 * 24 * 30
// 总尝试次数默认值：首次兑换1次+失败后重试3次；实际值不用配置覆盖
const DEFAULT_MAX_ATTEMPTS = 4
//默认失败重试间隔（分钟）：第一次失败后5分钟、第二次后10分钟、第三次后15分钟
const DEFAULT_RETRY_INTERVALS = [5, 10, 15]
// 尝试计数/任务保留时间
const TASK_TTL = 60 * 60 * 24 * 30 // 30天，保证Redis重启后恢复未完成任务
// 单账号并发数默认值；实际值可在配置中覆盖
const DEFAULT_ACCOUNT_CONCURRENCY = 3
// 单码兑换的最小间隔，包含随机抖动后也不低于该值，降低风控概率
const MIN_REDEEM_INTERVAL = 5200
// 不检测下，检查在途重试队列的节流间隔（5分钟，避免每分钟轮询Redis）
const RETRY_POLL_INTERVAL = 5 * 60 * 1000

// ---- 码源检测（固定亚洲/上海时区，依赖系统时区） ----
const DETECT_TIMEZONE = 'Asia/Shanghai'
const DEFAULT_CHECK_SLOTS = ['10:30', '14:30', '22:30']
// 竞猜抢占 key：genshin:autoExchange:slot:<date>:<HHmm>；SET NX 保证每天每次竞猜仅一次
const SLOT_KEY_PREFIX = 'genshin:autoExchange:slot'
// 计算关键保留2天，避免无限膨胀，同时覆盖跨日边界
const SLOT_KEY_TTL = 60 * 60 * 48

// ---- 转换任务持久化 ----
// 哈希：field=taskField(game,uid,code)，value=任务 JSON（含原始兑换码）
const TASK_HASH_KEY = 'genshin:autoExchange:tasks'
// 有序集合：member=taskField，score=下次可执行时间（毫秒）；仅到期任务将被处理
const TASK_DUE_KEY = 'genshin:autoExchange:taskDue'
// 单任务分布式锁：避免多个定时任务/多进程同时处理同一条任务
const TASK_LOCK_PREFIX = 'genshin:autoExchange:taskLock:'
const TASK_LOCK_TTL = 15 * 60 // 15分钟，超过则视为死锁自动过渡

// ---- 失败列表 / 兜底状态 ----
const FAILED_LIST_KEY = 'genshin:autoExchange:failedList'
// 当前码源仍提供兑换码（含原始码），供新账号补兑使用；不依赖历史任务
const CURRENT_CODES_KEY = 'genshin:autoExchange:currentCodes'
// 打码配置哈希：变化时自动重置失败码重试次数
const API_HASH_KEY = 'genshin:autoExchange:apiHash'
// 启动账号快照（首次写入后不再覆盖，避免重启导致窗口期账号被误收录）
const SNAPSHOT_KEY = 'genshin:autoExchange:snapshot'

// 扫描任务是否正在运行，防止并发
let scanning = false
// 关闭开关后立即停止当前扫描
let scanAborted = false
// 是否有未完成的在途任务（重启后初始为true，首轮检查无任务后置为false，闲置期零Redis查询）
let hasPendingQueue = true
// 上次非检测时间轮询在途重试队列的时间戳
let lastRetryPollAt = 0
// 多账号并发写任务/失败列表时序列化读改写，避免互相覆盖
let failedListWrite = Promise.resolve()
let taskWrite = Promise.resolve()

const GAME_NAME = { gs: '原神', sr: '崩坏：星穹铁道', zzz: '绝区零', pet: '星布谷地' }
const AUTO_GAMES = ['gs', 'sr', 'zzz', 'pet']
// 明确的终态：成功后无需重试；used/expired/not_eligible/no_role 是账号+码维度的终态
const TERMINAL_STATUSES = new Set(['success', 'used', 'expired', 'invalid', 'not_eligible', 'no_role'])
// 任务状态
const TASK_PENDING = 'pending'
const TASK_RETRY_WAIT = 'retry_wait'
const TASK_DEVICE_WAIT = 'device_wait'
const TASK_DONE = '完成'
const TASK_FAILED = '失败'

function normalizeCode (code) {
  返回 String(code || '').trim()
}

函数 codeKey (code) {
  return normalizeCode(code).toLowerCase()
}

/**
 * 明确识别「设备 ID 无效」的业务错误。
 * 必须结合 MysApi 的实际返回结构：只有获得正常的业务 JSON 响应，且 retcode/message
 * 明确指向设备无效时才返回 true。以下情况一律不判定为设备错误：
 * - 接口无返回 false（HTTP 401/403、网络错误、超时等由 MysApi.getData 返回 false）
 * - CK 登录失败（MysApi.isLoginError）
 * - 验证码（1034/10035）
 * - 风控响应（res.aigis）
 */
function isDeviceInvalidError (res) {
  如果 (!res || typeof res !== 'object') 返回 false
  如果 (res.aigis) 返回 false
  如果 (MysApi.isLoginError(res)) 返回 false
  let retcode = Number(res.retcode)
  如果 ([1034, 10035].includes(retcode)) 返回 false
  let message = resultMessage(res)
  如果 (!message) 返回 false
  // 必须同时出现「设备/device_id」与「无效/失效/非法/异常/不存在」语义
  return /(设备|device[\s_-]*id|uuid).{0,16}(无效|失效|不合法|非法|异常|错误|不存在|invalid|illegal|expired|not\s*(valid|found|exist))|(无效|失效|不合法|非法|异常|错误|不存在|invalid|illegal).{0,16}(设备|device[\s_-]*id|uuid)/i.test(message)
}

/**
 * 替换cookie里的_MHYUUID值，返回新的cookie字符串。
 */
function replaceDeviceInCk (ck, newDeviceId) {
  如果 (!ck) 返回 ck
  if (/;\s*_MHYUUID=/.test(ck)) {
    return ck.replace(/(;\s*_MHYUUID=)[^;]*(;?)/, `$1${newDeviceId}$2`)
  }
  return `${ck.trim()}${ck.trim().endsWith(';') ? '' : ';'} _MHYUUID=${newDeviceId}; `
}

export class autoExchange extends plugin {
  constructor () {
    super({
      名称：'genshin·自动兑换码',
      dsc: '前瞻直播兑换码自动兑换',
      事件：'消息'，
      priority: Cfg.getConfig('config').priority,
      规则：[
        {
          reg: /^#?(开启|关闭|启用|禁用)自动兑换$/,
          fnc: '切换'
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
    // 每分钟触发一次入口：非检测且无途中重试任务时直接内存返回（零Redis查询）；
    // 有在途重试任务时按5分钟节流检查；检测由亚洲/上海的三巨头+Redis抢占严格控制。
    this.task = [
      {
        cron:'0 * * * * ?',
        名称：'自动兑换码定时任务'
        fnc: () => this.autoRedeemTask()
      }
    ]
    // 延迟到自动读取实际实现并读取 CK 之后建立快照账号，关闭功能时不额外读取 CK。
    this.accountSnapshot = null
    this.accountSnapshotReady = null
  }

  // =============================================================
  // 配置读取（默认值与实际代码一致；旧配置不再用于调度）
  // =============================================================

  /** 三个检测（亚洲/上海），旧配置autoExchangeDetectTime不再参与调度 */
  getCheckSlots () {
    let c = this.config || {}
    返回[
      String(c.autoExchangeMorning || DEFAULT_CHECK_SLOTS[0]),
      String(c.autoExchangeAfternoon || DEFAULT_CHECK_SLOTS[1]),
      String(c.autoExchangeEvening || DEFAULT_CHECK_SLOTS[2])
    ]
  }

  getMaxAttempts () {
    let n = Number((this.config || {}).autoExchangeMaxAttempts)
    返回 Number.isFinite(n) && n >= 1 ? Math.min(10, Math.floor(n)) : DEFAULT_MAX_ATTEMPTS
  }

  /** 重试间隔（毫秒），配置单位为分钟 */
  getRetryDelays () {
    let raw = (this.config || {}).autoExchangeRetryIntervals
    let arr = Array.isArray(raw)
      原始
      : String(raw || '').split(',').map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n > 0)
    arr = arr.map(n => Number(n)).filter(n => Number.isFinite(n) && n > 0)
    返回 arr.length ? arr : DEFAULT_RETRY_INTERVALS
  }

  getRetryDelay (attempts) {
    let delays = this.getRetryDelays()
    let minutes = delays[Math.min(Math.max(attempts - 1, 0), delays.length - 1)]
    返回分钟数 * 60 * 1000
  }

  deviceAutoGenerate () {
    return (this.config || {}).autoExchangeDeviceAutoGenerate !== false
  }

  deviceAutoReplace () {
    return (this.config || {}).autoExchangeDeviceAutoReplace !== false
  }

  getDeviceReplaceLimit () {
    let n = Number((this.config || {}).autoExchangeDeviceReplaceLimit)
    如果 n 是有限数且 n >= 0，则返回 5 到 n 的最小值；否则返回 1。
  }

  /** 设备异常检查间隔（毫秒），配置单位为分钟，默认10分钟 */
  getDeviceCheckInterval () {
    let n = Number((this.config || {}).autoExchangeDeviceCheckInterval)
    返回 (Number.isFinite(n) && n > 0 ? n : 10) * 60 * 1000
  }

  // =============================================================
  // 时区与时间（固定 Asia/Shanghai）
  // =============================================================

  /** 取 Asia/Shanghai 当前日期与 HH:mm；不依赖服务器系统时区 */
  getDetectTimeNow (date = new Date()) {
    让 fmt = new Intl.DateTimeFormat('en-GB', {
      时区：DETECT_TIMEZONE，
      年份：'数字'，
      月份：两位数，
      日期：两位数
      小时：两位数，
      分钟：两位数，
      小时周期：'h23'
    })
    let parts = {}
    for (let p of fmt.formatToParts(date)) parts[p.type] = p.value
    let hour = parts.hour === '24' ? '00' : parts.hour
    令 minute = parts.minute
    返回{
      日期：`${parts.year}-${parts.month}-${parts.day}`,
      嗯:`${hour}:${minute}`,
      嗯：`${hour}${minute}`
    }
  }

  /** 判断当前是否命中某个检测命中；命中则返回用于Redis抢占的槽位键 */
  currentSlotKey () {
    let now = this.getDetectTimeNow()
    如果 (!this.getCheckSlots().includes(now.hm)) 返回 null
    返回 `${SLOT_KEY_PREFIX}:${now.date}:${now.hhmm}`
  }

  /**
   * 抢占本赢得检测权：SET NX原子操作，保证同一投标每天只请求一次码源。
   * Redis 不可用时抛出错误，由调用方安全退出，绝不重复请求码源
   * 重启后若已错过该执行（当前HH:mm不再等于任一槽），根本不会进入这里，也不会补做。
   */
  异步 ClaimDetectSlot (slotKey) {
    let claims = await redis.set(slotKey, '1', { NX: true, EX: SLOT_KEY_TTL })
    返回布尔值（已声明）
  }

  // =============================================================
  // 命令入口
  // =============================================================

  /** 开关命令 */
  异步切换() {
    如果 (!this.e.isMaster) {
      return this.e.reply('该命令仅主人可用')
    }
    让启用 = this.e.msg.includes('开启') || this.e.msg.includes('启用')
    let config = Cfg.getConfig('config')
    config.autoExchangeEnable = enabled
    await Cfg.setConfig('config', config)
    this.config = Cfg.getConfig('config')
    scanAborted = !enabled
    如果（已启用）{
      hasPendingQueue = true
      lastRetryPollAt = 0
    }
    return this.e.reply(`自动兑换码已${enabled ? '开启' : '关闭'}`)
  }

  /** 展示重试耗尽的失败列表（仅主人）；包含原始兑换码，便于手动重试 */
  async showFailedList() {
    if (!this.e.isMaster) return this.e.reply('该命令仅主机可用')
    尝试{
      let records = await this.getFailedRecords()
      if (!Array.isArray(records) || !records.length) return this.e.reply('当前没有重试锻炼的锻炼记录')
      letlines = ['【自动兑换失败列表】']
      for (let item of records.slice(-50)) {
        lines.push(`【${GAME_NAME[item.game] || item.game}]QQ:${item.qq || '未知'} UID:${item.uid} 兑换码:${item.code}`)
        lines.push(`原因：${item.message || STATUS_TEXT[item.status] || item.status}（${item.attempts}/${this.getMaxAttempts()} 次）`)
      }
      if (records.length > 50)lines.push(`仅显示最近50条，共${records.length}条`)
      返回 this.e.reply(lines.join('\n'))
    } catch (error) {
      return this.e.reply(`读取失败列表失败：${error?.message || error}`)
    }
  }

  /** 手动重试失败任务：直接使用Redis中保存的原始码源，不依赖码源 */
  async retryFailed() {
    if (!this.e.isMaster) return this.e.reply('该命令仅主机可用')
    if (scanning) return this.e.reply('自动转换任务正在执行，请稍后再试')
    尝试{
      let records = await this.getFailedRecords()
      if (!Array.isArray(records) || !records.length) return this.e.reply('当前没有可重试的失败记录')
      await this.reopenAndClearFailed(records)
      hasPendingQueue = true
      lastRetryPollAt = 0
      return this.e.reply(`已重新加入${records.length}条失败兑换任务，将使用保存的原始兑换码重试`)
    } catch (error) {
      return this.e.reply(`重新加入失败任务失败：${error?.message || error}`)
    }
  }

  /** 手动重置全部重试计数（含途重试）并重新开放失败任务（仅主人） */
  async resetRetry() {
    如果 (!this.e.isMaster) {
      return this.e.reply('该命令仅主人可用')
    }
    if (scanning) return this.e.reply('自动转换任务正在执行，请稍后再试')
    尝试{
      let resetCount = await this.resetInFlightTasks()
      let records = await this.getFailedRecords()
      await this.reopenAndClearFailed(records)
      如果 (resetCount > 0 || records.length > 0) {
        hasPendingQueue = true
        lastRetryPollAt = 0
      }
      return this.e.reply(`已重置${resetCount}条在途任务的重试次数${records.length ?`，重新开放${records.length}条失败任务`: ''}`)
    } catch (error) {
      return this.e.reply(`重置失败：${error?.message || error}`)
    }
  }

  /** 真正重置在途任务（retry_wait/device_wait/pending）的次数与等待；失败列表由reopenAndClearFailed处理 */
  async resetInFlightTasks () {
    let reset = 0
    尝试{
      let fields = await redis.zRangeByScore(TASK_DUE_KEY, '-inf', '+inf')
      如果字段长度不为零，则返回 0
      let raws = await redis.hmGet(TASK_HASH_KEY, fields)
      for (let raw of raws) {
        如果 (!raw) 继续
        让任务
        try { task = JSON.parse(raw) } catch (error) { continue }
        如果 (任务状态 === TASK_DONE || 任务状态 === TASK_FAILED) 则继续
        任务尝试次数 = 0
        task.nextAt = 0
        task.status = TASK_PENDING
        task.lastMessage = ''
        await this.saveTask(task, 0)
        重置++
      }
    } catch (error) {
      logger.warn(`[自动兑换码]重置在途任务失败：${error?.message || error}`)
    }
    返回 重置
  }

  /** 打码配置变化时重新开放失败任务（首次运行不触发） */
  async checkApiConfigChanged () {
    let hash = crypto.createHash('sha256').update(JSON.stringify(Cfg.getConfig('api') || {})).digest('hex')
    尝试{
      let prev = await redis.get(API_HASH_KEY)
      如果（prev && prev !== hash）{
        let failed = await this.getFailedRecords()
        await this.reopenAndClearFailed(failed)
        如果 (failed.length) {
          hasPendingQueue = true
          lastRetryPollAt = 0
        }
        logger.info('[自动兑换码] 打码配置已变化，失败任务已重新开放')
      }
      if (prev !== hash) await redis.set(API_HASH_KEY, hash)
    } catch (error) {
      logger.warn(`[自动兑换码]检查打码配置变化失败：${error?.message || error}`)
    }
  }

  /**完成检查队列中是否未完成（非完成/失败）的在途任务 */
  async hasActiveQueueTasks () {
    let allActive = await redis.zRangeByScore(TASK_DUE_KEY, '-inf', '+inf')
    如果 (!allActive.length) 返回 false
    let raws = await redis.hmGet(TASK_HASH_KEY, allActive)
    返回 raws.some(raw => {
      如果 (!raw) 返回 false
      尝试{
        let t = JSON.parse(raw)
        返回 t.status 不等于 TASK_DONE 且 t.status 不等于 TASK_FAILED
      } catch {
        返回 false
      }
    })
  }

  // =============================================================
  // 定时入口：密集检测 + 频繁任务处理（闲置零 Redis 轮询）
  // =============================================================

  /**
   * 每分钟触发的统一入口：
   * 1) 非检测且无在途重试任务时，纯内存返回（零Redis查询、零CK读取）；
   * 2) 有在途重试任务时，按RETRY_POLL_INTERVAL（5分钟）节流检查队列；
   * 3) 命中亚洲/上海三检测获胜且抢占成功时，请求一次码源；
   * 4) 全部任务处理完毕后自动关闭轮询标记，恢复空闲零轮询
   */
  async autoRedeemTask () {
    this.config = Cfg.getConfig('config')
    如果 (!this.config.autoExchangeEnable) 返回
    如果（扫描）{
      logger.info('[自动兑换码] 上一轮任务尚未完成，跳过本轮')
      返回
    }

    // 1. 纯计算得分（不计算得分且无在途径任务时零 Redis 查询）
    let slotKey = this.currentSlotKey()
    let shouldDetect = false
    如果 (slotKey) {
      尝试{
        shouldDetect = await this.claimDetectSlot(slotKey)
      } catch (error) {
        logger.warn(`[自动兑换码] Redis不可用，跳过本计码源检测：${error?.message || error}`)
        返回
      }
    }

    // 2. 非检测时间段且无在途重试任务：直接退出
    if (!shouldDetect && !hasPendingQueue) 返回

    // 3.未检测到大量但有在途重试任务：按5分钟节流，避免每分钟查Redis
    let now = Date.now()
    如果 (!shouldDetect && now - lastRetryPollAt < RETRY_POLL_INTERVAL) 返回
    lastRetryPollAt = now

    // 4. 读取到期任务；若队列已无在途任务则关闭轮询标记
    let dueTasks = []
    尝试{
      dueTasks = await this.getDueTasks()
      如果 (!dueTasks.length) {
        hasPendingQueue = await this.hasActiveQueueTasks()
      }
    } catch (error) {
      logger.warn(`[自动转换码]读取读取任务失败，本轮跳过：${error?.message || error}`)
      返回
    }

    // 5. 没有新的葡萄检测、也没有强制任务：不读CK、不扫账号、不打工人
    如果 (!shouldDetect && !dueTasks.length) 返回

    扫描 = true
    scanAborted = false
    尝试{
      await this.checkApiConfigChanged()
      let detection = shouldDetect ? await this.detectNewCodes() : {}
      let gotNewCodes = Object.values(detection || {}).some(d => d?.newCodes?.length > 0)
      if (gotNewCodes) hasPendingQueue = true

      await this.runWorkflow(dueTasks, detection)

      // 本轮执行后刷新一次在途任务标记，若全部完成则切回零轮询空闲状态
      尝试{
        hasPendingQueue = await this.hasActiveQueueTasks()
      } catch (error) {
        hasPendingQueue = true
      }
    } catch (error) {
      logger.error(`[自动兑换码]任务执行异常：${error?.message || error}`)
    } finally {
      扫描 = false
    }
  }

  /**
   * 码源检测（持续抢占到时间时调用）：并行抓取各游戏码源，
   * 与新码发现状态对比，保存原始兑换码并写入待执行任务。此阶段不读取CK
   */
  async detectNewCodes () {
    const games = AUTO_GAMES
    const detection = {}
    await Promise.all(games.map(async game => {
      如果 (scanAborted) 返回
      let codes = []
      let rawMap = {} // codeKey -> 原始码
      let cnSuccess = false
      let fetchError = null

      尝试{
        let result = await getCnCodes(game)
        cnSuccess = Boolean(result)
        let unverified = new Set((result?.unverified || []).map(codeKey))
        let allowUnverified = this.config.autoExchangeAllowUnverified !== false
        for (let code of (result?.codes || []).map(normalizeCode).filter(Boolean)) {
          如果 (!allowUnverified && unverified.has(codeKey(code))) 继续
          rawMap[codeKey(code)] = code
        }
        codes = Object.keys(rawMap)
        如果 (!allowUnverified && unverified.size) {
          logger.info(`[自动兑换码] ${GAME_NAME[game]} 已跳过${unverified.size}个未验证兑换码`)
        }
      } catch (error) {
        fetchError = error
        logger.warn(`[自动兑换码] ${GAME_NAME[game]} 国服兑换码获取失败：${error?.message || error}`)
      }

      // 星布谷地暂无官方前瞻直播码，hasLiveCodes 会自动跳过
      如果 (hasLiveCodes(game)) {
        尝试{
          let live = await getLiveCodes(game)
          如果 (live?.codes?.length) {
            logger.info(`[自动兑换码] ${GAME_NAME[game]} 官方前瞻码 ${live.codes.length} 个${live.title ? `（${live.title}）` : ''}`)
            for (let code of live.codes.map(normalizeCode).filter(Boolean)) rawMap[codeKey(code)] = code
            codes = Object.keys(rawMap)
          }
        } catch (error) {
          logger.warn(`[自动兑换码] ${GAME_NAME[game]} 官方前瞻码获取失败：${error?.message || error}`)
        }
      }

      let knownCodes
      尝试{
        knownCodes = await this.getBaseline(game)
      } catch (error) {
        logger.error(`[自动兑换码] ${GAME_NAME[game]} 读取兑换码基线失败：${error?.message || error}`)
        detection[game] = { codes: [], rawMap, knownCodes: null, newCodes: [], unavailable: true }
        返回
      }

      // 首次初始化必须等主码源成功，避免只获取部分官方直播码就建立不完整的基线
      如果 (已知代码 === 为空) {
        如果 (cnSuccess) {
          let saved = await this.saveBaseline(game, Object.keys(rawMap))
          如果（已保存）{
            await this.saveDiscoveredCodes(game, new Set())
            logger.info(`[自动兑换码] ${GAME_NAME[game]} 首次运行，已记录${codes.length}个现有兑换码，不兑换历史码`)
          } else {
            logger.warn(`[自动兑换码] ${GAME_NAME[game]} 首次运行基线写入失败，下次检测重试`)
          }
        } else {
          logger.warn(`[自动兑换码] ${GAME_NAME[game]} 首次运行时主码源不可用，暂不初始化基线`)
        }
        detection[game] = { codes, rawMap, knownCodes: null, newCodes: [], unavailable: false }
        返回
      }

      让发现
      尝试{
        已发现 = await this.getDiscoveredCodes(game)
      } catch (error) {
        logger.error(`[自动兑换码] ${GAME_NAME[game]} 读取待处理兑换码失败：${error?.message || error}`)
        detection[game] = { codes, rawMap, knownCodes, newCodes: [], unavailable: true }
        返回
      }

      // 保存当前码源仍提供的兑换码（含原始码），供新账号补兑使用
      尝试{
        await this.saveCurrentCodes(game, rawMap)
      } catch (error) {
        logger.warn(`[自动兑换码] ${GAME_NAME[game]} 保存当前码源失败：${error?.message || error}`)
      }

      let freshKeys = codes.filter(k => !knownCodes.has(k) && !discovered.has(k))
      let pendingKeys = codes.filter(k => !knownCodes.has(k) && discovered.has(k))
      如果 (freshKeys.length) {
        对于 (let k of freshKeys) discovered.add(k)
        if (!await this.saveDiscoveredCodes(game, discovered)) {
          logger.warn(`[自动兑换码] ${GAME_NAME[game]} 新码发现状态保存失败，本轮仍继续处理`)
        }
        logger.info(`[自动兑换码] ${GAME_NAME[game]} 检测到${freshKeys.length}个新兑换码`)
      }
      detection[game] = {
        代码，
        rawMap，
        knownCodes,
        // 新码统一用原始兑换码（保存原始码，不依赖码源后续是否继续返回）
        newCodes: [...freshKeys, ...pendingKeys].map(k => rawMap[k] || k).filter(Boolean),
        不可用：false
        fetchError
      }
    }))
    返回检测
  }

  /**
   * 工作流程：接着读取 CK -> 账号迁移/CK 变更 -> 生成任务 -> 执行完成任务 -> 汇总通知。
   * 只有存在新码或到期任务时才会进入本方法，因此不会定时扫描全部 CK
   */
  async runWorkflow (dueTasks, detection) {
    const games = AUTO_GAMES
    让我们 cks
    尝试{
      ({ cks } = await Cfg.getcks(true, '', false, games))
      // 账号快照只在功能实际运行时建立，并复用本轮已读取的 CK
      if (!this.accountSnapshotReady) this.accountSnapshotReady = this.loadAccountSnapshot(cks)
    } catch (error) {
      logger.error(`[自动兑换码]读取CK列表失败：${error?.message || error}`)
      返回
    }

    let summary = []
    let biliSkips = {}

    对于（游戏的集合）{
      如果 (scanAborted) 则中断
      let detect = detection[game]
      let gameCks = cks[game] || {}
      let allUidList = Object.keys(gameCks)
      let uidList = allUidList.filter(uid => this.isCnAccount(game, uid, gameCks[uid]))
      如果 (uidList.length !== allUidList.length) {
        logger.info(`[自动兑换码] ${GAME_NAME[game]} 已跳过 ${allUidList.length - uidList.length} 个国际服账号`)
      }
      let biliCount = uidList.filter(uid => this.isBilibiliAccount(game, uid, gameCks[uid])).length
      如果 (biliCount) {
        biliSkips[game] = biliCount
        uidList = uidList.filter(uid => !this.isBilibiliAccount(game, uid, gameCks[uid]))
        logger.info(`[自动兑换码] ${GAME_NAME[game]} 已跳过${biliCount}个B服账号（网页接口不支持，请游戏内兑换）`)
      }

      // 首次基线初始化的游戏只记录历史码，不在此轮兑换
      如果（检测到且 detect.knownCodes 为空）继续

      let accountsInitialized = await this.ensureAccountsInitialized(game, uidList)
      如果 (!accountsInitialized) {
        logger.warn(`[自动兑换码] ${GAME_NAME[game]} 账号就绪状态初始化失败，本轮跳过`)
        继续
      }

      // CK更新：重置重试计数、恢复失败任务、重置device_wait；CK删除：取消未完成任务
      await this.syncCkChanges(game, uidList, gameCks)
      await this.cancelTask​​sForRemovedUids(game, uidList)

      // 新码 -> 为每个现有账号生成持久化的待执行任务（含原始兑换码）
      如果（检测到 && 检测到新代码 && 检测到新代码的长度）{
        for (let code of detect.newCodes) {
          for (let uid of uidList) {
            await this.ensureTask(game, uid, gameCks[uid], code)
          }
        }
        logger.info(`[自动兑换码] ${GAME_NAME[game]} 已将 ${detect.newCodes.length} 个新码写入 ${uidList.length} 个账号的兑换任务`)
      }

      // 新账号补兑：只补兑当前码源仍提供码；迁移老账号已标记就绪，无法历史码补兑
      for (let uid of uidList) {
        如果 (等待 this.isAccountReady(game, uid)) 继续
        let current = await this.getCurrentCodes(game)
        let created = 0
        for (let code of current) {
          如果 (await this.isDone(game, uid, code) === true) 继续
          if (await this.ensureTask(game, uid, gameCks[uid], code)) created++
        }
        await this.markAccountReady(game, uid)
        logger.info(`[自动兑换码] ${GAME_NAME[game]} UID:${uid}首次纳入自动兑换码，补兑${created}个当前可用码`)
      }
    }

    如果 (scanAborted) 返回

    // 取所有预计任务（含本轮刚创建的待处理任务），按账号分组并发执行，账号内串行并限速
    let tasks = await this.getDueTasks()
    如果 (!tasks.length) {
      logger.info('[自动兑换码] 本轮无到期兑换任务')
      返回
    }

    let baseInterval = Math.max(MIN_REDEEM_INTERVAL, Number(this.config.autoExchangeInterval) || 6000)
    let concurrency = Math.max(1, Math.min(8, Number(this.config.autoExchangeConcurrency) || DEFAULT_ACCOUNT_CONCURRENCY))
    let groups = new Map()
    for (let task of tasks) {
      let k = `${task.game}:${task.uid}`
      如果 (!groups.has(k)) groups.set(k, [])
      groups.get(k).push(task)
    }
    let groupKeys = [...groups.keys()]
    let cursor = 0
    let workerCount = Math.min(concurrency, groupKeys.length)
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (!scanAborted) {
        let index = cursor++
        如果 (index >= groupKeys.length) 则跳出循环
        let key = groupKeys[index]
        let [game, uid] = key.split(':')
        let list = groups.get(key)
        let ckInfo = (cks[game] || {})[uid]
        如果 (!ckInfo) {
          // CK 已删除：取消该账号未完成任务
          await this.cancelTask​​sForUids(game, [uid])
          继续
        }
        for (let i = 0; i < list.length; i++) {
          如果 (scanAborted) 则中断
          let item = await this.processTask(list[i], ckInfo)
          如果 (item) summary.push(item)
          如果 (!scanAborted && i < list.length - 1) {
            let jitter = baseInterval * (0.7 + Math.random() * 0.6)
            await common.sleep(Math.max(MIN_REDEEM_INTERVAL, Math.round(jitter)))
          }
        }
      }
    }))

    如果 (scanAborted) {
      logger.info('[自动兑换码] 任务已关闭，本轮中止，未完成的码保留到下次任务')
      返回
    }
    如果 (summary.length) {
      await this.sendSummary(summary, biliSkips)
      logger.info('[自动兑换码] 本轮结束，汇总已推送')
    } else {
      logger.info('[自动兑换码] 本轮结束，无需推送的结果')
    }
  }

  // =============================================================
  // 任务持久化（Redis Hash + 群体集合，支持重启恢复、债务锁）
  // =============================================================

  taskField (game, uid, code) {
    return crypto.createHash('sha256').update(`${game}:${uid}:${codeKey(code)}`).digest('hex')
  }

  async getTask (game, uid, code) {
    尝试{
      let raw = await redis.hGet(TASK_HASH_KEY, this.taskField(game, uid, code))
      返回原始数据？JSON.parse(raw) : null
    } catch (error) {
      logger.warn(`[自动兑换码]读取兑换任务失败：${error?.message || error}`)
      返回 null
    }
  }

  /** 读取所有重定向任务；Redis 不可用由调用方安全处理 */
  async getDueTasks () {
    let fields = await redis.zRangeByScore(TASK_DUE_KEY, '-inf', Date.now())
    如果 (!fields.length) 返回 []
    let raws = await redis.hmGet(TASK_HASH_KEY, fields)
    let tasks = []
    for (let raw of raws) {
      如果 (!raw) 继续
      尝试{
        let task = JSON.parse(raw)
        //终态任务保留在Hash中作为已处理标记，避免重复下被ensureTask重建
        如果 (任务状态 === TASK_DONE || 任务状态 === TASK_FAILED) 则继续
        tasks.push(task)
      } catch (error) {
        logger.warn(`[自动兑换码]解析兑换任务失败：${error?.message || error}`)
      }
    }
    返回任务
  }

  /** 写入任务并设置超时时间；TTL保证长期不主动任务自动清理，Redis重启后仍可恢复 */
  async saveTask (task, dueAt = 0) {
    let field = this.taskField(task.game, task.uid, task.code)
    task.updatedAt = Date.now()
    await redis.hSet(TASK_HASH_KEY, field, JSON.stringify(task))
    await redis.zAdd(TASK_DUE_KEY, { score: Number(dueAt), value: field })
    await redis.expire(TASK_HASH_KEY, TASK_TTL)
    await redis.expire(TASK_DUE_KEY, TASK_TTL)
  }

  async removeTask (task) {
    let field = this.taskField(task.game, task.uid, task.code)
    await redis.hDel(TASK_HASH_KEY, field)
    await redis.zRem(TASK_DUE_KEY, field)
  }

  /** 确保任务存在（新码/新账号补兑），已存在则复用，不消耗已有尝试次数 */
  async ensureTask (game, uid, ckInfo, code) {
    let existing = await this.getTask(game, uid, code)
    如果（存在）则返回 false
    let task = {
      游戏，
      uid: String(uid),
      qq: ckInfo?.qq,
      code: normalizeCode(code), // 保存原始码
      状态：TASK_PENDING，
      尝试次数：0
      下一个位置：0，
      deviceId: '',
      deviceReplaced: 0,
      lastMessage: '',
      createdAt: Date.now()
    }
    await this.saveTask(task, 0)
    返回 true
  }

  /** 单任务循环锁；Redis 不可用返回 false（不执行兑换，不消耗次数） */
  async acquireTaskLock (task) {
    let field = this.taskField(task.game, task.uid, task.code)
    let token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`
    尝试{
      let ok = await redis.set(`${TASK_LOCK_PREFIX}${field}`, token, { NX: true, EX: TASK_LOCK_TTL })
      返回 ok？token：false
    } catch (error) {
      logger.warn(`[自动兑换码]获取任务锁失败，跳过本任务：${error?.message || error}`)
      返回 false
    }
  }

  async releaseTaskLock(task, token) {
    如果 (!token) 返回
    尝试{
      let field = this.taskField(task.game, task.uid, task.code)
      let key = `${TASK_LOCK_PREFIX}${field}`
      如果 (String(await redis.get(key)) === token) await redis.del(key)
    } catch (error) {
      // 锁超时自动过期，释放失败不影响正确性
    }
  }

  // =============================================================
  // 单个任务执行
  // =============================================================

  /** 处理单条任务：加锁 -> 判断终态/重试时间 -> 选择设备 -> 兑换 -> 状态迁移 */
  async processTask (task, ckInfo) {
    let token = await this.acquireTaskLock(task)
    如果 (!token) 返回 null
    尝试{
      // 重新阅读最新任务，避免与并发写入冲突导致的状态回退
      let fresh = await this.getTask(task.game, task.uid, task.code)
      如果 (!fresh || fresh.status === TASK_DONE) 返回 null
      任务 = 新鲜

      // 账本终态：直接清理，不重复兑换
      let done = await this.isDone(task.game, task.uid, task.code)
      如果 (done === true) {
        task.status = TASK_DONE
        await this.saveTask(task, Date.now() + TASK_TTL * 1000)
        返回 null
      }
      if (done === null) return null // Redis 不可用，不执行

      // 设备异常等待：未到检查时间不处理
      如果 (任务状态 === TASK_DEVICE_WAIT 且 任务下次执行时间大于当前日期) 返回 null
      // 重试等待：未到期不处理
      如果 (任务状态 === TASK_RETRY_WAIT 且 任务下次执行时间大于当前日期) 返回 null

      // 已耗尽的次数在队列（异常兜底）：转入失败列表
      如果 (任务尝试次数 >= this.getMaxAttempts()) {
        wait this.failTask​​(task, task.lastMessage || '重试次数已用尽')
        返回 null
      }

      // 设备获取：CK优先复用，必要时生成并写回CK；Redis不可用则暂缓
      let deviceId = await this.getPreferredDeviceId(ckInfo, task.uid)
      如果 (!deviceId) {
        wait this.deferTask(task, '设备不可用', true)
        返回 this.buildTaskResult(task, 'device_unavailable', Number(task.attempts))
      }

      // 兑换，尝试次数 +1（设备异常导致的兑换不计入，见下方分支）
      let attempts = Number(task.attempts) + 1
      让结果
      尝试{
        outcome = await this.redeemOne(task.game, task.uid, task.code, ckInfo, deviceId)
      } catch (error) {
        logger.error(`[自动兑换码] ${GAME_NAME[task.game]} UID:${task.uid} 兑换${task.code} 异常：${error?.message || error}`)
        结果 = { 状态：'未知'，消息：错误？.message || '兑换异常', raw: null }
      }
      task.deviceId = deviceId

      // 设备ID无效：只自动更换有限次数，且更换不占用更换次数
      如果 (outcome.deviceInvalid) {
        let replaced = await this.handleDeviceInvalid(task, ckInfo, outcome)
        if (replaced) return null // 已更换设备并重新排队，本次不计入失败
        wait this.deferTask(task, '设备ID无效，等待检查', true)
        返回 this.buildTaskResult(task, 'device_unavailable', Number(task.attempts))
      }

      let result = this.buildTaskResult(task, outcome.status, attempts, outcome.message)

      如果 (result.terminal) {
        let saved = await this.markDone(task.game, task.uid, task.code)
        如果（已保存）{
          task.status = TASK_DONE
          task.attempts = attempts
          await this.saveTask(task, Date.now() + TASK_TTL * 1000)
          await this.removeFailedRecord(task.game, task.uid, task.code)
        } else {
          // 账本写入失败（Redis 异常）保留任务，下次重试
          wait this.deferTask(task,outcome,outcome.message || '账户本写入失败', false)
        }
        返回结果
      }

      task.attempts = attempts
      task.lastMessage = outcome.message || ''
      如果 (尝试次数 >= this.getMaxAttempts()) {
        // 达到上限：进入失败列表，保留原始兑换码和失败原因，不再自动重试
        await this.failTask​​(task, outcome.message || '')
      } else {
        let delay = this.getRetryDelay(attempts)
        task.status = TASK_RETRY_WAIT
        task.nextAt = Date.now() + delay
        await this.saveTask(task, task.nextAt)
      }
      返回结果
    } finally {
      await this.releaseTaskLock(task, token)
    }
  }

  /** 构造任务结果：终端决定是否写本；通知控制只种群必要通知 */
  buildTaskResult (task, status, attempts, message = '') {
    let terminal = TERMINAL_STATUSES.has(status)
    let max = this.getMaxAttempts()
    let exhausted = !terminal && attempts >= max
    返回{
      代码：task.code
      状态，
      消息，
      尝试，
      终端，
      筋疲力尽，
      QQ：task.QQ，
      uid: task.uid,
      游戏：task.game，
      游戏名称：GAME_NAME[task.game],
      通知：终端 || 尝试次数 === 1 || 已耗尽
    }
  }

  /** 非终态失败：按配置延迟重试，不进入失败列表 */
  async deferTask(task, message, deviceWait) {
    task.lastMessage = message || ''
    如果 (deviceWait) {
      // 设备异常不消耗兑换次数，等待设备检查周期
      task.status = TASK_DEVICE_WAIT
      task.nextAt = Date.now() + this.getDeviceCheckInterval()
    } else {
      task.status = TASK_RETRY_WAIT
      task.nextAt = Date.now() + this.getRetryDelay(Math.max(1, Number(task.attempts)))
    }
    await this.saveTask(task, task.nextAt)
  }

  /** 达到尝试上限：写入失败列表并等待执行队列移除 */
  async failTask​​(task, message) {
    task.status = TASK_FAILED
    task.lastMessage = message || ''
    await this.addFailedRecord({
      游戏：task.game，
      uid: task.uid,
      QQ：task.QQ，
      code: task.code, // 原始转换码
      状态：'失败'
      消息：消息 || '',
      尝试次数：Number(task.attempts) || this.getMaxAttempts()
    })
    // 保留失败的任务作为标记（含原始转换码），移出相反队列，等待手动重试或CK更新恢复
    await this.saveTask(task, Date.now() + TASK_TTL * 1000)
  }

  /** 失败原因文案（群汇总与私聊明细共用） */
  failureReason（失败）{
    让 Reason = failed.status === '验证码' ？ '验证码未过'
      : failed.status === 'ck_expired' ? ‘CK’
        : failed.status === '未知' ? '结果未知'
          : failed.status === 'device_unavailable' ? “设备不可用”
            : failed.status === '无效' ? '无效码待确认'
              ：'兑换失败'
    if (failed.exhausted) Reason += '（已停止重试）'
    返回原因
  }

  // =============================================================
  // 设备ID处理
  // =============================================================

  /** 判断账号是否为国服；这里只推断区服，不发起请求 */
  isCnAccount (game, uid, ckInfo) {
    let mysApi = new MysApi(uid, ckInfo.ck, { game, device: ckInfo.device_id, log: false })
    返回 /cn_|_cn/.test(mysApi.server)
  }

  /** B服（渠道服）网页兑换接口不认角色，跳过避免无效请求 */
  isBilibiliAccount (game, uid, ckInfo) {
    如果 (游戏不等于 'gs' 且游戏不等于 'sr') 返回 false
    let mysApi = new MysApi(uid, ckInfo.ck, { game, device: ckInfo.device_id, log: false })
    返回（游戏 === 'gs' 且 mysApi.server === 'cn_qd01'）||（游戏 === 'sr' 且 mysApi.server === 'prod_qd_cn'）
  }

  /** 转换单个码，返回状态；raw提供设备错误识别，避免把普通请求失败判断为设备无效 */
  async redeemOne (game, uid, code, ckInfo, deviceId) {
    let ck = replaceDeviceInCk(ckInfo.ck, deviceId)
    let fakeE = { game, uid, user_id: ckInfo.qq, noTips: true }
    let mysInfo = new MysInfo(fakeE)
    mysInfo.uid = uid
    mysInfo.ckUser = { ck, device: deviceId }
    mysInfo.ckInfo = { ck, uid }

    let mysApi = new MysApi(uid, ck, { game, device: deviceId })
    let raw = null
    尝试{
      // 显式指定deviceId，避免被账号已绑定的Redis设备ID覆盖
      let res = await mysApi.getData('useCdk', { cdk: code, deviceId })
      如果 (res === false || !res) {
        // HTTP 401/403、网络错误等由MysApi返回false，绝不能判定为设备无效
        logger.info(`[自动兑换码] UID:${uid}兑换${code}：接口无返回`)
        return { status: 'unknown', message: '接口无返回', raw: null, deviceInvalid: false }
      }
      res = await mysInfo.checkCode(res, 'useCdk', mysApi, { cdk: code, deviceId }, true)
      如果 (res === false) {
        logger.info(`[自动兑换码] UID:${uid}兑换${code}：验证码或校验未通过`)
        return { status: 'unknown', message: '验证码或校验未通过', raw: null, deviceInvalid: false }
      }
      raw = res
      let { status, message } = classifyResult(res)
      logger.info(`[自动兑换码] UID:${uid} 兑换 ${code}：${STATUS_TEXT[status] || status}${message ? `（${String(message).slice(0, 80)}）` : ''}`)
      返回{
        状态，
        消息，
        原始数据
        deviceInvalid: isDeviceInvalidError(res)
      }
    } finally {
      // CK自动刷新成功后，本轮后续转换码复用新CK
      如果 (mysApi.cookie && mysApi.cookie !== ck) {
        ckInfo.ck = mysApi.cookie
        logger.info(`[自动兑换码] UID:${uid} CK 已自动刷新`)
      }
      ckInfo.device_id = deviceId
    }
  }

  /** 账号固定设备密钥：同一米游社账号跨游戏共用一个设备 */
  deviceKey (ckInfo, uid) {
    let identity = String(ckInfo.ltuid || `${ckInfo.qq || ''}:${uid}`)
    let hash = crypto.createHash('sha256').update(identity).digest('hex')
    返回 `genshin:autoExchange:device:${hash}`
  }

  deviceSourceKey (ckInfo, uid) {
    返回 `${this.deviceKey(ckInfo, uid)}:source`
  }

  /** 读取用户通过“绑定设备”读取的ID、数据、指纹以及指纹对应的设备 */
  async getBoundDeviceState (ckInfo) {
    let ltuid = String(ckInfo.ltuid || MysApi.getLtuid(ckInfo.ck) || '')
    如果 (!ltuid) 返回 { ltuid: '', id: '', profile: '', fp: '', fpDevice: '' }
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
    返回{
      ltuid，
      id: genshinId || zzzId || '',
      个人资料：genshinProfile || zzzProfile || '',
      fp: genshinFp || zzzFp || '',
      fpDevice: String((genshinFp ? genshinFpDevice : zzzFpDevice) || '')
    }
  }

  /**
   * 设备优先级（与签到、手动兑换一致）：
   * 1. 用户显式绑定的device_id；2. 绑定资料；3. 自动兑换已生成的固定设备；
   * 4. CK原设备ID；5. 以上都没有时按配置生成并保存固定随机设备（写回CK）。
   */
  async getPreferredDeviceId (ckInfo, uid) {
    让状态
    尝试{
      state = await this.getBoundDeviceState(ckInfo)
    } catch (error) {
      logger.warn(`[自动转换码] UID:${uid} 读取绑定设备失败，使用CK原设备：${error?.message || error}`)
      返回 ckInfo.device_id || null
    }

    如果 (!state.ltuid) 返回 ckInfo.device_id || (this.deviceAutoGenerate() ? await this.getStableDeviceId(ckInfo, uid) : null)
    如果 (state.id) 返回 state.id

    let profileDeviceId = ''
    如果 (state.profile) {
      尝试{
        let profile = JSON.parse(state.profile)
        profileDeviceId = String(profile?.device_id || profile?.deviceId || '').trim()
      } catch (error) {
        logger.warn(`[自动兑换码] UID:${uid} 绑定设备数据无法解析：${error?.message || error}`)
      }
    }

    如果 (state.profile) {
      如果 (profileDeviceId) 返回 profileDeviceId
      如果 (ckInfo.device_id) 返回 ckInfo.device_id
      logger.warn(`[自动兑换码] UID:${uid} 存在绑定设备资料但没有可用device_id，本轮暂缓兑换`)
      返回 null
    }

    let sourceKey = this.deviceSourceKey(ckInfo, uid)
    let randomSource = ''
    let randomDeviceId = ''
    尝试{
      [randomSource, randomDeviceId] = await Promise.all([
        redis.get(sourceKey),
        redis.get(this.deviceKey(ckInfo, uid))
      ])
    } catch (error) {
      logger.warn(`[自动转换码] UID:${uid}读取自动设备标记失败，使用CK原设备：${error?.message || error}`)
      返回 ckInfo.device_id || null
    }

    let sourceMark = String(randomSource || '')
    let sourceDeviceId = sourceMark.startsWith('random:') ? sourceMark.slice('random:'.length) : ''
    如果 (randomDeviceId && sourceDeviceId === randomDeviceId) 返回 randomDeviceId
    如果 (state.fp && state.fpDevice && sourceDeviceId && state.fpDevice === sourceDeviceId) 返回 sourceDeviceId
    如果 (sourceDeviceId && !randomDeviceId && !state.fpDevice) 返回 sourceDeviceId
    如果 (state.fp && randomDeviceId && (!state.fpDevice || state.fpDevice === randomDeviceId)) {
      尝试{
        await redis.set(sourceKey, `random:${randomDeviceId}`)
      } catch (error) {
        logger.warn(`[自动兑换码] UID:${uid} 恢复自动设备标记失败：${error?.message || error}`)
      }
      返回随机设备 ID
    }
    如果 (state.fp) {
      如果 (ckInfo.device_id) 返回 ckInfo.device_id
      logger.warn(`[自动兑换码] UID:${uid} 存在设备指纹但没有可用device_id，本轮暂缓兑换`)
      返回 null
    }
    如果 (ckInfo.device_id) 返回 ckInfo.device_id
    如果 (!this.deviceAutoGenerate()) 返回 null
    返回 await this.getStableDeviceId(ckInfo, uid)
  }

  /** 获取/创建账号固定随机设备；Redis不可用时返回null（不生成瞬时设备） */
  async getStableDeviceId (ckInfo, uid) {
    let key = this.deviceKey(ckInfo, uid)
    let sourceKey = this.deviceSourceKey(ckInfo, uid)
    尝试{
      let saved = await redis.get(key)
      如果（已保存）{
        await redis.set(sourceKey, `random:${saved}`)
        返回已保存
      }
      let deviceId = MysUtil.getDeviceGuid()
      let declared = await redis.set(key, deviceId, { NX: true })
      let current = claims ? deviceId : await redis.get(key)
      如果 (!current) 返回 null
      await redis.set(sourceKey, `random:${current}`)
      // 生成后写回 CK，保证后续签到/兑换使用一致的设备信息
      await this.writeDeviceToCk(ckInfo, current)
      返回当前
    } catch (error) {
      logger.warn(`[自动兑换码] UID:${uid} 无法保存固定设备，本轮暂缓兑换：${error?.message || error}`)
      返回 null
    }
  }

  /**
   * 显式识别到设备ID无效时的处理：
   * - 允许自动更换时，在上限内生成新设备并写回CK，任务重新排队，不消耗占用次数；
   * - 超过上限或关闭自动交换时返回 false，由调用方转入 device_wait。
   */
  async handleDeviceInvalid (task, ckInfo, outcome) {
    如果 (!this.deviceAutoReplace()) 返回 false
    如果 (任务设备替换次数 || 0) >= this.getDeviceReplaceLimit()) 返回 false
    let newDevice = MysUtil.getDeviceGuid()
    尝试{
      let key = this.deviceKey(ckInfo, task.uid)
      let sourceKey = this.deviceSourceKey(ckInfo, task.uid)
      await redis.set(key, newDevice)
      await redis.set(sourceKey, `random:${newDevice}`)
    } catch (error) {
      logger.warn(`[自动兑换码] UID:${task.uid} 保存新设备失败，转入设备等待：${error?.message || error}`)
      返回 false
    }
    // 写回CK，并同步本轮ckInfo引用，使同账号其他任务立即使用新设备
    let wrote = await this.writeDeviceToCk(ckInfo, newDevice)
    task.deviceId = newDevice
    task.deviceReplaced = Number(task.deviceReplaced || 0) + 1
    task.lastMessage = '设备ID无效，已自动更换'
    task.status = TASK_PENDING
    task.nextAt = 0
    await this.saveTask(task, 0)
    logger.info(`[自动转换码] UID:${task.uid} 设备 ID 无效，已自动更换第 ${task.deviceReplaced} 次${wrote ? '并写回CK' : '（写回CK失败）'}`)
    返回 true
  }

  /** 将设备 ID 写回 CK 数据库（MysUsers.device），失败不影响兑换主流程 */
  async writeDeviceToCk (ckInfo, deviceId) {
    如果 (!deviceId || !ckInfo) 返回 false
    ckInfo.device_id = deviceId
    ckInfo.ck = replaceDeviceInCk(ckInfo.ck, deviceId)
    let ltuid = String(ckInfo.ltuid || MysApi.getLtuid(ckInfo.ck) || '')
    如果 (!ltuid) 返回 false
    尝试{
      让 { 默认：MysUser } =等待导入（'../model/mys/MysUser.js'）
      let mys = await MysUser.create(ltuid)
      如果 (!mys || !mys.db) 返回 false
      mys.setCkData({ device: deviceId })
      await mys.save()
      返回 true
    } catch (error) {
      logger.warn(`[自动兑换码]写回设备到CK失败：${error?.message || error}`)
      返回 false
    }
  }

  // =============================================================
  // 码源当前码 / 基线 / 账本
  // =============================================================

  currentCodesKey (game) {
    返回 `${CURRENT_CODES_KEY}:${game}`
  }

  /** 保存当前码源仍提供的兑换码：value 为 { codeKey: 原始兑换码 } */
  async saveCurrentCodes (game, rawMap) {
    await redis.set(this.currentCodesKey(game), JSON.stringify(rawMap || {}), { EX: TASK_TTL })
  }

  /** 当前码源仍提供原始兑换码列表 */
  async getCurrentCodes (game) {
    尝试{
      let raw = await redis.get(this.currentCodesKey(game))
      let obj = raw ? JSON.parse(raw) : {}
      返回 Object.values(obj || {}).map(normalizeCode).filter(Boolean)
    } catch (error) {
      logger.warn(`[自动兑换码] ${GAME_NAME[game]} 读取当前码源失败：${error?.message || error}`)
      返回 []
    }
  }

  discoverKey (game) {
    返回 `genshin:autoExchange:discovered:${game}`
  }

  async getDiscoveredCodes (game) {
    let raw = await redis.get(this.discoveredKey(game))
    如果 (!raw) 返回新的 Set()
    let codes = JSON.parse(raw)
    if (!Array.isArray(codes)) throw new Error('待处理兑换码数据格式错误')
    返回新的 Set(codes.map(codeKey).filter(Boolean))
  }

  async saveDiscoveredCodes (game, codes) {
    尝试{
      let normalized = [...new Set([...codes].map(codeKey).filter(Boolean))]
      await redis.set(this.discoveredKey(game), JSON.stringify(normalized))
      返回 true
    } catch (error) {
      logger.error(`[自动兑换码] ${GAME_NAME[game]} 保存待处理兑换码失败：${error?.message || error}`)
      返回 false
    }
  }

  baselineKey (game) {
    返回 `genshin:autoExchange:baseline:${game}`
  }

  async getBaseline (game) {
    let raw = await redis.get(this.baselineKey(game))
    如果 (raw === null) 返回 null
    let codes = JSON.parse(raw)
    if (!Array.isArray(codes)) throw new Error('基线数据格式错误')
    返回新的 Set(codes.map(codeKey).filter(Boolean))
  }

  async saveBaseline (game, codes) {
    尝试{
      let keys = [...new Set([...codes].map(codeKey).filter(Boolean))]
      await redis.set(this.baselineKey(game), JSON.stringify(keys))
      返回 true
    } catch (error) {
      logger.error(`[自动兑换码] ${GAME_NAME[game]} 保存兑换码基线失败：${error?.message || error}`)
      返回 false
    }
  }

  ledgerKey（游戏，uid，代码）{
    let hash = crypto.createHash('sha256').update(`${game}:${uid}:${codeKey(code)}`).digest('hex')
    返回 `genshin:autoExchange:done:${hash}`
  }

  async isDone (game, uid, code) {
    尝试{
      返回 !!(await redis.get(this.ledgerKey(game, uid, code)))
    } catch (error) {
      logger.warn(`[自动兑换码]读取兑换码本失败：${error?.message || error}`)
      返回 null
    }
  }

  async markDone (game, uid, code) {
    尝试{
      await redis.set(this.ledgerKey(game, uid, code), '1', { EX: LEDGER_TTL })
      返回 true
    } catch (error) {
      logger.error(`[自动兑换码]记录账本失败：${error?.message || error}`)
      返回 false
    }
  }

  // =============================================================
  // 失败列表（串行化读改写）
  // =============================================================

  async getFailedRecords () {
    let list = JSON.parse(await redis.get(FAILED_LIST_KEY) || '[]')
    返回 Array.isArray(list) ? list : []
  }

  异步更新失败记录（mutator）{
    let operation = failedListWrite.then(async () => {
      let list = await this.getFailedRecords()
      let next = mutator(list)
      await redis.set(FAILED_LIST_KEY, JSON.stringify(next))
      返回 下一页
    })
    failedListWrite = operation.catch(() => {})
    返回操作
  }

  async addFailedRecord (record) {
    尝试{
      await this.updateFailedRecords(list => {
        let key = `${record.game}:${record.uid}:${codeKey(record.code)}`
        let index = list.findIndex(item => `${item.game}:${item.uid}:${codeKey(item.code)}` === key)
        let entry = { ...record, failedAt: Date.now() }
        如果 (index >= 0) list[index] = entry
        否则 list.push(entry)
        返回列表
      })
      返回 true
    } catch (error) {
      logger.error(`[自动兑换码]保存失败记录失败：${error?.message || error}`)
      返回 false
    }
  }

  async hasFailedRecord (game, uid, code) {
    尝试{
      let list = await this.getFailedRecords()
      返回 list.some(item => item.game === game && String(item.uid) === String(uid) && codeKey(item.code) === codeKey(code))
    } catch (error) {
      logger.warn(`[自动兑换码]检查失败记录失败：${error?.message || error}`)
      返回 false
    }
  }

  async removeFailedRecord (game, uid, code) {
    尝试{
      await this.updateFailedRecords(list => list.filter(item =>
        !(item.game === game && String(item.uid) === String(uid) && codeKey(item.code) === codeKey(code))
      ))
    } catch (error) {
      logger.warn(`[自动兑换码]清理失败记录失败：${error?.message || error}`)
    }
  }

  /** 使用失败记录中的原始重建任务（手动重试/CK更新恢复） */
  async openFailedRecords (records) {
    for (let item of records) {
      如果 (!item?.game || !item?.uid || !item?.code) 继续
      let task = await this.getTask(item.game, item.uid, item.code)
      如果（任务 && 任务状态 !== TASK_FAILED）继续
      let rebuilt = task || {
        游戏：item.game，
        uid: String(item.uid),
        qq: item.qq,
        代码：normalizeCode(item.code)
        deviceReplaced: 0,
        createdAt: Date.now()
      }
      重建状态 = 任务待处理
      重建尝试次数 = 0
      重建.nextAt = 0
      rebuilt.lastMessage = ''
      await this.saveTask(rebuilt, 0)
    }
  }

  /** 重新开放失败任务：重建任务、清空失败列表 */
  async openAndClearFailed (records) {
    await this.reopenFailedRecords(records)
    await this.updateFailedRecords(() => [])
  }

  // =============================================================
  // CK 更新/删除：任务恢复与取消
  // =============================================================

  /**
   * CK 变化时：
   * - 重置该账号所有未完成任务的重试计数与设备等待状态；
   * - 重新检查失败列表，把该账号的失败任务重新排队；
   * - CK更新后自动重新检查device_wait任务。
   */
  async syncCkChanges (game, uidList, gameCks) {
    for (let uid of uidList) {
      let ckInfo = gameCks[uid]
      // 设备ID写回会改变CK中的_MHYUUID，但不是用户主动更新CK。
      // hash前清除设备字段，避免被误判为「CK更新」而重置次数、重置失败任务。
      let ckForHash = String(ckInfo?.ck || '').replace(/(?:^|;)\s*_MHYUUID=[^;]*/gi, '')
      let ckHash = crypto.createHash('sha256').update(ckForHash).digest('hex')
      let key = `genshin:autoExchange:ck:${game}:${uid}`
      尝试{
        let prev = await redis.get(key)
        如果 (prev === ckHash) 继续
        // 首次记录CK不算「更新」，只记录hash，不重置任务，避免错误提前执行
        如果 (!prev) {
          await redis.set(key, ckHash)
          继续
        }
        let fields = await redis.zRangeByScore(TASK_DUE_KEY, '-inf', '+inf')
        let raws = fields.length ? await redis.hmGet(TASK_HASH_KEY, fields) : []
        for (let raw of raws) {
          如果 (!raw) 继续
          让任务
          try { task = JSON.parse(raw) } catch (error) { continue }
          如果 (task.game !== game || String(task.uid) !== String(uid)) 继续
          如果 (任务状态 === TASK_DONE) 继续
          // 重置尝试次数与等待时间，使耗尽次数的任务也可以重新处理
          任务尝试次数 = 0
          task.nextAt = 0
          task.status = TASK_PENDING
          task.lastMessage = ''
          await this.saveTask(task, 0)
        }
        // 重新检查该账号失败列表
        let failed = (await this.getFailedRecords()).filter(item => item.game === game && String(item.uid) === String(uid))
        如果 (failed.length) {
          await this.reopenFailedRecords(failed)
          await this.updateFailedRecords(list => list.filter(item => !(item.game === game && String(item.uid) === String(uid))))
          logger.info(`[自动兑换码] ${GAME_NAME[game]} UID:${uid} CK 已更新，重新开放${failed.length}条失败兑换任务`)
        } 否则如果（prev）{
          logger.info(`[自动兑换码] ${GAME_NAME[game]} UID:${uid} CK已更新，重试统计已重置`)
        }
        await redis.set(key, ckHash)
      } catch (error) {
        logger.warn(`[自动兑换码] UID:${uid}检查CK变化失败：${error?.message || error}`)
      }
    }
  }

  /** CK 删除：取消该账号所有未完成任务（从 Hash 和队列删除） */
  async cancelTask​​sForRemovedUids (game, uidList) {
    let alive = new Set(uidList.map(String))
    尝试{
      let fields = await redis.zRangeByScore(TASK_DUE_KEY, '-inf', '+inf')
      如果 (!fields.length) 返回
      let raws = await redis.hmGet(TASK_HASH_KEY, fields)
      for (let i = 0; i < fields.length; i++) {
        如果 (!raws[i]) 继续
        让任务
        try { task = JSON.parse(raws[i]) } catch (error) { continue }
        如果 (task.game !== game || alive.has(String(task.uid))) 继续
        await redis.hDel(TASK_HASH_KEY, fields[i])
        await redis.zRem(TASK_DUE_KEY, fields[i])
        await redis.del(`genshin:autoExchange:ck:${game}:${task.uid}`)
      }
    } catch (error) {
      logger.warn(`[自动兑换码] ${GAME_NAME[game]} 清理已删除CK任务失败：${error?.message || error}`)
    }
  }

  async cancelTask​​sForUids (game, uids) {
    for (let uid of uids) {
      尝试{
        let fields = await redis.zRangeByScore(TASK_DUE_KEY, '-inf', '+inf')
        如果 (!fields.length) 继续
        let raws = await redis.hmGet(TASK_HASH_KEY, fields)
        for (let i = 0; i < fields.length; i++) {
          如果 (!raws[i]) 继续
          让任务
          try { task = JSON.parse(raws[i]) } catch (error) { continue }
          如果 (task.game === game && String(task.uid) === String(uid)) {
            await redis.hDel(TASK_HASH_KEY, fields[i])
            await redis.zRem(TASK_DUE_KEY, fields[i])
          }
        }
      } catch (error) {
        logger.warn(`[自动兑换码] UID:${uid} 取消任务失败：${error?.message || error}`)
      }
    }
  }

  // =============================================================
  // 新账号迁移（保留原有快照机制）
  // =============================================================

  /**
   * 读取第一次实际运行时的快照；返回 null 表示快照不可用，迁移时回退为按当前账号全量标记。
   */
  async loadAccountSnapshot (currentCks = null) {
    尝试{
      let saved = await redis.get(SNAPSHOT_KEY)
      如果（已保存）{
        let snapshot = JSON.parse(saved)
        如果（快照 && 快照类型 === '对象'）{
          this.accountSnapshot = snapshot
          返回快照
        }
      }
    } catch (error) {
      logger.warn(`[自动转换码]启动读取快照失败，将重新抓取：${error?.message || error}`)
    }

    let snapshot = null
    尝试{
      let cks = currentCks
      if (!cks) ({ cks } = await Cfg.getcks(true, '', false, AUTO_GAMES))
      let captured = {}
      令总计 = 0
      for (let game of AUTO_GAMES) {
        captured[game] = Object.keys(cks[game] || {})
        总计 += 捕获[游戏].长度
      }
      如果（总数 > 0）{
        快照 = 已捕获
        尝试{
          await redis.set(SNAPSHOT_KEY, JSON.stringify(captured), { NX: true })
          let stored = await redis.get(SNAPSHOT_KEY)
          如果（已存储）{
            尝试{
              let parsed = JSON.parse(stored)
              如果（已解析且解析后的类型为'对象'），则快照 = 已解析
            } catch (error) {
              // 已有快照损坏时保留本次抓取结果
            }
          }
        } catch (error) {
          logger.warn(`[自动转换码]保存启动快照失败，本轮使用内存快照：${error?.message || error}`)
        }
      }
    } catch (error) {
      logger.warn(`[自动兑换码]账号读取失败，首次迁移按当前账号处理：${error?.message || error}`)
    }
    this.accountSnapshot = snapshot
    返回快照
  }

  accountKey（游戏，uid）{
    返回 `genshin:autoExchange:account:${game}:${uid}`
  }

  async isAccountReady (game, uid) {
    尝试{
      返回 !!(await redis.get(this.accountKey(game, uid)))
    } catch (error) {
      logger.warn(`[自动兑换码] UID:${uid} 读取账号已完成标记失败，按已完成处理：${error?.message || error}`)
      返回 true
    }
  }

  async markAccountReady (game, uid) {
    尝试{
      await redis.set(this.accountKey(game, uid), '1')
      返回 true
    } catch (error) {
      logger.warn(`[自动兑换码] UID:${uid} 写入账号已标记失败：${error?.message || error}`)
      返回 false
    }
  }

  async markAccountsReady (game, uids) {
    如果 (!uids.length) 返回 true
    let results = await Promise.all(uids.map(uid => this.markAccountReady(game, uid)))
    返回 results.every(Boolean)
  }

  /**每个游戏只执行一次账号状态迁移，避免升级后老账号被大量补兑历史兑换码*/
  async ensureAccountsInitialized (game, uids) {
    let key = `genshin:autoExchange:accounts:${game}`
    尝试{
      如果 (await redis.get(key)) 返回 true
    } catch (error) {
      logger.warn(`[自动兑换码] ${GAME_NAME[game]} 读取账号迁移标记失败：${error?.message || error}`)
      返回 false
    }

    let snapshot = this.accountSnapshot
    如果 (this.accountSnapshotReady) {
      尝试{
        snapshot = await this.accountSnapshotReady
      } catch (error) {
        snapshot = null
      }
    }

    let toMark = uids
    如果（快照）{
      let existing = new Set(snapshot[game] || [])
      toMark = uids.filter(uid => existing.has(uid))
      let lateCount = uids.length - toMark.length
      如果（lateCount > 0）{
        logger.info(`[自动兑换码] ${GAME_NAME[game]} 检测到${lateCount}个升级后新绑定账号，将补兑当前可用码`)
      }
    }

    let marked = await this.markAccountsReady(game, toMark)
    如果 (!marked) 返回 false
    尝试{
      await redis.set(key, '1')
      返回 true
    } catch (error) {
      logger.warn(`[自动兑换码] ${GAME_NAME[game]} 读取账号迁移标记失败：${error?.message || error}`)
      返回 false
    }
  }

  // =============================================================
  // 通知：只保留成功/失败/跳过，不泄露 CK/Cookie/设备/敏感信息
  // =============================================================

  async sendSummary (summary, biliSkips = {}) {
    //summary中是buildTaskResult的擦拭任务结果；只统计notify的结果，避免中间重试被重复计数
    let successCount = 0
    let failCount = 0
    let skipCount = 0
    let byGame = {}
    let reasons = {}
    // 这些状态属于「码已处理/不可兑换」，归入跳过，不算失败
    let SKIP_STATUSES = ['used', 'expired', 'invalid', 'not_eligible', 'no_role']
    for (let item of summary) {
      如果 (!item || !item.notify) 继续
      let game = item.game || 'unknown'
      if (!byGame[game]) byGame[game] = { success: 0, failed: 0, skipped: 0 }
      如果 (item.status === '成功') {
        successCount++
        byGame[game].success++
      } else if (SKIP_STATUSES.includes(item.status)) {
        skipCount++
        byGame[game].skipped++
      } else {
        failCount++
        byGame[game].failed++
        let reason = this.failureReason(item)
        reasons[reason] = (reasons[reason] || 0) + 1
      }
    }

    letlines = ['【自动兑换码】兑换结果']
    lines.push(`成功${successCount}次，失败${failCount}次，跳过${skipCount}次`)
    for (let game of AUTO_GAMES) {
      let s = byGame[game]
      如果 (!s) 继续
      let bili = Number(biliSkips[game]) || 0
      lines.push(`【${GAME_NAME[game]}】成功${s.success}，失败${s.failed}，跳过${s.skipped}${bili ? `（B服${bili}个已跳过）` : ''}`)
    }
    // 失败按原因归类，只展示原因与次数，不含 UID/QQ/兑换码/接口原文等敏感信息
    let reasonParts = Object.keys(reasons).map(reason => `${reason} ${reasons[reason]} 次`)
    if (reasonParts.length) lines.push(`失败原因：${reasonParts.join('、')}`)

    let msg = lines.join('\n')
    let cfg = Cfg.getConfig('config')
    let groups = cfg.autoExchangePushGroup
    如果 (!Array.isArray(groups)) groups = groups == null || groups === '' ? [] : [groups]
    let masterQQ = botCfg.masterQQ
    let master = botCfg.master

    如果 (groups.length) {
      await sendSignTaskNotice(msg, {
        手动：否，
        组，
        标签：'自动兑换码群推送'
        waitForGroup: () => common.sleep(1000)
      })
    } else {
      await sendSignTaskNotice(msg, {
        手动：否，
        组：[],
        masterQQ，
        主控单元，
        标签：'自动兑换码推送'
      })
    }
  }
}
