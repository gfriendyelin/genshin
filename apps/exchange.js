/**
 * exchange.js —— 合并版
 * 基准：原版（外部模块 getLiveCodes / classifyResult + B服判断 + 直播码抓取流程，全部保留）
 * 移植自新(1)版：429 限流识别、retryAfter 重试冷却、Lua 原子批量状态机（并发防重复 + 限流后续码）
 */
import plugin from '../../../lib/plugins/plugin.js'
import crypto from 'node:crypto'
import fetch from 'node-fetch'
import common from '../../../lib/common/common.js'
import Cfg from '../model/Cfg.js'
import MysApi from '../model/mys/mysApi.js'
import MysInfo from '../model/mys/mysInfo.js'
import NoteUser from '../model/mys/NoteUser.js'
import CdkExchange from '../model/CdkExchange.js'
import { getCnCodes } from '../model/CnCodes.js'
import { getLiveCodes } from '../model/LiveCodes.js'
import { classifyResult } from '../model/CdkStatus.js'

const PENDING_CODES_TTL = 60 * 60 * 6

// ↓↓↓ 移植自新(1)版：429 限流冷却 + 并发安全状态机 ↓↓↓
const CDK_RETRY_DELAY_MS = 60_000

// 只有仍持有这次批次状态的请求才可更新它，避免并发点击重复兑换。
const updateBatchState = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
  return 1
`

function getCdkRetryDelay(retryAfter) {
  const value = String(retryAfter || '').trim()
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now()
  return Number.isSafeInteger(delay) ? Math.max(1000, delay) : CDK_RETRY_DELAY_MS
}
// ↑↑↑ 移植结束 ↑↑↑

const cnCodeReg = /^(#|\*|%|％|，|,)?(原神|星铁|崩铁|绝区零|星布(?:谷地)?)?国服可用兑换码$/
const useCodeReg = /^(#|\*)?(原神|星铁|绝区零|星布(?:谷地)?)?(兑换码使用|cdk-u)/

export class exchange extends plugin {
  constructor() {
    super({
      name: 'genshin·兑换码',
      dsc: '前瞻直播兑换码',
      event: 'message',
      priority: Cfg.getConfig('config').priority,
      rule: [
        {
          reg: /^(#|\*)?(原神|星铁|崩铁|崩三|崩坏三|崩坏3|绝区零)?(国服|国际服)?(直播|前瞻)?兑换码$/,
          fnc: 'getCode'
        },
        {
          reg: cnCodeReg,
          fnc: 'cncode'
        },
        {
          reg: /^(#|\*)?(原神|星铁|绝区零|星布(?:谷地)?)?国际服可用兑换码$/,
          fnc: 'hoyocode'
        },
        {
          reg: useCodeReg,
          fnc: 'useCode'
        }
      ]
    })
  }

  async cncode() {
    let [, prefix, name] = this.e.msg.match(cnCodeReg)
    let game = {
      原神: 'gs', 星铁: 'sr', 崩铁: 'sr', 绝区零: 'zzz', 星布: 'pet', 星布谷地: 'pet'
    }[name] || { '*': 'sr', '%': 'zzz', '％': 'zzz', '，': 'pet', ',': 'pet' }[prefix] || this.gameKey
    let gametype = { gs: '#', sr: '*', zzz: '%', pet: '，' }[game]
    if (!gametype) return false
    this.e.game = game
    let title = this.gameName
    let result
    try {
      result = await getCnCodes(game)
    } catch (error) {
      logger.warn(`[兑换码] ${game} 国服查询失败：${error.message}`)
      return this.e.reply(`${title}国服兑换码来源暂时无法读取，请稍后再试`)
    }
    if (!result) return this.e.reply(`暂未接入${title}国服的可用兑换码来源`)
    let { codes, url, unverified = [] } = result
    if (game === 'pet') {
      if (!codes.length) return this.e.reply(`${title}国服暂无可用兑换码`)
      return this.replyCodeList(codes, gametype, 'mys', [`${title}国服兑换码（汇总）：`], [
        '仅适用于国服，实际有效性以游戏内兑换结果为准。点击下方按钮可为当前绑定的国服角色批量兑换，也可在游戏内手动兑换。'
      ])
    }

    if (!codes.length) return this.e.reply(`${title}国服来源未列出可用兑换码\n来源：${url}`)

    let tips = [`来源：${url}`]
    if (unverified.length) tips.push(`有效状态待核实：${unverified.join('、')}`)
    tips.push(`可使用命令“${gametype}兑换码使用 兑换码”进行兑换`)
    return this.replyCodeList(codes, gametype, 'mys', [`${title}国服可用兑换码：`], tips)
  }

  async getCode() {
    let hoyo = this.e.msg.match('国际服')
    if (hoyo) return this.getHoyoCode()
    let reg = this.e.msg.match(/^(#|\*)?(原神|星铁|崩铁|崩三|崩坏三|崩坏3|绝区零)?(国服)?(直播|前瞻)?兑换码$/)
    // 解析游戏：口径与原 getCode 的 uid/gid 判定一致，交给共享的 getLiveCodes 抓取
    let game = 'gs'
    let gid = '2'
    if (reg[1] == '*' || ['星铁', '崩铁'].includes(reg[2])) {
      game = 'sr'
      gid = '6'
    }
    if (['崩三', '崩坏三', '崩坏3'].includes(reg[2])) {
      game = 'bh3'
      gid = '1'
    }
    if (reg[2] == '绝区零') {
      game = 'zzz'
      gid = '8'
    }

    let result
    try {
      // 手动查询忽略自动检测的失败冷却，保证用户主动查询能立即重试
      result = await getLiveCodes(game, true)
    } catch (error) {
      logger.warn(`[兑换码] ${game} 直播码获取失败：${error.message}`)
      return await this.reply('暂无前瞻直播资讯')
    }
    let { codes, title, deadline } = result || {}
    if (!codes || codes.length === 0) {
      logger.info('[兑换码] 未获取到可用兑换码')
      return await this.reply(title ? `暂无${title}直播兑换码` : '暂无前瞻直播资讯', true)
    }

    let gametype = game == 'zzz' ? '%' : game == 'sr' ? '*' : '#'
    // bh3（gid=1）米游社网页接口不支持批量兑换，保持原逻辑排除
    let canRedeem = gid !== '1' && ['gs', 'sr', 'zzz'].includes(game)
    let instructions = canRedeem ? [
      `可使用命令"${gametype}兑换码使用+(空格)+兑换码"进行兑换`,
      '若兑换失败，请尝试刷新cookie或重新绑定cookie'
    ] : ['请在游戏内输入兑换码领取奖励']

    let titleLines = [`${title}-直播兑换码`]
    if (deadline) titleLines.push(`兑换码过期时间: \n${deadline}`)
    titleLines.push(...instructions)

    // 使用 Miao-Yunzai 自带的方法生成合并转发消息
    let msgs = [...titleLines, ...codes]
    const forward = await common.makeForwardMsg(
      this.e,
      msgs,
      `${title}-直播兑换码`
    )

    // 保留原版的批量兑换按钮：与合并转发一起发送
    if (canRedeem) {
      let token = await this.savePendingCodes(codes, 'mys')
      let button = [[{
        text: '批量兑换全部',
        callback: `${gametype}兑换码使用@batch:${token}`
      }]]
      return await this.e.reply([forward, segment.button(...button)])
    }

    // 发送合并转发消息
    return await this.e.reply(forward)
  }

  get gameKey() {
    return this.e.game || (this.e.isSr ? 'sr' : this.e.isZzz ? 'zzz' : 'gs')
  }

  get gameName() {
    return { gs: '原神', sr: '崩坏：星穹铁道', zzz: '绝区零', pet: '星布谷地' }[this.gameKey] || '米游社'
  }

  /** 保存本次获取到的兑换码，返回随机令牌，供“批量兑换全部”按钮共享使用 */
  async savePendingCodes(codes, region) {
    let token = crypto.randomBytes(4).toString('hex')
    let pending = { codes, region, game: this.gameKey }
    await redis.set(`genshin:cdk:pending:${token}`, JSON.stringify(pending), { EX: PENDING_CODES_TTL })
    return token
  }

  async getPendingCodes(token) {
    if (!token) return null
    try {
      let pending = JSON.parse(await redis.get(`genshin:cdk:pending:${token}`) || 'null')
      if (!Array.isArray(pending?.codes) || !['mys', 'hoyo'].includes(pending.region)) return null
      return pending
    } catch (error) {
      return null
    }
  }

  /** 统一输出兑换码列表和批量兑换按钮 */
  async replyCodeList(codes, gametype, region, titleLines = [], extraLines = [], withButtons = true) {
    codes = [...new Set((codes || []).map(code => String(code || '').trim()).filter(Boolean))]
    if (codes.length === 0) return this.e.reply('暂无可用兑换码')

    let msgs = [...titleLines, ...codes, ...extraLines]
    if (!withButtons) return this.e.reply(msgs.join('\n'))

    let token = await this.savePendingCodes(codes, region)

    let button = [[{
      text: '批量兑换全部',
      callback: `${gametype}兑换码使用@batch:${token}`
    }]]

    return this.e.reply([msgs.join('\n'), segment.button(...button)])
  }

  /** 兑换只使用发起人当前 UID 对应的已绑定账号 */
  async initCdkMysInfo(game) {
    let user = await NoteUser.create(this.e)
    let uid = user.getUid(game)
    if (!uid) {
      await this.e.reply('请先绑定该游戏的 Cookie，再使用兑换码')
      return null
    }

    let uidData = user.getUidData(uid, game)
    let ckUser = uidData?.type === 'ck' ? user.mysUsers[uidData.ltuid || uidData.ltuid_v2] : null
    if (!ckUser?.ck || !ckUser.ownUid(uid, game)) {
      await this.e.reply(`当前 UID ${uid} 未绑定 Cookie，请绑定对应账号或切换到已绑定 Cookie 的 UID 后再兑换`)
      return null
    }

    let mysInfo = new MysInfo(this.e)
    mysInfo.uid = uid
    mysInfo.ckUser = ckUser
    mysInfo.ckInfo = { ...ckUser.getCkInfo(game), uid }
    this.e.uid = uid
    return mysInfo
  }

  /** 将接口返回整理为图片所需的状态数据（保留原版 classifyResult 分类） */
  formatCdkResult(code, res) {
    // 【移植自新(1)版】429 优先识别为「限流」，避免被误判成兑换失败
    if (res?.httpStatus === 429) {
      return {
        code,
        status: 'rate_limited',
        statusText: '接口限流（429）',
        message: '国服兑换接口请求过多，暂未兑换。不代表兑换码或 Cookie 有问题，请稍后用兑换指令重试此码。',
        retcode: null,
        httpStatus: 429,
        raw: res
      }
    }
    // 【原版】沿用外部 classifyResult 做状态分类
    let { status, statusText, message, retcode, raw } = classifyResult(res)
    if (!message) message = statusText
    return { code, status, statusText, message, retcode, raw }
  }

  buildTextResult(data) {
    let lines = [`兑换码兑换结果（UID：${data.uid}）`]
    for (let result of data.results) {
      let icon = '❌'
      if (result.status === 'success') icon = '✅'
      // 【移植自新(1)版】限流状态也用 ⚠️ 提示
      else if (['used', 'expired', 'unknown', 'rate_limited'].includes(result.status)) icon = '⚠️'
      lines.push(`${icon} ${result.code}：${result.statusText}${result.message && result.message !== result.statusText ? ` - ${result.message}` : ''}`)
    }
    return lines.join('\n')
  }

  async getHoyoCode() {
    let url, gametype, name, game_id
    let game = this.gameKey
    if (game == 'gs') {
      url = 'https://genshin.hoyoverse.com/zh-tw/gift'
      gametype = '#'
      name = '原神'
      game_id = '2'
    } else if (game == 'sr') {
      url = 'https://hsr.hoyoverse.com/gift'
      gametype = '*'
      name = '崩坏星穹铁道'
      game_id = '6'
    } else if (game == 'zzz') {
      url = 'https://zenless.hoyoverse.com/redemption'
      gametype = '%'
      name = '绝区零'
      game_id = '8'
    }

    let mysApi = new MysApi('', '', { game: 'bbs' })
    let res = await mysApi.getData('material', { game_id })
    res = res?.data?.modules[0]?.exchange_group?.bonuses
    if (!res || res.length == 0) return this.e.reply(`暂无《${name}》国际服前瞻直播兑换码`)

    let codes = []
    for (let i = 0; i < res.length; i++) {
      if (!res[i].exchange_code) break
      codes.push(res[i].exchange_code)
    }

    return this.replyCodeList(codes, gametype, 'hoyo', [
      `《${name}》国际服前瞻直播兑换码：`
    ], [
      `兑换码使用网站：${url}`,
      `可使用命令"${gametype}兑换码使用+(空格)+兑换码"进行兑换`,
      '若兑换失败，请尝试刷新cookie或重新绑定cookie'
    ])
  }

  async hoyocode() {
    let url; let gametype
    if (/^#?星布(?:谷地)?国际服/.test(this.e.msg)) this.e.game = 'pet'
    let game = this.gameKey
    if (game == 'gs') {
      url = 'https://genshin.hoyoverse.com/zh-tw/gift'
      gametype = '#'
    } else if (game == 'sr') {
      url = 'https://hsr.hoyoverse.com/gift'
      gametype = '*'
    } else if (game == 'zzz') {
      url = 'https://zenless.hoyoverse.com/redemption'
      gametype = '%'
    } else if (game == 'pet') {
      url = 'https://planet.hoyoverse.com/zh-cn/redeem'
      gametype = '，'
    }

    let codes = await this.gethoyoCode()
    if (codes.length == 0) return this.e.reply('未获取到兑换码')

    return this.replyCodeList(codes, gametype, 'hoyo', ['当前可用兑换码如下：'], [
      `兑换码使用网站：${url}`,
      `可使用命令"${gametype}兑换码使用+(空格)+兑换码"进行兑换`,
      '若兑换失败，请尝试刷新cookie或重新绑定cookie'
    ])
  }

  async gethoyoCode() {
    let url
    let game = this.gameKey
    if (game == 'gs') {
      url = 'https://gamewith.jp/genshin/article/show/231856'
    } else if (game == 'sr') {
      url = 'https://gamewith.jp/houkaistarrail/article/show/396232'
    } else if (game == 'zzz') {
      url = 'https://gamewith.jp/zenless/452252'
    } else if (game == 'pet') {
      url = 'https://gamewith.jp/petitplanet/590708'
    }

    let response = await fetch(url)
    let res = await response.text()
    // 过滤掉注释
    res = res.replace(/<!--(.|[\r\n])*?-->/g, "")
    // 提取激活码所在元素
    let rawCodes = res.match(/<div class="w-clipboard-copy-ui">\w+<\/div>/g)
    let codeList = []; let promises = []
    if (rawCodes) {
      rawCodes.forEach(val => {
        let code = val.replace(/<div class="w-clipboard-copy-ui">|<\/div>/g, "")
        codeList.push(code)
      })
    }
    if (game == 'zzz') {
      for (let i = 0; i < codeList.length; i++) {
        if (codeList[i] == 'ZENLESSGIFT') {
          promises.push(codeList[i])
          break
        }
        promises.push(codeList[i])
      }
      await Promise.all(promises)
    }

    let getCode = game == 'zzz' ? promises : codeList
    return getCode
  }

  // 【移植自新(1)版】Lua 原子状态机：并发点击只有一人能抢到 running 令牌，
  // 限流后把「未提交成功的码 + 冷却时间」写回，到点可用原按钮续兑。
  async claimCdkBatch(key, codes) {
    const running = JSON.stringify({ running: crypto.randomUUID() })
    const previous = await redis.get(key)
    if (previous === null) {
      return await redis.set(key, running, { NX: true, EX: PENDING_CODES_TTL })
        ? { running, codes } : { busy: true }
    }
    // 兼容原版旧状态值 '1' 与新版的 'done'
    if (previous === '1' || previous === 'done') return {}
    const state = JSON.parse(previous)
    if (state.running) return { busy: true }
    if (state.retryAt > Date.now()) return { coolingDown: true }
    const retryCodes = codes.filter(code => state.codes.includes(code))
    if (!retryCodes.length) return {}
    const claimed = await redis.eval(updateBatchState, {
      keys: [key], arguments: [previous, running, String(PENDING_CODES_TTL)]
    })
    return claimed ? { running, codes: retryCodes } : { busy: true }
  }

  // 兑换码使用，支持一次携带多个兑换码，或点击“批量兑换全部”按钮
  async useCode() {
    const msg = String(this.e.msg || '')
    const prefix = useCodeReg.exec(msg)?.[2]
    if (prefix === '星布' || prefix === '星布谷地') this.e.game = 'pet'
    let raw = msg.replace(useCodeReg, '').trim()
    let game = this.gameKey
    let codes = []
    let pending

    let batch = raw.match(/^@(?:batch|all)(?::([a-f0-9]+))?$/i)
    if (batch) {
      pending = await this.getPendingCodes(batch[1])
      if (!pending?.codes.length) {
        return this.e.reply('批量兑换列表不可用，请重新获取兑换码')
      }
      if (pending.game !== game) return this.e.reply('这批兑换码属于其他游戏，请使用该游戏的兑换码列表')
      codes = pending.codes
    } else {
      codes = raw.split(/[\s,，、;；]+/).map(code => code.trim()).filter(Boolean)
    }

    codes = [...new Set(codes)]
    if (codes.length === 0) {
      return this.e.reply('请输入兑换码，多个兑换码用空格分隔')
    }

    let mysInfo = await this.initCdkMysInfo(game)
    if (!mysInfo) return true

    let mysApi = new MysApi(mysInfo.uid, mysInfo.ckInfo.ck, { game, device: mysInfo.ckUser.device })

    // 【原版保留】米游社网页兑换接口不认B服（渠道服）角色，直接提示游戏内兑换
    if ((game === 'gs' && mysApi.server === 'cn_qd01') || (game === 'sr' && mysApi.server === 'prod_qd_cn')) {
      return this.e.reply(`UID ${mysInfo.uid} 属于B服，米游社网页兑换接口不支持B服角色，请在游戏内「设置-账户-兑换码」兑换`)
    }

    // 【移植自新(1)版】并发安全 + 限流续兑状态机
    let batchKey, batchOwner
    if (pending) {
      // server 由 MysApi.getServer() 推断，沿用 MysApi 的国服判断规则。
      let region = /cn_|_cn/.test(mysApi.server) ? 'mys' : 'hoyo'
      if (pending.region !== region) {
        let requiredRegion = pending.region === 'mys' ? '国服' : '国际服'
        return this.e.reply(`这批兑换码适用于${requiredRegion}，当前 UID ${mysInfo.uid} 的区服不匹配，请切换到对应区服的 UID 后再兑换`)
      }

      batchKey = `genshin:cdk:submitted:${batch[1]}:${game}:${mysApi.server}:${mysInfo.uid}`
      let claim
      try {
        claim = await this.claimCdkBatch(batchKey, codes)
      } catch (error) {
        logger.error(`[兑换码] 批量兑换提交失败：${error.message}`)
        return this.e.reply('暂时无法提交批量兑换，请稍后再试')
      }
      if (claim.busy) return this.e.reply(`UID ${mysInfo.uid} 正在兑换这批兑换码，请稍候`)
      if (claim.coolingDown) return this.e.reply('国服兑换接口暂时限流（429），请稍后再试，勿频繁点击。')
      if (!claim.running) return this.e.reply(`UID ${mysInfo.uid} 已提交过这批兑换码，请勿重复点击`)
      batchOwner = claim.running
      codes = claim.codes
    }

    if (codes.length > 1) {
      try {
        await this.e.reply(`正在批量兑换 ${codes.length} 个兑换码...`, false, { at: true })
      } catch (error) {
        logger.warn(`[兑换码] 批量兑换进度提示发送失败：${error.message}`)
      }
    }

    let retryAt = 0
    let results = []
    for (let i = 0; i < codes.length; i++) {
      let code = codes[i]
      try {
        let res = await mysApi.getData('useCdk', { cdk: code })
        res = await mysInfo.checkCode(res, 'useCdk', mysApi, { cdk: code }, true)
        const result = this.formatCdkResult(code, res)
        // 【移植自新(1)版】遇到 429：记下重试时间，剩余码不再提交，标记「限流暂缓」
        if (batchOwner && result.status === 'rate_limited') {
          retryAt = Date.now() + getCdkRetryDelay(res.retryAfter)
          result.message = '国服兑换接口暂时限流，不代表兑换码或 Cookie 有问题。请稍后使用原按钮重试，勿频繁点击。'
          results.push(result)
          for (const deferred of codes.slice(i + 1)) {
            results.push({
              code: deferred,
              status: 'rate_limited',
              statusText: '限流暂缓',
              message: '因接口限流，本码尚未提交。请稍后使用原按钮重试。',
              retcode: null,
              raw: null
            })
          }
          break
        }
        results.push(result)
      } catch (error) {
        logger.error(`[兑换码] 单码兑换异常 [${game}][UID:${mysInfo.uid}][${i + 1}/${codes.length}] ${error?.name || 'Error'}`)
        results.push({
          code,
          status: 'unknown',
          statusText: '结果未知',
          message: '本次未能确认兑换结果，请先检查游戏内邮件',
          retcode: null,
          raw: null
        })
      }
      if (i < codes.length - 1) await common.sleep(5000)
    }

    // 【移植自新(1)版】把本轮结果写回批次状态：有待重试码则记录 retryAt，否则标记 done
    if (batchOwner) {
      const next = retryAt ? JSON.stringify({
        retryAt, codes: results.filter(result => result.status === 'rate_limited').map(result => result.code)
      }) : 'done'
      try {
        const updated = await redis.eval(updateBatchState, {
          keys: [batchKey], arguments: [batchOwner, next, String(PENDING_CODES_TTL)]
        })
        if (!updated) throw new Error('批次状态已变更')
      } catch (error) {
        logger.error(`[兑换码] 批量兑换状态保存失败：${error.message}`)
        if (retryAt) {
          for (const result of results.filter(result => result.status === 'rate_limited')) {
            result.message = '国服兑换接口限流，且按钮重试状态未保存，请稍后用兑换指令重试此码。'
          }
        }
      }
    }

    let successCount = results.filter(result => result.status === 'success').length
    let data = {
      game,
      gameName: this.gameName,
      uid: mysInfo.uid,
      total: results.length,
      successCount,
      results
    }

    try {
      await redis.set(`genshin:cdk:result:${this.e.user_id}`, JSON.stringify({ time: Date.now(), ...data }), { EX: 86400 * 7 })
    } catch (error) {
      logger.error(`[兑换码] 保存兑换结果失败：${error.message}`)
    }

    let img
    try {
      img = await new CdkExchange(this.e).render(data)
    } catch (error) {
      logger.error(`[兑换码] 兑换结果图片渲染失败：${error.message}`)
    }

    if (img) return this.e.reply(img, false, { at: true })
    return this.e.reply(this.buildTextResult(data), false, { at: true })
  }
}
