import { pages } from './pages.js'

const root = { id: '0', title: '功能总览', key: '首页', aliases: ['总菜单', '总览', '主页', '菜单'] }
const index = new Map()
for (const page of [root, ...pages]) {
  for (const key of [page.id, page.title, page.key, ...(page.aliases || [])]) index.set(key, page)
}

export const menuReg = /^#(?:genshin|原神插件)(?:菜单|帮助)\s*([^\r\n]{0,24})$/i
const themeNames = { 可莉: 'klee', 希格雯: 'sigewinne' }

export function buildMenu (event, config = {}) {
  const match = menuReg.exec(String(event.msg || ''))
  if (!match) return null
  const input = match[1].trim()
  const temporary = input.match(/^(可莉|希格雯)/)?.[1]
  const arg = input.slice(temporary?.length || 0).trim().replace(/^0+(?=\d)/, '')
  const theme = themeNames[temporary] || (['可莉', 'klee'].includes(config.menuTheme) ? 'klee' : 'sigewinne')
  const page = index.get(arg || '0')
  const role = event.isMaster ? 'master' : (event.isGroup && event.member?.is_admin ? 'admin' : 'user')
  const canView = p => p && (!p.master || role === 'master') && (!p.admin || role !== 'user')
  if (!canView(page)) return { error: '没有可查看的这个分类，请发送 #genshin菜单 查看当前可用的功能。' }
  const home = page === root
  const command = id => ['#genshin菜单', temporary, id === '0' ? '' : id].filter(Boolean).join(' ')
  const link = p => ({
    id: p.id, number: p.id.padStart(2, '0'), title: p.title, key: p.key,
    caption: p.caption || '', icon: p.icon || '', command: command(p.id)
  })
  const children = home ? pages.filter(p => !p.parent) : (page.links || []).map(id => index.get(id))
  const links = children.filter(canView).map(link)
  const parent = page.parent && canView(index.get(page.parent)) ? link(index.get(page.parent)) : null
  const buttons = home ? links : [...links, ...(parent ? [parent] : []), link(root)]
  const groups = (page.groups || []).map(([title, entries]) => ({
    title,
    rows: entries.map(([cmd, description, flag]) => ({
      cmd, description, off: Boolean(flag && flag.split('+').some(key => !config[key]))
    }))
  }))
  const status = []
  if (page.id === '61' || page.id === '8') {
    const slots = [config.autoExchangeMorning || '10:30', config.autoExchangeAfternoon || '14:30', config.autoExchangeEvening || '22:30']
    status.push('自动兑换' + (config.autoExchangeEnable ? '已开启' : '已关闭'), '北京时间 ' + slots.join(' / '))
  }
  if (page.id === '8') status.push('游戏签到' + (config.AutoSign ? '已开启' : '已关闭'), '社区签到' + (config.AutobbsSign ? '已开启' : '已关闭'))
  return {
    home, theme, ...link(page), links, groups, buttons, parent,
    entry: command('0'), example: command('6'),
    tip: page.tip || '', note: page.note || '', status,
    restricted: page.master ? '主人专用' : page.admin ? '群管理' : '',
    prefixes: [['#', '原神'], ['*', '星铁'], ['%', '绝区零'], ['，', '星布谷地'], ['！', '崩三']],
    // 宿主会保留渲染用的 HTML。按页面、主题、权限和导航指令区分，重复打开可复用文件。
    saveId: `menu-${page.id}-${theme}-${role}${temporary ? '-named' : ''}`
  }
}

export function textMenu (data) {
  const lines = [`【Genshin · ${data.title}】`]
  if (data.home) {
    lines.push(`发送 ${data.example} 查看兑换码指令`, data.prefixes.map(([p, game]) => p + ' ' + game).join('   '))
  } else {
    lines.push(data.tip)
  }
  if (data.status.length) lines.push(data.status.join(' · '))
  for (const group of data.groups) {
    lines.push('', '◆ ' + group.title)
    for (const row of group.rows) lines.push((row.off ? '〔未开启〕' : '') + row.cmd + '　' + row.description)
  }
  if (data.note) lines.push('', data.note)
  for (const item of data.links) lines.push(`${item.command} · ${item.title}${item.caption ? '　' + item.caption : ''}`)
  if (data.parent) lines.push('返回上级　' + data.parent.command)
  if (!data.home) lines.push('返回首页　' + data.entry)
  return lines.join('\n')
}
