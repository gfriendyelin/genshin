import { UserDB, MysUserDB } from './db/index.js'
import Cfg from './Cfg.js'

/**
 * 按当前绑定关系读取指定游戏。使用现有 ORM 的只读查询，避免依赖签到游戏列表。
 * 出错直接中止本轮，绝不能拿不完整的账号集合执行解绑清理。
 */
export async function readExchangeAccounts (games) {
  const excluded = Cfg.getConfig('banuid')
  const cks = Object.fromEntries(games.map(game => [game, {}]))
  const users = await UserDB.findAll({ attributes: ['id', 'type', 'ltuids'], raw: true })
  const bindings = new Map()
  for (const { id, type, ltuids } of users) {
    if (!id || !ltuids) continue
    for (const key of String(ltuids).split(',')) {
      const ltuid = key.trim()
      if (!ltuid) continue
      // 保留原来的执行身份。其他已绑定 QQ 仅用于维护，不复制任务，不扩展提交权限。
      if (!bindings.has(ltuid)) bindings.set(ltuid, { qq: id, qqs: new Set() })
      if ((!type || type === 'qq') && /^[1-9]\d{4,11}$/.test(String(id))) bindings.get(ltuid).qqs.add(String(id))
    }
  }

  const ids = [...bindings.keys()]
  for (let offset = 0; offset < ids.length; offset += 500) {
    const rows = await MysUserDB.findAll({
      attributes: ['ltuid', 'uids', 'ck', 'device'],
      where: { ltuid: ids.slice(offset, offset + 500) },
      raw: true
    })
    for (const row of rows) {
      const { qq, qqs } = bindings.get(String(row.ltuid)) || {}
      if (!qq || !row.ck) continue
      const uids = typeof row.uids === 'string' ? JSON.parse(row.uids) : row.uids
      if (!uids || typeof uids !== 'object' || Array.isArray(uids)) throw new Error('角色列表格式异常')
      for (const game of games) {
        const list = uids[game] ?? []
        if (!Array.isArray(list)) throw new Error('角色列表格式异常')
        for (const value of list) {
          const uid = String(value)
          if (!/^\d+$/.test(uid)) throw new Error('角色 UID 格式异常')
          if (excluded[game]?.some(id => String(id) === uid)) continue
          if (cks[game][uid] && String(cks[game][uid].ltuid) !== String(row.ltuid)) {
            cks[game][uid].conflict = true
            continue
          }
          cks[game][uid] = {
            qq, qqs: [...qqs], uid, ltuid: row.ltuid, device_id: row.device,
            ck: row.ck
          }
        }
      }
    }
  }
  return cks
}

// 扫描可能持续数分钟。提交前再次核对原绑定，防止中途解绑、换号或更换登录资料。
export async function bindingCurrent ({ game, uid }, info) {
  if (info.conflict || Cfg.getConfig('banuid')[game]?.some(id => String(id) === String(uid))) return false
  const [user, row] = await Promise.all([
    UserDB.findByPk(info.qq, { attributes: ['ltuids'], raw: true }),
    MysUserDB.findByPk(info.ltuid, { attributes: ['ck', 'uids', 'device'], raw: true })
  ])
  if (!row || row.ck !== info.ck || row.device !== info.device_id || !String(user?.ltuids || '').split(',').some(id => id.trim() === String(info.ltuid))) return false
  const roles = typeof row.uids === 'string' ? JSON.parse(row.uids) : row.uids
  return Array.isArray(roles?.[game]) && roles[game].some(id => String(id) === String(uid))
}
