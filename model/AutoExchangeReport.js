import { games, phases, states, reason } from './AutoExchangeIncidents.js'
import { STATUS_TEXT, maskUid } from './AutoExchangeResult.js'

const timeFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium' })
const when = n => n && Number.isFinite(n) && Math.abs(n) <= 8640000000000000 ? timeFmt.format(n) : '—'
const maskQQ = qq => `${qq.slice(0, 2)}****${qq.slice(-2)}`
const validQQ = id => /^[1-9]\d{4,11}$/.test(String(id))
const list = value => Array.isArray(value) ? value : value == null ? [] : [value]
const gameName = key => Object.hasOwn(games, key) ? games[key] : '未知游戏'
const latest = row => row.events.at(-1)
const statusLine = e => `${phases[e.phase]} HTTP:${e.http ?? '-'} retcode:${e.retcode ?? '-'} ${reason(e).replace(/^HTTP 429 /, '')}`
const tries = e => `提交:${e.attempts}/${e.max}${e.checks ? ` · 预检失败:${e.checks}/${e.max}` : ''}`
const retryTime = row => row.manual ? ' · 已熔断，需主人恢复' : ['retry', 'deferred'].includes(row.state) ? ` · 最早重试:${row.nextAt ? when(row.nextAt) : '待调度'}` : ''
const isFailure = row => row.state === 'stopped' || row.state === 'verify'

// 一份完整报告只允许送给配置中的首位维护主人。保留其机器人映射，不使用其他主人的回退链。
export function maintenanceTarget (cfg) {
  const mappings = Object.entries(cfg.master || {})
  const id = [...list(cfg.masterQQ), ...mappings.flatMap(([, ids]) => list(ids))].find(validQQ)
  if (!id) return null
  const master = Object.fromEntries(mappings.filter(([, ids]) => list(ids).some(v => String(v) === String(id)))
    .map(([bot]) => [bot, [id]]))
  return { masterQQ: [id], master }
}

// 发送适配器的原始错误可能含目标号码、消息正文和请求参数。
export const noticeLog = { warn: () => logger.warn('[自动兑换码] 通知发送失败，请检查机器人及接收对象') }

export function traceIncident (row, storage) {
  const e = latest(row)
  const level = isFailure(row) || storage === '写入失败' ? 'error' : row.state === 'retry' ? 'warn' : 'info'
  const q = row.qqs.map(maskQQ).join('、') || '未核实'
  const state = row.state === 'recovered' ? `已恢复 · ${STATUS_TEXT[row.resolution]}（上次异常：${statusLine(e)}）最终提交:${row.finalAttempts}` : `${statusLine(e)} ${states[row.state]} ${tries(e)}`
  logger[level](`[自动兑换码][${gameName(row.game)}][${row.id}] QQ:${q} UID:${maskUid(row.uid)} ${state}${retryTime(row)} 记录:${storage}`)
}

function groupBy (rows, key) {
  const groups = new Map()
  for (const row of rows) {
    const id = key(row)
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(row)
  }
  return groups
}

export function incidentTotals (rows) {
  const failures = rows.filter(isFailure)
  const users = new Set(failures.map(r => `${r.game}:${r.uid}`))
  const qqs = new Set(failures.flatMap(r => r.qqs))
  const counts = [...groupBy(rows, r => r.state)].map(([key, values]) => `${states[key]} ${values.length}`).join(' · ')
  const details = [...groupBy(failures, r => r.game)].map(([game, values]) => {
    const causes = [...groupBy(values, r => reason(latest(r)))].map(([cause, items]) => `${cause} × ${items.length}`)
    return `${gameName(game)} ${values.length} 项：${causes.join('、')}`
  })
  return [`失败 ${failures.length} 项 · 涉及 ${users.size} 个角色 · 关联 ${qqs.size} 个 QQ`, counts, ...details].filter(Boolean)
}

export function traceRound (items) {
  const rows = items.map(item => item.incident).filter(Boolean)
  const success = items.filter(i => i.status === 'success').length
  const used = items.filter(i => i.status === 'used').length
  const skipped = items.filter(i => ['invalid', 'expired', 'not_eligible', 'no_role'].includes(i.status)).length
  logger[rows.some(r => !r.closedAt) ? 'warn' : 'info'](`[自动兑换码][本轮汇总] 处理 ${items.length} 项 · 成功 ${success} · 已兑换 ${used} · 跳过 ${skipped} · ${incidentTotals(rows).join(' | ')}`)
}

// 没有可用的浏览器时，自动推送只给脱敏摘要，不把完整账号交给可能回显正文的推送通道。
export function safeDigest (rows) {
  return [...incidentTotals(rows), ...rows.slice(0, 12).map(row =>
    `${row.id} ${gameName(row.game)} UID:${maskUid(row.uid)} ${statusLine(latest(row))} ${tries(latest(row))}`),
  '仅首位维护主人可私聊发送 #自动兑换失败列表 查看完整记录。'].join('\n')
}

function block (row, size, failed) {
  const e = latest(row)
  const qqs = row.qqs.join('、') || '绑定信息异常或未核实'
  const uid = row.qqs.length ? row.uid : maskUid(row.uid)
  const lines = [`${gameName(row.game)} · UID ${uid} · 同角色 ${size} 项 / 失败 ${failed} 项`,
    `绑定 QQ：${qqs}`, `${row.id} · ${states[row.state]}${row.pendingWrite ? ' · 记录待补写' : ''}`,
    `兑换码：${row.code}`, statusLine(e), `${tries(e)} · 累计异常 ${row.count} 次${retryTime(row)}`]
  const devices = { paired: '已配对', incomplete: '资料不完整', absent: '未绑定', generated: '已生成', changed: '绑定已变化', invalid: '资料冲突或无效' }
  if (Object.hasOwn(devices, e.deviceState)) {
    const request = e.deviceAttached == null ? '未提交' : e.deviceAttached ? '已附带' : '未附带'
    lines.push(`设备：${devices[e.deviceState]} · 请求设备字段：${request}`)
  }
  if (Number.isSafeInteger(e.elapsed)) lines.push(`请求耗时：${e.elapsed} 毫秒`)
  if (row.firstAt) lines.push(`首次 ${when(row.firstAt)} · 最近 ${when(e.at)}`)
  if (row.closedAt) lines.push(`${when(row.closedAt)} · ${STATUS_TEXT[row.resolution] || states[row.state]} · 最终提交 ${row.finalAttempts ?? e.attempts} 次`)
  if (row.reopenedAt && row.reopenedAt >= e.at && row.state === 'retry') lines.push('已重新排队，以上为重开前的记录。')
  if (row.events.length > 1) lines.push(`最近经过：${row.events.slice(-4).map(v => `${phases[v.phase]} ${v.http === 429 ? '429' : reason(v)}`).join(' → ')}`)
  if (row.state === 'verify') lines.push('请核对游戏内邮件。结果不明的任务不重复提交。')
  if (row.state === 'stopped' && e.status === 'rate_limited') lines.push('建议：等待冷却结束，核对是否有其他兑换任务同时运行。')
  return lines
}

export function reportPages (rows, summary = '') {
  const title = summary ? '自动兑换 · 异常报告' : '自动兑换 · 异常记录'
  const header = [`${when(Date.now())} 北京时间`, ...summary.split('\n').filter(Boolean), ...incidentTotals(rows)]
  const blocks = []
  for (const group of groupBy(rows, r => `${r.game}:${r.uid}`).values()) {
    const failed = group.filter(isFailure).length
    for (const row of group) blocks.push(block(row, group.length, failed))
  }
  const pages = []
  for (let index = 0; index < blocks.length; index += 4) {
    const pageTitle = `${title}  ${1 + index / 4}/${Math.ceil(blocks.length / 4)}`
    pages.push({ title: pageTitle, header: index ? header.slice(0, 1) : header, blocks: blocks.slice(index, index + 4) })
  }
  return pages
}

export function privateText (page) {
  return [page.title, page.header.join('\n'), ...page.blocks.map(lines => lines.join('\n'))].join('\n\n')
}

const esc = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
export function reportHtml ({ title, header, blocks }) {
  const lines = rows => rows.map(text => `<div>${esc(text)}</div>`).join('')
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>
    *{box-sizing:border-box}body{margin:0;background:#eef3f7;color:#273c50;font:23px/1.55 system-ui,sans-serif}
    main{width:980px;padding:28px;overflow-wrap:anywhere}header,section{padding:20px 26px;border-radius:18px}
    header{background:#153951;color:#edf8ff}h1{margin:0 0 6px;font-size:34px;color:#a8f5de}
    section{margin-top:18px;background:white;border-left:8px solid #30a493}section div:first-child{font-weight:bold;font-size:26px}
    section div:nth-child(3){color:#92400e;font-weight:bold}footer{margin-top:16px;color:#536b80;font-size:19px}
  </style><main><header><h1>${esc(title)}</h1>${lines(header)}</header>${blocks.map(b => `<section>${lines(b)}</section>`).join('')}<footer>仅供维护主人核对 · 请勿转发 · 自动兑换</footer></main></html>`
}

// 不调用会写出 HTML / 缓存的菜单渲染器。仅使用云崽的浏览器，在空白页内存中截图。
export async function privateImage (data) {
  if (typeof globalThis.segment?.image !== 'function') return null
  let page
  try {
    const { default: host } = await import('../../../lib/puppeteer/puppeteer.js')
    const browser = host.browser || await host.browserInit?.()
    page = await (host.browser || browser)?.newPage()
    if (!page) return null
    await page.setContent(reportHtml(data), { waitUntil: 'domcontentloaded', timeout: 10000 })
    const card = await page.$('main')
    const png = await card.screenshot({ type: 'png' })
    return globalThis.segment.image(Buffer.from(png))
  } catch { return null } finally {
    if (page) await page.close().catch(() => {})
  }
}
