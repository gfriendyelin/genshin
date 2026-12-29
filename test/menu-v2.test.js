import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildMenu, compileMenu, groupFlags, textMenu } from '../model/menu/menu.js'
import { access, builtins, editMenu, menuDiff, restoreMenu } from '../model/menu/settings.js'
import { createMenuStore } from '../model/menu/store.js'

const master = { isMaster: true }
const admin = { isGroup: true, member: { is_admin: true } }
const render = cfg => {
  const menu = compileMenu(cfg)
  return (msg, event = {}, flags = {}) => buildMenu({ msg, ...event }, flags, menu)
}
const base = restoreMenu()
function temporary (t) {
  const dir = mkdtempSync(join(tmpdir(), 'help-menu-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'helpMenu.yaml')
  return { file, store: createMenuStore(file) }
}

test('中文主入口和额外入口连写，关闭旧入口后不拦截其他插件', () => {
  const cfg = editMenu(base, { primary: '#旅行手册', help: '#旅行帮助', triggers: '#指南', takeHelp: true, legacy: false })
  const show = render(cfg)
  for (const entry of ['#旅行手册', '#旅行帮助', '#指南', '#帮助']) {
    assert.equal(show(entry + '可莉签到第2页').command, '#旅行手册可莉2第2页')
    assert.equal(show(entry + ' 账号 设备').id, '11')
  }
  assert.equal(show('#指南统计').id, '21')
  for (const msg of ['#帮助菜单', '#帮助重启', '#原神菜单', '#原神插件帮助', '#genshin菜单', '#指南重启', '#指南\n2']) {
    assert.equal(show(msg), null)
    assert(!compileMenu(cfg).reg.test(msg))
  }
  assert.throws(() => compileMenu(editMenu(base, { primary: '#原神菜单2' })), /冲突/)
  assert.throws(() => editMenu(base, { primary: '#帮助' }))
  assert.match(textMenu(show('#指南')), /在「#旅行手册」/)
})

test('三层目录与单独别名等价，改名、排序、换上级仍能用固定编号', () => {
  const cfg = editMenu(base, {
    categories: [...base.categories, { title: '验证说明', aliases: '验证', parent: '设备' }, { title: '问题集', parent: '验证' }],
    customItems: [{ page: '问题集', kind: 'text', desc: '仅在私聊中操作' }],
    related: [{ source: '问题集', target: '角色', label: '去看角色' }], quick: [{ target: '问题集', label: '常见问题' }]
  })
  const show = render(restoreMenu(menuDiff(cfg)))
  assert.equal(show('#原神菜单账号登录验证问题集').id, '101')
  assert.equal(show('#原神菜单101').parent.command, '#原神菜单100')
  assert.equal(show('#原神菜单').quick[0].title, '常见问题')
  assert.equal(show('#原神菜单问题集').related[0].command, '#原神菜单3')
  const move = cfg.categories.map(p => p.id === '100' ? { ...p, parent: '2', title: '已改名', order: 2 } : p)
  assert.equal(render(editMenu(cfg, { categories: move }))('#原神菜单签到验证问题集').id, '101')
  assert.throws(() => editMenu(cfg, { categories: move.map(p => p.id === '100' ? { ...p, parent: '101' } : p) }), /循环/)
  assert.throws(() => editMenu(cfg, { categories: move.filter(p => p.id !== '100') }), /找不到/)
})

test('权限链同时约束编号、别名、跨页、快捷、示例、移动后的管理指令', () => {
  const cfg = restoreMenu({ paginate: false, example: '61', categories: [{ id: '1', scope: access[1] }, { id: '61', parent: '11' }],
    quick: [{ target: '61' }], related: [{ source: '2', target: '61' }],
    items61: ['61-01', '61-07', '61-10'].map(id => ({ id, page: '2' })) })
  const show = render(cfg)
  for (const role of [{}, admin]) {
    for (const key of ['61', '自动兑换', '账号设备自动兑换']) assert(show('#原神菜单' + key, role).error)
    assert.doesNotMatch(JSON.stringify(show('#原神菜单2', role)), /自动兑换/)
    assert.doesNotMatch(JSON.stringify(show('#原神菜单', role)), /自动兑换管理/)
  }
  const moved = textMenu(show('#原神菜单2', master))
  for (const cmd of ['#开启自动兑换', '#崩铁自动兑换状态', '#自动兑换限流记录']) assert.ok(moved.includes(cmd), cmd)
  assert.equal(show('#原神菜单11', admin).restricted, '群管理')
  assert.equal(render(editMenu(cfg, { scope: access[2] }))('#原神菜单2', admin), null)
  for (const id of ['61', '71', '8', '81']) assert.throws(() => restoreMenu({ categories: [{ id, scope: access[0] }] }), /权限/)
})

test('两级翻页返回保留来源页码与主题，不依赖共享聊天历史', () => {
  const show = render(editMenu(base, { homeSize: 4, pageSize: 4, primary: '#导航' }))
  const home = show('#导航可莉第2页')
  assert.equal(show(home.links[0].command).parent.command, home.command)
  const page = show('#导航可莉2第2页')
  const first = show(page.links[0].command)
  assert.equal(first.parent.command, page.command)
  assert.equal(show(first.next).parent.command, page.command)
  assert.equal(show('#导航21').parent.command, '#导航2')
  assert.equal(show('#导航可莉2第2页/61', master), null)
  assert.match(show('#导航可莉2第99页').error, /#导航可莉/)
})

test('各页每条说明恰好一次，分组不空且按钮往返有效', () => {
  for (const size of [4, 8, 12]) {
    const show = render(editMenu(base, { pageSize: size }))
    for (const id of builtins.keys()) {
      const found = []
      let msg = '#原神菜单' + id
      do {
        const p = show(msg, master)
        assert(p.groups.every(g => g.rows.length))
        const rows = p.groups.flatMap(g => g.rows)
        assert(rows.length <= size)
        found.push(...rows.map(r => r.cmd))
        assert(found.length <= 40)
        for (const b of p.buttons) assert.equal(show(b.command, master).id, b.id)
        msg = p.next
      } while (msg)
      assert.deepEqual(found, base['items' + id].map(r => r.cmd))
    }
  }
})

test('背景、页眉、前缀与展示开关；纯文字不泄露隐藏的示例', () => {
  const show = render(editMenu(base, { showExample: false, showQuick: false, showHome: false, showParent: false,
    showRelated: false, showButtons: false, showStatus: false, showNumber: false, theme: 'klee', prefix_gs: '提瓦特',
    brand: '协会', items11: [{ kind: 'text', cmd: '#旧示例', desc: '一行提示' }] }))
  const p = show('#原神菜单')
  assert.equal(p.theme, 'klee')
  assert.equal(p.example, '')
  assert.deepEqual(p.quick, [])
  assert.match(textMenu(p), /协会.*\n.*\n# 提瓦特/)
  assert.doesNotMatch(textMenu(show('#原神菜单11')), /旧示例|返回首页|上一级/)
  assert.equal(show('#原神菜单2').pageLabel, '')
  const m = show('#原神菜单8', master)
  for (const k of ['status', 'related', 'buttons']) assert.deepEqual(m[k], [])
})

test('只认白名单功能；私聊不判断群推送，群内区分机器人和群', () => {
  const flags = groupFlags({ ...admin, group_id: 15, self_id: 7 }, { gsinfoGroup: { 7: ['15'] }, srannounceGroup: { 8: [15] }, gsActivityPush: { 7: [16] } })
  assert.deepEqual(flags, { news: true, announce: false, activity: false })
  assert.deepEqual(groupFlags({}, {}), {})
  const data = editMenu(base, { items2: [{ kind: 'text', desc: '群公告', feature: 'announce' }, { cmd: '#示例', desc: '游戏自动', feature: 'AutoSign' }] })
  assert.match(textMenu(render(data)('#原神帮助2', admin, flags)), /未开启〕群公告/)
  assert.doesNotMatch(textMenu(render(data)('#原神帮助2', {}, { AutoSign: true })), /未开启/)
  assert(render(editMenu(data, { offMode: 'hide' }))('#原神菜单2', admin, flags).groups.length === 0)
  assert.doesNotMatch(textMenu(render(editMenu(data, { offMode: 'show' }))('#原神菜单2', admin, flags)), /未开启/)
  assert.throws(() => editMenu(base, { items2: [{ feature: 'other', cmd: '#示例', desc: '测试' }] }), /关联功能/)
})

test('恢复单条、单页和整棵目录的范围不同；不夹带其他编辑', () => {
  const cfg = restoreMenu({ title: '旅行手册', categories: [{ id: '100', title: '自建', parent: '21' }],
    items2: [{ id: '2-01', removed: true }, { id: '2-02', desc: '内容二' }], items21: [{ id: '21-01', desc: '保留' }],
    customItems: [{ id: 'u1', page: '100', kind: 'text', desc: '文本' }], quick: [{ target: '100' }] })
  const single = editMenu(cfg, { reset: 'item:2-01', title: '不应写入' })
  assert.equal(single.title, cfg.title)
  assert.deepEqual(single.items2[0], base.items2[0])
  assert.equal(single.items2[1].desc, '内容二')
  assert.equal(editMenu(single, { reset: '2' }).items21[0].desc, '保留')
  const tree = editMenu(single, { reset: 'tree:2' })
  assert.deepEqual(tree.items21, base.items21)
  assert.equal(tree.categories.length, 18)
  assert.deepEqual(tree.quick, [])
  assert.deepEqual(tree.customItems, [])
  assert.deepEqual(editMenu(cfg, { reset: 'home' }).items21, cfg.items21)
})

test('旧版 YAML 先只读迁移，回写仍保留自定义页、开关、排序和权限', t => {
  const { file, store } = temporary(t)
  const old = 'version: 1\nrevision: 8\nchanges:\n  footer: GENSHIN\n  categories:\n    - {id: "100", title: 自建, order: 1, scope: 仅主人}\n  items2:\n    - {id: 2-01, hidden: true}\n  customItems:\n    - {id: u1, page: "100", cmd: "#测试", desc: 旧版说明}\n'
  writeFileSync(file, old)
  const view = store.form()
  assert.equal(readFileSync(file, 'utf8'), old)
  assert.equal(view.footer, '原神')
  assert.equal(view.items2[0].hidden, true)
  assert.equal(view.categories[0].title, '自建')
  store.save({ ...view, title: '新版' })
  const second = createMenuStore(file).form()
  assert.equal(second.revision, '9')
  assert.equal(second.customItems[0].desc, '旧版说明')
  assert.equal(second.categories[0].scope, access[2])
  assert.throws(() => store.save({ ...view, reset: 'all' }), /刷新/)
})

test('恢复前轮换三份备份；防重复、防损坏和旧窗口覆盖', t => {
  const { file, store } = temporary(t)
  for (const title of ['甲', '乙', '丙', '丁']) {
    store.save({ title, theme: 'klee' })
    store.save({ reset: 'home' })
    store.save({ reset: 'home' })
  }
  for (const [i, title] of ['丁', '丙', '乙'].entries()) assert.match(readFileSync(file + '.backup-' + (i + 1), 'utf8'), new RegExp(title))
  store.save({ reset: 'backup:2' })
  assert.equal(store.form().title, '丙')
  assert.equal(store.form().theme, 'klee')
  writeFileSync(file, 'version: 10')
  assert.throws(() => store.save({ reset: 'all' }), /损坏/)
  assert.equal(store.active().cfg.title, '丙')
  assert.equal(createMenuStore(file).active().cfg.enabled, false)
  assert.equal(readFileSync(file, 'utf8'), 'version: 10')
})
