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
    assert.equal(show(entry + '可莉签到第2页').command, '#旅行手册可莉2-2')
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
  assert.equal(home.command, '#导航可莉0-2')
  assert.equal(show(home.links[0].command).parent.command, home.command)
  const page = show('#导航可莉2第2页')
  const first = show(page.links[0].command)
  assert.equal(first.command, '#导航可莉2-2/21')
  assert.deepEqual(show('#导航可莉2第2页/21第二页'), show('#导航可莉2-2/21-2'))
  assert.equal(first.parent.command, page.command)
  assert.equal(show(first.next).parent.command, page.command)
  assert.equal(show('#导航21').parent.command, '#导航2')
  assert.equal(show('#导航可莉2第2页/61', master), null)
  assert.match(show('#导航可莉2第99页').error, /#导航可莉/)
})

test('编号-页码与旧式页码结果一致，图片、文字和按钮统一使用短命令，不能绕开主人权限', () => {
  const show = render(base)
  const first = show('#原神菜单61', master)
  const second = show('#原神菜单61-2', master)
  assert.equal(first.next, '#原神菜单61-2')
  assert.equal(first.buttons.find(b => b.title === '下一页').command, first.next)
  assert.ok(textMenu(first).includes('下一页　#原神菜单61-2'))
  assert.equal(second.prev, '#原神菜单61')
  assert.match(textMenu(second), /#自动兑换限流记录/)
  for (const suffix of ['61第2页', '61第二页', '自动兑换-2', '061 － 2', '兑换自动兑换第 2 页']) {
    assert.deepEqual(show('#原神菜单' + suffix, master), second, suffix)
  }
  for (const role of [{}, admin]) assert.ok(show(first.next, role).error)
  for (const suffix of ['61-0', '61-3', '61--2', '61-999999999999999999', '2-2/61-2', '61第十十页']) {
    assert.ok(show('#原神菜单' + suffix, master).error, suffix)
  }
  const custom = render(restoreMenu({ categories: [{ id: '2', aliases: '小组-2' }] }))
  assert.equal(custom('#原神菜单小组-2').current, 1)
  assert.equal(custom('#原神菜单小组-2-2').current, 2)
})

test('搜索按指令、描述、分组、别名和游戏前缀查找；分类精确命中优先', () => {
  const show = render(base)
  assert.equal(show('#原神菜单体力').id, '2')
  assert.equal(show('#原神菜单体力推送').id, 'search')
  assert.deepEqual(show('#原神菜单搜索体力推送'), show('#原神菜单搜 体力推送'))
  const power = show('#原神菜单搜索 体力 推送')
  assert.match(textMenu(power), /#开启体力推送/)
  assert.doesNotMatch(textMenu(power), /米币查询|#多体力/)
  assert.match(textMenu(show('#原神菜单搜索 崩铁 兑换')), /\*兑换码使用/)
  assert.match(textMenu(show('#原神菜单搜索 星铁兑换码')), /\*兑换码使用/)
  assert.match(textMenu(show('#原神菜单搜索 礼包码')), /可用兑换码/)
  assert.match(textMenu(show('#原神菜单搜索 常用设备')), /绑定设备帮助/)
  assert.match(textMenu(show('#原神菜单搜索 本群订阅')), /体力推送/)
  assert.deepEqual(show('#原神菜单搜索 CK'), show('#原神菜单搜索 ck'))
  assert.match(textMenu(show('#原神菜单')), /搜索 体力/)
})

test('搜索翻页、返回首页和每个结果都能定位来源页，保留主题和自定义入口', () => {
  const show = render(editMenu(base, { primary: '#导航', help: '#手册', triggers: '#小助', pageSize: 4, legacy: false }))
  const page = show('#小助可莉搜索 兑换', master)
  assert.equal(page.next, '#导航可莉搜索 兑换-2')
  assert.equal(show(page.next, master).prev, page.command)
  assert.equal(show('#手册可莉搜索兑换第二页', master).command, page.next)
  assert.equal(show('#小助重启'), null)
  assert.equal(show('#原神菜单搜索 兑换'), null)
  const seen = []
  let current = page
  do {
    assert.equal(current.theme, 'klee')
    assert.ok(current.groups.flatMap(group => group.rows).length <= 4)
    for (const group of current.groups) {
      const source = show(group.button.command, master)
      assert.equal(source.theme, 'klee')
      const commands = source.groups.flatMap(g => g.rows.map(r => r.cmd))
      for (const row of group.rows) {
        assert.ok(commands.includes(row.cmd))
        seen.push(row.cmd)
      }
    }
    for (const button of current.buttons) assert.equal(show(button.command, master).id, button.id)
    current = current.next && show(current.next, master)
  } while (current)
  assert.ok(seen.includes('#自动兑换限流记录'))
  assert.equal(new Set(seen).size, seen.length)
})

test('搜索只读取当前可见说明：移出管理页、隐藏、功能开关、纯文字、改名和自定义页', () => {
  const cfg = restoreMenu({ offMode: 'hide', showButtons: false,
    categories: [{ id: '1', hidden: true }, { id: '100', title: '我的工具', aliases: '木工' }],
    items61: [{ id: '61-10', page: '2' }], items2: [{ id: '2-06', hidden: true }, { id: '2-05', removed: true }],
    customItems: [{ id: 'u1', page: '100', kind: 'text', cmd: '#秘密命令', desc: '小锤子' }, { id: 'u2', page: '100', cmd: '#扳手', desc: '维修工具', scope: access[1] }] })
  const show = render(cfg)
  const search = (word, role = {}, flags = {}) => show('#原神菜单搜索 ' + word, role, flags)
  for (const word of ['#米币查询', '#设置社区签到米币', '绑定设备帮助', '秘密命令', '扳手', '体力推送', '自动兑换']) {
    assert.ok(search(word).error, word)
  }
  assert.ok(search('自动兑换限流记录', admin).error)
  assert.match(textMenu(search('自动兑换限流记录', master)), /自动兑换限流记录/)
  assert.match(textMenu(search('体力推送', {}, { Note: true, NoteTask: true })), /开启体力推送/)
  assert.match(textMenu(search('扳手', admin)), /维修工具/)
  assert.match(textMenu(search('木工')), /小锤子/)
  assert.doesNotMatch(JSON.stringify(search('木工')), /扳手|秘密命令/)
  assert.deepEqual(search('木工').buttons, [])
  assert.equal(render(editMenu(cfg, { scope: access[2] }))('#原神菜单搜索 木工'), null)
})

test('搜索的空词、消息码、过长关键词、未命中和越界有安全提示，不回显危险输入', () => {
  const show = render(base)
  for (const q of ['', '[CQ:at,qq=all]', 'a'.repeat(33), '.*', 'https://example.org', '不存在的功能', '兑换-0', '体力-99']) {
    const result = show('#原神菜单搜索 ' + q)
    assert.ok(result.error, q)
    assert.doesNotMatch(result.error, /CQ:|example\.org|a{33}/)
  }
  assert.equal(show('#原神菜单搜索 体力\n#签到'), null)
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
