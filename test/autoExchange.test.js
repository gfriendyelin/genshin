import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

// 只替换云崽宿主、外部服务及存储。使用实际的分区、URL 构建、HTTP 分支和兑换分类。
const stubs = new Map(Object.entries({
  '../../../lib/plugins/plugin.js': 'export default class { constructor(opts) { Object.assign(this, opts) } }',
  '../../../lib/common/common.js': 'export default { sleep(ms) { globalThis.waits.push(ms); globalThis.advanceMs(ms) } }',
  '../../../lib/config/config.js': 'export default {masterQQ:[12345]}',
  '../../../../lib/config/config.js': 'export default {}',
  '../Cfg.js': 'export default { getConfig: () => ({}) }',
  './Cfg.js': 'export default { getConfig: () => globalThis.excluded || {} }',
  './db/index.js': `export const UserDB={findAll:()=>globalThis.dbUsers(),findByPk:id=>globalThis.dbUsers().find(u=>u.id===id)},
    MysUserDB={findAll:()=>globalThis.dbRows(),findByPk:id=>globalThis.dbRows().find(r=>r.ltuid===id)}`,
  '../model/GenshinExtras.js': 'export const getGenshinConfig = () => globalThis.settings, saveExtra = () => {}',
  '../model/CnCodes.js': 'export const getCnCodes = game => globalThis.source(game)',
  '../model/LiveCodes.js': 'export const getLiveCodes = null, hasLiveCodes = () => false',
  '../model/SignTaskNotice.js': 'export const sendSignTaskNotice = (...a) => globalThis.notices.push(a)',
  '../getDeviceFp.js': 'export default {}',
  'node-fetch': 'export default (...args) => globalThis.fakeFetch(...args)',
  lodash: 'export default {}', md5: 'export default () => "test"'
}))
const hooks = registerHooks({
  resolve (specifier, context, next) {
    if (!stubs.has(specifier)) return next(specifier, context)
    return { url: 'data:text/javascript,' + encodeURIComponent(stubs.get(specifier)), shortCircuit: true }
  }
})
const { autoExchange } = await import('../apps/autoExchange.js')
const { default: MysApi } = await import('../model/mys/mysApi.js')
const { exchangeResult } = await import('../model/AutoExchangeResult.js')
const { exchangeCookie, regionType } = await import('../model/AutoExchangeIdentity.js')
const { readIncidents } = await import('../model/AutoExchangeIncidents.js')
const { maintenanceTarget, reportHtml, reportPages, privateText, incidentTotals } = await import('../model/AutoExchangeReport.js')
hooks.deregister()

const login = (id, version = 'first') => `ltuid_v2=${id};account_id_v2=${id};account_mid_v2=fake;cookie_token_v2=v2_fake_${version};`
const biz = { sr: 'hkrpg_cn', gs: 'hk4e_cn', zzz: 'nap_cn', pet: 'hyg_cn' }
function fixture (t, responses, max = 3) {
  const data = new Map(), queue = new Map(), requests = [], calls = [], logs = []
  const archive = new Map()
  const history = key => key === 'genshin:autoExchange:closed:v1'
  let now = 1_800_000_000_000
  globalThis.advanceMs = ms => { now += ms }
  t.mock.method(Date, 'now', () => now)
  t.mock.method(MysApi, 'refreshCk', () => ({ ok: false }))
  globalThis.logger = Object.fromEntries(['warn', 'info', 'error', 'mark'].map(k => [k, msg => logs.push(msg)]))
  globalThis.notices = []
  globalThis.waits = []
  globalThis.accounts = { gs: {}, sr: {}, zzz: {}, pet: {} }
  globalThis.excluded = {}
  globalThis.dbRows = () => {
    const rows = new Map()
    for (const [game, users] of Object.entries(accounts)) {
      for (const [id, { ltuid, ck, device_id: device }] of Object.entries(users)) {
        if (!rows.has(ltuid)) rows.set(ltuid, { ltuid, ck, device, uids: {} })
        ;(rows.get(ltuid).uids[game] ??= []).push(id)
      }
    }
    return [...rows.values()].map(row => ({ ...row, uids: JSON.stringify(row.uids) }))
  }
  globalThis.dbUsers = () => [{ id: 'test', ltuids: dbRows().map(r => r.ltuid).join(',') }]
  globalThis.roleReply = url => {
    const game = Object.keys(biz).find(k => biz[k] === url.searchParams.get('game_biz'))
    const list = Object.keys(accounts[game]).map(game_uid => ({ game_uid, game_biz: biz[game], region: game === 'gs' ? 'cn_gf01' : 'prod_gf_cn' }))
    return { retcode: 0, data: { list } }
  }
  globalThis.fakeFetch = async (input, opts) => {
    const url = new URL(input)
    calls.push({ url, at: Date.now(), ...opts })
    const write = url.pathname.includes('webExchangeCdkey')
    if (write) requests.push(url)
    const reply = write ? responses[Math.min(requests.length - 1, responses.length - 1)] : await roleReply(url)
    if (reply instanceof Error) throw reply
    const headers = new Headers()
    if (reply.retryAfter) headers.set('Retry-After', reply.retryAfter)
    if (reply.challenge) headers.set('x-rpc-aigis', reply.challenge)
    if (reply.mime) headers.set('Content-Type', reply.mime)
    return { ok: !reply.httpStatus, headers, status: reply.httpStatus || 200, json: () => structuredClone(reply) }
  }
  globalThis.redis = {
    get: key => data.get(key), del: key => data.delete(key),
    set (key, val, opt) {
      if (opt?.NX && data.has(key)) return null
      data.set(key, val)
      return 'OK'
    },
    hGet: (_, k) => queue.get(k)?.raw,
    hDel: (_, k) => queue.delete(k), zRem: (_, k) => queue.delete(k),
    hmGet: (_, keys) => keys.map(k => queue.get(k)?.raw),
    zRangeByScore: (key, lo, hi) => history(key)
      ? [...archive.keys()].filter(k => archive.get(k) >= lo)
      : [...queue.keys()].filter(k => hi === '+inf' || queue.get(k).due <= hi),
    multi () {
      return {
        hSet (_, k, raw) { queue.set(k, { raw }); return this },
        zAdd (key, { score, value }) {
          if (history(key)) archive.set(value, score)
          else queue.get(value).due = score
          return this
        },
        zRemRangeByScore (key, lo, hi) {
          assert.ok(history(key))
          for (const [k, v] of archive) if (v <= hi) archive.delete(k)
          return this
        },
        persist () { return this },
        expire () { return this }, hDel (_, k) { queue.delete(k); return this },
        zRem () { return this }, exec () {}
      }
    },
    eval: (script, { keys, arguments: args }) => {
      if (keys[0].endsWith(':failedList')) {
        if ((data.get(keys[0]) || '[]') !== args[0]) return 0
        redis.set(keys[0], args[1]); return 1
      }
      if (data.get(keys[0]) !== args[0]) return 0
      if (keys[0].includes(':service:') && keys.length === 3) {
        if (args[2] === 'start' && data.has(keys[2])) return 0
        redis.set(keys[1], args[1])
        if (args[2] === 'resume') redis.del(keys[2])
        return 1
      }
      return script.includes('EXPIRE') ? 1 : Number(data.delete(keys[0]))
    }
  }
  globalThis.settings = { autoExchangeEnable: true, autoExchangeMaxAttempts: max, autoExchangeDeviceAutoReplace: false }
  const app = new autoExchange()
  app.ensureAccountsInitialized = async () => true
  const uid = '100000001'
  async function add (id = uid, code = 'TEST', game = 'sr', ltuid = id) {
    const info = accounts[game][id] ??= { ltuid, ck: login(ltuid), qq: 'test', device_id: 'saved' }
    return app.ensureTask(game, id, info, code)
  }
  async function poll (rounds = 1, minutes = 20) {
    for (let i = 0; i < rounds; ++i) {
      await app.runWorkflow([], {})
      now += minutes * 60000
    }
  }
  const incidents = () => readIncidents(app, 'genshin:autoExchange:tasks', 'genshin:autoExchange:taskDue')
  return { app, uid, add, requests, data, calls, logs, queue, poll, archive, incidents, advance: minutes => { now += minutes * 60000 } }
}

test('星铁自动兑换实际提交到国服接口，参数与账号一致，B 服和外服不提交', async t => {
  const { app, add, poll, uid, requests, queue, calls } = fixture(t, [{ retcode: 0 }])
  await add(); await add('500000002'); await add('800000003')
  await poll(2)
  assert.equal(requests.length, 1)
  const [url] = requests
  assert.equal(url.origin + url.pathname, 'https://hkrpg-api.mihoyo.com/common/apicdkey/api/webExchangeCdkey')
  assert.deepEqual(Object.fromEntries(url.searchParams), { game_biz: 'hkrpg_cn', region: 'prod_gf_cn', lang: 'zh-cn', uid, cdkey: 'TEST', t: String(calls[1].at) })
  assert.equal(calls[1].headers['Cache-Control'], 'no-store')
  assert.equal(await app.isDone('sr', uid, 'TEST'), true)
  assert.equal(queue.size, 0)
})

const failure = { retcode: -888, message: '系统繁忙' }
const badDevice = { retcode: -888, message: '设备 ID 无效' }
for (const [label, response, count] of [['服务繁忙', failure, 3], ['网络异常', new Error('offline'), 1], ['设备无效', badDevice, 1], ['先失败再设备无效', badDevice, 2]]) {
  test(`${label}：模拟 8 轮，只提交 ${count} 次、汇总一次，失败码不再自动入队`, async t => {
    const { app, add, poll, requests, queue } = fixture(t, label.startsWith('先') ? [failure, response] : [response])
    await add(); await poll(8)
    assert.equal(requests.length, count, `提交 ${requests.length} 次，通知 ${notices.length} 次`)
    assert.equal(queue.size, 0)
    assert.deepEqual((await app.getFailedRecords()).map(r => r.attempts), [count])
    assert.equal(notices.length, 1)
    assert.match(notices[0][0], /已停止重试/)
    assert.equal(await add(), false)
  })
}

test('账号信息连续更新不清零，不唤醒已耗尽的任务；仅手动重新入队', async t => {
  const { app, uid, add, poll, requests } = fixture(t, [failure])
  await add()
  for (let i = 0; i < 8; ++i) {
    accounts.sr[uid].ck = login(uid, i)
    await poll()
  }
  assert.equal(requests.length, 3)
  app.e = { isMaster: true, reply () {} }
  await app.retryFailed(); await poll(4)
  assert.equal(requests.length, 6)
  assert.equal(notices.length, 2)
})

test('中途成功只通知成功；多个 UID、游戏与兑换码分别计数', async t => {
  const { uid, add, poll, requests, app } = fixture(t, [failure, { retcode: 0 }])
  await add(); await poll(3)
  assert.equal(notices.length, 1)
  assert.match(notices[0][0], /成功 1 项/)
  assert.equal(await add(uid, 'test'), false)
  await add(uid, 'TEST', 'gs'); await add('100000002'); await add(uid, 'OTHER')
  await poll(3)
  assert.equal(requests.length, 5)
  assert.equal((await app.getFailedRecords()).length, 0)
})

test('安全验证只暂停，不进入通用处理或嵌套重发', async t => {
  const { app, add, poll, requests } = fixture(t, [{ retcode: 1034 }])
  await add(); await poll(6)
  assert.equal(requests.length, 1)
  assert.equal((await app.getFailedRecords())[0].attempts, 1)
  assert.match(notices[0][0], /安全验证/)
})

test('429 的冷却时间不缩短，最后一次限流也停止', async t => {
  const { add, poll, requests, queue } = fixture(t, [{ httpStatus: 429, retryAfter: '1800' }], 2)
  await add(); await poll(3, 10)
  assert.equal(requests.length, 1)
  await poll(4)
  assert.equal(requests.length, 2)
  assert.equal(queue.size, 0)
})

test('登录状态刷新引起的内部重发不能突破单次上限', async t => {
  const { app, add, poll, requests } = fixture(t, [{ retcode: -100, message: '请先登录' }], 1)
  MysApi.refreshCk.mock.mockImplementation(() => ({ ok: true, ck: 'mock-changed' }))
  await add(); await poll(6)
  assert.equal(requests.length, 1)
  assert.equal(notices.length, 1)
  assert.equal((await app.getFailedRecords())[0].attempts, 1)
})

test('设备绑定冲突：零提交，群聊与主人各一条，失败明细不进群', async t => {
  const { app, add, poll, requests, queue, data } = fixture(t, [failure], '3')
  for (const id of ['100000001', '100000002']) {
    data.set(`genshin:device_fp:${id}:id`, 'bound')
    data.set(`genshin:device_fp:${id}:fp`, 'paired')
    data.set(`genshin:device_fp:${id}:fp_device`, 'different')
  }
  app.config.autoExchangePushGroup = ['123', 123, ' 123 ']
  await add(); await add('100000002'); await poll(8)
  assert.equal(requests.length, 0)
  assert.equal(queue.size, 0)
  assert.equal(notices.length, 2)
  assert.deepEqual(notices[0][1].groups, ['123'])
  assert.match(notices[0][0], /失败 2 项/)
  assert.doesNotMatch(notices[0][0], /UID|设备|10000000|TEST/)
  assert.deepEqual(notices[1][1].masterQQ, [12345])
  assert.match(notices[1][0], /10\*\*\*\*001.*重新绑定/)
  assert.deepEqual((await app.getFailedRecords()).map(r => r.attempts), [0, 0])
})

test('旧版自动换设备开关不再改写任何绑定，也不再额外请求指纹', async t => {
  const { app, add, poll, requests, calls, uid, data } = fixture(t, [badDevice])
  app.config.autoExchangeDeviceAutoReplace = app.config.autoExchangeDeviceAutoGenerate = true
  await add(); await poll(8)
  assert.equal(requests.length, 1)
  assert.equal(calls.length, 2)
  assert.equal(accounts.sr[uid].device_id, 'saved')
  assert.ok(![...data.keys()].some(k => /device/i.test(k)))
  assert.equal(notices.length, 1)
})

test('确认成功后即使账本暂时写入失败也不再兑换', async t => {
  const { app, add, poll, requests, queue } = fixture(t, [{ retcode: 0 }], 1)
  const mark = t.mock.method(app, 'markDone', async () => false)
  await add(); await poll(3)
  mark.mock.restore()
  await poll(2)
  assert.equal(requests.length, 1)
  assert.equal(notices.length, 1)
  assert.equal(queue.size, 0)
  assert.equal((await app.getFailedRecords()).length, 0)
})

test('失败列表写入失败只补写，不再次请求和通知', async t => {
  const { app, add, poll, requests, queue } = fixture(t, [failure], 1)
  const save = t.mock.method(app, 'addFailedRecord', async () => false)
  await add(); await poll(3)
  save.mock.restore()
  await poll(2)
  assert.equal(requests.length, 1)
  assert.equal(notices.length, 1)
  assert.equal(queue.size, 0)
  assert.equal((await app.getFailedRecords()).length, 1)
})

test('持久化次数失败时不发出请求；并发扫描只允许一个执行者', async t => {
  const { app, add, poll, requests } = fixture(t, [failure], 2)
  await add()
  const save = t.mock.method(app, 'saveTask', async () => { throw new Error('离线') })
  await assert.rejects(poll(), /离线/)
  assert.equal(requests.length, 0)
  save.mock.restore()
  await Promise.all([poll(), poll(), poll()])
  assert.equal(requests.length, 1)
  await poll(4)
  assert.equal(requests.length, 2)
  assert.equal(notices.length, 1)
})

test('定时入口跨实例沿用剩余次数，到期前不提交；旧任务不重新从零计数', async t => {
  const { app, uid, add, requests, advance } = fixture(t, [failure])
  await add()
  const saved = await app.getTask('sr', uid, 'TEST')
  saved.attempts = 1
  saved.status = 'retry_wait'
  saved.nextAt = Date.now() + 5 * 60_000
  await app.saveTask(saved, saved.nextAt)
  for (let i = 0; i < 8; i++) {
    const worker = new autoExchange()
    worker.currentSlotKey = () => null
    await worker.autoRedeemTask()
    assert.equal(requests.length, [0, 1, 1, 2, 2, 2, 2, 2][i])
    advance(5)
  }
  assert.equal(notices.length, 1)
  assert.equal((await app.getFailedRecords())[0].attempts, 3)
})

test('同一通行证四游戏串行；Web 不带虚构设备；星布沿用原 POST 与成对绑定', async t => {
  const { calls, requests, add, uid, poll, data } = fixture(t, [{ retcode: 0 }])
  for (const game of Object.keys(biz)) {
    await add(uid, '兑换_1', game)
    accounts[game][uid].ck += 'stoken=never-forward; _MHYUUID=legacy; unused=test;'
  }
  data.set(`genshin:device_fp:${uid}:id`, 'bound')
  data.set(`genshin:device_fp:${uid}:fp`, 'paired')
  data.set(`genshin:device_fp:${uid}:fp_device`, 'bound')
  await poll(2)
  assert.equal(requests.length, 4)
  assert.equal(calls.length, 8)
  assert.deepEqual(waits, [6000, 6000, 6000])
  for (const call of calls) {
    assert.equal(call.redirect, 'error')
    assert.doesNotMatch(call.headers.Cookie, /never-forward|legacy|unused/)
    assert.match(call.headers.Cookie, /cookie_token_v2=/)
    if (call.method === 'POST') {
      assert.equal(call.url.href, 'https://hyg-sdk.mihoyo.com/common/apicdkey/api/webExchangeCdkeyRisk')
      assert.equal(JSON.parse(call.body).game_biz, 'hyg_cn')
      assert.equal(call.headers['x-rpc-device_id'], 'bound')
      assert.equal(call.headers['x-rpc-device_fp'], 'paired')
    } else {
      assert.ok(!Object.keys(call.headers).some(k => /device|DS|user-agent/i.test(k)))
      if (call.url.pathname.includes('webExchange')) assert.equal(call.url.searchParams.get('cdkey'), '兑换_1')
    }
  }
  assert.ok(requests.some(url => url.hostname === 'public-operation-hk4e.mihoyo.com'))
  assert.ok(requests.some(url => url.hostname === 'public-operation-nap.mihoyo.com'))
  assert.equal(notices.length, 1)
  assert.match(notices[0][0], /合计 4 项/)
})

test('登录资料必须完整，冲突身份与重复字段不发出；兼容同账号旧版登录', () => {
  for (const ck of ['ltuid=77', 'cookie_token=abc', login('88'), login('77') + 'stuid=88', login('77') + 'ltmid_v2=other', login('77') + 'cookie_token_v2=second', login('77') + '\r\n']) {
    assert.equal(exchangeCookie({ ltuid: 77, ck }), null)
  }
  assert.equal(exchangeCookie({ ltuid: 77, ck: 'account_id=77;cookie_token=sample=;stoken=hidden;' }), 'account_id=77; cookie_token=sample=')
  assert.equal(regionType('sr', '500000001'), 'bili')
  assert.equal(regionType('gs', '1800000001'), 'overseas')
  assert.equal(regionType('zzz', '1500000001'), 'overseas')
  assert.equal(regionType('pet', '700000001'), 'overseas')
})

for (const name of ['错 UID', '错区服', '错游戏', '角色重复', '登录用户改变', '预检期间换绑']) {
  test(`阻止提交：${name}`, async t => {
    const { app, add, poll, uid, requests } = fixture(t, [{ retcode: 0 }])
    await add()
    if (name === '登录用户改变') accounts.sr[uid].ltuid = '88'
    globalThis.roleReply = () => {
      const role = { game_uid: uid, region: 'prod_gf_cn', game_biz: 'hkrpg_cn' }
      if (name === '错 UID') role.game_uid = '100000002'
      if (name === '错区服') role.region = 'prod_qd_cn'
      if (name === '错游戏') role.game_biz = 'nap_cn'
      if (name === '预检期间换绑') accounts.sr[uid].ck = login(uid, 'new')
      return { retcode: 0, data: { list: name === '角色重复' ? [role, role] : [role] } }
    }
    await poll(5)
    assert.equal(requests.length, 0)
    assert.equal((await app.getFailedRecords())[0].attempts, 0)
    assert.equal(notices.length, 1)
  })
}

test('只读预检断网可以延后，但到上限后不再查询，未提交不记兑换次数', async t => {
  const { add, poll, calls, requests, app } = fixture(t, [{ retcode: 0 }])
  globalThis.roleReply = () => new Error('offline')
  await add(); await poll(8)
  assert.equal(calls.length, 3)
  assert.equal(requests.length, 0)
  assert.equal(notices.length, 1)
  assert.equal((await app.getFailedRecords())[0].attempts, 0)
})

test('HTTP 401 后只刷新一次，下一轮强制核实角色，第二次失效暂停', async t => {
  const { app, add, poll, uid, requests, calls } = fixture(t, [{ httpStatus: 401 }, { retcode: -100 }])
  app.config.autoExchangeVerifyRole = false
  await add()
  MysApi.refreshCk.mock.mockImplementation(() => {
    const ck = accounts.sr[uid].ck = login(uid, 'new')
    return { ok: true, ck, ltuid: uid }
  })
  await poll()
  assert.equal(notices.length, 0)
  assert.equal(requests.length, 1)
  assert.equal((await app.getTask('sr', uid, 'TEST')).refreshTried, true)
  await poll(5)
  assert.equal(MysApi.refreshCk.mock.callCount(), 1)
  assert.equal(requests.length, 2)
  assert.match(calls[1].url.pathname, /getUserGameRolesByCookie/)
  assert.match(calls[2].headers.Cookie, /fake_new/)
  assert.equal((await app.getFailedRecords())[0].status, 'ck_expired')
})

test('角色查询未登录，续期后重新核对角色；即使上限为 1 也能首次提交', async t => {
  const { add, poll, uid, requests, calls } = fixture(t, [{ retcode: 0 }], 1)
  await add()
  const ok = roleReply
  globalThis.roleReply = () => ({ retcode: -100 })
  MysApi.refreshCk.mock.mockImplementation(() => {
    globalThis.roleReply = ok
    return { ok: true, ck: (accounts.sr[uid].ck = login(uid, 'next')) }
  })
  await poll(3)
  assert.equal(MysApi.refreshCk.mock.callCount(), 1)
  assert.equal(calls.length, 3)
  assert.equal(requests.length, 1)
  assert.match(notices[0][0], /成功 1 项/)
})

test('登录续期返回其他账号时不提交第二次', async t => {
  const { app, add, poll, requests } = fixture(t, [{ retcode: -100 }])
  MysApi.refreshCk.mock.mockImplementation(() => ({ ok: true, ck: login('88') }))
  await add(); await poll(5)
  assert.equal(requests.length, 1)
  assert.equal((await app.getFailedRecords())[0].status, 'account_mismatch')
})

test('关闭续期不触发刷新；关闭全部失败推送仍保存失败原因', async t => {
  const { app, add, poll, requests } = fixture(t, [{ retcode: -100 }])
  app.config.autoExchangeRefreshCk = app.config.autoExchangeNotifyFailure = false
  await add(); await poll(4)
  assert.equal(requests.length, 1)
  assert.equal(MysApi.refreshCk.mock.callCount(), 0)
  assert.equal(notices.length, 0)
  assert.equal((await app.getFailedRecords())[0].status, 'ck_expired')
})

test('-2016 冷却不记成无效码；跨游戏阻止其他码，期限后再处理', async t => {
  const { app, add, poll, requests, uid } = fixture(t, [{ retcode: -2016, message: '兑换冷却中，请30分钟后再试' }, { retcode: 0 }])
  await add(); await add(uid, 'NEXT', 'gs'); await poll(3, 10)
  assert.equal(requests.length, 1)
  assert.equal(await app.isDone('sr', uid, 'TEST'), false)
  assert.equal(notices.length, 0)
  await poll(2)
  assert.equal(requests.length, 3)
  assert.equal(await app.isDone('sr', uid, 'TEST'), true)
  assert.equal(notices.length, 1)
})

test('中断占位跨重启不再提交，主人手动核对后可重开；旧修复版也识别', async t => {
  const { app, add, poll, requests, uid } = fixture(t, [{ retcode: 0 }])
  for (const code of ['NEW', 'OLD']) {
    await add(uid, code)
    const task = await app.getTask('sr', uid, code)
    task.attempts = 1
    if (code === 'NEW') task.submitting = true
    else task.lastMessage = '上次兑换未确认结果'
    await app.saveTask(task)
  }
  await poll(5)
  assert.equal(requests.length, 0)
  assert.deepEqual((await app.getFailedRecords()).map(row => row.status), ['unknown', 'unknown'])
  app.e = { isMaster: true, reply () {} }
  await app.retryFailed(); await app.resetRetry(); await poll()
  assert.equal(requests.length, 0)
  app.e.msg = '#重试自动兑换失败 已核对'
  app.e.isGroup = true
  await app.retryFailed(); await poll()
  assert.equal(requests.length, 0)
  app.e.isGroup = false
  await app.retryFailed(); await poll(3)
  assert.equal(requests.length, 2)
})

test('安全验证优先于成功码，同账号剩余任务均暂停，新一轮也不重投', async t => {
  const { app, add, poll, requests, uid } = fixture(t, [{ retcode: 0, challenge: 'challenge' }])
  await add(); await add(uid, 'OTHER', 'gs'); await poll(2)
  await add(uid, 'NEXT', 'zzz'); await poll(2)
  assert.equal(requests.length, 1)
  assert.deepEqual((await app.getFailedRecords()).map(r => r.status), ['verification', 'verification', 'verification'])
  assert.equal(MysApi.refreshCk.mock.callCount(), 0)
})

test('诊断和推送不包含原文、兑换码、完整 UID 或 CK；群内不可查询明细', async t => {
  const { app, add, poll, logs, uid } = fixture(t, [{ retcode: -123, message: 'private-marker' }])
  app.config.autoExchangeDebug = true
  await add(uid, 'SECRET_CODE'); await poll(4)
  assert.match(logs.join(' '), /retcode:-123/)
  assert.doesNotMatch(JSON.stringify([logs, notices]), /100000001|SECRET_CODE|private-marker|fake_first/)
  assert.doesNotMatch(JSON.stringify(await app.getFailedRecords()), /private-marker|fake_first/)
  app.e = { isMaster: true, user_id: 12345, isGroup: true, reply: msg => msg }
  assert.match(await app.showFailedList(), /私聊/)
  app.e.isGroup = false
  assert.match(await app.showFailedList(), /SECRET_CODE/)
})

for (const [payload, status] of [
  [{ retcode: '0' }, 'success'], [{ retcode: 0, data: { msg: '兑换码已被使用' } }, 'used'],
  [{ retcode: -2017 }, 'used'], [{ retcode: -2018, message: '兑换码已经过期' }, 'expired'],
  [{ retcode: -2018, message: '兑换码已经被使用' }, 'used'], [{ retcode: -2016, message: '兑换码无效' }, 'invalid'],
  [{ retcode: -2016, message: '兑换冷却中，请5秒后再试' }, 'rate_limited'], [{ retcode: -2011 }, 'not_eligible'],
  [{ retcode: -1073 }, 'no_role'], [{ retcode: null }, 'unknown'], [{ retcode: '-100' }, 'ck_expired'],
  [{ retcode: 0, message: '兑换失败' }, 'unknown'], [{ retcode: -2, message: '兑换码尚未生效' }, 'not_started']
]) {
  test(`自动兑换分类：${JSON.stringify(payload)} → ${status}`, () => {
    assert.equal(exchangeResult('submit', { http: 200, payload }).status, status)
  })
}

for (const [httpStatus, expected] of [[403, 'forbidden'], [500, 'unknown'], [302, 'unknown']]) {
  test(`提交返回 HTTP ${httpStatus}，不刷新、不重投`, async t => {
    const { app, add, poll, requests } = fixture(t, [{ httpStatus }])
    await add(); await poll(5)
    assert.equal(requests.length, 1)
    assert.equal((await app.getFailedRecords())[0].status, expected)
    assert.equal(MysApi.refreshCk.mock.callCount(), 0)
  })
}

const limited = { httpStatus: 429, retryAfter: '900' }
const owner = (user_id = 12345) => ({ user_id, isMaster: true, isGroup: false, reply: msg => msg })

test('首次 429 即可查询，未提交码只算等待；重启后 3 次提交仍只记一项', async t => {
  const { app, uid, add, poll, incidents, requests, logs, advance } = fixture(t, [limited])
  app.config.autoExchangeLimitNotify = false
  await add(); await add(uid, 'NEXT'); await poll(1, 0)
  const [first, waiting] = await incidents()
  assert.equal(first.state, 'retry')
  assert.equal(first.nextAt, Date.now() + 1800000)
  assert.equal(waiting.state, 'deferred')
  assert.equal(requests.length, 1)
  assert.match(incidentTotals([first, waiting])[0], /失败 0 项/)
  assert.equal(notices.length, 0)
  const fresh = new autoExchange()
  fresh.e = owner()
  const query = await fresh.showFailedList()
  assert.match(query, /等待重试/); assert.match(query, /兑换提交 HTTP:429/)
  assert.ok(query.includes(first.id)); assert.match(query, /最早重试/)
  assert.ok(logs.some(s => s.includes(first.id) && s.includes('提交:1/3')))
  advance(30); await poll(1, 60); await poll(1, 0)
  const [row] = await app.getFailedRecords()
  assert.equal(row.incident.id, first.id); assert.equal(row.incident.count, 3)
  assert.deepEqual(row.incident.events.map(e => e.attempts), [1, 2, 3])
  assert.match(await fresh.showFailedList(), /失败 1 项/)
  assert.equal(notices.length, 1); assert.equal(requests.length, 3)
})

test('角色预检三次 429，提交一直为零；预检和提交的失败记录分别计数', async t => {
  const { add, poll, incidents, requests, logs } = fixture(t, [{ retcode: 0 }])
  globalThis.roleReply = () => limited
  await add(); await poll(3)
  const [row] = await incidents()
  assert.equal(requests.length, 0)
  assert.equal(row.state, 'stopped')
  assert.deepEqual(row.events.map(e => [e.phase, e.attempts, e.checks]), [['roles', 0, 1], ['roles', 0, 2], ['roles', 0, 3]])
  assert.match(logs.join('\n'), /角色预检 HTTP:429.*提交:0\/3.*预检失败:3\/3/)
})

test('角色预检一次、兑换提交两次均限流仍在等待，同一条记录成功后保留 30 天', async t => {
  const { add, poll, incidents, requests, advance } = fixture(t, [limited, limited, { retcode: 0 }])
  const success = roleReply
  globalThis.roleReply = () => limited
  await add(); await poll(); globalThis.roleReply = success; await poll(2, 60)
  const [open] = await incidents()
  assert.equal(open.state, 'retry'); assert.deepEqual(open.events.map(e => e.phase), ['roles', 'submit', 'submit'])
  await poll(1, 0)
  const [closed] = await incidents()
  assert.equal(closed.id, open.id); assert.equal(closed.state, 'recovered'); assert.equal(closed.finalAttempts, 3)
  assert.match(incidentTotals([closed])[0], /失败 0 项/)
  assert.equal(requests.length, 3)
  advance(30 * 1440 - 1); assert.equal((await incidents()).length, 1)
  advance(2); assert.equal((await incidents()).length, 0)
})

test('私聊明细关联全部 QQ，去重、排除非 QQ；群和默认日志不泄露明文，不额外提交', async t => {
  const { app, uid, add, poll, requests, incidents, logs, calls } = fixture(t, [limited], 1)
  app.config.autoExchangeLimitNotify = false
  app.config.autoExchangePushGroup = ['888888']
  await add(uid, 'PRIVATE_CODE')
  const original = dbUsers
  globalThis.dbUsers = () => [...original(), ...['123456789', '123456789', '987654321'].map(id => ({ id, type: 'qq', ltuids: uid })),
    { id: '222222222', type: 'other', ltuids: uid }, { id: '333333333', type: 'qq', ltuids: '900' }]
  await poll()
  globalThis.dbUsers = original
  const [row] = await incidents()
  assert.deepEqual(row.qqs, ['123456789', '987654321'])
  assert.equal(requests.length, 1); assert.equal(calls.length, 2)
  assert.equal(notices.length, 2)
  assert.doesNotMatch(notices[0][0], /QQ|UID|429|限流|PRIVATE_CODE/)
  const output = logs.join('\n')
  assert.match(output, /12\*\*\*\*89、98\*\*\*\*21/)
  assert.match(output, /本轮汇总.*失败 1 项.*关联 2 个 QQ/)
  assert.doesNotMatch(JSON.stringify([logs, notices]), /PRIVATE_CODE|123456789|987654321|100000001|fake_first/)
  app.e = owner()
  const detail = await app.showFailedList()
  assert.match(detail, /123456789、987654321/); assert.match(detail, /PRIVATE_CODE/); assert.ok(detail.includes(row.id))
  assert.doesNotMatch(detail, /222222222|333333333|fake_first/)
})

test('同 QQ 跨游戏、同角色多个码：分游戏、按角色和 QQ 分别去重', async t => {
  const { uid, add, poll, incidents } = fixture(t, [failure], 1)
  const original = dbUsers
  globalThis.dbUsers = () => [...original(), { id: '123456789', ltuids: uid }]
  await add(uid, 'ONE'); await add(uid, 'TWO'); await add(uid, 'THREE', 'gs')
  await poll(2)
  const rows = await incidents()
  const report = privateText(reportPages(rows)[0])
  assert.match(report, /失败 3 项 · 涉及 2 个角色 · 关联 1 个 QQ/)
  assert.match(report, /星穹铁道 2 项：服务繁忙 × 2/)
  assert.match(report, /原神 1 项：服务繁忙 × 1/)
  assert.equal(new Set(rows.map(r => r.id)).size, 3)
})

test('终止后失败列表写入异常：任务仍可查，补写不发请求，错误文本也脱敏', async t => {
  const { app, add, poll, incidents, logs, requests } = fixture(t, [limited], 1)
  app.config.autoExchangeLimitNotify = false
  const save = redis.set
  redis.set = (k, v, opts) => {
    if (k.endsWith(':failedList')) throw new Error('redis-error:PRIVATE_CODE:123456789')
    return save(k, v, opts)
  }
  await add(); await poll()
  app.e = owner()
  assert.match(await app.showFailedList(), /记录待补写/)
  assert.match(logs.join('\n'), /保存失败记录失败/)
  assert.doesNotMatch(logs.join('\n'), /PRIVATE_CODE|123456789/)
  redis.set = save; await poll(3)
  const rows = await incidents()
  assert.equal(rows.length, 1); assert.equal(rows[0].pendingWrite, undefined)
  assert.equal(requests.length, 1); assert.equal(notices.length, 1)
})

test('归档中断只补写，重复归档只有一条，手动重开保留原失败记录', async t => {
  const { app, add, poll, incidents, requests, archive } = fixture(t, [failure, { retcode: 0 }], 1)
  await add(); await poll(); const [first] = await incidents()
  app.e = owner(); await app.retryFailed()
  assert.equal((await incidents())[0].state, 'retry')
  const original = redis.multi
  redis.multi = () => ({ ...original(), zRemRangeByScore () { throw Error('redacted') } })
  await poll(); const [pending] = await incidents()
  assert.equal(pending.state, 'recovered'); assert.equal(pending.pendingWrite, true)
  redis.multi = original
  const failed = t.mock.method(app, 'markDone', () => false)
  await poll(); failed.mock.restore(); await poll(2)
  const [row] = await incidents()
  assert.equal(row.id, first.id); assert.equal(row.count, 1)
  assert.equal(requests.length, 2); assert.equal(archive.size, 1)
})

test('维护主人授权仅限首个配置 ID，禁止群和次主人；拒绝时不读存储', async t => {
  const { app } = fixture(t, [])
  const target = maintenanceTarget({ masterQQ: [12345, 67890], master: { bot1: [67890], bot2: [12345, 67890] } })
  assert.deepEqual(target, { masterQQ: [12345], master: { bot2: [12345] } })
  assert.equal(maintenanceTarget({}), null)
  const access = t.mock.method(redis, 'zRangeByScore')
  for (const event of [{ ...owner(), isMaster: false }, { ...owner(), group_id: '9' }, owner('67890'), { ...owner(), user_id: null }]) {
    app.e = event
    assert.match(await app.showFailedList(), /主人/)
  }
  assert.equal(access.mock.callCount(), 0)
})

test('旧版记录可读，未解决不按 30 天过期，重置后保留 ID，业务冷却不是 HTTP 429', async t => {
  const { app, data, add, poll, incidents, advance, logs } = fixture(t, [{ retcode: '-2016', message: '冷却中' }], 1)
  data.set('genshin:autoExchange:failedList', JSON.stringify([{ game: 'gs', uid: '100000002', qq: '123456789', code: 'LEGACY', status: 'busy', message: 'raw-private' }]))
  await add(); await poll(); advance(35 * 1440)
  const rows = await incidents(); assert.equal(rows.length, 2)
  const text = privateText(reportPages(rows)[0]); assert.match(text, /旧版记录/); assert.match(text, /123456789/)
  assert.match(text, /HTTP:200 retcode:-2016 兑换业务冷却/); assert.doesNotMatch(text, /raw-private/)
  assert.doesNotMatch(logs.join('\n'), /429|raw-private/)
  app.e = owner(); await app.resetRetry()
  assert.equal((await incidents()).find(r => r.game === 'sr').id, rows.find(r => r.game === 'sr').id)
})

test('异常报告长列表正常分页，旧记录正文不作为 HTML 执行', async t => {
  const { add, poll, incidents } = fixture(t, [new Error('private-marker')])
  await add(); await poll()
  const [row] = await incidents()
  const pages = reportPages(Array.from({ length: 9 }, (_, i) => ({ ...row, code: `<script>${i}</script>` })))
  assert.deepEqual(pages.map(p => p.blocks.length), [4, 4, 1])
  assert.doesNotMatch(reportHtml(pages[0]), /<script>|private-marker/)
  assert.match(privateText(pages[0]), /网络异常.*提交结果不明/)
})

test('另一进程同时写入失败列表时保留双方记录，不多提交一次', async t => {
  const { app, add, poll, requests, data } = fixture(t, [limited], 1)
  const run = redis.eval
  let raced = false
  redis.eval = (script, args) => {
    const key = args.keys[0]
    if (key.endsWith(':failedList') && !raced) {
      raced = true
      data.set(key, JSON.stringify([{ game: 'gs', code: 'OTHER', uid: '100000002', status: 'busy' }]))
    }
    return run(script, args)
  }
  await add(); await poll(3)
  assert.deepEqual((await app.getFailedRecords()).map(row => row.game), ['gs', 'sr'])
  assert.equal(requests.length, 1)
})

test('多 QQ 返回顺序变化不阻止原账号；换绑不能改写首次异常快照或自动提交', async t => {
  const { app, uid, add, poll, incidents, requests } = fixture(t, [limited])
  await add()
  const task = await app.getTask('sr', uid, 'TEST')
  task.qq = '123456789'; await app.saveTask(task)
  globalThis.dbUsers = () => ['987654321', '123456789'].map(id => ({ id, ltuids: uid }))
  await poll()
  const [before] = await incidents()
  assert.equal(before.state, 'retry'); assert.equal(requests.length, 1)
  globalThis.dbUsers = () => [{ id: '222222222', ltuids: uid }]
  await poll(3)
  const [after] = await incidents()
  assert.equal(requests.length, 1); assert.deepEqual(after.qqs, before.qqs)
  assert.equal(after.events.at(-1).status, 'account_mismatch')
  assert.equal(after.state, 'stopped')
})

test('游戏冷却保存失败仍保留原始 429，提交占位阻止其他任务，不打印原始错误', async t => {
  const { add, poll, incidents, logs, requests } = fixture(t, [limited])
  const put = redis.set
  redis.set = (key, val, opts) => {
    if (key.endsWith(':service:sr') && JSON.parse(val).history.length) throw Error('cookie-private')
    return put(key, val, opts)
  }
  await add(); await poll(1, 0)
  const [row] = await incidents()
  assert.equal(row.events[0].http, 429); assert.equal(row.nextAt, Date.now() + 1800000)
  await add('100000002'); await poll(2, 90); assert.equal(requests.length, 1)
  assert.match(logs.join('\n'), /限流状态写入失败/)
  assert.doesNotMatch(logs.join('\n'), /cookie-private/)
})

test('解绑取消在途任务后仍能查到历史；无效码归跳过，不算账号故障', async t => {
  const { add, poll, uid, incidents, requests } = fixture(t, [limited, { retcode: -2002 }])
  await add(); await poll()
  delete accounts.sr[uid]
  await add('100000002', 'INVALID'); await poll(3)
  const rows = await incidents()
  assert.deepEqual(rows.map(r => r.state).sort(), ['cancelled', 'skipped'])
  assert.match(incidentTotals(rows)[0], /失败 0 项/)
  assert.equal(requests.length, 2)
})

async function command (app, msg, event = owner()) {
  app.e = { ...event, msg }
  const rule = app.rule.find(rule => rule.reg.test(msg))
  assert.ok(rule, msg)
  return app[rule.fnc]()
}

test('五个码按原一小时时间线回放：仅两次提交，切码和重启不重置，第三次熔断', async t => {
  const { app, uid, requests, add, advance, queue, calls, logs } = fixture(t, [{ httpStatus: 429 }])
  for (let i = 0; i < 5; i++) await add(uid, `DEMO_${i}`)
  let last = 0
  for (const minute of [0, 6, 12, 17, 22, 27, 33, 39, 44, 49, 54, 60]) {
    advance(minute - last)
    last = minute
    await new autoExchange().runWorkflow([], {})
  }
  assert.equal(requests.length, 2)
  assert.equal(queue.size, 5)
  assert.equal(calls.length, 4)
  assert.match(await command(app, '#崩铁自动兑换状态'), /连续限流 2 次.*冷却至/)
  // 让不同账号的码先到期，验证共享计数不依赖先前任务。
  advance(33)
  await add('100000002', 'OTHER')
  const tasks = await app.getDueTasks()
  for (const task of tasks.filter(task => task.uid === uid)) {
    task.nextAt = Date.now() + 60000
    await app.saveTask(task, task.nextAt)
  }
  await new autoExchange().runWorkflow([], {})
  assert.equal(requests[2].searchParams.get('uid'), '100000002')
  advance(24 * 60)
  await new autoExchange().runWorkflow([], {})
  assert.equal(requests.length, 3)
  assert.equal([...queue.values()].reduce((n, entry) => n + JSON.parse(entry.raw).attempts, 0), 3)
  assert.match(await command(app, '#星铁自动兑换状态'), /连续限流 3 次.*熔断/)
  assert.equal(notices.length, 3)
  assert.match(notices.at(-1)[0], /已熔断.*#恢复崩铁自动兑换[\s\S]*DEMO_0/)
  assert.doesNotMatch(logs.join('\n'), /DEMO_|OTHER|100000002|fake_first/)
})

test('多账号同时到期只发一次；同一账号的其他游戏不受星铁 HTTP 429 影响', async t => {
  const { app, uid, requests, calls, add, poll, incidents } = fixture(t, [limited, { retcode: 0 }])
  await add(); await add(uid, 'GS', 'gs')
  for (let i = 2; i <= 8; i++) await add(`10000000${i}`)
  app.config.autoExchangeConcurrency = 8
  await poll(2, 5)
  assert.deepEqual(requests.map(url => url.searchParams.get('game_biz')), ['hkrpg_cn', 'hk4e_cn'])
  assert.equal(requests[1].searchParams.has('t'), false)
  assert.equal(calls.length, 4)
  assert.equal((await incidents()).filter(row => row.state === 'deferred').length, 7)
  assert.deepEqual(waits, [6000])
})

test('跨账号星铁串行、同角色复用预检，冷却后仅确认成功才放行后续任务', async t => {
  const { app, add, uid, calls, requests, advance, poll } = fixture(t, [limited, new Error('lost'), { retcode: 0 }])
  await add(); await add('100000002'); await add('100000002', 'B'); await add('100000002', 'C')
  await poll(1, 30)
  await new autoExchange().runWorkflow([], {})
  assert.equal(requests.length, 2)
  await poll(1, 0)
  assert.equal(requests.length, 2)
  advance(30)
  await poll(1, 0)
  assert.equal(requests.length, 5)
  assert.equal(calls.length, 8)
  assert.deepEqual(waits, [15000, 15000])
  assert.doesNotMatch(await command(app, '#崩铁自动兑换状态'), /限流|熔断/)
  assert.equal((await app.getFailedRecords())[0].uid, uid)
})

test('四个账号串行且遵守更长的原间隔；换轮和换实例也生效', async t => {
  const { app, add, calls, poll } = fixture(t, [{ retcode: 0 }])
  app.config.autoExchangeInterval = 24000
  app.config.autoExchangeSrInterval = 12000
  for (let i = 1; i <= 3; i++) await add(`10000000${i}`)
  await poll(1, 0); await add('100000004')
  await new autoExchange().runWorkflow([], {})
  assert.deepEqual(waits, [24000, 24000, 24000])
  const writes = calls.filter(c => c.url.pathname.includes('webExchange'))
  assert.deepEqual(writes.map(c => c.at - writes[0].at), [0, 24000, 48000, 72000])
})

test('Retry-After HTTP 日期更长时优先；关闭试兑、恢复、重置、切换共享都不能提前提交', async t => {
  const response = { httpStatus: 429, mime: 'text/html; private-marker', message: 'private-marker' }
  const { app, add, advance, requests, poll, logs } = fixture(t, [response, { retcode: 0 }])
  response.retryAfter = new Date(Date.now() + 7200000).toUTCString()
  app.config.autoExchangeProbe = false
  await add(); await poll(1, 0)
  const history = await command(app, '#自动兑换限流记录')
  assert.match(history, /响应 HTML · Retry-After：7200 秒 · 实际退避 7200 秒/)
  assert.doesNotMatch(history + logs.join(' '), /private-marker|100000001|fake_first/)
  app.config.autoExchangeServiceCooldown = false
  await add('100000002')
  await command(app, '#重置兑换重试')
  assert.match(await command(app, '#恢复星铁自动兑换'), /不提前结束冷却.*\n.*冷却至/)
  advance(119); await poll(1, 1)
  assert.equal(requests.length, 1)
  await poll(1, 0); assert.equal(requests.length, 3)
})

test('自定义 1,2 分钟、阈值 2，熔断后新码仍入队，仅首位主人收到待兑码及到期提示', async t => {
  const { app, add, uid, requests, poll, advance, logs } = fixture(t, [{ httpStatus: 429 }, { httpStatus: 429 }, { retcode: 0 }])
  Object.assign(app.config, { autoExchangeBackoffMinutes: '1，2', autoExchangeBreakerThreshold: 2, autoExchangePushGroup: ['99999'] })
  await add(); await add(uid, 'NEXT'); await poll(2, 1)
  assert.equal(requests.length, 2)
  advance(10)
  await app.saveBaseline('sr', [])
  const expiresAt = Date.now() + 3600000
  globalThis.source = game => game === 'sr' ? { codes: ['NEW_CODE'], deadlines: { new_code: expiresAt } } : { codes: [] }
  await app.runWorkflow([], await app.detectNewCodes())
  await poll(1, 0)
  assert.equal(requests.length, 2)
  assert.equal((await app.getTask('sr', uid, 'NEW_CODE')).attempts, 0)
  assert.equal(notices.length, 3)
  assert.match(notices[2][0], /NEW_CODE · 有效期：\d{4}-/)
  for (const [, options] of notices) {
    assert.deepEqual(options.groups, [])
    assert.deepEqual(options.masterQQ, [12345])
  }
  assert.doesNotMatch(logs.join(' '), /NEW_CODE|100000001|fake_first/)
  await command(app, '#恢复崩铁自动兑换'); await poll()
  assert.equal(requests.length, 5)
  assert.match(await command(app, '#自动兑换状态'), /星穹铁道：正常 · 队列 0 项/)
})

test('星铁独立开关、主人暂停与命令别名；暂停期间不预检，恢复不改变面板', async t => {
  const { app, add, calls, poll } = fixture(t, [{ retcode: 0 }])
  for (const game of ['崩铁', '星铁', '原神', '绝区零', '星布谷地', '星布']) {
    await command(app, `#暂停${game}自动兑换`)
    assert.match(await command(app, `#${game}自动兑换状态`), /主人暂停/)
    await command(app, `#恢复${game}自动兑换`)
  }
  await add(); await command(app, '#暂停崩铁自动兑换')
  await new autoExchange().runWorkflow([], {})
  app.config.autoExchangeSrEnable = false
  assert.match(await command(app, '#恢复崩铁自动兑换'), /锅巴已关闭/)
  await poll(); assert.equal(calls.length, 0)
  app.config.autoExchangeSrEnable = true
  await poll(); assert.equal(calls.length, 2)
})

test('预检途中暂停会回滚提交占位，恢复后重新核验角色和绑定', async t => {
  const { app, add, uid, requests, poll } = fixture(t, [{ retcode: 0 }])
  await add()
  const ok = roleReply
  globalThis.roleReply = async url => { await command(app, '#暂停崩铁自动兑换'); return ok(url) }
  await poll()
  assert.equal(requests.length, 0)
  assert.equal((await app.getTask('sr', uid, 'TEST')).attempts, 0)
  await command(app, '#恢复崩铁自动兑换')
  globalThis.roleReply = () => ({ retcode: 0, data: { list: [] } })
  await poll()
  assert.equal(requests.length, 0)
  assert.equal((await app.getFailedRecords())[0].status, 'role_mismatch')
})

test('关闭共享后只暂停该游戏对应账号；安全验证与 HTTP 429 同时出现仍保留验证分类', async t => {
  const { app, add, poll, requests, logs } = fixture(t, [{ httpStatus: 429, challenge: 'private-marker' }, { retcode: 0 }])
  app.config.autoExchangeServiceCooldown = false
  await add(); await add('100000002'); await poll()
  assert.equal(requests.length, 2)
  assert.equal((await app.getFailedRecords())[0].status, 'verification')
  assert.match(await command(app, '#自动兑换限流记录'), /需要安全验证.*\n账号连续限流 1 次/)
  assert.doesNotMatch(logs.join(' '), /private-marker/)
})

test('限流记录权限、关闭诊断与提醒；不保存响应头原文，拒绝访问前不读 Redis', async t => {
  const { app, add, data, poll, logs } = fixture(t, [{ httpStatus: 429, retryAfter: 'private-marker', mime: 'private-marker' }])
  app.config.autoExchangeDiagnostics = app.config.autoExchangeLimitNotify = false
  await add(); await poll()
  const read = t.mock.method(redis, 'get')
  for (const e of [{ ...owner(), guild_id: '9' }, { ...owner(), isGroup: true }, owner(23456), { ...owner(), originalUserId: 23456 }, { ...owner(), message_type: 'group' }]) {
    assert.match(await command(app, '#自动兑换限流记录', e), /首位维护主人私聊/)
  }
  for (const msg of ['#暂停崩铁自动兑换', '#恢复原神自动兑换', '#自动兑换状态']) {
    assert.match(await command(app, msg, { ...owner(), isMaster: false }), /仅主人/)
  }
  assert.equal(read.mock.callCount(), 0)
  assert.equal(notices.length, 0)
  const history = await command(app, '#自动兑换限流记录')
  assert.match(history, /HTTP 429/)
  assert.doesNotMatch(history + logs.join(' ') + data.get('genshin:autoExchange:service:sr'), /Retry-After|responseKind|private-marker|fake_first/)
})

test('主快照写入异常，手动恢复仍遵守备用冷却截止时间', async t => {
  const { app, add, poll, requests, advance } = fixture(t, [{ httpStatus: 429, retryAfter: '7200' }, { retcode: 0 }])
  const run = redis.eval
  redis.eval = (script, opts) => {
    if (opts.arguments[2] === 'finish') throw Error('write failed')
    return run(script, opts)
  }
  await add(); await poll(1, 0)
  redis.eval = run
  await add('100000002')
  assert.match(await command(app, '#恢复崩铁自动兑换'), /冷却至/)
  advance(119); await poll(1, 1); assert.equal(requests.length, 1)
  await poll(1, 0); assert.equal(requests.length, 3)
})

test('角色预检期间真实设备绑定发生变化时不使用旧设备提交', async t => {
  const { uid, data, add, poll, requests, app } = fixture(t, [{ retcode: 0 }])
  await add()
  const ok = roleReply
  globalThis.roleReply = url => {
    data.set(`genshin:device_fp:${uid}:id`, 'changed')
    return ok(url)
  }
  await poll()
  assert.equal(requests.length, 0)
  assert.equal((await app.getFailedRecords())[0].status, 'device_unavailable')
})
