import common from '../../../lib/common/common.js'
import cfg from '../../../lib/config/config.js'
import MysApi from './mys/mysApi.js'
import base from './base.js'
import { bbsPlan, bbsSettings } from './BbsSettings.js'
import Cfg from './Cfg.js'
import { trackGeetest } from './GeetestStats.js'
import { sendSignTaskNotice } from './SignTaskNotice.js'
import moment from 'moment'
import _ from 'lodash'
import puppeteer from '../../../lib/puppeteer/puppeteer.js'

const isSuccess = res => res?.retcode === 0 || res?.retcode === '0'
// 兼容旧缓存：没有目标数就只显示已完成数。
const progressText = (done, target) => target === 0 ? '已关闭' : target == null ? String(done) : `${done}/${target}`
// 同一通行证的单板块和全部签到共用记录，按北京时间零点换日。
const pendingForums = new Map()
const DAY_MS = 86400000
const UTC8_MS = 8 * 3600000

async function runForumOnce(stuid, signId, run) {
    const day = Math.floor((Date.now() + UTC8_MS) / DAY_MS)
    const key = `Bbs:Sign:Forum:${stuid}:${signId}:${day}`
    const cachedRow = row => ({ ...row, status: 'already', statusText: '今日已签（缓存）' })
    const pending = pendingForums.get(key)
    if (pending) {
        const row = await pending
        return row.status === 'failed' || row.invalid ? row : cachedRow(row)
    }
    const task = (async () => {
        try {
            const cached = JSON.parse(await redis.get(key) || 'null')
            if (cached && Number.isInteger(cached.detail) && Number.isInteger(cached.vote)) return cachedRow(cached)
        } catch {
            logger.warn('[社区签到] 板块缓存读取失败，改为查询社区状态')
        }
        const row = await run()
        const ttl = Math.ceil(((day + 1) * DAY_MS - UTC8_MS - Date.now()) / 1000)
        if (row.status !== 'failed' && !row.invalid && ttl > 0) {
            // 缓存当次目标，之后调整设置不会把历史结果显示成 10/0，也不重复打卡。
            const { detail, vote, note, postTarget, voteTarget } = row
            try {
                await redis.setEx(key, ttl, JSON.stringify({ detail, vote, note, postTarget, voteTarget }))
            } catch {
                logger.warn('[社区签到] 板块缓存写入失败')
            }
        }
        return row
    })()
    pendingForums.set(key, task)
    try {
        return await task
    } finally {
        pendingForums.delete(key)
    }
}

let signing = false
let finishTime
let Nosign = 0
export default class BBsSign extends base {
    constructor(e) {
        super(e)
        this.model = 'BBsSign'
        this.settings = bbsSettings(this.set)
    }

    static async bbsSign(e, name) {
        let BbsSign = new BBsSign(e)
        const plan = BbsSign.planFor(e.user_id, name || '全部')
        if (plan.reason) {
            await e.reply(plan.reason, false, { at: true })
            return false
        }

        let sks = await Cfg.getsks(false, e.user_id, true)
        if (_.isEmpty(sks)) {
            const tip = '\n请【#扫码登录】后进行社区签到'
            const button = globalThis.segment?.button?.([{ text: '#扫码登录', callback: '#扫码登录' }])
            await e.reply(button ? [tip, button] : tip, false, { at: true })
            return false
        }

        let ltuids = _.map(sks, 'id')

        if (signing) {
            e.reply(`\n社区签到任务进行中，剩余【${Nosign}】个账号，预计【${finishTime}】完成`, false, { at: true, recallMsg: BbsSign.set.recall })
            return false
        }

        const scope = plan.forums.map(f => f.name).join('、')
        e.reply(`\n开始社区签到：${scope}（${ltuids.length} 个账号）`, false, { at: true, recallMsg: BbsSign.set.recall })
        const list = []
        for (const i of ltuids) {
            const res = await BbsSign.getbbsSign(sks[i], plan)
            list.push({ ...res, stuid: sks[i].stuid })
        }
        return list
    }

    async replyWithImage(accounts, duration) {
        try {
            const img = await puppeteer.screenshot('MysSign/bbsSign', {
                ...this.screenData,
                tplFile: `${this._path}/plugins/genshin/resources/MysSign/html/sign/bbsSign.html`,
                pluResPath: `${this._path}/plugins/genshin/resources/MysSign/`,
                saveId: this.e.user_id,
                quality: 100,
                accounts,
                totalSignCount: accounts.filter(account => account.retcode === 0 || account.retcode === 100).length,
                duration
            })
            if (img) {
                await this.e.reply(img, false, { at: true })
                return true
            }
        } catch (error) {
            logger.error(`社区签到图片生成失败：${error}`)
        }
        return false
    }

    // 每个板块只给浏览成功的不同帖子点赞；列表重复时不重复计数。
    async interact(mysApi, forum, row, seen, plan) {
        const posts = new Map()
        for (let attempt = 0; attempt < 3 && posts.size < plan.posts; attempt++) {
            await common.sleep(1000)
            const res = await mysApi.getData('bbsPostList', forum)
            if (res?.retcode == -100) return -100
            if (!Array.isArray(res?.data?.list)) continue
            for (const item of res.data.list) {
                const id = item?.post?.post_id
                if (id && !seen.has(String(id))) posts.set(String(id), id)
            }
        }
        if (!posts.size) row.note = '未获取到可用帖子'
        for (const [key, postId] of posts) {
            if (row.detail >= plan.posts) break
            seen.add(key)
            const data = { postId, headers: { 'x-rpc-device_fp': this.device_fp } }
            await common.sleep(1000)
            let res = await mysApi.getData('bbsPostFull', data)
            if (res?.retcode == 1034) res = await this.bbsGeetest(mysApi, forum, 'bbsPostFull', data)
            if (res?.retcode == -100) return -100
            if (!isSuccess(res)) continue
            row.detail++
            for (let i = 0; i < plan.votes; i++) {
                await common.sleep(1000)
                res = await mysApi.getData('bbsVotePost', data)
                if (res?.retcode == 1034) res = await this.bbsGeetest(mysApi, forum, 'bbsVotePost', data)
                if (res?.retcode == -100) return -100
                if (isSuccess(res)) row.vote++
            }
        }
    }

    async signForum(mysApi, item, seen, accountId, plan) {
        const row = { status: 'failed', statusText: '签到失败', detail: 0, vote: 0, note: '',
            postTarget: plan.posts, voteTarget: plan.posts * plan.votes }
        const device_fp = this.device_fp
        let forum = { ...item, headers: { 'x-rpc-device_fp': device_fp } }
        let res, challenge
        try {
            await common.sleep(1000)
            res = await mysApi.getData("querySignInStatus", forum)
            if (res?.data?.is_signed == true) {
                row.status = 'already'
                row.statusText = '今日已签'
            } else if (res?.retcode == -100) {
                row.statusText = '登录失效'
                return { ...row, invalid: true }
            } else {
                await common.sleep(1000)
                res = await mysApi.getData("bbsSign", forum)
                if (res?.retcode == 1034) {
                    let retry = 0
                    challenge = await this.bbsGeetest(mysApi, forum)
                    while (!challenge && retry < this.set.bbsRetry) {
                        challenge = await this.bbsGeetest(mysApi, forum)
                        retry++
                    }
                    if (challenge) {
                        forum = {
                            ...forum,
                            headers: {
                                'x-rpc-device_fp': device_fp,
                                'x-rpc-challenge': challenge
                            }
                        }
                        res = await mysApi.getData("bbsSign", forum)
                    }
                }
                if (res?.retcode == -100) {
                    row.statusText = '登录失效'
                    return { ...row, invalid: true }
                }
                row.status = isSuccess(res) ? 'success' : 'failed'
                row.statusText = isSuccess(res) ? '签到成功' : res?.message || '签到失败'
            }
            logger.mark(`${accountId}:${forum.name} 社区签到结果: [${row.statusText}]`)
        } catch {
            row.statusText = '签到请求异常'
            return row
        }
        if (row.status === 'failed' || !plan.posts) return row
        try {
            if (await this.interact(mysApi, forum, row, seen, plan) === -100) row.invalid = true
        } catch {
            row.note = '帖子互动请求异常'
        }
        return row
    }

    async getbbsSign(sk, plan = this.planFor(sk.userId)) {
        const forumData = plan.forums
        const forums = []
        const seen = new Set()
        let mysApi
        let invalid = false
        let points
        let error = ''
        for (const item of forumData) {
            if (invalid || error) break
            const row = await runForumOnce(sk.stuid, item.signId, async () => {
                if (!mysApi) {
                    mysApi = new MysApi(sk.stuid, sk.sk, {}, sk.region, '', 'bbs')
                    try {
                        const fp = await mysApi.getData('getFp')
                        this.device_fp = fp?.data?.device_fp
                    } catch {
                        error = '获取设备信息失败'
                        return { status: 'failed', statusText: error, detail: 0, vote: 0 }
                    }
                }
                return this.signForum(mysApi, item, seen, sk.id, plan)
            })
            forums.push({ ...row, name: item.name, detailText: progressText(row.detail, row.postTarget), voteText: progressText(row.vote, row.voteTarget) })
            if (row.invalid) invalid = true
        }

        // 余额只用于展示，不参与板块签到状态判断。
        if (mysApi && !invalid && !error) {
            try {
                const res = await mysApi.getData('bbsisSign')
                if (res?.retcode == -100) invalid = true
                else points = res?.data
            } catch {
                logger.warn('[社区签到] 米游币信息暂不可用')
            }
        }
        if (invalid) {
            error = '登录失效，请【#扫码登录】'
            if (this.set.Autodelsk) await Cfg.delsk(sk.userId, sk.stuid)
        }
        if (!forumData.length) error = plan.reason || '没有可签到的社区板块'
        const signed = forums.filter(row => row.status !== 'failed').length
        const complete = signed > 0 && signed === forumData.length
        const already = complete && forums.every(row => row.status === 'already')
        const retcode = invalid ? -100 : !complete ? 1034 : already ? 100 : 0
        const statusText = invalid ? '登录失效' : already ? '今日已签' : complete ? '签到成功' : '签到未完成'
        const progress = `已签板块：${signed}/${forumData.length}`
        const totalPoints = points?.total_points ?? '--'
        const remainingPoints = points?.can_get_points ?? '--'
        const message = [
            `通行证 ID：${sk.stuid} · ${statusText}`, progress,
            ...forums.map(row => `${row.name}：${row.statusText}｜浏览 ${row.detailText}｜点赞 ${row.voteText}${row.note ? '（' + row.note + '）' : ''}`),
            error, `当前米游币：${totalPoints}｜今日剩余可获取：${remainingPoints}`
        ].filter(Boolean).join('\n')
        return { message, retcode, statusText, progress, forums, error, totalPoints, remainingPoints }
    }

    async bbsTask(manual) {
        if (!this.set.AutobbsSign && !manual) return
        const { reason } = this.planFor(this.userId)
        if (reason) {
            if (manual) await this.send(true, reason)
            return
        }

        if (signing) {
            if (manual) await this.send(true, '社区签到任务进行中，完成前请勿重复执行')
            return
        }

        signing = true
        try {
            await this.runBbsTask(manual)
        } finally {
            signing = false
            Nosign = 0
        }
    }

    async runBbsTask(manual) {
        let { sks, ltuids } = await Cfg.signSk()
        if (!ltuids.length) {
            if (manual) await this.send(true, '暂无可签到的国服账号')
            return
        }
        Nosign = ltuids.length
        const START = moment().unix()
        const tips = ['【开始社区签到任务】']
        const plans = new Map(ltuids.map(id => [id, this.planFor(sks[id].userId)]))
        const batchSize = this.set.ddos ? Math.max(1, Math.floor(Number(this.set.ddostime)) || 1) : 1
        const { posts, votes } = plans.get(ltuids[0])
        const perForum = 2 + (posts ? 1 + posts * (1 + votes) : 0)
        let time = 0
        const sizes = new Set()
        for (let i = 0; i < ltuids.length; i += batchSize) {
            let max = 0
            for (const id of ltuids.slice(i, i + batchSize)) {
                const size = plans.get(id).forums.length
                sizes.add(size)
                max = Math.max(size, max)
            }
            time += max * perForum
        }
        if (this.white.bbsQQ.length > 0 || this.white.Group.length > 0)
            tips.push(`\n仅签到白名单内的国服账号`)
        else
            tips.push(`\n将签到全部已绑定的国服账号`)

        finishTime = moment().add(time, 's').format('MM-DD HH:mm:ss')
        tips.push(`\n社区签到：${ltuids.length} 个账号，每个账号 ${[...sizes].sort((a, b) => a - b).join(' 或 ')} 个板块`)

        if (this.white.bbsQQ.length > 0 || this.white.Group.length > 0)
            tips.push(`\n白名单：${this.white.Group.length > 0 ? `${this.white.Group.length}群|` : ''}${this.white.bbsQQ.length > 0 ? `${this.white.bbsQQ.length}人` : ''}`)

        tips.push(`\n预计用时：${Cfg.countTime(time)}`)
        if (time > 120) tips.push(`\n预计完成时间：${finishTime}`)

        logger.mark(`社区签到账号:${ltuids.length}个，预计需要${Cfg.countTime(time)} ${finishTime} 完成`)

        await this.send(manual, tips)

        this.sucNum = 0; this.finshNum = 0; this.failNum = 0; this.invalidNum = 0; this.invalidqq = []
        for (let i = 0; i < ltuids.length; i += batchSize) {
            await Promise.all(ltuids.slice(i, i + batchSize).map(async id => {
                const sk = sks[id]
                try {
                    const worker = batchSize === 1 ? this : new BBsSign(this.e)
                    const res = await worker.getbbsSign(sk, plans.get(id))
                    await this.result(res, sk.userId)
                } catch {
                    logger.error(`[社区签到][${id}] 任务异常`)
                    await this.result({ retcode: 1034 }, sk.userId)
                }
            }))
        }

        const END = moment().unix()
        let msg = `【社区签到任务结束】\n总耗时：${Cfg.countTime(END - START) || '0秒'}\n账号：${ltuids.length} | 成功：${this.sucNum} | 已签：${this.finshNum} | 未完成：${this.failNum}`
        if (this.invalidNum > 0) {
            msg += `\nsk失效：${this.invalidNum} | 失效qq:\n`
            let qq = this.invalidqq.slice()
            let qqnum = this.set.invalid || 2
            msg += qq.map((e, i) => {
                let line = `${i + 1}. ${e}`
                if ((i + 1) % qqnum === 0)
                    line += '\n'
                else
                    line += '，'
                return line
            })
        }

        await this.send(manual, msg)
    }

    async send(manual, msg) {
        return sendSignTaskNotice(msg, {
            manual,
            event: this.e,
            groups: this.white.bbsPush,
            masterQQ: manual ? undefined : cfg.masterQQ,
            master: manual ? undefined : cfg.master,
            label: '社区签到推送'
        })
    }

    async result(res, userId) {
        Nosign = Nosign - 1
        if (res.retcode == 0) this.sucNum++
        if (res.retcode == 100) this.finshNum++
        if (res.retcode == -100) {
            this.invalidNum++
            if (!this.invalidqq?.includes(userId))
                this.invalidqq.push(userId)
        }
        if (res.retcode == 1034) this.failNum++
    }

    async getReplymsg() {
        let reply = Cfg.getConfig('command')
        let msg = { left: "", right: "" }
        let centeri = Math.floor(Math.random() * reply.center.length)

        for (let n of ['left', 'right']) {
            let time = _.random(1, 3)
            for (let i = 0; i < time; i++) {
                let index = Math.floor(Math.random() * reply[n].length)
                msg[n] += reply[n][index]
            }
        }

        let Replymsg = msg.left + reply.center[centeri] + msg.right
        return JSON.stringify([{ insert: Replymsg }])
    }

    async bbsGeetest(mysApi, forum, type = "", data = {}) {
        const game = forum?.otherName?.[0]
        return trackGeetest(mysApi, passed => this.runBbsGeetest(mysApi, type, data, passed), game)
    }

    async runBbsGeetest(mysApi, type, data, passed) {
        let api = Cfg.getConfig('api')
        let vall = new MysApi(mysApi.uid, mysApi.cookie, {}, '', '', 'all')
        let headers = { 'x-rpc-device_fp': this.device_fp }
        let res = await mysApi.getData("bbsGetCaptcha", { headers })
        let retry = 0; let test_nine = res
        if (api.type == 0) {
            res = await vall.getData("test_nine", res?.data)
            if (res?.data?.validate) res = {
                data: {
                    challenge: test_nine?.data?.challenge,
                    validate: res?.data?.validate
                }
            }
        } else if (api.type == 1) {
            res = await vall.getData("recognize", res.data)
            if (res?.resultid) {
                let results = res
                await common.sleep(5000)
                res = await vall.getData("results", results)
                while ((res?.status == 2) && retry < 10) {
                    await common.sleep(5000)
                    res = await vall.getData("results", results)
                    retry++
                }
            }
        } else if (api.type == 2) {
            res = await vall.getData("in", res.data)
            if (res?.request) {
                let request = res
                await common.sleep(5000)
                res = await vall.getData("res", request)
                while ((res?.request == "CAPCHA_NOT_READY") && retry < 10) {
                    await common.sleep(5000)
                    res = await vall.getData("res", request)
                    retry++
                }
            }
        }
        try {
            if (res?.data?.validate || res?.request?.geetest_validate) {
                res = await mysApi.getData("bbsCaptchaVerify", res?.data || res?.request)
                if (res?.data?.challenge) passed()
                if (type) {
                    if (res?.["data"]?.["challenge"])
                        return await mysApi.getData(type, {
                            ...data,
                            headers: {
                                "x-rpc-challenge": res["data"]["challenge"],
                                "x-rpc-device_fp": this.device_fp
                            }
                        })
                } else {
                    return res?.["data"]?.["challenge"] || ""
                }
            }
        } catch (error) {
            logger.error('[validate][接口请求]异常信息：' + error)
            return ""
        }
        return ""
    }

    planFor(userId, name) {
        return bbsPlan(this.settings, this.white, userId, name)
    }
}
