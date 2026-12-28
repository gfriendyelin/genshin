import { access, icons, builtins } from './settings.js'

const select = (field, label, items, help) => ({
  field, label, component: 'Select', bottomHelpMessage: help,
  componentProps: { options: items.map(([value, label]) => ({ value, label })) }
})
const toggle = (field, label, help) => ({ field, label, component: 'Switch', bottomHelpMessage: help })
const text = (field, label, maxLength, placeholder, required = false, multi = false) => ({
  field, label, required, component: multi ? 'InputTextArea' : 'Input',
  componentProps: { maxLength, placeholder, ...(multi ? { autoSize: { minRows: 2, maxRows: 5 } } : {}) }
})
const identifier = label => ({
  field: 'id', label, component: 'Input', componentProps: { readonly: true, placeholder: '保存时分配，无需填写' }
})
function display () {
  return [
    { field: 'order', label: '排序', component: 'InputNumber', defaultValue: 500, componentProps: { min: 0, max: 9999, precision: 0 }, bottomHelpMessage: '小的在前，使用 5 可置顶。不会改变原编号。' },
    { ...toggle('hidden', '隐藏'), defaultValue: false },
    { ...select('scope', '可见范围', access.map(v => [v, v]), '继承分类权限，内置管理分类只能收紧权限。'), defaultValue: access[0] }
  ]
}
const editor = (key, label, title, schemas, help) => ({
  field: `menu.${key}`, label, component: 'GSubForm', bottomHelpMessage: help,
  componentProps: {
    multiple: true,
    listModalProps: { title: label + ' · 点击卡片编辑', width: 740 },
    modalProps: { title, width: 680 }, schemas
  }
})
function rowFields (custom = false) {
  return [
    ...(custom ? [text('page', '所属分类', 12, '填写新增分类的名称或编号，如 100', true)] : []),
    text('cmd', '指令示例', 100, '例如 #签到', true),
    text('desc', '用法说明', 140, '例如 领取今天的签到福利', true, true),
    text('group', '分组标题', 24, '同名合并，填新名字即新增分组'),
    ...display(), identifier('条目编号')
  ]
}

export function menuSchemas () {
  const pages = [...builtins.values()]
  const titles = ['账号', '日历', '花朵', '挑战', '星星', '礼物', '指南针', '设置']
  const name = p => `${p.id.padStart(2, '0')} ${p.title}`
  return [
    { component: 'SOFT_GROUP_BEGIN', label: '帮助菜单' },
    toggle('menu.enabled', '启用帮助菜单', '发送 #genshin帮助 或 #genshin菜单 查看。关闭后不响应所有本菜单入口。'),
    toggle('menu.takeHelp', '接管 #帮助', '默认关闭。开启可能与其他插件冲突；分类前留空格，例如 #帮助 签到。'),
    { ...text('menu.triggers', '额外触发词', 120, '#小助手 #功能大全'), bottomHelpMessage: '最多 6 个，用空格或逗号分开。以 # 开头，避开游戏前缀和已有指令。清空即取消。' },
    select('config.menuTheme', '菜单背景', [['sigewinne', '希格雯 · 浅蓝'], ['klee', '可莉 · 暖橙']], '发送 #genshin菜单 可莉 或 #genshin帮助 希格雯 临时预览。'),
    text('menu.title', '首页标题', 10, '功能总览', true),
    text('menu.subtitle', '副标题', 12, '指令手册'),
    text('menu.intro', '首页提示', 50, '在 #genshin菜单 后加分类编号'),
    text('menu.footer', '页脚署名', 36, 'GENSHIN'),
    select('menu.offMode', '未开启功能', [['mark', '灰色标记「未开启」'], ['hide', '隐藏对应指令']], '跟随体力、体力推送、米游社面板和星铁深渊等原有开关，不影响实际功能。'),
    editor('categories', '分类管理', '编辑分类', [
      text('title', '分类名称', 12, '例如 我的工具', true), identifier('分类编号'),
      text('caption', '首页简介', 36, '子页可以不填'), text('aliases', '额外别名', 120, '用空格分隔，保留原别名'),
      text('tip', '页顶提示', 180, '展示在分类标题下方', false, true), text('note', '页尾备注', 200, '展示在指令列表下方', false, true),
      { ...select('icon', '首页图标', icons.map((v, i) => [v, titles[i]])), defaultValue: 'star' }, ...display()
    ], '编辑标题、别名、排序、隐藏与权限。新增为首页分类，保存后自动编号。移除内置分类等于隐藏；移除自定义分类会同时移除其条目。'),
    editor('customItems', '自定义分类指令', '编辑自定义分类的指令说明', rowFields(true), '先在分类管理中新增分类并保存，再用名称或编号添加条目。可收录其他插件指令，只展示说明，不执行命令。'),
    select('menu.reset', '恢复默认', [['none', '不恢复'], ...pages.map(p => [p.id, '只恢复 ' + name(p)]), ['all', '恢复全部菜单（含背景，删除自定义内容）']], '选好再保存。单页恢复仅重置该分类与本页条目，子页不联动。恢复全部不会重置其他插件设置。'),
    { field: 'menu.revision', label: '菜单版本', component: 'Input', componentProps: { readonly: true }, bottomHelpMessage: '下方按原编号编辑各页指令。填相同分组标题自动归组；分组顺序由组内最小排序值决定。点确定后保存，发菜单指令查看新效果。' },
    ...pages.map(p => editor('items' + p.id, name(p), `${name(p)} · 编辑指令`, rowFields()))
  ]
}
