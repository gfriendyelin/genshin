import { check, normalize, parts } from './definitions.js'

export const themes = { 可莉: 'klee', 希格雯: 'sigewinne' }
const literal = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const legacy = ['#原神菜单', '#原神帮助', '#原神插件菜单', '#原神插件帮助', '#genshin菜单', '#genshin帮助']
const compact = value => value.replace(/\s+/g, '')

// 完整名称优先；否则沿真实父子边尝试最长匹配，不展开所有祖先别名的组合。
function locator (index, byId) {
  const names = [...index].filter(([, id]) => id !== '0').map(([name, id]) => [compact(name), id]).sort(([a], [b]) => b.length - a.length)
  const paths = new Map()
  for (const pair of names) {
    const parent = byId.get(pair[1]).parent
    if (!paths.has(parent)) paths.set(parent, [])
    paths.get(parent).push(pair)
  }
  return function locate (arg) {
    if (!arg) return '0'
    if (index.has(arg)) return index.get(arg)
    const failed = new Set()
    function visit (rest, parent) {
      if (!rest) return parent
      const state = `${parent}:${rest.length}`
      if (failed.has(state)) return
      for (const [key, id] of parent ? paths.get(parent) || [] : names) {
        if (!rest.startsWith(key)) continue
        const tail = rest.slice(key.length)
        if (tail && /^\d+$/.test(key) && /^\d/.test(tail)) continue
        const found = visit(tail, id)
        if (found) return found
      }
      failed.add(state)
    }
    return visit(compact(arg))
  }
}

// 只在需要还原详情页上下文时使用「2第2页/21」。没有跨用户的“上一次浏览”全局状态。
export const pathPart = (id, n) => (id === '0' ? '' : id) + (n > 1 ? `第${n}页` : '')
function route (input, locate, byId) {
  const match = input.match(/^((?:[1-9]\d{0,3}(?:第[1-9]\d?页)?\/)+)(.+)$/)
  const tail = match ? match[2] : input
  const page = tail.match(/第\s*(\d+)\s*页$/)
  const id = locate(normalize(page ? tail.slice(0, page.index) : tail))
  if (!id) return
  const trail = match ? match[1].slice(0, -1).split('/') : []
  let child = byId.get(id)
  for (let i = trail.length - 1; i >= 0; i--) {
    const [parent, n] = trail[i].split('第')
    if (child?.parent !== parent || (n && parseInt(n) > 40)) return
    child = byId.get(parent)
  }
  return { id, trail, current: page ? Number(page[1]) : 1 }
}

export function router (cfg, index, byId) {
  const locate = locator(index, byId)
  const main = [cfg.primary, cfg.help, ...(cfg.legacy ? legacy : [])].map(normalize)
  const extras = [...parts(cfg.triggers), ...(cfg.takeHelp ? ['#帮助'] : [])]
  const sorted = words => [...new Set(words)].sort((a, b) => b.length - a.length)
  const entries = [...sorted(main), ...sorted(extras.filter(x => !main.includes(x)))]
  for (const start of main.slice(0, 2)) {
    for (const base of main) {
      if (start !== base && start.startsWith(base)) {
        const tail = start.slice(base.length)
        check(!/^(?:可莉|希格雯|\d|第\d+页)/.test(tail) && !locate(tail), '主指令或帮助指令与已有菜单路径冲突')
      }
    }
  }
  // 在云崽匹配阶段排除与菜单无关的自定义入口；其余交给路径解析器严格判断。
  const names = [...new Set([...index.keys()].flatMap(n => [n, compact(n)]))].map(literal)
  const starts = `(?=[ \\t]*(?:$|可莉|希格雯|第\\s*\\d|\\d|${names.join('|')}))`
  const patterns = entries.map(s => literal(s) + (s === '#帮助' ? '(?![ \\t]*菜单[ \\t]*$)' : '') + (legacy.includes(s) ? '' : starts))
  const reg = cfg.enabled ? new RegExp(`^(?:${patterns.join('|')})[^\\r\\n]{0,1024}$`, 'i') : /^(?!)/
  function parse (msg) {
    if (!reg.test(msg)) return null
    const s = msg.trimEnd().toLowerCase()
    let miss
    for (const start of entries) {
      if (!s.startsWith(start)) continue
      const suffix = s.slice(start.length).trim()
      if (start === '#帮助' && suffix === '菜单') continue
      const temporary = suffix.match(/^(可莉|希格雯)/)?.[1] || ''
      const result = route(suffix.slice(temporary.length).trim(), locate, byId)
      if (result) return { ...result, temporary }
      if (legacy.includes(start)) miss ??= { temporary }
    }
    return miss
  }
  return { reg, parse }
}
