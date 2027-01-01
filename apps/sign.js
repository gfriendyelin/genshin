import plugin from '../../../lib/plugins/plugin.js'
import common from '../../../lib/common/common.js'
import BBsSign from '../model/bbsSign.js'
import MysSign from '../model/sign.js'
import Cfg from '../model/Cfg.js'
import { bbsPlan, bbsSettings } from '../model/BbsSettings.js'
import { isSignWhitelistGroup } from '../model/SignTaskNotice.js'
import moment from 'moment'

let command = Cfg.getConfig('command')
export class sign extends plugin {
    constructor() {
        super({
            name: 'genshin·签到',
            dsc: '游戏及社区签到',
            event: 'message',
            priority: Cfg.getConfig('config').priority,
            rule: [
                {
                    reg: '^#?(重新)?(全部签到|签到任务)$',//使用#重新全部签到时请确保同时没有正在进行的相同的签到任务
                    permission: 'master',
                    fnc: 'Task'
                },
                {
                    reg: '^#?社区(重新)?(全部签到|签到任务)$',//使用#社区重新全部签到时请确保同时没有正在进行的相同的签到任务
                    permission: 'master',
                    fnc: 'bbsTask'
                },
                {
                    reg: `^#?${command.sign}$`,
                    fnc: 'sign',
                },
                {
                    reg: /^#?(社区签到设置|设置社区签到(?:米币|经验))$/,
                    fnc: 'bbsPreferences'
                },
                {
                    reg: `^#?(?:${command.bbssign}|社区打卡)$`,
                    fnc: 'bbsSign',
                }
            ]
        })
        this.config = Cfg.getConfig('config')
        this.task = [
            {
                cron: this.config.signTime,
                name: '签到任务',
                fnc: () => this.Task()
            },
            {
                cron: this.config.bbsSignTime,
                name: '米游社社区签到任务',
                // 缓存插件实例可能还带着旧消息，定时任务不能因此被当成手动任务。
                fnc: () => new BBsSign().bbsTask(false)
            }
        ]
    }

    async Task() {
        await new MysSign(this.e).signTask(!!this?.e?.msg)
        return
    }

    async bbsTask() {
        await new BBsSign(this.e).bbsTask(!!this?.e?.msg)
        return
    }

    async sign(e) {
        if (!await this.checkwhite(e)) return
        await MysSign.sign(e)
        return
    }

    async bbsPreferences(e) {
        if (e.user_id == null) return
        const white = Cfg.getConfig('white')
        const mode = e.msg.match(/设置社区签到(米币|经验)$/)?.[1]
        if (mode) {
            // 仅允许切换发送者本人，不更改批量任务的白名单和推送目标。
            const ids = Array.isArray(white.exQQ) ? white.exQQ : []
            white.exQQ = ids.filter(id => String(id) !== String(e.user_id))
            if (mode === '经验') white.exQQ.push(String(e.user_id))
            Cfg.setConfig('white', white)
        }
        const settings = bbsSettings(Cfg.getConfig('config'))
        const plan = bbsPlan(settings, white, e.user_id)
        const lines = [
            `社区签到${mode ? '已切换' : '设置'}：${plan.experience ? '米币＋经验' : '米币'}模式`,
            plan.reason || `打卡板块：${plan.forums.map(f => f.name).join('、')}`
        ]
        if (!plan.reason) {
            lines.push(plan.posts ? `每板块浏览 ${plan.posts} 帖，${plan.votes ? `每帖点赞 ${plan.votes} 次` : '不点赞'}` : '仅打卡，不浏览、不点赞')
            if (!settings.bbsCoinLimit) lines.push('当前两种模式均签全部已选板块。')
        }
        lines.push('切换模式不自动报名签到，实际奖励以米游社为准。')
        return e.reply(lines.join('\n'), false, { at: true })
    }

    async bbsSign(e) {
        if (!await this.checkwhite(e)) return
        const start = moment().unix()
        const name = e.msg?.replace(/(米游社|mys|社区|签到|打卡|#)/g, '')
        const list = await BBsSign.bbsSign(e, name)
        if (!list) return
        const duration = Cfg.countTime(moment().unix() - start) || '0秒'
        logger.info(`社区签到结束，用时 ${duration}`)
        if (await new BBsSign(e).replyWithImage(list, duration)) return

        const completed = list.filter(res => res.retcode === 0 || res.retcode === 100).length
        const summary = `社区签到结束，已签完 ${completed}/${list.length} 个账号，总用时 ${duration}`
        const msgs = await common.makeForwardMsg(e, list.map(res => res.message))
        await e.reply(summary, false, { at: true })
        await e.reply(msgs)
    }

    async checkwhite(e) {
        if (e.isMaster) return true
        if (!Cfg.getConfig('config').whiteSign) return true
        const groups = Cfg.getConfig('white').Group
        if (Array.isArray(groups) && groups.length > 0 && !isSignWhitelistGroup(groups, e)) {
            try {
                await e.reply('本群不可签到')
            } catch (error) {
                logger.warn(`[genshin][签到群白名单] 拒绝提示发送失败：${error?.message ?? error}`)
            }
            return false
        }
        return true
    }
}
