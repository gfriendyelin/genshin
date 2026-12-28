import { access, builtins, menuIndex, normalize, parts, restoreMenu } from './settings.js'

const themeNames = { 可莉: 'klee', 希格雯: 'sigewinne' }
const flags = new Map()
for (const p of builtins.values()) {
  for (const [, rows] of p.groups) {
    for (const [id, , , flag] of rows) if (flag) flags.set(id, flag.split('+'))
  }
}

export function compileMenu (cfg) {
  // 自定义入口仅接受经过白名单校验的字面量，参数前必须有空格，避免吞掉其他插件指令。
  const extra = parts(cfg.triggers)
  if (cfg.takeHelp) extra.push('#帮助')
  const aliases = extra.length ? `|(?:${extra.join('|')})(?=$|[ \\t])` : ''
  const reg = cfg.enabled ? new RegExp(`^(?:#(?:genshin|原神插件)(?:菜单|帮助)${aliases})[ \\t]*([^\\r\\n]{0,32})$`, 'i') : /^(?!)/
  const root = { id: '0', title: cfg.title, scope: access[0] }
  const byId = new Map([root, ...cfg.categories].map(p => [p.id, p]))
  return { cfg, reg, index: menuIndex(cfg), byId, root }
}

const original = compileMenu(restoreMenu())
export const menuReg = original.reg

export function buildMenu (event, config = {}, menu = original) {
  const { cfg, index, byId, root, reg } = menu
  const match = reg.exec(String(event.msg || ''))
  if (!match) return null
  const input = match[1].trim()
  const temporary = input.match(/^(可莉|希格雯)/)?.[1]
  const arg = normalize(input.slice(temporary?.length || 0))
  const theme = themeNames[temporary] || (['可莉', 'klee'].includes(config.menuTheme) ? 'klee' : 'sigewinne')
  const page = byId.get(index.get(arg || '0'))
  const role = event.isMaster ? 2 : (event.isGroup && (event.member?.is_admin || event.member?.is_owner) ? 1 : 0)
  const scope = p => access.indexOf(p.scope)
  const canView = p => {
    if (!p || p.hidden || scope(p) > role) return false
    const parent = builtins.get(p.id)?.parent
    return !parent || canView(byId.get(parent))
  }
  if (!canView(page)) return { error: '没有可查看的这个分类，请发送 #genshin菜单 查看当前可用的功能。' }
  const home = page === root
  const base = builtins.get(page.id)
  const command = id => ['#genshin菜单', temporary, id === '0' ? '' : id].filter(Boolean).join(' ')
  const link = p => ({
    id: p.id, number: p.id.padStart(2, '0'), title: p.title, key: builtins.get(p.id)?.key || p.title,
    caption: p.caption || '', icon: p.icon || '', command: command(p.id)
  })
  const links = cfg.categories.filter(p => (home ? !builtins.get(p.id)?.parent : base?.links?.includes(p.id)) && canView(p)).map(link)
  const parent = base?.parent ? link(byId.get(base.parent)) : null
  const buttons = home ? links : [...links, ...(parent ? [parent] : []), link(root)]
  const entries = home ? [] : cfg['items' + page.id] || cfg.customItems.filter(r => r.page === page.id)
  const grouped = new Map()
  for (const row of entries) {
    if (row.hidden || scope(row) > role) continue
    const off = flags.get(row.id)?.some(key => !config[key]) || false
    if (off && cfg.offMode === 'hide') continue
    if (!grouped.has(row.group)) grouped.set(row.group, [])
    grouped.get(row.group).push({ cmd: row.cmd, description: row.desc, off })
  }
  const groups = Array.from(grouped, ([title, rows]) => ({ title, rows }))
  const sample = links.find(p => p.id === '6') || links[0]
  const quick = home ? ['5', '12'].map(id => byId.get(id)).filter(canView).map(link) : []
  const restriction = Math.max(scope(page), parent ? scope(byId.get(parent.id)) : 0)
  const status = []
  if (page.id === '61' || page.id === '8') {
    const slots = [config.autoExchangeMorning || '10:30', config.autoExchangeAfternoon || '14:30', config.autoExchangeEvening || '22:30']
    status.push('自动兑换' + (config.autoExchangeEnable ? '已开启' : '已关闭'), '北京时间 ' + slots.join(' / '))
  }
  if (page.id === '8') status.push('游戏签到' + (config.AutoSign ? '已开启' : '已关闭'), '社区签到' + (config.AutobbsSign ? '已开启' : '已关闭'))
  return {
    home, theme, ...link(page), links, groups, buttons, parent,
    entry: command('0'), example: sample?.command || '', exampleTitle: sample?.title || '', quick,
    homeTitle: cfg.title, subtitle: cfg.subtitle, intro: cfg.intro, footer: cfg.footer,
    tip: page.tip || '', note: page.note || '', status, empty: !home && !links.length && !groups.length && !status.length,
    restricted: ['', '群管理', '主人专用'][restriction],
    prefixes: [['#', '原神'], ['*', '星铁'], ['%', '绝区零'], ['，', '星布谷地'], ['！', '崩三']],
    // 宿主会保留渲染用的 HTML。按页面、主题、权限和导航指令区分，重复打开可复用文件。
    saveId: `menu-${page.id}-${theme}-${role}${temporary ? '-named' : ''}`
  }
}

export function textMenu (data) {
  const lines = [`【${data.title}】${data.subtitle ? ' · ' + data.subtitle : ''}`]
  if (data.home) {
    if (data.intro) lines.push(data.intro)
    if (data.example) lines.push(`发送 ${data.example} 查看「${data.exampleTitle}」`)
    lines.push(data.prefixes.map(([p, game]) => p + ' ' + game).join('   '))
  } else {
    if (data.restricted) lines.push(data.restricted)
    if (data.tip) lines.push(data.tip)
    if (data.empty) lines.push('本页暂时没有可显示的指令。')
  }
  if (data.status.length) lines.push(data.status.join(' · '))
  for (const group of data.groups) {
    lines.push('', '◆ ' + group.title)
    for (const row of group.rows) lines.push((row.off ? '〔未开启〕' : '') + row.cmd + '　' + row.description)
  }
  if (data.note) lines.push('', data.note)
  for (const item of data.links) lines.push(`${item.command} · ${item.title}${item.caption ? '　' + item.caption : ''}`)
  for (const item of data.quick) lines.push(`快捷入口：${item.command} · ${item.title}`)
  if (data.parent) lines.push('返回上级　' + data.parent.command)
  if (!data.home) lines.push('返回首页　' + data.entry)
  if (data.footer) lines.push('', data.footer)
  return lines.join('\n')
}
