import {
  access, appearance, builtins, byOrder, check, choice, defaults, features, icons, list,
  MenuError, menuIndex, minimum, normalize, options, parts, presentation, text
} from './definitions.js'
import { expand, resetMenu } from './changes.js'
import { imageSettings } from '../imageSettings.js'
export { access, builtins, icons, menuIndex, MenuError, normalize, parts } from './definitions.js'
export { menuDiff } from './changes.js'

function preferences (data) {
  const cfg = imageSettings(data, MenuError)
  for (const [key, value] of Object.entries(options)) {
    if (typeof value === 'boolean') cfg[key] = choice(data[key], [true, false], key)
    if (typeof value === 'number') {
      const n = Number(data[key])
      const [min, max] = key === 'buttonColumns' ? [1, 4] : [4, 12]
      check(Number.isInteger(n) && n >= min && n <= max, `${key} 应为 ${min}～${max} 的整数`)
      cfg[key] = n
    }
    if (key.startsWith('prefix_')) cfg[key] = text(data[key], '游戏名称', 12, true)
  }
  cfg.theme = choice(data.theme, ['inherit', 'sigewinne', 'klee'], '菜单背景')
  cfg.scope = choice(data.scope, access, '整套权限')
  cfg.offMode = choice(data.offMode, ['hide', 'mark', 'show'], '未开启功能')
  for (const [key, label, max] of [['brand', '页眉', 12], ['title', '首页标题', 10], ['subtitle', '副标题', 12], ['intro', '首页提示', 50], ['footer', '页脚', 36], ['section', '分类标题', 16]]) {
    cfg[key] = text(data[key], label, max, key === 'title')
  }
  if (/^在 #genshin菜单 后加分类编号$/i.test(cfg.intro)) cfg.intro = appearance.intro
  if (/^genshin$/i.test(cfg.footer)) cfg.footer = appearance.footer
  cfg.primary = text(data.primary, '主指令', 17, true)
  cfg.help = text(data.help, '帮助指令', 17, true)
  const extra = parts(text(data.triggers, '额外触发词', 120)).map(s => s.toLowerCase())
  check(extra.length <= 6 && new Set(extra).size === extra.length, '额外触发词最多 6 个，不能重复')
  check(normalize(cfg.primary) !== normalize(cfg.help), '主指令与帮助指令不能相同')
  for (const word of [cfg.primary, cfg.help, ...extra]) {
    check(/^#[\p{L}\p{N}_-]{1,16}$/u.test(word) && !/^#(?:帮助|插件菜单|功能总览|喵喵帮助|(?:genshin|原神插件)(?:菜单|帮助))/i.test(word), '触发词请用 # 加 1～16 个中英文、数字、下划线或短横线，避开已有入口')
  }
  cfg.triggers = extra.join(' ')
  return cfg
}

function categories (values, before) {
  const result = []
  const taken = new Set()
  const ids = new Set(before.map(p => p.id))
  let next = 100
  for (const item of list(values, '分类', 40)) {
    const title = text(item.title, '分类名称', 12, true)
    let id = String(item.id || '')
    if (!id) id = before.find(p => !builtins.has(p.id) && p.title === title)?.id || ''
    if (!id) {
      while (ids.has(String(next)) || taken.has(String(next))) next++
      id = String(next++)
    } else check(ids.has(id) || /^[1-9]\d{2,3}$/.test(id), '分类编号无效，请刷新后重试')
    check(!taken.has(id), `分类编号 ${id} 重复`)
    taken.add(id)
    const base = builtins.get(id)
    result.push({
      id, title, parent: String(item.parent ?? base?.parent ?? '0').trim() || '0',
      aliases: text(item.aliases, '分类别名', 120), caption: text(item.caption, '分类简介', 36),
      tip: text(item.tip, '页顶提示', 180), note: text(item.note, '页尾备注', 200),
      icon: choice(item.icon || 'star', icons, '图标'), ...presentation(item, minimum(base), `「${title}」`)
    })
  }
  for (const p of before) if (builtins.has(p.id) && !taken.has(p.id)) result.push({ ...p, hidden: true })
  check(result.length <= 40, '最多可添加 22 个自定义分类')
  return result.sort(byOrder)
}

function rows (values, origin, before, lookup, deleted) {
  const key = origin ? 'items' + origin : 'customItems'
  const label = builtins.get(origin)?.title || '自定义分类'
  const originals = new Map(defaults[key].map(r => [r.id, r]))
  const reserved = new Set(before.map(r => r.id))
  const used = new Set()
  let next = 1
  const result = []
  for (const item of list(values, label, origin ? 40 : 120)) {
    const at = `「${label}」第 ${result.length + 1} 条`
    let id = String(item.id || '')
    if (!id) id = before.find(r => r.id.startsWith('u') && !used.has(r.id) && r.cmd === item.cmd && r.desc === item.desc && r.page === (item.page || origin))?.id || ''
    if (!id) {
      while (reserved.has('u' + next) || used.has('u' + next)) next++
      id = 'u' + next++
    }
    check((originals.has(id) || /^u\d{1,6}$/.test(id)) && !used.has(id), `${at}标识无效或重复，请刷新后重试`)
    used.add(id)
    let target = String(item.page || origin).trim()
    if (deleted.has(target)) {
      if (!origin) continue
      target = origin
    }
    const kind = choice(item.kind ?? 'cmd', ['cmd', 'text'], at + '类型')
    result.push({
      id, kind, page: lookup(target, at), group: text(item.group, at + '分组', 24) || '常用指令',
      cmd: text(item.cmd, at + '指令示例', 100, kind === 'cmd'), desc: text(item.desc, at + '用法说明', 140, true),
      feature: choice(item.feature ?? originals.get(id)?.feature ?? 'none', Object.keys(features), at + '关联功能'),
      ...presentation(item, 0, at)
    })
  }
  return result.sort(byOrder)
}

export function restoreMenu (patch = {}) {
  return editMenu(defaults, expand(patch))
}

export function editMenu (before, changes) {
  const reset = String(changes.reset || 'none')
  const data = reset === 'none' ? { ...before, ...changes } : resetMenu(before, reset)
  const cfg = preferences(data)
  cfg.categories = categories(data.categories, before.categories)
  const index = menuIndex(cfg)
  const byId = new Map(cfg.categories.map(p => [p.id, p]))
  const deleted = new Set(before.categories.filter(p => !byId.has(p.id)).map(p => p.id))
  function lookup (name, label, root = false) {
    const id = index.get(normalize(name))
    check(id && (root || id !== '0'), `${label}找不到所属或目标分类「${name}」，请先移动子页或检查编号`)
    return id
  }
  for (const p of cfg.categories) p.parent = lookup(p.parent, p.title, true)
  for (const p of cfg.categories) {
    const seen = new Set()
    for (let q = p; q; q = byId.get(q.parent)) {
      check(!seen.has(q.id), `「${p.title}」存在循环归属`)
      seen.add(q.id)
    }
  }
  check(!cfg.enabled || cfg.categories.some(p => !p.hidden && p.parent === '0' && access.indexOf(p.scope) <= access.indexOf(cfg.scope)), '请至少保留一个符合整套权限的首页分类，或关闭菜单')
  cfg.example = deleted.has(String(data.example)) ? '6' : lookup(data.example || '6', '首页示例')
  for (const field of ['quick', 'related']) {
    const related = field === 'related'
    const label = related ? '相关菜单' : '快捷入口'
    const used = new Set()
    cfg[field] = list(data[field], label, related ? 120 : 12)
      .filter(r => !deleted.has(String(r.target)) && !deleted.has(String(r.source)))
      .map(item => {
        const target = lookup(item.target, label)
        const source = related ? lookup(item.source, label) : '0'
        const key = source + ':' + target
        check(source !== target && !used.has(key), label + '不能重复或跳转到自身')
        used.add(key)
        return { ...(related ? { source } : {}), target, label: text(item.label, label, 16), ...presentation(item, 0, label) }
      }).sort(byOrder)
  }
  const count = new Map()
  for (const id of [...builtins.keys(), '']) {
    const key = id ? 'items' + id : 'customItems'
    cfg[key] = rows(data[key], id, before[key], lookup, deleted)
    for (const row of cfg[key]) count.set(row.page, (count.get(row.page) || 0) + 1)
  }
  for (const [id, n] of count) check(n <= 40, `「${byId.get(id).title}」最多 40 条指令，请拆成多个分类`)
  return cfg
}
