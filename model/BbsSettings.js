import { readFileSync } from 'node:fs'

const forums = JSON.parse(readFileSync(new URL('../defSet/mys.json', import.meta.url), 'utf8'))
export const forumOptions = forums.map(f => ({ value: String(f.signId), label: f.name }))
const ids = forumOptions.map(f => f.value)

// 7c7b648 中已关闭的操作按空选或 0 处理，更新后不能擅自重新开启。
export const oldSwitches = { bbsForums: 'bbsCheckIn', bbsBrowseCount: 'bbsBrowse', bbsVoteCount: 'bbsVote' }

export function bbsForumIds (values) {
  if (!Array.isArray(values)) return
  if (values.some(id => !['string', 'number'].includes(typeof id) || !ids.includes(String(id)))) return
  return [...new Set(values.map(String))]
}

export function bbsCount (value, max) {
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) value = Number(value)
  if (Number.isInteger(value) && value >= 0 && value <= max) return value
}

export function bbsSettings (config) {
  const { bbsForums = ids, bbsBrowseCount = 2, bbsVoteCount = 5 } = config
  return {
    bbsForums: config.bbsCheckIn === false ? [] : bbsForumIds(bbsForums) ?? [],
    bbsBrowseCount: config.bbsBrowse === false ? 0 : bbsCount(bbsBrowseCount, 2) ?? 0,
    bbsVoteCount: config.bbsVote === false ? 0 : bbsCount(bbsVoteCount, 5) ?? 0
  }
}
