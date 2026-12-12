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
