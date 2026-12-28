import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildMenu, compileMenu, textMenu } from '../model/menu/menu.js'
import { access, builtins, editMenu, menuDiff, restoreMenu } from '../model/menu/settings.js'
import { menuSchemas } from '../model/menu/guoba.js'

const roles = [{}, { isGroup: true, member: { is_admin: true } }, { isMaster: true }]
const show = (msg, role = 0, cfg, flags = {}) => buildMenu({ msg, ...roles[role] }, flags, cfg && compileMenu(cfg))
const query = (arg, ...rest) => show('#genshin帮助 ' + arg, ...rest)

test('内置分类与全部条目的编号、开关和字段可回读', () => {
  const cfg = restoreMenu()
  assert.deepEqual(menuDiff(cfg), {})
  assert.deepEqual(editMenu(cfg, cfg), cfg)
  assert.equal(builtins.size, 18)
  const rows = [...builtins.keys()].flatMap(id => cfg['items' + id])
  assert.equal(rows.length, 152)
  assert.equal(new Set(rows.map(r => r.id)).size, 152)
  const fields = menuSchemas().filter(s => s.field?.startsWith('menu.'))
  assert.deepEqual(fields.map(x => x.field.slice(5)).sort(), [...Object.keys(cfg), 'revision', 'reset'].sort())
  assert.equal(menuSchemas().filter(s => s.component === 'Divider').length, 11)
  for (const field of fields.filter(s => s.component === 'GSubForm')) {
    const keys = field.componentProps.schemas.map(s => s.field)
    for (const r of cfg[field.field.slice(5)]) assert.deepEqual([...keys].sort(), Object.keys(r).sort())
  }
})

test('两套主题的帮助首页、详情、子页和翻页都请求无损 PNG', () => {
  for (const theme of ['希格雯', '可莉']) {
    for (const msg of [`#原神帮助${theme}`, `#原神菜单${theme}1`, `#原神菜单${theme}账号设备`, `#原神菜单${theme}1第2页`]) {
      const page = show(msg)
      assert.equal(page.imgType, 'png', msg)
      assert.ok(!page.multiPage, msg) // 云崽分片截图会强制改用 JPEG
    }
  }
})

test('入口、别名、主题和导航按钮保留原逻辑', () => {
  assert.equal(show('#帮助'), null)
  assert.equal(show('#原神插件帮助签到').id, '2')
  assert.equal(show('#GENSHIN菜单 006').id, '6')
  assert.equal(query('可莉 前缀').theme, 'klee')
  assert.equal(query('希格雯', 0, undefined, { menuTheme: 'klee' }).theme, 'sigewinne')
  for (const [r, expected] of [14, 15, 18].entries()) {
    let count = 0
    for (const id of ['0', ...builtins.keys()]) {
      const p = query('可莉 ' + id, r)
      if (p.error) continue
      if (id !== '0') count++
      assert.doesNotMatch(textMenu(p), /genshin/i)
      for (const b of [...p.buttons, ...p.quick]) {
        assert.match(b.command, /^#原神菜单可莉\S*$/)
        const destination = show(b.command, r)
        assert.equal(destination.id, b.id)
        assert.equal(destination.theme, 'klee')
      }
    }
    assert.equal(count, expected)
  }
})

test('额外触发词只按字面量匹配且可彻底关闭', () => {
  const cfg = restoreMenu({ triggers: '#小助手，#Bot-1', takeHelp: true })
  assert.equal(show('#小助手 日常', 0, cfg).id, '2')
  assert.equal(show('#BOT-1', 0, cfg).id, '0')
  assert.equal(show('#帮助 5', 0, cfg).id, '5')
  for (const msg of ['#小助手重启', '#帮助菜单', '#扫码登录', '#小助手\n2']) assert.equal(show(msg, 0, cfg), null)
  cfg.enabled = false
  for (const msg of ['#帮助', '#小助手', '#genshin帮助', '#原神插件菜单']) assert.equal(show(msg, 0, cfg), null)
  assert.throws(() => restoreMenu({ triggers: '#.*' }), /触发词/)
})

test('排序与改名不改变编号，旧别名和新别名都生效，隐藏会拦截直接访问和跨页链接', () => {
  const cfg = restoreMenu({ categories: [
    { id: '2', title: '我的签到', order: 0, aliases: '上班 打卡' },
    { id: '1', hidden: true }, { id: '6', hidden: true }, { id: '5', scope: access[2] }
  ] })
  const home = query('首页', 0, cfg)
  assert.equal(home.links[0].id, '2')
  assert.equal(home.quick.length, 0)
  assert.equal(home.exampleTitle, '我的签到')
  assert.doesNotMatch(textMenu(home), /抽卡|兑换码|账号与绑定/)
  for (const key of ['上班', '打卡', '02', '我的签到', '签到与日常', '签到']) assert.equal(query(key, 0, cfg).id, '2')
  for (const key of ['12', '前缀', '设备', '登录', '自动兑换', '61']) assert.ok(query(key, 2, cfg).error)
  assert.ok(!query('8', 2, cfg).buttons.some(b => b.id === '61'))
  assert.ok(query('充值', 1, cfg).error)
  assert.equal(query('充值', 2, cfg).restricted, '主人专用')
  assert.throws(() => restoreMenu({ categories: [{ id: '61', scope: access[0] }] }), /权限/)
  assert.throws(() => restoreMenu({ categories: [{ id: '1', aliases: '签到' }] }), /重复/)
})

test('同一功能的组合开关、隐藏和仅主人条目在图片数据与文字中一致', () => {
  const cfg = restoreMenu({ offMode: 'hide', items2: [
    { id: '2-01', scope: access[2] }, { id: '2-02', hidden: true }, { id: '2-03', removed: true }
  ] })
  const text = (r, flags) => textMenu(query('2', r, cfg, flags))
  assert.doesNotMatch(text(0), /#签到|\*签到|#米游社签到|多体力|体力推送阈值/)
  assert.match(text(2), /#签到/)
  assert.match(text(0, { Note: true }), /多体力/)
  assert.doesNotMatch(text(0, { Note: true }), /体力推送阈值/)
  assert.match(text(0, { Note: true, NoteTask: true }), /体力推送阈值/)
  cfg.offMode = 'mark'
  assert.match(text(0), /〔未开启〕#体力/)
})

test('新增分类与分组、改名、删除、单页和整套恢复可往返保存', () => {
  const initial = restoreMenu()
  const changed = editMenu(initial, {
    categories: [...initial.categories, { title: '我的工具', order: 1 }],
    customItems: [{ page: '我的工具', cmd: '#别的插件', desc: '示例' }],
    items2: [{ cmd: '#测试', desc: '测试说明', group: '新分组' }], items3: []
  })
  assert.equal(query('100', 0, changed).groups[0].rows[0].description, '示例')
  assert.equal(query('2', 0, changed).groups[0].title, '新分组')
  assert.ok(query('3', 0, changed).empty)
  assert.deepEqual(restoreMenu(menuDiff(changed)), changed)
  const reset = editMenu(changed, { reset: '2' })
  assert.deepEqual(reset.items2, initial.items2)
  assert.deepEqual(reset.items3, [])
  reset.categories[0].title = '新标题'
  assert.match(textMenu(query('新标题', 0, restoreMenu(menuDiff(reset)))), /#别的插件/)
  const removed = editMenu(reset, { categories: reset.categories.slice(1) })
  assert.deepEqual(removed.customItems, [])
  // 整套恢复显式覆盖旧版可莉背景，而首次读取沿用旧配置。
  const clean = editMenu(removed, { reset: 'all' })
  assert.deepEqual(clean, { ...initial, theme: 'sigewinne' })
  assert.equal(query('', 0, clean, { menuTheme: 'klee' }).theme, 'sigewinne')
})

test('只记录实际改动，默认说明、不同条目和校验失败的输入不被覆盖', () => {
  const patch = { items2: [{ id: '2-01', desc: '新的说明' }] }
  const cfg = restoreMenu(patch)
  assert.deepEqual(menuDiff(cfg), patch)
  assert.equal(cfg.items2[0].cmd, '#签到')
  assert.throws(() => editMenu(cfg, { items2: [{ cmd: '', desc: '空指令' }] }), /指令示例/)
  assert.throws(() => editMenu(cfg, { items2: [{ cmd: '#1', desc: '[CQ:at,qq=all]' }] }), /消息码/)
  assert.throws(() => editMenu(cfg, { categories: [] }), /至少.*一个.*首页分类/)
  assert.throws(() => editMenu(cfg, { customItems: [{ page: '不存在', cmd: '#1', desc: '说明' }] }), /找不到/)
  assert.deepEqual(menuDiff(cfg), patch)
})
