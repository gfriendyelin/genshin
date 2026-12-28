import { pages } from './pages.js'

export const access = ['所有人', '群管理及主人', '仅主人']
export const icons = ['user', 'calendar', 'flower', 'sword', 'star', 'gift', 'compass', 'gear']
export const builtins = new Map(pages.map(p => [p.id, p]))
const home = {
  enabled: true, takeHelp: false, triggers: '', title: '功能总览', subtitle: '指令手册',
  intro: '在 #genshin菜单 后加分类编号', footer: 'GENSHIN', offMode: 'mark'
}
const level = p => p?.master ? 2 : p?.admin ? 1 : 0
// 相同排序值时按固定编号排，避免二次编辑或重启后顺序漂移。
const byOrder = (a, b) => a.order - b.order || a.id.localeCompare(b.id, 'en', { numeric: true })
const defaults = { ...home, categories: [], customItems: [] }
for (const [index, p] of pages.entries()) {
  defaults.categories.push({
    id: p.id, title: p.title, caption: p.caption || '', tip: p.tip || '', note: p.note || '',
    aliases: '', icon: p.icon || 'star', order: (index + 1) * 10, hidden: false, scope: access[level(p)]
  })
  const rows = defaults['items' + p.id] = []
  for (const [group, entries] of p.groups) {
    for (const [id, cmd, desc] of entries) {
      rows.push({ id, group, cmd, desc, order: (rows.length + 1) * 10, hidden: false, scope: access[0] })
    }
  }
}

export class MenuError extends Error {}
function check (ok, message) {
  if (!ok) throw new MenuError(message)
}
function text (value, label, max, required = false) {
  const s = typeof value === 'string' ? value.trim() : ''
  check(value == null || typeof value === 'string', `${label}必须是文字`)
  check(!required || s, `请填写${label}`)
  check(s.length <= max && !/[\x00-\x09\x0b-\x1f]|\[CQ:/i.test(s), `${label}最多 ${max} 字且不能包含控制字符或消息码`)
  return s
}
function choice (value, options, label) {
  check(options.includes(value), `${label}选项无效`)
  return value
}
function list (value, label, max) {
  check(Array.isArray(value) && value.length <= max && value.every(v => v && typeof v === 'object' && !Array.isArray(v)), `${label}应为列表，最多 ${max} 项`)
  return value
}
export const parts = str => str.split(/[，,、;；\s]+/).filter(Boolean)
export const normalize = key => key.trim().toLowerCase().replace(/^0+(?=\d)/, '')

function presentation (item, minimum, label) {
  const order = Number(item.order ?? 500)
  check(Number.isInteger(order) && order >= 0 && order <= 9999, `${label}排序应为 0~9999 的整数`)
  const scope = choice(item.scope ?? access[minimum], access, label + '可见范围')
  check(access.indexOf(scope) >= minimum, `${label}的权限不能低于「${access[minimum]}」`)
  return { order, hidden: choice(item.hidden ?? false, [true, false], label + '隐藏'), scope }
}

function normalizeCategories (values, before) {
  const categories = []
  const taken = new Set()
  const ids = new Set(before.map(p => p.id))
  let next = 100
  for (const item of list(values, '分类', 40)) {
    let id = String(item.id || '')
    // 部分锅巴版本保存后弹窗仍持有未分配编号的旧卡片。
    if (!id) id = before.find(p => !builtins.has(p.id) && p.title === item.title?.trim?.())?.id || ''
    if (!id) {
      while (ids.has(String(next))) next++
      id = String(next++)
    } else check(ids.has(id) || /^[1-9]\d{2,3}$/.test(id), '分类编号无效，请刷新后重试')
    check(!taken.has(id), `分类编号 ${id} 重复`)
    taken.add(id)
    const original = builtins.get(id)
    const title = text(item.title, '分类名称', 12, true)
    check(!/\r|\n/.test(title), '分类名称不能换行')
    const aliases = text(item.aliases, '分类别名', 120)
    categories.push({
      id, title, aliases, caption: text(item.caption, '分类简介', 36), tip: text(item.tip, '页顶提示', 180),
      note: text(item.note, '页尾备注', 200), icon: choice(item.icon || 'star', icons, '图标'),
      ...presentation(item, level(original), `「${title}」`)
    })
  }
  // 内置分类被点减号时保留其条目与权限，允许随时取消隐藏。
  for (const p of before) if (builtins.has(p.id) && !taken.has(p.id)) categories.push({ ...p, hidden: true })
  check(categories.length <= 40, '最多可添加 22 个自定义分类')
  return categories.sort(byOrder)
}

export function menuIndex (cfg) {
  const index = new Map()
  function add (name, id) {
    if (!name) return
    const key = normalize(name)
    check(key.length <= 24 && !/^(可莉|希格雯)/.test(key), '分类名称和别名不能以主题名开头，且最多 24 字')
    check(!index.has(key) || index.get(key) === id, `「${name}」和其他分类名称、编号或别名重复`)
    index.set(key, id)
  }
  for (const name of ['0', '功能总览', '首页', '总菜单', '总览', '主页', '菜单']) add(name, '0')
  for (const p of cfg.categories) {
    const base = builtins.get(p.id)
    for (const name of [p.id, p.title, base?.title, base?.key, ...(base?.aliases || []), ...parts(p.aliases)]) add(name, p.id)
  }
  return index
}

function normalizeRows (values, pageId, categories, before) {
  const label = pageId ? builtins.get(pageId).title : '自定义分类'
  const original = new Set((defaults['items' + pageId] || []).map(r => r.id))
  const used = new Set()
  const reserved = new Set(before.map(r => r.id))
  let next = 1
  const rows = []
  for (const item of list(values, label, pageId ? 40 : 120)) {
    const location = `「${label}」第 ${rows.length + 1} 条`
    let id = String(item.id || '')
    if (!id) id = before.find(r => r.id.startsWith('u') && !used.has(r.id) && r.cmd === item.cmd && r.desc === item.desc && (pageId || r.page === item.page))?.id || ''
    if (!id) {
      while (reserved.has('u' + next)) next++
      id = 'u' + next++
    }
    check((original.has(id) || /^u\d{1,6}$/.test(id)) && !used.has(id), `${location}标识无效或重复，请刷新后重试`)
    used.add(id)
    const row = {
      id, group: text(item.group, location + '分组', 24) || '常用指令',
      cmd: text(item.cmd, location + '指令示例', 100, true), desc: text(item.desc, location + '用法说明', 140, true),
      ...presentation(item, 0, location)
    }
    if (!pageId) {
      const key = String(item.page ?? '').trim()
      const target = categories.find(p => !builtins.has(p.id) && (p.id === key || p.title === key))
      check(target, `${location}找不到所属自定义分类，请填写新增分类的编号或完整名称`)
      row.page = target.id
    }
    rows.push(row)
  }
  return rows.sort(byOrder)
}

// 配置保存为按固定编号索引的差异，而不是覆盖整个菜单。新增默认项会自动加入。
export function menuDiff (cfg) {
  const patch = {}
  for (const [key, base] of Object.entries(defaults)) {
    if (!Array.isArray(base)) {
      if (cfg[key] !== base) patch[key] = cfg[key]
      continue
    }
    const originals = new Map(base.map(row => [row.id, row]))
    const changes = []
    for (const row of cfg[key]) {
      const old = originals.get(row.id)
      originals.delete(row.id)
      const changed = Object.entries(row).filter(([k, value]) => old?.[k] !== value)
      if (changed.length) changes.push({ id: row.id, ...Object.fromEntries(changed) })
    }
    for (const id of originals.keys()) changes.push({ id, removed: true })
    if (changes.length) patch[key] = changes
  }
  return patch
}

export function restoreMenu (patch = {}) {
  check(patch && typeof patch === 'object' && !Array.isArray(patch), '菜单配置格式不正确')
  const data = {}
  for (const [key, base] of Object.entries(defaults)) {
    if (!Object.hasOwn(patch, key)) continue
    if (!Array.isArray(base)) { data[key] = patch[key]; continue }
    const entries = new Map(base.map(row => [row.id, row]))
    for (const row of list(patch[key], key, 200)) {
      const isNew = key === 'categories' ? /^\d{3,4}$/.test(row.id) : /^u\d+$/.test(row.id)
      if (row.removed) entries.delete(row.id)
      else if (entries.has(row.id) || isNew) entries.set(row.id, { ...entries.get(row.id), ...row })
    }
    data[key] = [...entries.values()]
  }
  return editMenu(defaults, data)
}

export function editMenu (before, changes) {
  const reset = changes.reset || 'none'
  if (reset === 'all') return structuredClone(defaults)
  const data = { ...before, ...changes }
  const triggers = parts(text(data.triggers, '额外触发词', 120)).map(s => s.toLowerCase())
  check(triggers.length <= 6 && new Set(triggers).size === triggers.length, '额外触发词最多 6 个，不能重复')
  for (const word of triggers) {
    check(/^#[\p{L}\p{N}_-]{1,16}$/u.test(word) && !/^#(?:(?:genshin|原神插件)(?:菜单|帮助)|帮助)/.test(word), '触发词请用 # 加 1~16 个中英文、数字、下划线或短横线，不要重复内置入口')
  }
  const cfg = {
    enabled: choice(data.enabled, [true, false], '菜单开关'), takeHelp: choice(data.takeHelp, [true, false], '接管 #帮助'),
    triggers: triggers.join(' '), title: text(data.title, '首页标题', 10, true), subtitle: text(data.subtitle, '副标题', 12),
    intro: text(data.intro, '首页提示', 50), footer: text(data.footer, '页脚', 36), offMode: choice(data.offMode, ['hide', 'mark'], '未开启功能'),
    categories: normalizeCategories(data.categories, before.categories)
  }
  if (reset !== 'none') {
    const item = defaults.categories.find(p => p.id === reset)
    check(item, '请选择要恢复的内置分类')
    cfg.categories = cfg.categories.map(p => p.id === reset ? { ...item } : p).sort(byOrder)
    data['items' + reset] = defaults['items' + reset]
  }
  menuIndex(cfg)
  check(!cfg.enabled || cfg.categories.some(p => !p.hidden && !builtins.get(p.id)?.parent && p.scope === access[0]), '请为普通成员保留至少一个首页分类，或关闭菜单')
  for (const id of builtins.keys()) {
    const key = 'items' + id
    cfg[key] = normalizeRows(data[key], id, cfg.categories, before[key])
  }
  const deleted = new Set(before.categories.filter(q => !cfg.categories.some(p => p.id === q.id)).map(p => p.id))
  const rows = list(data.customItems, '自定义指令', 120).filter(row => !deleted.has(String(row.page)))
  cfg.customItems = normalizeRows(rows, null, cfg.categories, before.customItems)
  for (const p of cfg.categories) {
    if (!builtins.has(p.id)) check(cfg.customItems.filter(row => row.page === p.id).length <= 40, `「${p.title}」最多 40 条指令，请拆成多个分类`)
  }
  return cfg
}
