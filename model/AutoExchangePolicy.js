export const games = { gs: '原神', sr: '崩坏：星穹铁道', zzz: '绝区零', pet: '星布谷地' }

// 面板和调度共用校验规则；旧配置缺项时只补内存默认值。
export const exchangeLimits = {
  autoExchangeSrEnable: {
    label: '星铁自动提交', defaultValue: true,
    help: '关闭只暂停星铁自动提交，总开关开启时仍检测新码并保留队列。与主人暂停命令分别生效。'
  },
  autoExchangeSrInterval: {
    label: '星铁提交间隔（毫秒）', defaultValue: 15000, min: 6000, max: 60000,
    help: '默认 15000 毫秒，允许 6000–60000 的整数。原单码兑换间隔更长时取较长值。'
  },
  autoExchangeServiceCooldown: {
    label: '同游戏共享限流暂停', defaultValue: true,
    help: '默认开启。兑换提交收到 HTTP 429 后，同一游戏的所有账号一起暂停。关闭后只暂停该游戏的对应账号，不缩短已经生效的冷却。'
  },
  autoExchangeBackoffMinutes: {
    label: '连续限流退避（分钟）', defaultValue: '30,60',
    help: '连续收到 HTTP 429 时依次等待的分钟数，默认 30,60。用逗号分隔 1–1440 的整数，后项不可小于前项。服务端要求更长时优先。'
  },
  autoExchangeBreakerThreshold: {
    label: '连续限流熔断次数', defaultValue: 3, min: 2, max: 10,
    help: '连续收到服务端 HTTP 429 达到此次数后停止自动提交，须主人手动恢复。默认 3 次，允许 2–10 的整数，不是单码最大提交次数。'
  },
  autoExchangeProbe: {
    label: '冷却后自动试兑一项', defaultValue: true,
    help: '默认开启。未熔断时，冷却结束后只放行一条正常待兑任务确认恢复。关闭后遇到 HTTP 429 须主人手动恢复，不能提前解除冷却。'
  },
  autoExchangeLimitNotify: {
    label: '限流与熔断私聊提醒', defaultValue: true,
    help: '默认开启。仅私聊首位维护主人，熔断时包含待兑码及有效期提示，绝不发到群里。与批次结果通知分开设置。'
  },
  autoExchangeDiagnostics: {
    label: '详细限流诊断（脱敏）', defaultValue: true,
    help: '默认开启。仅用于限流的详细脱敏诊断，不开启普通任务调试日志，不记录凭据或响应原文。'
  }
}

export function exchangeLimitValue (key, value) {
  const { defaultValue, min, max } = exchangeLimits[key]
  if (typeof defaultValue === 'boolean') return typeof value === 'boolean' ? value : undefined
  if (typeof defaultValue === 'number') {
    const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value
    return Number.isInteger(n) && n >= min && n <= max ? n : undefined
  }
  if (typeof value !== 'string') return
  const tokens = value.split(/[,，]/).map(part => part.trim())
  if (!tokens.every(part => /^\d+$/.test(part))) return
  const minutes = tokens.map(Number)
  if (minutes.some((n, i) => n < 1 || n > 1440 || (i > 0 && n < minutes[i - 1]))) return
  return minutes.join(',')
}

export function exchangePolicy (config) {
  return Object.fromEntries(Object.entries(exchangeLimits).map(([key, spec]) =>
    [key, exchangeLimitValue(key, config[key]) ?? spec.defaultValue]))
}
