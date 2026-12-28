import { isDeepStrictEqual } from 'node:util'
import { appearance, builtins, byOrder, check, defaults, list } from './definitions.js'

// 条目按来源页和固定编号存差异；移动、改名、排序不改变原编号。两个导航列表按整表保存。
export function menuDiff (cfg) {
  const patch = {}
  for (const [key, base] of Object.entries(defaults)) {
    if (!Array.isArray(base) || key === 'quick' || key === 'related') {
      if (!isDeepStrictEqual(cfg[key], base)) patch[key] = cfg[key]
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

export function expand (patch) {
  check(patch && typeof patch === 'object' && !Array.isArray(patch), '菜单配置格式不正确')
  const data = {}
  // 旧版差异配置可同时保存 fast 和关闭压缩；留给 imageSettings 按原语义迁移。
  if (Object.hasOwn(patch, 'imageCompress')) data.imageCompress = patch.imageCompress
  for (const [key, base] of Object.entries(defaults)) {
    if (!Object.hasOwn(patch, key)) continue
    if (!Array.isArray(base) || key === 'quick' || key === 'related') { data[key] = patch[key]; continue }
    const entries = new Map(base.map(row => [row.id, row]))
    for (const row of list(patch[key], key, 200)) {
      const isNew = key === 'categories' ? /^\d{3,4}$/.test(row.id) : /^u\d+$/.test(row.id)
      if (row.removed) entries.delete(row.id)
      else if (entries.has(row.id) || isNew) entries.set(row.id, { ...entries.get(row.id), ...row })
    }
    data[key] = [...entries.values()]
  }
  return data
}

// 恢复使用已落盘的快照，不夹带锅巴同一表单里尚未保存的编辑。
export function resetMenu (before, reset) {
  if (reset === 'all') return { ...structuredClone(defaults), theme: 'sigewinne' }
  if (reset === 'home') return { ...before, ...appearance, theme: 'sigewinne', quick: defaults.quick }
  if (reset.startsWith('item:')) {
    const id = reset.slice(5)
    const key = 'items' + id.split('-')[0]
    const row = defaults[key]?.find(r => r.id === id)
    check(row, '请选择有效的内置条目')
    return { ...before, [key]: [...before[key].filter(r => r.id !== id), row].sort(byOrder) }
  }
  const tree = reset.startsWith('tree:')
  const id = tree ? reset.slice(5) : reset
  check(builtins.has(id), '请选择要恢复的内置分类')
  const ids = new Set([id])
  if (tree) {
    // 以当前归属为准，已移到其他目录的页面不随原父级一起恢复。
    for (const parent of ids) for (const p of before.categories) if (p.parent === parent) ids.add(p.id)
  }
  const result = { ...before }
  result.categories = before.categories.map(p => ids.has(p.id) ? defaults.categories.find(q => q.id === p.id) : p).filter(Boolean)
  result.related = [...before.related.filter(r => !ids.has(r.source)), ...defaults.related.filter(r => ids.has(r.source))]
  for (const page of builtins.keys()) {
    const key = 'items' + page
    // 编辑列表以来源页归档。其他列表中移入的条目退回来源页，不删除原文。
    result[key] = ids.has(page) ? defaults[key] : before[key].map(row => ids.has(row.page) ? { ...row, page } : row)
  }
  result.customItems = before.customItems.filter(row => !ids.has(row.page))
  return result
}
