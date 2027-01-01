import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import yaml from 'yaml'
import { buildMenu, compileMenu, textMenu } from '../model/menu/menu.js'
import { restoreMenu } from '../model/menu/settings.js'

const show = arg => buildMenu({ msg: '#原神菜单' + arg })
const stubs = {
  '../../../lib/plugins/plugin.js': 'export default class { constructor(opts) { Object.assign(this, opts) } }',
  '../../../lib/plugins/loader.js': 'export default {}',
  '../../../lib/common/common.js': 'export default {}',
  '../model/exportLog.js': 'export default {}',
  '../model/gachaFile.js': 'export const getAttachment = () => null',
  './base.js': 'export default class {constructor(e) {this.e=e;this.userId=e.user_id}}',
  './gsCfg.js': 'export default { getdefSet:(...args) => globalThis.lookup(...args) }',
  '#miao.models': 'export const Character={},Weapon={}',
  'node-fetch': 'export default () => {throw Error("unexpected request")}'
}
const hooks = registerHooks({
  resolve (specifier, context, next) {
    if (!stubs[specifier]) return next(specifier, context)
    return { url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]), shortCircuit: true }
  }
})
const { dealReg: Prefix } = await import('../apps/dealReg.js')
const { gcLog: Records } = await import('../apps/gcLog.js')
const { default: LogCount } = await import('../model/logCount.js')
const { default: GachaLog } = await import('../model/gachaLog.js')
hooks.deregister()
globalThis.segment = { button: (...rows) => rows.flat() }
globalThis.lookup = (dir, id) => dir === 'pool'
  ? yaml.parse(readFileSync(new URL(`../defSet/pool/${id}.yaml`, import.meta.url), 'utf8'))
  : { sortName: {} }

test('记录直达、翻页、子页、搜索和旧版菜单编辑可共存', () => {
  const page = show('记录')
  for (const arg of ['5', '抽卡', '祈愿记录', '跃迁记录', '抽卡记录']) assert.deepEqual(show(arg), page)
  assert.equal(page.next, '#原神菜单5-2')
  assert.deepEqual(page.links.map(p => p.id), ['51', '52', '53'])
  assert.match(textMenu(show('记录-2')), /光锥联动统计/)
  assert.match(textMenu(show('记录导入导出-2')), /获取抽卡链接.*仅私聊/)
  assert.match(textMenu(show('记录充值')), /%更新充值记录/)
  assert.match(textMenu(show('搜索 角色统计')), /#原神菜单5-2/)
  const menu = compileMenu(restoreMenu({ categories: [{ id: '100', title: '记录' }], items5: [{ id: '5-05', hidden: true }] }))
  assert.equal(buildMenu({ msg: '#原神菜单记录' }, {}, menu).id, '100')
  const edited = textMenu(buildMenu({ msg: '#原神菜单5' }, {}, menu))
  assert.doesNotMatch(edited, /武器记录/)
  assert.match(edited, /常驻记录/)
})

test('所有分池按钮都能经前缀转换到真实的记录、统计规则及同一池号', () => {
  const app = new Records()
  const prefix = new Prefix()
  for (const [isSr, pools] of [[false, [301, 302, 500, 200, 100]], [true, [11, 12, 21, 22, 1, 2]]]) {
    app.e = { isSr }
    const buttons = app.button
    assert.equal(buttons.length, pools.length * 2)
    for (const [n, { callback }] of buttons.entries()) {
      const e = { msg: callback, isSr, game: isSr ? 'sr' : 'gs' }
      prefix.accept(e)
      const fnc = app.rule.find(r => new RegExp(r.reg).test(e.msg))?.fnc
      assert.equal(fnc, n % 2 ? 'logCount' : 'getLog', callback)
      const model = n % 2 ? new LogCount(e) : new GachaLog(e)
      model.getPool()
      assert.equal(model.type, pools[Math.floor(n / 2)], callback)
      assert.ok(textMenu(show(n % 2 ? '记录-2' : '记录')).includes(callback), callback)
    }
  }
  assert.equal(app.rule.find(r => new RegExp(r.reg).test('#设置全量更新抽卡记录 关'))?.fnc, 'setFetchFullLog')
})

test('联动池结束时间为空也可统计，过期卡池表不吞掉新记录或旧期数', t => {
  t.mock.method(GachaLog, 'getIcon', () => 'icon')
  const row = time => ({ time, rank_type: '4', name: '测试', item_type: '角色' })
  for (const type of [21, 22]) {
    const model = new LogCount({ isSr: true, game: 'sr' })
    model.type = type
    model.readJson = () => ({ list: [row('2026-01-02 13:30:00'), row('2025-07-11 12:00:00')] })
    const { pool } = model.analyseHistory()
    assert.equal(pool.length, 1)
    assert.equal(pool[0].count, 2)
    assert.equal(pool[0].end, '未定')
    assert.doesNotMatch(pool[0].five, /未收录/)
  }
  const model = new LogCount({ game: 'gs' })
  model.type = 301
  model.readJson = () => ({ list: [row('2025-04-01 08:00:00'), row('2026-02-01 08:00:00')] })
  const { pool } = model.analyseHistory()
  assert.equal(pool.length, 2)
  assert.match(pool[0].five, /2026-02.*未收录/)
  assert.doesNotMatch(pool[1].five, /未收录/)
})
