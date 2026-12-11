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

const PENDING_CODES_TTL = 60 * 60 * 6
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
    this.uid = '75276539'
    this.gid = '2'
    if (reg[1] == '*' || ['星铁', '崩铁'].includes(reg[2])) {
      this.uid = '80823548'
      this.gid = '6'
    }
    if (['崩三', '崩坏三', '崩坏3'].includes(reg[2])) {
      this.uid = '73565430'
      this.gid = '1'
    }
    if (reg[2] == '绝区零') {
      this.uid = '152039148'
      this.gid = '8'
    }
    this.now = parseInt(Date.now() / 1000)
    let actid = await this.getActId()
    let isBackupAct = false
    if (!actid) {
      actid = await this.getBackupActId()
      isBackupAct = true
    }
    if (!actid) {
      logger.info('[兑换码] 未获取到actId')
      return await this.reply('暂无前瞻直播资讯')
    }
    
    this.actId = actid

    /** index info */
    let index = await this.getData('index')
    if (!index || !index.data) {
      return true
    }

    if (index.data === null) {
      return await this.reply(`错误：\n${index.message}`)
    }

    let index_data = index.data.live
    let title = index_data['title']
    this.code_ver = index_data['code_ver']
    if (index_data.remain > 0) {
      return await this.reply(`暂无${title}直播兑换码`, true)
    }

    let code = await this.getData('code')
    let time
    if (isBackupAct) {
      time = await this.getTimeStamp()
    } else {
      time = this.deadline
    }
    if (!code || !code.data?.code_list) {
      logger.info('[兑换码] 未获取到兑换码')
      return true
    }
    let gametype = this.e.game == 'zzz' ? '%' : this.e.game == 'sr' ? '*' : '#'
    let codes = code.data.code_list.map(val => val.code).filter(Boolean)

    if (codes.length === 0) {
      logger.info('[兑换码] 未获取到可用兑换码')
      return await this.reply('暂无可用兑换码')
    }

    let canRedeem = this.gid !== '1' && ['gs', 'sr', 'zzz'].includes(this.gameKey)
    let instructions = canRedeem ? [
      `可使用命令"${gametype}兑换码使用+(空格)+兑换码"进行兑换`,
      '若兑换
