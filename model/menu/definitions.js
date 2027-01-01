import { pages } from './pages.js'
import { imageDefaults } from '../imageSettings.js'

export const access = ['所有人', '群管理及主人', '仅主人']
export const icons = ['user', 'calendar', 'flower', 'sword', 'star', 'gift', 'compass', 'gear']
export const builtins = new Map(pages.map(p => [p.id, p]))
export const features = {
  none: '不关联', Note: '体力查询', 'Note+NoteTask': '体力推送', myspanel: '米游社面板', challenge: '星铁挑战',
  AutoSign: '游戏自动签到', bbsCheckIn: '社区打卡', AutobbsSign: '社区自动签到', autoExchangeEnable: '自动兑换',
  news: '本群资讯推送', announce: '本群公告推送', activity: '本群到期预警'
}
export const prefixes = { gs: ['#', '原神'], sr: ['*', '星铁'], zzz: ['%', '绝区零'], pet: ['，', '星布谷地'], bh3: ['！', '崩三'] }
export const appearance = {
  theme: 'inherit', brand: '原神', title: '功能总览', subtitle: '指令手册', intro: '在「#原神菜单」后加编号或「搜索 体力」',
  footer: '原神', section: '功能分类', showExample: true, example: '6', showPrefixes: true, showQuick: true,
  ...Object.fromEntries(Object.entries(prefixes).map(([id, pair]) => ['prefix_' + id, pair[1]]))
}
export const options = {
  enabled: true, primary: '#原神菜单', help: '#原神帮助', legacy: true, takeHelp: false, triggers: '',
  ...appearance, showButtons: true, buttonColumns: 3, paginate: true, homeSize: 8, pageSize: 8, showNumber: true,
  showParent: true, showHome: true, showRelated: true, offMode: 'mark', showStatus: true, scope: access[0]
}
export const minimum = p => p?.master ? 2 : p?.admin ? 1 : 0
export const byOrder = (a, b) => a.order - b.order || String(a.id).localeCompare(String(b.id), 'en', { numeric: true })
const display = order => ({ order, hidden: false, scope: access[0] })
const shortcut = (target, order) => ({ target, label: '', ...display(order) })
export const defaults = {
  ...options, ...imageDefaults, categories: [], customItems: [], quick: [shortcut('5', 10), shortcut('12', 20)], related: []
}
for (const [index, p] of pages.entries()) {
  defaults.categories.push({
    id: p.id, title: p.title, parent: p.parent || '0', caption: p.caption || '', tip: p.tip || '', note: p.note || '',
    aliases: '', icon: p.icon || 'star', ...display((index + 1) * 10), scope: access[minimum(p)]
  })
  const rows = defaults['items' + p.id] = []
  for (const [group, entries] of p.groups) {
    for (const [id, cmd, desc, feature] of entries) {
      rows.push({ id, page: p.id, group, cmd, desc, kind: 'cmd', feature: feature || 'none', ...display((rows.length + 1) * 10) })
    }
  }
  // 子目录由 parent 自动生成；只有跨分类跳转需要单独配置。
  for (const id of p.links || []) {
    if (builtins.get(id)?.parent !== p.id) defaults.related.push({ source: p.id, ...shortcut(id, defaults.related.length * 10 + 10) })
  }
}

export class MenuError extends Error {}
export function check (ok, message) {
  if (!ok) throw new MenuError(message)
}
export function text (value, label, max, required = false) {
  const s = typeof value === 'string' ? value.trim() : ''
  check(value == null || typeof value === 'string', `${label}必须是文字`)
  check(!required || s, `请填写${label}`)
  check(s.length <= max && !/[\x00-\x09\x0b-\x1f]|\[CQ:/i.test(s), `${label}最多 ${max} 字且不能包含控制字符或消息码`)
  return s
}
export function choice (value, values, label) {
  check(values.includes(value), `${label}选项无效`)
  return value
}
export function list (value, label, max) {
  check(Array.isArray(value) && value.length <= max && value.every(v => v && typeof v === 'object' && !Array.isArray(v)), `${label}应为列表，最多 ${max} 项`)
  return value
}
export const parts = str => str.split(/[，,、;；\s]+/).filter(Boolean)
export const normalize = key => String(key).trim().toLowerCase().replace(/^0+(?=\d)/, '')
export function presentation (item, floor, label) {
  const order = Number(item.order ?? 500)
  check(Number.isInteger(order) && order >= 0 && order <= 9999, `${label}排序应为 0~9999 的整数`)
  const scope = choice(item.scope ?? access[floor], access, label + '可见范围')
  check(access.indexOf(scope) >= floor, `${label}的权限不能低于「${access[floor]}」`)
  return { order, hidden: choice(item.hidden ?? false, [true, false], label + '隐藏'), scope }
}

export function menuIndex (cfg) {
  const index = new Map()
  function add (name, id) {
    if (!name) return
    const key = normalize(name)
    check(key.length <= 24 && !/^(可莉|希格雯)|[\r\n]|第\s*\d+\s*页$/.test(key), '分类名称和别名不能与主题或页码冲突，且最多 24 字')
    check(!index.has(key) || index.get(key) === id, `「${name}」和其他分类名称、编号或别名重复`)
    index.set(key, id)
  }
  for (const name of ['0', '功能总览', '首页', '总菜单', '总览', '主页', '菜单']) add(name, '0')
  for (const p of cfg.categories) {
    const base = builtins.get(p.id)
    for (const name of [p.id, p.title, base?.title, base?.key, ...(base?.aliases || []), ...parts(p.aliases)]) add(name, p.id)
  }
  // 新增的快捷叫法不抢占旧配置中的自定义分类和别名。
  for (const p of cfg.categories) {
    for (const name of builtins.get(p.id)?.shortcuts || []) if (!index.has(normalize(name))) add(name, p.id)
  }
  return index
}
