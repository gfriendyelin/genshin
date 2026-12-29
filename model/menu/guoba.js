import { access, builtins, defaults, features, icons, prefixes } from './definitions.js'
import { imageSchemas } from '../imageSettings.js'

const section = label => ({ component: 'Divider', label })
const select = (field, label, items, bottomHelpMessage, defaultValue) => ({
  field, label, component: 'Select', bottomHelpMessage, defaultValue,
  componentProps: { options: items.map(([value, label]) => ({ value, label })) }
})
const toggle = (field, label, bottomHelpMessage) => ({ field, label, component: 'Switch', bottomHelpMessage })
const text = (field, label, maxLength, placeholder, required = false, multi = false) => ({
  field, label, required, component: multi ? 'InputTextArea' : 'Input',
  componentProps: { maxLength, placeholder, ...(multi ? { autoSize: { minRows: 2, maxRows: 5 } } : {}) }
})
const number = (field, label, min, max, defaultValue) => ({
  field, label, component: 'InputNumber', defaultValue, componentProps: { min, max, precision: 0 }
})
const identifier = label => ({
  field: 'id', label, component: 'Input', componentProps: { readonly: true, placeholder: '保存时分配，无需填写' }
})
const scope = field => select(field, '可见范围', access.map(v => [v, v]), '继承整套和所有上级限制。群内发出的回复仍对全群可见。', access[0])
const display = () => [number('order', '排序（小的靠前）', 0, 9999, 500), { ...toggle('hidden', '隐藏'), defaultValue: false }, scope('scope')]
const editor = (key, label, schemas, bottomHelpMessage) => ({
  field: `menu.${key}`, label, component: 'GSubForm', bottomHelpMessage,
  componentProps: {
    multiple: true, listModalProps: { title: label + ' · 点击卡片编辑', width: 740 },
    modalProps: { title: '编辑' + label, width: 680 }, schemas
  }
})
const target = (key, label, required = true) => text(key, label, 24, '分类名称、简称或编号', required)
const linkFields = () => [target('target', '目标页面'), text('label', '显示名称', 16, '留空跟随页面名称'), ...display()]
function rowFields (custom = false) {
  return [
    text('cmd', '指令示例', 100, '例如 #签到，纯文字可不填'),
    text('desc', '用法说明', 140, '例如 领取今天的签到福利', true, true),
    select('kind', '类型', [['cmd', '指令与说明'], ['text', '纯文字说明']], '', 'cmd'),
    target('page', '显示在页面', custom), text('group', '分组标题', 24, '同名自动合并'),
    select('feature', '关联功能', Object.entries(features), '仅联动显示。推送按当前机器人和群判断，私聊不标记。', 'none'),
    ...display(), identifier('条目编号')
  ]
}

export function menuSchemas () {
  const pages = [...builtins.values()]
  const titles = ['账号', '日历', '花朵', '挑战', '星星', '礼物', '指南针', '设置']
  const name = p => `${p.id.padStart(2, '0')} ${p.title}`
  const resets = [
    ['none', '不恢复'], ['home', '首页、外观与快捷入口（含背景）'],
    ...pages.map(p => [p.id, '仅本页 · ' + name(p)]),
    ...pages.map(p => ['tree:' + p.id, '含当前全部子页 · ' + name(p)]),
    ...pages.flatMap(p => defaults['items' + p.id].map(r => ['item:' + r.id, `单条 ${r.id} · ${r.cmd}`])),
    ['all', '恢复全部菜单（删除自定义内容）'], ...[1, 2, 3].map(n => ['backup:' + n, `撤销至第 ${n} 近的恢复前备份`])
  ]
  return [
    { component: 'SOFT_GROUP_BEGIN', label: '帮助菜单' },
    section('01 基础设置'),
    toggle('menu.enabled', '启用帮助菜单', '默认发送 #原神菜单 或 #原神帮助。用 #原神菜单搜索 体力 查找可见指令，多个关键词用空格隔开。关闭后所有入口停用。'),
    text('menu.primary', '主指令', 17, '#原神菜单', true), text('menu.help', '帮助指令', 17, '#原神帮助', true),
    { ...text('menu.triggers', '额外触发词', 120, '#小助手 #旅行手册'), bottomHelpMessage: '最多 6 个，用空格或逗号分开。请避开已有命令。' },
    toggle('menu.legacy', '兼容旧入口', '保留原神菜单、原神帮助、原神插件及历史英文入口。'),
    toggle('menu.takeHelp', '接管 #帮助', '默认关闭；不接管 #帮助菜单。'),
    section('02 首页与外观'),
    select('menu.theme', '菜单背景', [['inherit', '沿用旧配置（默认希格雯）'], ['sigewinne', '希格雯 · 浅蓝'], ['klee', '可莉 · 暖橙']], '临时预览：#原神菜单可莉2'),
    text('menu.brand', '页眉标识', 12, '原神'), text('menu.title', '首页标题', 10, '功能总览', true),
    text('menu.subtitle', '副标题', 12, '指令手册'), text('menu.intro', '首页提示', 50, '可用 {主指令} 自动替换'),
    text('menu.footer', '页脚署名', 36, '原神'), text('menu.section', '分类标题', 16, '功能分类'),
    toggle('menu.showExample', '显示指令示例'), target('menu.example', '示例目标', false),
    toggle('menu.showPrefixes', '显示游戏前缀', '只改展示名称，不改变实际业务前缀。'),
    ...Object.entries(prefixes).map(([id, [prefix, game]]) => text('menu.prefix_' + id, prefix + ' 显示名称', 12, game, true)),
    section('03 分类管理'),
    editor('categories', '分类和子页', [
      text('title', '分类名称', 12, '例如 我的工具', true), identifier('分类编号'),
      { ...target('parent', '上级页面', false), bottomHelpMessage: '首页填 0；也可以填上级分类名称、简称或固定编号。' },
      text('aliases', '额外别名', 120, '多个用空格分隔，保留内置别名'), text('caption', '首页简介', 36, '子页可不填'),
      text('tip', '页顶提示', 180, '标题下方', false, true), text('note', '页尾备注', 200, '指令下方', false, true),
      select('icon', '首页图标', icons.map((v, i) => [v, titles[i]]), '', 'star'), ...display()
    ], '最多新增 22 页。移除内置页等于隐藏；删除自定义页会移除自定义条目，请先移动子页。'),
    section('04 多级子菜单'),
    toggle('menu.showParent', '显示上一级', '在上方分类卡片修改上级页面，子菜单按排序自动列出。例如 #原神菜单账号设备。返回时定位原页。'),
    toggle('menu.showHome', '显示返回首页'),
    section('05 快捷入口'),
    toggle('menu.showQuick', '显示首页快捷入口'), editor('quick', '首页快捷入口', linkFields(), '最多 12 项。目标隐藏或无权查看时不显示。'),
    section('06 相关菜单'),
    toggle('menu.showRelated', '显示相关菜单', '跨分类跳转不改变父子关系，也不影响正常子目录。'),
    editor('related', '跨页跳转', [target('source', '来源页面'), ...linkFields()], '同一来源不要重复添加相同目标。'),
    section('07 指令内容管理'),
    editor('customItems', '自定义分类指令', rowFields(true), '先保存分类，再填目标页名称或编号。只编辑说明，不注册业务命令。'),
    ...pages.map(p => editor('items' + p.id, name(p), rowFields(), '显示在页面留空为本页。移动后仍在本列表编辑，继承来源和目标限制。')),
    section('08 导航与分页 · 图片性能'),
    toggle('menu.showButtons', '发送导航按钮', '仅支持按钮的适配器可用。'), number('menu.buttonColumns', '每行按钮', 1, 4, 3),
    toggle('menu.paginate', '自动分页', '用「编号-页码」直达，例如 #原神菜单2-2。搜索结果始终按详情每页条目数分页。'), number('menu.homeSize', '首页每页分类', 4, 12, 8), number('menu.pageSize', '详情每页条目', 4, 12, 8),
    toggle('menu.showNumber', '显示当前页码'),
    ...imageSchemas('menu.'),
    section('09 功能状态'),
    select('menu.offMode', '未开启功能', [['mark', '灰色标记「未开启」'], ['hide', '隐藏对应说明'], ['show', '正常显示']]),
    toggle('menu.showStatus', '管理页状态', '显示自动签到状态、自动兑换状态与检测时间。'),
    section('10 权限管理'), scope('menu.scope'),
    section('11 配置恢复与备份'),
    select('menu.reset', '恢复默认或备份', resets, '请单独保存。含子页会移除该子树的自定义页。保留最近三次实际恢复前的菜单，1 为最近一次。'),
    { field: 'menu.revision', label: '菜单版本', component: 'Input', componentProps: { readonly: true }, bottomHelpMessage: '新增或恢复后请刷新。保存后再次发送指令即生效。' }
  ]
}
