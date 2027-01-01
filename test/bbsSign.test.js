import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { beforeEach, test } from 'node:test'
import yaml from 'yaml'
import { bbsPlan, bbsSettings, forumOptions } from '../model/BbsSettings.js'
import { buildMenu, textMenu } from '../model/menu/menu.js'

// 只替换云崽、存储及外部请求；表单、指令、任务、板块表和逐板块执行走实际模块。
const stubs = {
  '../../../lib/plugins/plugin.js': 'export default class { constructor(opts) { Object.assign(this, opts) } }',
  '../../../lib/common/common.js': 'export default { sleep() {} }',
  '../../../lib/config/config.js': 'export default {}',
  '../../../lib/puppeteer/puppeteer.js': 'export default {}',
  './mys/mysApi.js': 'export default class { constructor(id) {this.id=id} getData(key,data){return globalThis.request(this.id,key,data)} }',
  './GeetestStats.js': 'export function trackGeetest(){throw Error("unexpected verification")}',
  '../model/sign.js': 'export default {}',
  '#miao': 'export const Version={}, Common={}',
  '#miao.models': 'export const Character={}',
  './SignTaskNotice.js': 'export const sendSignTaskNotice=msg=>globalThis.notices.push(msg)',
  '../model/SignTaskNotice.js': 'export const isSignWhitelistGroup=(groups,e)=>groups.includes(e.group_id)'
}
const template = name => yaml.parse(readFileSync(new URL(`../defSet/${name}.yaml`, import.meta.url), 'utf8'))
globalThis.Bot = { uin: 'test' }
globalThis.segment = { button: () => [] }
globalThis.logger = { info () {}, mark () {}, warn () {}, error () {} }
globalThis.files = { command: template('command'), config: template('config') }
const sks = { a: { id: 'a', userId: 11, stuid: 1 }, b: { id: 'b', userId: 22, stuid: 2 } }
globalThis.fakeCfg = {
  getConfig: key => structuredClone(files[key] ?? {}),
  setConfig: (key, value) => { files[key] = yaml.parse(yaml.stringify(value)) },
  signSk: () => ({ sks, ltuids: ['a', 'b'] }), getsks: () => ({ a: sks.a }), countTime: n => `${n}秒`
}
const hooks = registerHooks({
  resolve (specifier, context, next) {
    const mock = specifier.endsWith('/Cfg.js') ? 'export default globalThis.fakeCfg' : stubs[specifier]
    if (!mock) return next(specifier, context)
    return { url: 'data:text/javascript,' + encodeURIComponent(mock), shortCircuit: true }
  }
})
const { supportGuoba } = await import('../guoba.support.js')
const { default: Bbs } = await import('../model/bbsSign.js')
const { sign: Sign } = await import('../apps/sign.js')
hooks.deregister()
const { schemas, getConfigData, setConfigData } = supportGuoba().configInfo
const save = data => setConfigData(data, { Result: { ok: (_, msg) => msg, error: msg => { throw Error(msg) } } })
const calls = []
const replies = []
const event = msg => ({ user_id: 11, msg, reply: text => replies.push(text) })
const signed = () => calls.filter(([, key]) => key === 'bbsSign').map(([id, , data]) => `${id}:${data.signId}`)
beforeEach(() => {
  globalThis.files = { config: template('config'), white: template('white'), genshinExtra: template('genshinExtra') }
  calls.length = replies.length = 0
  globalThis.notices = []
  const cache = new Map()
  globalThis.redis = { get: key => cache.get(key), setEx: (key, ttl, row) => cache.set(key, row) }
  globalThis.request = (id, key, data) => {
    calls.push([id, key, data])
    if (key === 'bbsPostList') return { retcode: 0, data: { list: [1, 1, 2].map(n => ({ post: { post_id: `${data.signId}-${n}` } })) } }
    return { retcode: 0, data: { is_signed: false } }
  }
})

test('旧配置与新装模板一致；锅巴所有社区项唯一且可在同组找到', () => {
  const start = schemas.findIndex(s => s.label === '社区签到设置')
  const end = schemas.findIndex((s, i) => i > start && s.component === 'SOFT_GROUP_BEGIN')
  const group = schemas.slice(start + 1, end)
  const defaults = bbsSettings({})
  assert.deepEqual(bbsSettings(files.config), defaults)
  assert.equal(defaults.bbsForums.length, 9)
  assert.equal(files.config.AutobbsSign, false)
  for (const key of [...Object.keys(defaults).map(k => `config.${k}`), 'config.AutobbsSign', 'config.bbsSignTime', 'white.exQQ', 'white.bbsQQ', 'white.bbsPush']) {
    assert.equal(schemas.filter(s => s.field === key).length, 1, key)
    assert.ok(group.some(s => s.field === key), key)
  }
  assert.deepEqual(group.find(s => s.field === 'config.bbsForums').componentProps.options, forumOptions)
  files.config = { priority: 50 }
  files.white = { QQ: [1] }
  const form = getConfigData()
  assert.deepEqual(form.white.exQQ, [])
  for (const [key, value] of Object.entries(defaults)) assert.deepEqual(form.config[key], value)
  assert.deepEqual(files.config, { priority: 50 })
})

test('平铺与嵌套字段混合回读，保留清空、0、关闭和其他业务的旧配置', () => {
  files.config.autoExchangeDebug = false
  const msg = save({ 'config.bbsForums': [6, '2', '6'], 'config.bbsVoteCount': '0', 'white.exQQ': [22, '22'],
    config: { bbsSignTime: '0 30 8 * * ?', bbsBrowse: false, bbsCoinLimit: '1', autoExchangeDebug: true } })
  assert.match(msg, /重启/)
  const form = getConfigData()
  assert.deepEqual(form.config.bbsForums, ['6', '2'])
  assert.deepEqual(form.white.exQQ, ['22'])
  assert.equal(form.config.bbsBrowse, false)
  assert.equal(form.config.bbsVoteCount, 0)
  assert.equal(files.config.autoExchangeDebug, true)
  assert.equal(files.config.AutoSign, false)
  assert.equal(files.config.bbsSignTime, '0 30 8 * * ?')
  const plugin = new Sign()
  assert.equal(plugin.task[1].cron, '0 30 8 * * ?')
  save({ config: { bbsForums: [], bbsCheckIn: false }, white: { exQQ: [] } })
  assert.deepEqual(getConfigData().config.bbsForums, [])
  assert.equal(getConfigData().config.bbsCheckIn, false)
  assert.deepEqual(files.white.exQQ, [])
})

test('拒绝非法板块、次数和开关，错误时不保存任何其他项', () => {
  const before = structuredClone(files)
  for (const [key, value] of Object.entries({ bbsBrowseCount: 3, bbsForums: ['7'], bbsCoinLimit: -1, bbsVoteCount: 1.5, bbsCheckIn: 'false', bbsBrowse: 1, bbsSignTime: '' })) {
    assert.throws(() => save({ 'white.exQQ': ['11'], 'config.priority': 123, config: { [key]: value } }), /社区|板块|浏览|点赞|米币/)
    assert.deepEqual(files, before)
  }
})

test('总开关、空列表和指定未选板块均不发出请求，也不回退到全部', async () => {
  for (const settings of [{ bbsCheckIn: false }, { bbsCheckIn: true, bbsForums: [] }]) {
    save({ config: { ...settings, AutobbsSign: true } })
    assert.equal(await Bbs.bbsSign(event(), '全部'), false)
    await new Bbs().bbsTask(true)
    await new Bbs().bbsTask(false)
    assert.match(textMenu(buildMenu({ msg: '#原神菜单打卡' }, files.config)), /〔未开启〕#米游社全部签到/)
  }
  save({ 'config.bbsForums': ['2'] })
  assert.equal(await Bbs.bbsSign(event(), '星铁'), false)
  assert.equal(await Bbs.bbsSign(event(), '未知'), false)
  assert.deepEqual(calls, [])
})

test('仅打卡不请求帖子；改动设置后仍按通行证和板块去重，缓存展示原目标', async () => {
  save({ config: { bbsForums: ['2', '6'], bbsBrowse: false } })
  const [first] = await Bbs.bbsSign(event(), '原神')
  assert.deepEqual(signed(), ['1:2'])
  assert.match(first.message, /浏览 已关闭｜点赞 已关闭/)
  assert.ok(!calls.some(([, key]) => /Post/.test(key)))
  save({ config: { bbsBrowse: true, bbsVote: false, bbsBrowseCount: 1 } })
  const [second] = await Bbs.bbsSign(event(), '全部')
  assert.deepEqual(signed(), ['1:2', '1:6'])
  assert.match(second.message, /今日已签（缓存）｜浏览 已关闭/)
  assert.match(second.message, /浏览 1\/1｜点赞 已关闭/)
  assert.equal(calls.filter(([, key]) => key === 'bbsPostFull').length, 1)
  assert.ok(!calls.some(([, key]) => key === 'bbsVotePost'))
})

test('数值限制、重复帖子过滤和相同板块并发去重', async () => {
  save({ config: { bbsForums: ['2'], bbsBrowseCount: 2, bbsVoteCount: 1 } })
  const [[result]] = await Promise.all([Bbs.bbsSign(event(), '全部'), Bbs.bbsSign(event(), '原神')])
  assert.deepEqual(signed(), ['1:2'])
  assert.deepEqual(calls.filter(([, key]) => key === 'bbsVotePost').map(([, , data]) => data.postId), ['2-1', '2-2'])
  assert.equal(result.forums[0].voteText, '2/2')
  assert.match(result.message, /浏览 2\/2｜点赞 2\/2/)
})

test('定时和主人任务读取每人模式；缓存实例不把定时任务误当手动任务', async () => {
  const app = new Sign()
  app.e = event('#社区全部签到')
  save({ config: { bbsForums: ['6', '2'], bbsCoinLimit: 1, bbsBrowseCount: 0 }, white: { exQQ: [22] } })
  await app.task[1].fnc()
  assert.deepEqual(calls, [])
  save({ 'config.AutobbsSign': true })
  await app.task[1].fnc()
  assert.deepEqual(signed(), ['1:6', '2:6', '2:2'])
  assert.ok(!calls.some(([, key]) => /Post/.test(key)))
  assert.match(notices[0].join(''), /1 或 2 个板块/)
  save({ config: { AutobbsSign: false, bbsForums: ['8'] } })
  await app.bbsTask()
  assert.deepEqual(signed().slice(-2), ['1:8', '2:8'])
})

test('个人模式只修改本人，指定单板块不扩大范围，白名单热更新', async () => {
  const app = new Sign()
  save({ config: { bbsForums: ['2', '6'], bbsCoinLimit: 1 }, white: { exQQ: ['22'], bbsQQ: [22] } })
  for (const msg of ['#社区签到设置', '#设置社区签到经验', '#设置社区签到米币', '#社区打卡', '#米游社原神签到']) {
    assert.ok(app.rule.some(rule => new RegExp(rule.reg).test(msg)), msg)
  }
  await app.bbsPreferences(event('#社区签到设置'))
  assert.doesNotMatch(replies.at(-1), /星穹铁道/)
  await app.bbsPreferences(event('#设置社区签到经验'))
  assert.match(replies.at(-1), /原神、崩坏：星穹铁道/)
  assert.deepEqual(files.white.exQQ, ['22', '11'])
  const plan = bbsPlan(bbsSettings(files.config), files.white, 11, '星铁')
  assert.deepEqual(plan.forums.map(f => f.signId), ['6'])
  await app.bbsPreferences(event('#设置社区签到米币'))
  assert.deepEqual(files.white.exQQ, ['22'])
  assert.deepEqual(files.white.bbsQQ, [22])
  save({ 'config.whiteSign': true, 'white.Group': ['some-group'] })
  await app.bbsSign(event('#社区打卡'))
  assert.equal(replies.at(-1), '本群不可签到')
  assert.deepEqual(calls, [])
})
