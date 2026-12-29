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

// 首页第一页省略 0；详情、翻页按钮和父级路径统一输出「编号-页码」。
export const pathPart = (id, n) => n > 1 ? `${id}-${n}` : id === '0' ? '' : id
const digits = '零一二三四五六七八九'
function pageNumber (value) {
  if (/^\d+$/.test(value)) return Number(value)
  if (value.length === 1 && value !== '十') return digits.indexOf(value)
  if (!/^[一二三四五六七八九]?十[一二三四五六七八九]?$/.test(value)) return 0
  const [tens, ones] = value.split('十')
  return (tens ? digits.indexOf(tens) : 1) * 10 + digits.indexOf(ones)
}

function splitPage (value) {
  const match = value.match(/(?:第\s*(\d+|[零一二三四五六七八九十]{1,3})\s*页|[-－]\s*(\d+))$/)
  return match ? [value.slice(0, match.index).trim(), pageNumber(match[1] || match[2])] : [value, 1]
}

function route (input, locate, byId, implicit) {
  // 先保留含短横线的自定义分类名；数字路径始终按分页处理，不能重定向到其他分类。
  const direct = !/^\d+\s*[-－]\s*\d+$/.test(input) && locate(normalize(input))
  if (direct) return { id: direct, trail: [], current: 1 }
  const [tail, current] = splitPage(input)
  const search = tail.match(/^(?:搜索|搜)\s*(.*)$/)
  if (search) return searchRoute(search[1], current)
  const parts = tail.split('/')
  const id = locate(normalize(parts.pop()))
  if (!id) {
    // 只有原神专用入口可省略「搜索」，不占用 #帮助 等公共入口的其他指令。
    if (implicit && !parts.length && /\p{L}/u.test(tail)) return searchRoute(tail, current)
    return
  }
  const trail = []
  let child = byId.get(id)
  for (let i = parts.length - 1; i >= 0; i--) {
    const [parent, n] = splitPage(parts[i])
    if (!/^[1-9]\d{0,3}$/.test(parent) || child?.parent !== parent || n < 1 || n > 40) return
    trail.unshift(pathPart(parent, n))
    child = byId.get(parent)
  }
  return { id, trail, current }
}

function searchRoute (value, current) {
  const query = value.normalize('NFKC').trim().replace(/\s+/g, ' ')
  // 关键词会进入翻页指令，只允许短文本，不能回显链接、消息码和任意控制字符。
  const valid = /^[\p{L}\p{N} #*%!,&¥_.-]{1,32}$/u.test(query) && /[\p{L}\p{N}]/u.test(query)
  return { id: 'search', query: valid ? query : '', current, trail: [] }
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
  const starts = `(?=[ \\t]*(?:$|可莉|希格雯|搜|第\\s*[\\d一二三四五六七八九十]|\\d|${names.join('|')}))`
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
      const result = route(suffix.slice(temporary.length).trim(), locate, byId, legacy.includes(start))
      if (result) return { ...result, temporary }
      if (legacy.includes(start)) miss ??= { temporary }
    }
    return miss
  }
  return { reg, parse }
}
