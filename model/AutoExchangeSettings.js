import Cfg from './Cfg.js'
import { getGenshinConfig } from './GenshinExtras.js'

// 自动兑换的独立配置。存储键 autoExchange（config/autoExchange.yaml）。
// 面板与指令只维护 enabled / games / times / intervalSeconds 四项；
// 其余键原样保留，避免一次开关操作把用户手工设置的其他字段清空。
const FILE = 'autoExchange'
const ALL_GAMES = ['gs', 'sr', 'zzz', 'pet']
const DEFAULT_TIMES = ['10:30', '14:30', '22:30']
const DEFAULT_INTERVAL_SECONDS = 6
const MIN_INTERVAL_SECONDS = 6
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

const DEFAULTS = {
  autoExchangeVerifyRole: true,
  autoExchangeRefreshCk: true,
  autoExchangeNotifyFailure: true,
  autoExchangeAllowUnverified: true,
  autoExchangeDebug: false,
  autoExchangeMaxAttempts: 3,
  autoExchangeRetryIntervals: '5,10',
  autoExchangeConcurrency: 3,
  autoExchangePushGroup: []
}

// 面板仍把行为开关与限流保护写进 config.yaml / genshinExtra.yaml，V2.4 只把调度四项
// （开关、参与游戏、时段、间隔）搬进独立配置。若不从宿主配置回读，面板上这些字段会
// 静默失效——用户改了退避、熔断、共享冷却、诊断、预检、续期等却毫无效果。
const HOST_KEYS = [
  'autoExchangeVerifyRole',
  'autoExchangeRefreshCk',
  'autoExchangeNotifyFailure',
  'autoExchangeAllowUnverified',
  'autoExchangeDebug',
  'autoExchangeMaxAttempts',
  'autoExchangeRetryIntervals',
  'autoExchangeConcurrency',
  'autoExchangePushGroup',
  // 以下为限流保护，值由 AutoExchangePolicy.js 校验并在缺项时补默认值。
  'autoExchangeSrEnable',
  'autoExchangeSrInterval',
  'autoExchangeServiceCooldown',
  'autoExchangeBackoffMinutes',
  'autoExchangeBreakerThreshold',
  'autoExchangeProbe',
  'autoExchangeLimitNotify',
  'autoExchangeDiagnostics'
]

// 独立配置里的短键是手工覆盖项，优先于宿主同名键。
const SHORT_KEYS = {
  autoExchangeVerifyRole: 'verifyRole',
  autoExchangeRefreshCk: 'refreshCk',
  autoExchangeNotifyFailure: 'notifyFailure',
  autoExchangeAllowUnverified: 'allowUnverified',
  autoExchangeDebug: 'debug',
  autoExchangeMaxAttempts: 'maxAttempts',
  autoExchangeRetryIntervals: 'retryIntervals',
  autoExchangeConcurrency: 'concurrency',
  autoExchangePushGroup: 'pushGroup'
}

// 只读宿主配置，绝不同步回写：回写会改动上游文件，且面板保存时本就自行落盘。
function readHost () {
  try {
    const data = getGenshinConfig()
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch {
    return {}
  }
}

function readRaw () {
  // 热加载可能早于 index.js 首次复制模板，此时回落到模板而不是抛错。
  try {
    const data = Cfg.getConfig(FILE)
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    try {
      const data = Cfg.getdef(FILE)
      return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
    } catch {
      return {}
    }
  }
}

// 缺项才回落默认值；显式空数组表示主人取消了全部勾选，必须原样尊重。
function normalizeGames (value) {
  if (value == null || value === '') return [...ALL_GAMES]
  const list = Array.isArray(value) ? value : String(value).split(',')
  return [...new Set(list.map(item => String(item).trim()).filter(item => ALL_GAMES.includes(item)))]
}

// 检测时段至少要有一个，否则码源永远不会被请求；空值按配置错误回落到默认。
function normalizeTimes (value) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(',')
  const times = [...new Set(list.map(item => String(item).trim()).filter(item => TIME_RE.test(item)))]
  return times.length ? times : [...DEFAULT_TIMES]
}

function normalizeInterval (value) {
  const seconds = Number(value)
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_INTERVAL_SECONDS
  return Math.max(MIN_INTERVAL_SECONDS, Math.round(seconds))
}

/** 读持久化配置（面板与指令使用的原始形态）。 */
export function readExchange () {
  const raw = readRaw()
  return {
    enabled: raw.enabled === true,
    games: normalizeGames(raw.games),
    times: normalizeTimes(raw.times),
    intervalSeconds: normalizeInterval(raw.intervalSeconds)
  }
}

/**
 * 写持久化配置。只覆盖本模块管理的四项，其余键原样保留。
 * deviceGenerate 由面板单独提交时才会写入。
 */
export function saveExchange (data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('自动兑换配置格式无效')
  const raw = readRaw()
  const next = {
    ...raw,
    enabled: data.enabled === true,
    games: normalizeGames(data.games),
    times: normalizeTimes(data.times),
    intervalSeconds: normalizeInterval(data.intervalSeconds)
  }
  if (Object.hasOwn(data, 'deviceGenerate')) next.deviceGenerate = data.deviceGenerate === true
  Cfg.setConfig(FILE, next)
  return next
}

/**
 * 运行时配置。字段名与旧版 genshinExtra.yaml 保持一致，调度、限流与报告无需区分来源。
 * 行为开关与限流保护从宿主配置读取（面板仍写在那里），调度四项取独立配置。
 * 限流类字段由 AutoExchangePolicy.js 校验并补默认值，此处只负责把宿主值带出来。
 */
export function exchangeRuntime () {
  const raw = readRaw()
  const stored = readExchange()
  const host = readHost()
  const runtime = { ...DEFAULTS }
  for (const key of HOST_KEYS) {
    const short = SHORT_KEYS[key]
    if (short && Object.hasOwn(raw, short)) runtime[key] = raw[short]
    else if (Object.hasOwn(host, key)) runtime[key] = host[key]
  }
  return {
    ...runtime,
    autoExchangeEnable: stored.enabled,
    autoExchangeGames: stored.games,
    autoExchangeTimes: stored.times,
    autoExchangeInterval: stored.intervalSeconds * 1000,
    // 设备生成默认关闭，关闭时与不含本模块的版本零差异。
    autoExchangeDeviceGenerate: raw.deviceGenerate === true
  }
}

export { ALL_GAMES, DEFAULT_TIMES }
