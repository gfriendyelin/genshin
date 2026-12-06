import fetch from 'node-fetch'

/** 官方前瞻直播（miyolive）账号，用于定位节目 actId */
const GAME_INFO = {
  gs: { uid: '75276539', gid: '2' },
  sr: { uid: '80823548', gid: '6' },
  zzz: { uid: '152039148', gid: '8' },
  bh3: { uid: '73565430', gid: '1' }
}

/**
 * 是否配置了「官方前瞻直播码」来源。
 * 目前只有 gs / sr / zzz / bh3；星布谷地（pet）暂无直播码，返回 false。
 * 以后星布谷地开放直播码时，只需在上面的 GAME_INFO 增加 pet 的 uid/gid，
 * 自动兑换会通过本函数自动开始抓取，无需再改 autoExchange 里的逻辑。
 */
export function hasLiveCodes (game) {
  return Boolean(GAME_INFO[game])
}

// actId 短时缓存，避免每轮都翻官方帖子；有效期远小于一次前瞻码的有效期
const ACT_CACHE_TTL = 60 * 60
const TIMEOUT = 10_000
// 读取失败（活动结束 / actId 失效 / 接口异常）后的短时缓存：
// 10 分钟内不再请求该游戏的直播码，避免每 5 分钟检测都重复翻帖子。
// 新节目最多延迟 10 分钟被发现，对按天有效的兑换码影响很小。
const FAIL_CACHE_TTL = 10 * 60

async function getJson (url, headers = {}) {
  let res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return await res.json()
}

function failCacheKey (game) {
  return `genshin:autoExchange:live_fail:${game}`
}

/** 记录一次失败，短时间内跳过该游戏，避免每轮检测重复请求 */
async function markLiveFail (game) {
  try {
    await redis.set(failCacheKey(game), '1', { EX: FAIL_CACHE_TTL })
  } catch (error) {
    // Redis 不可用时忽略，不影响本次结果
  }
}

/** 从官方前瞻节目帖子里找 actId，找不到再用首页导航兜底 */
async function findActId (info) {
  for (let offset = 0; offset <= 40; offset += 20) {
    let ret
    try {
      ret = await getJson(`https://bbs-api.mihoyo.com/painter/api/user_instant/list?offset=${offset}&size=20&uid=${info.uid}`)
    } catch (error) {
      break
    }
    if (ret?.retcode !== 0 || !Array.isArray(ret?.data?.list)) break
    for (const item of ret.data.list) {
      let post = item?.post?.post
      let content = String(post?.structured_content || '')
      let match = content.match(/live\/index\.html\?act_id=([A-Za-z0-9]+)/)
      if (match) return { actId: match[1], createdAt: post?.created_at || null }
    }
    if (ret.data.is_last) break
  }

  try {
    let nav = await getJson(`https://bbs-api.miyoushe.com/apihub/api/home/new?gids=${info.gid}&parts=1%2C3%2C4`)
    let item = (nav?.data?.navigator || []).find(data =>
      /前瞻|特别节目/.test(data?.name || '') && String(data?.app_path || '').includes('act_id='))
    let match = String(item?.app_path || '').match(/act_id=([A-Za-z0-9]+)/)
    if (match) return { actId: match[1], createdAt: null }
  } catch (error) {
    // 导航接口失败时忽略，交给上层记录一次失败日志
  }

  return { actId: '', createdAt: null }
}

/** 读取指定 actId 的直播兑换码 */
async function readLiveCodes (actId) {
  let headers = { 'x-rpc-act_id': actId }
  let index = await getJson('https://api-takumi.mihoyo.com/event/miyolive/index', headers)
  let live = index?.data?.live
  if (!live) throw new Error(index?.message || '前瞻节目数据为空')

  let title = String(live.title || '').trim()
  // remain > 0 表示直播还没结束，兑换码尚未放出
  if (Number(live.remain) > 0) return { codes: [], title, toGetTime: null }
  if (!live.code_ver) throw new Error('前瞻节目缺少 code_ver')

  let now = Math.floor(Date.now() / 1000)
  let result = await getJson(
    `https://api-takumi-static.mihoyo.com/event/miyolive/refreshCode?version=${encodeURIComponent(live.code_ver)}&time=${now}`,
    headers
  )
  if (result?.retcode !== 0) throw new Error(result?.message || '直播兑换码接口返回异常')

  let list = result?.data?.code_list
  if (!Array.isArray(list)) return { codes: [], title, toGetTime: null }
  let codes = [...new Set(list.map(item => String(item?.code || '').trim()).filter(Boolean))]
  return { codes, title, toGetTime: list[0]?.to_get_time || null }
}

/** 从官方帖子发布时间推算兑换码过期时间（帖子发现路径），与手动兑换原逻辑一致 */
function postDeadline (gid, createdAt) {
  let date = new Date(Number(createdAt) * 1000)
  let addDays = (gid === '6' || gid === '8') ? 1 : 5
  date.setDate(date.getDate() + addDays)
  let time = (gid === '2') ? '12:00:00' : '23:59:59'
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()} ${time}`
}

/** 从兑换码可领取时间推算过期时间（导航兜底发现路径），与手动兑换原逻辑一致 */
function navDeadline (gid, toGetTime) {
  let date = new Date(Number(toGetTime) * 1000)
  let s = gid === '2' ? 3 : (gid === '1' || gid === '6') ? 1 : 2
  date.setDate(date.getDate() + s)
  let y = date.getFullYear()
  let m = String(date.getMonth() + 1).padStart(2, '0')
  let d = String(date.getDate()).padStart(2, '0')
  let t = gid === '2' ? '12:00:00' : '23:59:59'
  return `${y}-${m}-${d} ${t}`
}

/**
 * 获取官方前瞻直播兑换码。
 * 返回 { codes, title, deadline }；失败时抛错，由调用方决定是否忽略。
 * deadline 为估算的兑换码过期时间（帖子发现路径用帖子发布时间，导航兜底路径用码可领取时间）；
 * 自动兑换不使用该字段，仅手动兑换展示。
 */
export async function getLiveCodes (game, ignoreFailCache = false) {
  let info = GAME_INFO[game]
  if (!info) return { codes: [], title: '', deadline: '' }

  let cacheKey = `genshin:autoExchange:live_act:${game}`
  try {
    // 最近一次读取失败后的冷却期内直接返回，避免每轮重复请求；
    // 手动查询时传 ignoreFailCache=true，保证用户主动查询能立即重试
    if (!ignoreFailCache && await redis.get(failCacheKey(game))) {
      return { codes: [], title: '', deadline: '' }
    }
  } catch (error) {
    // 缓存不可用时继续正常流程
  }

  let actId = ''
  try {
    actId = await redis.get(cacheKey) || ''
  } catch (error) {
    // 缓存不可用时继续走实时发现
  }

  // 缓存命中：未知发现路径，deadline 用导航兜底公式（基于 to_get_time）估算
  if (actId) {
    try {
      let result = await readLiveCodes(actId)
      return { codes: result.codes, title: result.title, deadline: result.toGetTime ? navDeadline(info.gid, result.toGetTime) : '' }
    } catch (error) {
      // actId 失效（活动结束 / 接口异常）：清掉 actId 并进入冷却，
      // 避免每 5 分钟检测都重新翻帖子；冷却结束后再重新发现
      try {
        await redis.del(cacheKey)
      } catch (e) { /* ignore */ }
      if (!ignoreFailCache) {
        await markLiveFail(game)
        throw error
      }
      // 手动查询：不进入冷却，继续向下重新发现 actId
    }
  }

  let found = await findActId(info)
  actId = found.actId
  if (!actId) {
    await markLiveFail(game)
    throw new Error('未找到前瞻节目 actId')
  }

  try {
    await redis.set(cacheKey, actId, { EX: ACT_CACHE_TTL })
  } catch (error) {
    // 缓存写入失败不影响本次结果
  }

  let result
  try {
    result = await readLiveCodes(actId)
  } catch (error) {
    await markLiveFail(game)
    throw error
  }
  let deadline = found.createdAt
    ? postDeadline(info.gid, found.createdAt)
    : (result.toGetTime ? navDeadline(info.gid, result.toGetTime) : '')
  return { codes: result.codes, title: result.title, deadline }
}
