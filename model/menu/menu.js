import { access, builtins, byOrder, menuIndex, prefixes } from './definitions.js'
import { restoreMenu } from './settings.js'
import { pathPart, router, themes } from './routing.js'
import { bbsSettings } from '../BbsSettings.js'

export function compileMenu (cfg) {
  const index = menuIndex(cfg)
  const root = { id: '0', title: cfg.title, scope: cfg.scope }
  const byId = new Map([root, ...cfg.categories].map(p => [p.id, p]))
  const levels = new Map()
  function level (p) {
    if (levels.has(p.id)) return levels.get(p.id)
    const value = p.hidden ? Infinity : Math.max(access.indexOf(p.scope), p.parent ? level(byId.get(p.parent)) : 0)
    levels.set(p.id, value)
    return value
  }
  for (const p of byId.values()) level(p)
  const rows = new Map(cfg.categories.map(p => [p.id, []]))
  for (const origin of [...builtins.keys(), '']) {
    for (const item of cfg[origin ? 'items' + origin : 'customItems']) {
      // 移动展示位置时仍保留来源页的完整权限链，尤其是管理类条目。
      const floor = Math.max(access.indexOf(item.scope), levels.get(origin) || 0)
      if (!item.hidden) rows.get(item.page).push({ ...item, floor })
    }
  }
  for (const list of rows.values()) list.sort(byOrder)
  return { cfg, index, byId, root, levels, rows, ...router(cfg, index, byId) }
}
const original = compileMenu(restoreMenu())
export const menuReg = original.reg

export function groupFlags (e, settings) {
  if (!e.isGroup || !settings || e.group_id == null || e.self_id == null) return {}
  const result = {}
  for (const [name, suffix] of Object.entries({ news: 'infoGroup', announce: 'announceGroup', activity: 'ActivityPush' })) {
    result[name] = Object.entries(settings).some(([key, groups]) => {
      const ids = groups?.[e.self_id]
      return key.endsWith(suffix) && Array.isArray(ids) && ids.some(id => String(id) === String(e.group_id))
    })
  }
  return result
}

function groupsFor (rows, role, config, mode) {
  const grouped = new Map()
  for (const row of rows || []) {
    if (row.floor > role) continue
    const off = mode !== 'show' && row.feature !== 'none' && row.feature.split('+').some(key =>
      ['news', 'announce', 'activity'].includes(key) ? config[key] === false : !config[key])
    if (off && mode === 'hide') continue
    if (!grouped.has(row.group)) grouped.set(row.group, [])
    grouped.get(row.group).push({ cmd: row.kind === 'text' ? '' : row.cmd, description: row.desc, off })
  }
  return Array.from(grouped, ([title, rows]) => ({ title, rows }))
}

// 跨页重复分组标题；能整组放到下一页时不拆组，超长组才分片。
function paginate (groups, size) {
  const pages = [[]]
  let left = size
  for (const group of groups) {
    if (group.rows.length <= size && group.rows.length > left) left = 0
    for (let i = 0; i < group.rows.length;) {
      if (!left) { pages.push([]); left = size }
      const rows = group.rows.slice(i, i + left)
      pages.at(-1).push({ title: group.title, rows })
      left -= rows.length
      i += rows.length
    }
  }
  return pages
}

const searchable = value => value.normalize('NFKC').toLowerCase().replace(/崩坏:星穹铁道|星穹铁道|崩铁/g, '星铁')
const gamesByPrefix = new Map(Object.values(prefixes).map(([prefix, name]) => [searchable(prefix), name]))

function namedCommands (cmd) {
  return cmd.split(/\s+\/\s+/).map(example => {
    const game = gamesByPrefix.get(example[0])
    if (!game) return ''
    const rest = example.slice(1)
    return example[0] === '#' && /^(?:星铁|绝区零|星布|崩三|原神)/.test(rest) ? rest : game + rest
  }).join(' ')
}

// 先生成当前身份真正可见的详情页，再从显示文案中搜索。不检索隐藏条目、纯说明的旧指令或状态数据。
function searchMenu (menu, query, current, role, config, canView, command) {
  const { cfg, rows, index } = menu
  const words = searchable(query).split(' ')
  const matches = text => words.every(word => text.includes(word))
  const hits = []
  for (const p of cfg.categories) {
    if (!canView(p.id)) continue
    const groups = groupsFor(rows.get(p.id), role, config, cfg.offMode)
    const pages = paginate(groups, cfg.paginate ? cfg.pageSize : 100)
    const aliases = [...index].filter(([name, id]) => id === p.id && !/^\d+$/.test(name)).map(([name]) => name)
    const category = searchable(aliases.join(' '))
    const local = []
    for (const [i, page] of pages.entries()) {
      for (const group of page) {
        const context = searchable(group.title)
        for (const row of group.rows) {
          const cmd = searchable(row.cmd)
          const text = `${cmd} ${searchable(row.description)} ${namedCommands(cmd)}`
          const rank = matches(cmd) ? 0 : matches(text) ? 1 : matches(`${text} ${context}`) ? 2 : 3
          if (rank === 3 && !matches(`${text} ${context} ${category}`)) continue
          local.push({ row, rank, p, page: i + 1 })
        }
      }
    }
    // 分类名或别名只作兜底。例如搜「签到」不会顺带列出同一页的体力指令。
    const direct = local.some(hit => hit.rank < 3)
    hits.push(...local.filter(hit => !direct || hit.rank < 3))
  }
  hits.sort((a, b) => a.rank - b.rank)
  const grouped = new Map()
  const start = (current - 1) * cfg.pageSize
  for (const { row, p, page } of hits.slice(start, start + cfg.pageSize)) {
    const target = command(p.id, page)
    if (!grouped.has(target)) grouped.set(target, {
      title: `${p.title} · ${target}`, rows: [],
      button: { id: p.id, command: target, title: p.title + (page > 1 ? ` ${page}` : '') }
    })
    grouped.get(target).rows.push(row)
  }
  return { count: hits.length, total: Math.ceil(hits.length / cfg.pageSize), groups: [...grouped.values()] }
}

function statusFor (id, config) {
  const status = []
  if (id === '61' || id === '8') {
    const slots = [config.autoExchangeMorning || '10:30', config.autoExchangeAfternoon || '14:30', config.autoExchangeEvening || '22:30']
    status.push('自动兑换' + (config.autoExchangeEnable ? '已开启' : '已关闭'), '北京时间 ' + slots.join(' / '))
  }
  if (id === '8') status.push('游戏签到' + (config.AutoSign ? '已开启' : '已关闭'), '社区签到' + (config.AutobbsSign ? '已开启' : '已关闭'))
  return status
}

export function buildMenu (event, config = {}, menu = original) {
  const { cfg, byId, root, levels, rows, parse } = menu
  const route = parse(String(event.msg || ''))
  if (!route) return null
  const bbs = bbsSettings(config)
  const bbsCheckIn = bbs.bbsCheckIn && bbs.bbsForums.length > 0
  config = { ...config, bbsCheckIn, AutobbsSign: bbsCheckIn && config.AutobbsSign }
  const admin = event.isGroup && (event.member?.is_admin === true || event.member?.is_owner === true || ['admin', 'owner'].includes(event.sender?.role))
  const role = event.isMaster === true ? 2 : admin ? 1 : 0
  const canView = id => levels.get(id) <= role
  if (!canView('0')) return null
  const { id, temporary, current, trail, query } = route
  const entry = cfg.primary + temporary
  const error = { error: `没有可查看的分类或页码，请发送 ${entry} 查看当前可用的功能。` }
  const searching = id === 'search'
  if (searching && !query) return { error: `请输入 1～32 字的关键词，例如 ${entry}搜索 体力推送。` }
  if ((!searching && !canView(id)) || !Number.isSafeInteger(current) || current < 1) return error
  const command = (key, n = 1, from = []) => key === 'search'
    ? `${entry}搜索 ${query}${n > 1 ? '-' + n : ''}`
    : entry + [...from, pathPart(key, n)].join('/')
  const results = searching && searchMenu(menu, query, current, role, config, canView, command)
  if (searching && !results.count) return { error: `没有找到可查看的指令。请换个关键词，或发送 ${entry} 查看分类。` }
  const page = searching ? { id, title: '搜索结果', tip: `「${query}」共 ${results.count} 条，发送分组标题中的指令可查看原菜单。` } : byId.get(id)
  const home = page === root
  const theme = themes[temporary] || (cfg.theme === 'inherit' ? (['可莉', 'klee'].includes(config.menuTheme) ? 'klee' : 'sigewinne') : cfg.theme)
  const link = (p, label = '', cmd = command(p.id)) => ({
    id: p.id, number: p.id === 'search' ? '搜索' : p.id.padStart(2, '0'), title: label || p.title, key: builtins.get(p.id)?.key || p.title,
    caption: p.caption || '', icon: p.icon || '', command: cmd
  })
  const children = key => cfg.categories.filter(p => p.parent === key && canView(p.id))
  const top = children('0')
  const homeSize = cfg.paginate ? cfg.homeSize : 100
  const pages = paginate(groupsFor(rows.get(id), role, config, cfg.offMode), cfg.paginate ? cfg.pageSize : 100)
  const total = searching ? results.total : home ? Math.max(1, Math.ceil(top.length / homeSize)) : pages.length
  if (current > total) return error
  const groups = searching ? results.groups : home ? [] : pages[current - 1]
  const from = !home && (current > 1 || trail.length) ? [...trail, pathPart(id, current)] : []
  const links = (home ? top.slice((current - 1) * homeSize, current * homeSize) : children(id))
    .map(p => link(p, '', command(p.id, 1, from)))
  const shortcuts = list => list.filter(r => !r.hidden && access.indexOf(r.scope) <= role && canView(r.target)).map(r => link(byId.get(r.target), r.label))
  const quick = home && cfg.showQuick ? shortcuts(cfg.quick) : []
  const related = !home && cfg.showRelated ? shortcuts(cfg.related.filter(r => r.source === id && byId.get(r.target).parent !== id)) : []
  const homePage = Math.floor(top.indexOf(page) / homeSize) + 1
  let parent = null
  if (!home && !searching && cfg.showParent && (page.parent !== '0' || homePage > 1 || !cfg.showHome)) {
    const back = trail.length ? entry + trail.join('/') : command(page.parent, Math.max(homePage, 1))
    parent = link(byId.get(page.parent), '', back)
  }
  const prev = current > 1 ? command(id, current - 1, trail) : ''
  const next = current < total ? command(id, current + 1, trail) : ''
  const buttons = searching ? groups.map(g => g.button) : [...links, ...related]
  if (prev) buttons.push({ id, title: '上一页', command: prev })
  if (next) buttons.push({ id, title: '下一页', command: next })
  if (parent) buttons.push({ ...parent, title: '上一级' })
  if (!home && cfg.showHome) buttons.push(link(root, '返回首页'))
  const sample = home && cfg.showExample ? (canView(cfg.example) ? link(byId.get(cfg.example)) : links[0]) : null
  const status = cfg.showStatus ? statusFor(id, config) : []
  return {
    imgType: 'png', role,
    home, theme, ...link(page, '', command(id, current, trail)), links, groups, related, quick, parent, status, entry, prev, next, current, total,
    pageLabel: cfg.showNumber && total > 1 ? `第${current}/${total}页` : '', showHome: cfg.showHome,
    buttons: cfg.showButtons ? buttons : [], buttonColumns: cfg.buttonColumns,
    example: sample?.command || '', exampleTitle: sample?.title || '',
    brand: cfg.brand, section: cfg.section, homeTitle: cfg.title, subtitle: cfg.subtitle, footer: cfg.footer,
    intro: cfg.intro.replaceAll('#原神菜单', cfg.primary).replaceAll('{主指令}', cfg.primary),
    tip: page.tip || '', note: page.note || '', empty: !home && !links.length && !groups.length && !status.length && !related.length,
    restricted: ['', '群管理', '主人专用'][levels.get(searching ? '0' : id)],
    prefixes: cfg.showPrefixes ? Object.entries(prefixes).map(([key, [prefix]]) => [prefix, cfg['prefix_' + key]]) : [],
    saveId: `menu-${id}-${current}-${theme}-${role}${temporary ? '-named' : ''}-${trail.map(s => s.split('-')[1] || 1).join('-')}-${['news', 'announce', 'activity'].map(k => config[k] == null ? 'x' : Number(config[k])).join('')}`
  }
}

export function textMenu (data) {
  const lines = [`【${data.title}】${data.pageLabel} ` + [data.brand, data.subtitle].filter(Boolean).join(' · ')]
  if (data.home) {
    if (data.intro) lines.push(data.intro)
    if (data.example) lines.push(`发送 ${data.example} 查看「${data.exampleTitle}」`)
    if (data.prefixes.length) lines.push(data.prefixes.map(([p, game]) => p + ' ' + game).join('   '))
    if (data.section) lines.push('◆ ' + data.section)
  } else {
    if (data.restricted) lines.push(data.restricted)
    if (data.tip) lines.push(data.tip)
    if (data.empty) lines.push('本页暂时没有可显示的指令。')
  }
  if (data.status.length) lines.push(data.status.join(' · '))
  for (const group of data.groups) {
    lines.push('', '◆ ' + group.title)
    for (const row of group.rows) lines.push((row.off ? '〔未开启〕' : '') + (row.cmd ? row.cmd + '　' : '') + row.description)
  }
  if (data.note) lines.push('', data.note)
  for (const item of data.links) lines.push(`${item.command} · ${item.title}${item.caption ? '　' + item.caption : ''}`)
  for (const item of data.quick) lines.push(`快捷入口：${item.command} · ${item.title}`)
  for (const item of data.related) lines.push(`相关菜单：${item.command} · ${item.title}`)
  if (data.prev) lines.push('上一页　' + data.prev)
  if (data.next) lines.push('下一页　' + data.next)
  if (data.parent) lines.push('返回上级　' + data.parent.command)
  if (!data.home && data.showHome) lines.push('返回首页　' + data.entry)
  if (data.footer) lines.push('', data.footer)
  return lines.join('\n')
}
