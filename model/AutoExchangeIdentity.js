// 保留原插件国服和渠道服边界。这里不构造通用 MysApi，判断区服不会创建临时设备。
export const games = {
  gs: { biz: 'hk4e_cn', region: 'cn_gf01', host: 'public-operation-hk4e.mihoyo.com' },
  sr: { biz: 'hkrpg_cn', region: 'prod_gf_cn', host: 'hkrpg-api.mihoyo.com' },
  zzz: { biz: 'nap_cn', region: 'prod_gf_cn', host: 'public-operation-nap.mihoyo.com' },
  pet: { biz: 'hyg_cn', region: 'prod_gf_cn', host: 'hyg-sdk.mihoyo.com' }
}

export function regionType (game, uid) {
  if (!Object.hasOwn(games, game) || !/^[1-9]\d{7,11}$/.test(String(uid))) return 'unsupported'
  const prefix = String(uid).slice(0, -8)
  if (game === 'gs' || game === 'sr') {
    if (prefix === '5') return 'bili'
    if (['6', '7', '8', '9', '18'].includes(prefix)) return 'overseas'
  } else if (game === 'zzz' ? ['10', '13', '15', '17'].includes(prefix) : ['6', '7', '8', '9'].includes(prefix)) return 'overseas'
  return 'cn'
}

const ids = ['account_id', 'account_id_v2', 'ltuid', 'ltuid_v2', 'stuid', 'uid', 'login_uid']
const mids = ['account_mid_v2', 'ltmid_v2', 'mid', 'stmid_v2']
const allowed = new Set(['account_id', 'cookie_token', 'ltuid', 'ltoken', 'account_id_v2', 'cookie_token_v2', 'ltuid_v2', 'ltoken_v2', 'account_mid_v2', 'ltmid_v2'])

// 只接受本次绑定账号的完整登录资料；历史设备字段、长期凭据和无关 Cookie 不转发。
export function exchangeCookie ({ ck, ltuid }) {
  if (!/^\d{1,20}$/.test(String(ltuid)) || typeof ck !== 'string' || ck.length > 16384 || /[^\x20-\x7e]/.test(ck)) return null
  const fields = new Map()
  for (const item of ck.split(';')) {
    const pos = item.indexOf('=')
    const name = (pos < 0 ? item : item.slice(0, pos)).trim()
    if (!allowed.has(name) && !ids.includes(name) && !mids.includes(name)) continue
    const value = item.slice(pos + 1).trim()
    if (pos < 0 || !value || /[\s,"\\]/.test(value) || (fields.has(name) && fields.get(name) !== value)) return null
    fields.set(name, value)
  }
  if (ids.some(name => fields.has(name) && fields.get(name) !== String(ltuid))) return null
  if (new Set(mids.map(name => fields.get(name)).filter(Boolean)).size > 1) return null
  if (!fields.has('cookie_token_v2') && !fields.has('cookie_token')) return null
  for (const [token, id, mid] of [['cookie_token', 'account_id'], ['ltoken', 'ltuid'], ['cookie_token_v2', 'account_id_v2', 'account_mid_v2'], ['ltoken_v2', 'ltuid_v2', 'ltmid_v2']]) {
    if (fields.has(token) && (!fields.has(id) || (mid && !fields.has(mid)))) return null
  }
  return [...fields].filter(([key]) => allowed.has(key)).map(([key, value]) => `${key}=${value}`).join('; ')
}

export function matchesRole (roles, { game, uid }) {
  const { biz, region } = games[game]
  return roles.filter(role => String(role?.game_uid) === String(uid) && role.region === region && role.game_biz === biz).length === 1
}
