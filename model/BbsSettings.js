import { readFileSync } from 'node:fs'

// 锅巴选项与执行计划共用板块表。signId 是打卡 ID，不是帖子列表的 forumId。
const forums = JSON.parse(readFileSync(new URL('../defSet/mys.json', import.meta.url), 'utf8'))
const byId = new Map(forums.map(forum => [String(forum.signId), forum]))
export const forumOptions = Array.from(byId, ([value, forum]) => ({ value, label: forum.name }))
const switches = { bbsCheckIn: '社区打卡', bbsBrowse: '浏览帖子', bbsVote: '帖子点赞' }
const limits = {
  bbsCoinLimit: ['米币模式板块数', byId.size, 0],
  bbsBrowseCount: ['每板块浏览帖数', 2, 2],
  bbsVoteCount: ['每帖点赞次数', 5, 5]
}

function count (value, max) {
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) value = Number(value)
  if (Number.isSafeInteger(value) && value >= 0 && value <= max) return value
}

function selected (value) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter(v => typeof v === 'string' || typeof v === 'number').map(String))]
}

// 缺字段才沿用旧行为。显式清空、关闭、填 0 都不能被默认值覆盖。
export function bbsSettings (config) {
  const data = {
    bbsForums: config.bbsForums === undefined ? [...byId.keys()] : selected(config.bbsForums).filter(id => byId.has(id))
  }
  for (const key of Object.keys(switches)) data[key] = config[key] === undefined || config[key] === true
  for (const [key, [, max, fallback]] of Object.entries(limits)) {
    data[key] = config[key] === undefined ? fallback : count(config[key], max) ?? 0
  }
  return data
}

// 先完成整批校验，再交给锅巴统一落盘，不在此修改当前运行配置。
export function validateBbsFields (fields) {
  for (const [key, label] of Object.entries({ ...switches, AutobbsSign: '社区自动签到' })) {
    const name = `config.${key}`
    if (fields.has(name) && typeof fields.get(name) !== 'boolean') return `${label}开关无效`
  }
  for (const [key, [label, max]] of Object.entries(limits)) {
    const name = `config.${key}`
    if (!fields.has(name)) continue
    const value = count(fields.get(name), max)
    if (value === undefined) return `${label}应为 0～${max} 的整数`
    fields.set(name, value)
  }
  if (fields.has('config.bbsForums')) {
    const raw = fields.get('config.bbsForums')
    if (!Array.isArray(raw) || raw.some(v => !['string', 'number'].includes(typeof v) || !byId.has(String(v)))) return '社区签到板块无效，请刷新锅巴后重新选择'
    fields.set('config.bbsForums', selected(raw))
  }
  if (fields.has('white.exQQ')) {
    const ids = fields.get('white.exQQ')
    if (!Array.isArray(ids) || ids.some(id => !['string', 'number'].includes(typeof id) || !String(id).trim())) return '社区经验模式账号列表无效'
    fields.set('white.exQQ', [...new Set(ids.map(id => String(id).trim()))])
  }
  if (fields.has('config.bbsSignTime')) {
    const cron = fields.get('config.bbsSignTime')
    if (typeof cron !== 'string' || ![5, 6].includes(cron.trim().split(/\s+/).length)) return '社区签到时间请填写 5 或 6 段 cron 表达式'
    fields.set('config.bbsSignTime', cron.trim())
  }
}

export function bbsPlan (settings, white, userId, name = '全部') {
  const experience = Array.isArray(white.exQQ) && white.exQQ.some(id => String(id) === String(userId))
  const posts = settings.bbsBrowse ? settings.bbsBrowseCount : 0
  const votes = posts && settings.bbsVote ? settings.bbsVoteCount : 0
  let list = settings.bbsForums.map(id => byId.get(id))
  let reason = ''
  if (!settings.bbsCheckIn) reason = '社区打卡已关闭'
  else if (!list.length) reason = '锅巴未选择任何社区签到板块'
  else if (name !== '全部') {
    list = list.filter(f => f.name === name || f.otherName.includes(name))
    if (!list.length) reason = '该社区板块未开启或不存在'
  } else if (!experience && settings.bbsCoinLimit) {
    list = list.slice(0, settings.bbsCoinLimit)
  }
  return { experience, posts, votes, forums: reason ? [] : list, reason }
}
