/**
 * 星铁国服自动抽卡记录（五星汇总模块）指令入口。
 * 只新增独立应用，不改动原有 apps/gcLog.js 的手动链接、导入导出与查询功能。
 */
import plugin from '../../../lib/plugins/plugin.js'
import NoteUser from '../model/mys/NoteUser.js'
import MysApi from '../model/mys/mysApi.js'
import GachaLog from '../model/gachaLog.js'
import { getSavedSummary, syncSummary } from '../model/starRailAuto/sync.js'
import { syncHistory } from '../model/starRailAuto/history.js'
import { readHistoryStatus } from '../model/starRailAuto/store.js'
import { POOLS, formatDuration, formatTime, resolveRegion, sanitizeError } from '../model/starRailAuto/utils.js'

const BASE_DIR = './data/starRailAuto'
const AUTHKEY_REDIS_PREFIX = 'Yz:genshin:gachaLog:url:'

export class starRailAutoGacha extends plugin {
  constructor() {
    super({
      name: '星铁·自动抽卡记录',
      dsc: '星铁国服五星汇总自动获取',
      event: 'message',
      priority: 300,
      rule: [
        {
          reg: /^[*＊#]?星铁自动(更新|同步)(?:\s*全量)?$/,
          fnc: 'autoUpdate'
        },
        {
          reg: /^[*＊#]?星铁五星记录(.*)$/,
          fnc: 'fiveStarList'
        },
        {
          reg: /^[*＊#]?星铁自动状态(?:\s*\d+)?$/,
          fnc: 'autoStatus'
        },
        {
          reg: /^[*＊#]?星铁自动帮助$/,
          fnc: 'autoHelp'
        }
      ]
    })
  }

  prepareContext() {
    if (this.e) {
      this.e.isSr = true
      this.e.game = 'sr'
    }
  }

  /** 读档按发送者分目录。只有联网更新才要求该角色属于当前绑定的账号。 */
  async resolveAccount({ localOnly = false } = {}) {
    this.prepareContext()
    const ids = String(this.e.msg || '').match(/\d+/g) || []
    if (ids.length > 1 || (ids.length && !/^[125]\d{8}$/.test(ids[0]))) {
      return { error: '请指定一个完整的星铁国服 UID（1、2 或 5 开头的 9 位数字）。' }
    }
    let note
    try {
      note = await NoteUser.create(this.e)
    } catch (error) {
      if (!localOnly || !ids.length) return { error: `读取用户绑定失败：${sanitizeError(error)}` }
    }
    const uid = String(ids[0] || note?.getUid('sr') || '')
    if (!uid) {
      return { error: localOnly ? '请在指令后指定本人星铁国服 UID。' : '请先绑定星铁国服角色。' }
    }
    try {
      const region = resolveRegion(uid)
      const data = note?.getUidData(uid, 'sr')
      const owner = data?.type === 'ck' ? note.mysUsers?.[data.ltuid || data.ltuid_v2] : null
      const ckUser = owner?.ck && owner.ownUid(uid, 'sr') ? owner : null
      if (!localOnly && !ckUser) {
        return { error: `UID ${uid} 未绑定到你的米游社账号，请私聊发送 *扫码登录 并切换到本人角色。` }
      }
      return { uid, region, ckUser }
    } catch (error) {
      return { error: sanitizeError(error) }
    }
  }

  runSync(account) {
    return syncSummary({
      userId: String(this.e.user_id),
      uid: account.uid,
      region: account.region,
      cookie: account.ckUser.ck,
      baseDir: BASE_DIR,
      deviceId: account.ckUser.device
    })
  }

  /** 联动池等场景接口可能返回 cards 为空但存在五星/垫抽，此时累计抽数应显示未知而非 0。 */
  drawsText(item) {
    const cards = item?.cards
    const cardCount = Array.isArray(cards) ? cards.length : (Number.isInteger(cards) ? cards : null)
    const stars = Array.isArray(item?.fiveStars) ? item.fiveStars.length : Number(item?.fiveStars || 0)
    const pity = Number(item?.pity || 0)
    if (cardCount === 0 && (stars > 0 || pity > 0)) return '累计未知'
    return `累计 ${item?.totalDraws ?? 0} 抽`
  }

  async autoUpdate() {
    const account = await this.resolveAccount()
    if (account.error) return this.e.reply(account.error)
    await this.e.reply(`开始更新 UID ${account.uid} 的星铁五星汇总与完整逐抽记录，请稍候...`)

    const summaryResult = await this.runSummaryWithRefresh(account)

    let authkey = null
    try {
      authkey = await redis.get(`${AUTHKEY_REDIS_PREFIX}${account.uid}`)
    } catch {
      authkey = null
    }
    const historyResult = authkey
      ? await syncHistory({
          userId: String(this.e.user_id),
          uid: account.uid,
          authkey,
          full: /全量$/.test(this.e.msg),
          baseDir: BASE_DIR
        })
      : {
          ok: false,
          code: 'NO_AUTHKEY',
          skipped: true,
          added: 0,
          pools: {},
          message: '未找到有效的官方跃迁抽卡链接'
        }

    /** 优先渲染更新结果图片；失败回退文本。 */
    try {
      if (typeof this.renderImg === 'function') {
        const updateData = this.buildUpdateRenderData(account, summaryResult, historyResult)
        const img = await this.renderImg('genshin', 'StarRail/html/starRailAuto/update', updateData, {
          retType: 'base64',
          scale: 1
        })
        if (img) return this.e.reply([img])
      }
    } catch (error) {
      if (typeof logger !== 'undefined') logger?.mark?.(`[星铁自动更新] 图片渲染失败，回退文本：${sanitizeError(error)}`)
    }

    return this.e.reply([
      this.formatSummaryResult(account.uid, summaryResult),
      '',
      this.formatHistoryResult(historyResult)
    ].join('\n'))
  }

  summaryFailureHint(code) {
    return {
      CK_INVALID: '请发送 *扫码登录 或 *刷新ck 更新米游社登录后再试。',
      AUTH_EXPIRED: '活动授权已失效，请稍后重试；若持续失败请重新登录米游社。',
      NO_TOKEN: '未获取到活动授权，请确认账号为星铁国服且登录有效。',
      BADGE_REJECTED: '小程序授权被拒绝，请确认账号为星铁国服且登录有效。',
      RATE_LIMITED: '接口请求过于频繁，请稍后再试。',
      NETWORK: '网络请求失败，请稍后重试。',
      HTTP: '接口返回异常，请稍后重试。'
    }[code] || ''
  }

  historyFailureHint(code) {
    return {
      UID_MISMATCH: '抽卡链接与当前角色不匹配，请检查角色后重新发送本人链接。',
      AUTHKEY_EXPIRED: '抽卡链接已失效，请重新进入游戏复制新的官方跃迁链接并发送。',
      NETWORK: '网络异常，请稍后重试。',
      RATE_LIMITED: '接口请求过于频繁，请稍后再试。',
      STORE_CORRUPT: '本地逐抽记录文件异常，已停止覆盖该卡池，请检查文件内容。',
      STORE_ERROR: '本地逐抽记录写入失败，请检查磁盘状态。'
    }[code] || ''
  }

  buildUpdateRenderData(account, summaryResult, historyResult) {
    let summary
    if (summaryResult?.ok) {
      const pools = []
      for (const pool of POOLS) {
        const item = summaryResult.pools?.[pool.type]
        if (!item) continue
        const stars = Number(item.fiveStars) || 0
        const pity = Number(item.pity) || 0
        const total = Number(item.totalDraws) || 0
        const hasCards = typeof item.cards === 'number' ? item.cards > 0 : total > 0
        pools.push({
          shortName: pool.shortName,
          added: Number(item.added) || 0,
          fiveStars: stars,
          drawsText: !hasCards && (stars > 0 || pity > 0) ? '累计未知' : `累计 ${total} 抽`,
          pity
        })
      }
      summary = {
        tone: 'ok',
        status: '更新成功',
        headline: `新增 ${summaryResult.added ?? 0} 条 · 耗时 ${formatDuration(summaryResult.durationMs)}`,
        detail: summaryResult.added > 0
          ? '新增五星已合并保存，可发送 *星铁五星记录 查看详情'
          : '已是最新，本次没有新增五星记录',
        pools
      }
    } else {
      const retcode = summaryResult?.retcode != null ? `（retcode ${summaryResult.retcode}）` : ''
      summary = {
        tone: 'danger',
        status: '更新失败',
        headline: `${summaryResult?.message || '未知错误'}${retcode}`,
        detail: `${this.summaryFailureHint(summaryResult?.code)}${this.summaryFailureHint(summaryResult?.code) ? ' ' : ''}本地已保存的历史汇总记录未被修改。`,
        pools: []
      }
    }

    const historyPools = []
    for (const pool of POOLS) {
      const item = historyResult?.pools?.[pool.type]
      if (item?.added > 0) {
        historyPools.push({ shortName: pool.shortName, added: item.added, total: item.total ?? 0 })
      }
    }
    let history
    if (historyResult?.ok) {
      history = {
        tone: 'ok',
        status: historyResult.added > 0 ? '更新完成' : '已是最新',
        headline: historyResult.added > 0
          ? `新增 ${historyResult.added} 条 · 耗时 ${formatDuration(historyResult.durationMs)}`
          : '本次没有新增逐抽记录',
        detail: historyResult.added > 0
          ? '新增逐抽记录已写入原 srJson 目录'
          : '本地逐抽记录保持最新，历史记录未被修改',
        addedPools: historyPools
      }
    } else if (historyResult?.code === 'NO_AUTHKEY') {
      history = {
        tone: 'warn',
        status: '未更新',
        headline: '尚未缓存有效的官方跃迁抽卡链接',
        detail: '发送官方跃迁抽卡链接后再试；五星汇总更新不受影响。',
        addedPools: []
      }
    } else if (historyResult?.code === 'BUSY') {
      history = {
        tone: 'warn',
        status: '更新中',
        headline: '该 UID 的完整逐抽记录正在更新中',
        detail: '请稍后再试。',
        addedPools: []
      }
    } else {
      const retcode = historyResult?.retcode != null ? `（retcode ${historyResult.retcode}）` : ''
      const hint = this.historyFailureHint(historyResult?.code)
      const saved = historyResult?.added > 0
        ? `已保存本次已获取的新增逐抽记录 ${historyResult.added} 条。`
        : '已保存的历史逐抽记录未被修改。'
      history = {
        tone: 'danger',
        status: '更新失败',
        headline: `${historyResult?.message || '未知错误'}${retcode}`,
        detail: `${hint ? `${hint} ` : ''}${saved}`,
        addedPools: historyPools
      }
    }

    return {
      ...this.getRenderBase(),
      saveId: `starRailAuto-update-${account.uid}`,
      game: 'sr',
      uid: account.uid,
      region: account.region,
      summary,
      history
    }
  }

  async runSummaryWithRefresh(account) {
    let result = await this.runSync(account)
    if (!result.ok && result.code === 'CK_INVALID') {
      let refreshed = null
      try {
        refreshed = await MysApi.refreshCk(account.ckUser.ck, account.uid, 'sr')
      } catch {
        refreshed = null
      }
      if (refreshed?.ok && refreshed.ck) {
        account.ckUser.ck = refreshed.ck
        await this.e.reply('Cookie 已自动刷新，正在重试获取星铁五星汇总...')
        result = await this.runSync(account)
      }
    }
    return result
  }

  formatSummaryResult(uid, result) {
    return result.ok ? this.formatSuccess(uid, result) : this.formatFailure(uid, result)
  }

  formatHistoryResult(result) {
    const lines = ['【完整逐抽记录】']
    const appendAdded = () => {
      for (const pool of POOLS) {
        const item = result.pools?.[pool.type]
        if (item && item.added > 0) lines.push(`${pool.shortName}：新增 ${item.added} 条（共 ${item.total ?? 0} 条）`)
      }
    }
    if (result.ok) {
      if (result.added > 0) {
        lines.push(`更新完成：新增 ${result.added} 条，耗时 ${formatDuration(result.durationMs)}`)
        appendAdded()
      } else {
        lines.push('已是最新：本次没有新增逐抽记录')
      }
      return lines.join('\n')
    }
    if (result.code === 'NO_AUTHKEY') {
      lines.push('未更新：尚未缓存有效的官方跃迁抽卡链接。')
      lines.push('发送官方跃迁抽卡链接（含 authkey）后再试；五星汇总更新不受影响。')
      return lines.join('\n')
    }
    if (result.code === 'BUSY') {
      lines.push('该 UID 的完整逐抽记录正在更新中，请稍后再试。')
      return lines.join('\n')
    }
    lines.push(`更新失败：${result.message || '未知错误'}${result.retcode != null ? `（retcode ${result.retcode}）` : ''}`)
    const hint = this.historyFailureHint(result.code)
    if (hint) lines.push(hint)
    if (result.added > 0) {
      lines.push(`已保存本次已获取的新增逐抽记录：${result.added} 条`)
      appendAdded()
    } else {
      lines.push('已保存的历史逐抽记录未被修改。')
    }
    return lines.join('\n')
  }

  formatSuccess(uid, result) {
    const lines = [
      '星铁五星汇总更新完成',
      `UID：${uid}`,
      `新增五星：${result.added} 条 · 耗时 ${formatDuration(result.durationMs)}`
    ]
    for (const pool of POOLS) {
      const item = result.pools?.[pool.type]
      if (!item) continue
      const added = item.added > 0 ? `（+${item.added}）` : ''
      lines.push(`${pool.shortName}：五星 ${item.fiveStars} 条 / ${this.drawsText(item)} / 垫抽 ${item.pity}${added}`)
    }
    lines.push('', '发送 *星铁五星记录 查看详情，*星铁自动状态 查看同步状态。')
    return lines.join('\n')
  }

  formatFailure(uid, result) {
    const lines = [
      '星铁五星汇总更新失败',
      `UID：${uid}`,
      `原因：${result.message || '未知错误'}${result.retcode != null ? `（retcode ${result.retcode}）` : ''}`
    ]
    const hints = {
      CK_INVALID: '请发送 *扫码登录 或 *刷新ck 更新米游社登录后再试。',
      AUTH_EXPIRED: '活动授权已失效，请稍后重试；若持续失败请重新登录米游社。',
      NO_TOKEN: '未获取到活动授权，请确认米游社登录有效且账号已绑定星铁国服角色。',
      BADGE_REJECTED: '小程序授权被拒绝，请确认账号为星铁国服且登录状态有效。',
      RATE_LIMITED: '接口请求过于频繁，请稍后再试。',
      NETWORK: '网络请求失败，请稍后重试。',
      HTTP: '接口返回异常，请稍后重试。'
    }
    if (result.code === 'BUSY') {
      lines.push('该 UID 正在更新中，请等待本次更新完成后再试。')
    } else if (hints[result.code]) {
      lines.push(hints[result.code])
    }
    lines.push('本地已保存的历史汇总记录未被修改。')
    return lines.join('\n')
  }

  async autoStatus() {
    const account = await this.resolveAccount({ localOnly: true })
    if (account.error) return this.e.reply(account.error)
    const userId = String(this.e.user_id)
    let doc = null
    let summaryError = null
    try {
      doc = getSavedSummary({ userId, uid: account.uid, baseDir: BASE_DIR })
    } catch (error) {
      summaryError = sanitizeError(error)
    }
    let historyDoc = null
    let historyError = null
    try {
      historyDoc = readHistoryStatus({ userId, uid: account.uid, baseDir: BASE_DIR })
    } catch (error) {
      historyError = sanitizeError(error)
    }
    let authkeyPresent = null
    if (account.ckUser) {
      try {
        authkeyPresent = Boolean(await redis.get(`${AUTHKEY_REDIS_PREFIX}${account.uid}`))
      } catch { /* 缓存不可用时仍可显示个人存档 */ }
    }

    /** 优先渲染状态图片；失败回退文本。 */
    try {
      if (typeof this.renderImg === 'function') {
        const statusData = this.buildStatusRenderData(account, doc, historyDoc, authkeyPresent, summaryError, historyError)
        const img = await this.renderImg('genshin', 'StarRail/html/starRailAuto/status', statusData, {
          retType: 'base64',
          scale: 1
        })
        if (img) return this.e.reply([img])
      }
    } catch (error) {
      if (typeof logger !== 'undefined') logger?.mark?.(`[星铁自动状态] 图片渲染失败，回退文本：${sanitizeError(error)}`)
    }

    const lines = ['星铁自动状态', `UID：${account.uid}（${account.region}）`, '', '【五星汇总】']
    if (summaryError) {
      lines.push(`状态读取失败：${summaryError}`)
    } else if (!doc) {
      lines.push('暂无汇总数据，请先发送 *星铁自动更新。')
    } else {
      lines.push(`最近尝试：${formatTime(doc.lastAttemptAt)}`)
      lines.push(`最近成功：${formatTime(doc.lastSuccessAt)}`)
      if (doc.lastResult) {
        lines.push(`最近结果：新增 ${doc.lastResult.added ?? 0} 条，耗时 ${formatDuration(doc.lastResult.durationMs)}`)
      }
      if (doc.lastError) {
        const err = doc.lastError
        lines.push(`最近错误：${err.message || err.code || '未知错误'}${err.retcode != null ? `（retcode ${err.retcode}）` : ''} · ${formatTime(err.at)}`)
      } else {
        lines.push('最近错误：无')
      }
      const pools = doc.pools || {}
      if (Object.keys(pools).length) {
        for (const pool of POOLS) {
          const item = pools[pool.type]
          if (!item) continue
          lines.push(`${pool.shortName}：五星 ${item.fiveStars?.length ?? 0} 条 / ${this.drawsText(item)} / 垫抽 ${item.pity ?? 0}`)
        }
      }
    }

    lines.push('', '【完整逐抽同步】')
    if (historyError) {
      lines.push(`状态读取失败：${historyError}`)
    } else if (!historyDoc) {
      lines.push('暂无同步记录（需要先发送官方跃迁抽卡链接以缓存 AuthKey）。')
    } else {
      lines.push(`最近尝试：${formatTime(historyDoc.lastAttemptAt)}`)
      lines.push(`最近成功：${formatTime(historyDoc.lastSuccessAt)}`)
      if (historyDoc.lastResult) {
        const partial = historyDoc.lastResult.partial ? '（部分保存）' : ''
        lines.push(`最近结果：新增 ${historyDoc.lastResult.added ?? 0} 条${partial}，耗时 ${formatDuration(historyDoc.lastResult.durationMs)}`)
      }
      if (historyDoc.lastError) {
        const err = historyDoc.lastError
        lines.push(`最近错误：${err.message || err.code || '未知错误'}${err.retcode != null ? `（retcode ${err.retcode}）` : ''} · ${formatTime(err.at)}`)
      } else {
        lines.push('最近错误：无')
      }
    }
    lines.push(`当前缓存抽卡链接：${authkeyPresent === null ? '未检查' : authkeyPresent ? '有（过期后需重新发送官方链接）' : '无'}`)
    lines.push('说明：逐抽同步仅复用已有官方链接的 AuthKey，不会自动生成 AuthKey。')
    return this.e.reply(lines.join('\n'))
  }

  buildStatusBlock(source) {
    if (!source) return null
    const err = source.lastError
    return {
      hasError: Boolean(err),
      lastAttemptTime: formatTime(source.lastAttemptAt),
      lastSuccessTime: formatTime(source.lastSuccessAt),
      lastResultText: source.lastResult
        ? `新增 ${source.lastResult.added ?? 0} 条${source.lastResult.partial ? '（部分保存）' : ''} · ${formatDuration(source.lastResult.durationMs)}`
        : '暂无更新结果',
      errorText: err
        ? `${err.message || err.code || '未知错误'}${err.retcode != null ? `（retcode ${err.retcode}）` : ''} · ${formatTime(err.at)}`
        : '无'
    }
  }

  buildStatusRenderData(account, doc, historyDoc, authkeyPresent, summaryError, historyError) {
    const pools = []
    for (const pool of POOLS) {
      const item = doc?.pools?.[pool.type]
      if (!item) continue
      pools.push({
        shortName: pool.shortName,
        fiveStarCount: Array.isArray(item.fiveStars) ? item.fiveStars.length : 0,
        drawsText: this.drawsText(item),
        pity: item.pity ?? 0
      })
    }
    return {
      ...this.getRenderBase(),
      saveId: `starRailAuto-status-${account.uid}`,
      game: 'sr',
      uid: doc?.uid || account.uid,
      region: doc?.region || account.region,
      summaryError: summaryError || '',
      summary: this.buildStatusBlock(doc),
      summaryPools: pools,
      historyError: historyError || '',
      history: this.buildStatusBlock(historyDoc),
      authkeyPresent,
      authkeyText: authkeyPresent === null ? '未检查' : authkeyPresent
        ? '有缓存，链接可能提前失效，过期后请重新发送'
        : '无（需发送官方跃迁链接）'
    }
  }

  /** 与现有 base.screenData 保持一致的 StarRail 渲染上下文（layout、头图、资源路径等）。 */
  getRenderBase() {
    try {
      const gacha = new GachaLog({ user_id: this.e.user_id, isSr: true, game: 'sr' })
      if (gacha?.screenData) return { ...gacha.screenData }
    } catch { /* 回退到最小字段 */ }
    const root = process.cwd().replace(/\\/g, '/')
    return {
      cwd: root,
      game: 'sr',
      genshinLayout: `${root}/plugins/genshin/resources/html/layout/genshin.html`,
      defaultLayout: `${root}/plugins/genshin/resources/html/layout/default.html`,
      pluResPath: `${root}/plugins/genshin/resources/StarRail/`,
      headImg: ''
    }
  }

  /** 国服小程序 icon / big_icon 为远程图片地址时作为备用图标。 */
  starIconUrl(item) {
    const raw = [item?.icon, item?.big_icon].find(value => typeof value === 'string' && value.trim())
    if (!raw) return ''
    const text = raw.trim()
    if (/^https?:\/\//i.test(text)) return text
    if (text.startsWith('//')) return `https:${text}`
    return ''
  }

  /** 与现有 gacha-log.html 相同：优先使用 miao 本地图标，失败再用接口远程图标。 */
  getMiaoIcon(name, itemType) {
    if (!name) return ''
    try {
      return GachaLog.getIcon(name, itemType || '角色', 'sr') || ''
    } catch {
      return ''
    }
  }

  getStarTone(count, max) {
    const num = Number(count) || 0
    if (num <= 10) return 'gold'
    if (num < max * 0.5) return 'good'
    if (num < max * 0.83) return 'normal'
    return 'bad'
  }

  buildFiveStarRenderData(account, doc, selected) {
    const pools = []
    for (const pool of POOLS) {
      if (selected && pool.type !== selected.type) continue
      const item = doc.pools?.[pool.type] || { fiveStars: [], cards: [], totalDraws: 0, pity: 0 }
      const stars = Array.isArray(item.fiveStars) ? item.fiveStars : []
      const max = ['12', '22'].includes(pool.type) ? 80 : 90
      const limit = 40
      const shown = stars.slice(0, limit).map(star => {
        const detail = star.item || {}
        const name = detail.name || detail.item_id || '未知物品'
        const count = Number(star.gacha_count) || 0
        return {
          name,
          gacha_count: count,
          isUp: star.is_up === true,
          icon: this.getMiaoIcon(detail.name, detail.item_type),
          iconUrl: this.starIconUrl(detail),
          tone: this.getStarTone(count, max)
        }
      })
      const hasCards = Array.isArray(item.cards) && item.cards.length > 0
      const totalDraws = Number(item.totalDraws) || 0
      const pityValue = Number(item.pity) || 0
      const drawsKnown = hasCards || (stars.length === 0 && pityValue === 0)
      pools.push({
        shortName: pool.shortName,
        type: pool.type,
        name: pool.name,
        headText: drawsKnown ? `${totalDraws}抽` : '累计未知',
        fiveStarCount: stars.length,
        totalDrawsNum: drawsKnown ? totalDraws : '未知',
        totalDrawsUnit: drawsKnown ? '抽' : '',
        pity: item.pity ?? 0,
        upCount: stars.filter(star => star.is_up === true).length,
        hasStars: shown.length > 0,
        fiveStars: shown,
        more: Math.max(0, stars.length - shown.length)
      })
    }
    return {
      ...this.getRenderBase(),
      saveId: `starRailAuto-${account.uid}`,
      game: 'sr',
      uid: doc.uid || account.uid,
      lastSuccessTime: formatTime(doc.lastSuccessAt),
      pools
    }
  }

  async fiveStarList() {
    const account = await this.resolveAccount({ localOnly: true })
    if (account.error) return this.e.reply(account.error)
    let doc
    try {
      doc = getSavedSummary({ userId: String(this.e.user_id), uid: account.uid, baseDir: BASE_DIR })
    } catch (error) {
      return this.e.reply(`读取五星汇总失败：${sanitizeError(error)}`)
    }
    if (!doc || !doc.pools || !Object.keys(doc.pools).length) {
      return this.e.reply(`UID ${account.uid} 暂无星铁五星汇总数据，请先发送 *星铁自动更新。`)
    }
    const arg = String(this.e.msg || '').replace(/^[*＊#]?星铁五星记录/, '').trim()
    const selected = [...POOLS]
      .sort((a, b) => b.shortName.length - a.shortName.length)
      .find(pool => arg.includes(pool.shortName))

      /** 优先使用 resources/StarRail 模板渲染图片；失败时回退为文本。空卡池同样出图。 */
    try {
      const renderData = this.buildFiveStarRenderData(account, doc, selected)
      if (renderData.pools.length > 0 && typeof this.renderImg === 'function') {
        const img = await this.renderImg('genshin', 'StarRail/html/starRailAuto/starRailAuto', renderData, {
          retType: 'base64',
          scale: 1
        })
        if (img) return this.e.reply([img])
      }
    } catch (error) {
      if (typeof logger !== 'undefined') logger?.mark?.(`[星铁五星记录] 图片渲染失败，回退文本：${sanitizeError(error)}`)
    }

    const pools = selected ? [selected] : POOLS
    const limit = selected ? 30 : 5
    const lines = [
      '星铁五星记录',
      `UID：${doc.uid || account.uid}`,
      `最近成功：${formatTime(doc.lastSuccessAt)}`,
      `数据来源：国服小程序汇总（非完整逐抽档案）`
    ]
    for (const pool of pools) {
      const item = doc.pools?.[pool.type]
      if (!item) continue
      const stars = Array.isArray(item.fiveStars) ? item.fiveStars : []
      lines.push('', `【${pool.name}】${this.drawsText(item)} / 垫抽 ${item.pity ?? 0} / 五星 ${stars.length} 条`)
      if (!stars.length) {
        lines.push('  暂无五星记录')
        continue
      }
      for (const [index, star] of stars.slice(0, limit).entries()) {
        const name = star.item?.name || star.item?.item_id || '未知物品'
        const up = star.is_up === true ? 'UP' : star.is_up === false ? '非UP' : '标记未知'
        const count = star.gacha_count != null ? `第 ${star.gacha_count} 抽` : '抽数未知'
        const time = star.time ? `${star.time} · ` : ''
        lines.push(`  ${index + 1}. ${time}${name} · ${up} · ${count}`)
      }
      if (stars.length > limit) lines.push(`  …还有 ${stars.length - limit} 条`)
    }
    return this.e.reply(lines.join('\n'))
  }

  buildHelpRenderData() {
    return {
      ...this.getRenderBase(),
      saveId: `starRailAuto-help-${this.e.user_id}`,
      game: 'sr',
      commands: [
        {
          cmd: '*星铁自动更新',
          desc: '更新国服小程序五星汇总与垫抽；若已缓存有效抽卡链接，同时增量更新六池完整逐抽'
        },
        {
          cmd: '*星铁自动更新 全量',
          desc: '有缺页时使用。补查官方仍可返回的逐抽记录，保留已导入的历史记录。'
        },
        {
          cmd: '*星铁五星记录 [卡池] [UID]',
          desc: '查看星铁五星记录与卡池统计图片；可指定 角色 / 光锥 / 角色联动 / 光锥联动 / 常驻 / 新手'
        },
        {
          cmd: '*星铁自动状态 [UID]',
          desc: '查看五星汇总与完整逐抽的最近更新结果、错误与缓存链接状态'
        },
        {
          cmd: '*星铁自动帮助',
          desc: '查看本帮助图片'
        }
      ],
      steps: [
        '发送 *扫码登录 或 *刷新ck 登录米游社 Cookie',
        '发送 *绑定uid 绑定星铁国服角色',
        '发送 *星铁自动更新 获取五星汇总',
        '如需完整逐抽：发送官方跃迁抽卡链接（含 authkey），再发送 *星铁自动更新'
      ],
      pools: ['角色', '光锥', '角色联动', '光锥联动', '常驻', '新手'],
      notes: [
        '五星汇总来自国服小程序，包含五星与垫抽，不是完整逐抽记录。',
        '完整逐抽使用本人官方跃迁链接。缓存保留 24 小时，链接可能提前失效，届时请重新发送。',
        '完整逐抽仍保存在原 srJson 目录，继续兼容 UIGF / SRGF 导出、导入与原有手动链接功能。',
        '联动池接口未返回卡池统计时，累计抽数显示“累计未知”，不代表 0 抽。'
      ]
    }
  }

  async autoHelp() {
    try {
      if (typeof this.renderImg === 'function') {
        const img = await this.renderImg('genshin', 'StarRail/html/starRailAuto/help', this.buildHelpRenderData(), {
          retType: 'base64',
          scale: 1
        })
        if (img) return this.e.reply([img])
      }
    } catch (error) {
      if (typeof logger !== 'undefined') logger?.mark?.(`[星铁自动帮助] 图片渲染失败，回退文本：${sanitizeError(error)}`)
    }
    return this.e.reply([
      '星铁国服自动抽卡记录（五星汇总 + 完整逐抽增量同步）',
      '*星铁自动更新 — 更新国服小程序五星汇总；若已缓存有效抽卡链接，同时增量更新六池完整逐抽',
      '*星铁五星记录 [卡池] [UID] — 查看已保存的五星记录与卡池统计',
      '*星铁自动更新 全量 — 尝试补回官方仍可查询的缺页，保留已有记录',
      '*星铁自动状态 [UID] — 查看汇总与逐抽最近更新状态和错误',
      '*星铁自动帮助 — 查看本说明',
      '',
      '说明：',
      '1. 五星汇总来自国服小程序，不是完整逐抽记录。',
      '2. 联网更新需要绑定本人星铁角色。查看个人存档可直接指定 UID。',
      '3. 完整逐抽更新复用官方跃迁链接中的 AuthKey（发送带 authkey 的链接后缓存 24 小时），本功能不会自动生成 AuthKey；链接失效后需重新发送。',
      '4. 完整逐抽记录仍保存在原 srJson 目录，继续兼容 UIGF/SRGF 导出与原有导入、手动链接功能。'
    ].join('\n'))
  }
}
