import Cfg from './model/Cfg.js'
import { getGenshinConfig, saveExtra } from './model/GenshinExtras.js'
import { menuSchemas } from './model/menu/guoba.js'
import { menuStore } from './model/menu/store.js'
import { MenuError } from './model/menu/settings.js'
import _ from 'lodash'
import { exchangeLimits, exchangeLimitValue, exchangePolicy } from './model/AutoExchangePolicy.js'
import { bbsSettings, forumOptions, validateBbsFields } from './model/BbsSettings.js'

function exchangeLimitSchemas () {
  return Object.entries(exchangeLimits).map(([key, { label, help, defaultValue, min, max }]) => {
    const schema = { field: `config.${key}`, label, bottomHelpMessage: help }
    if (typeof defaultValue === 'boolean') return { ...schema, component: 'Switch' }
    const componentProps = { placeholder: String(defaultValue) }
    if (typeof defaultValue === 'number') {
      return { ...schema, component: 'InputNumber', required: true, componentProps: { ...componentProps, min, max, precision: 0 } }
    }
    return { ...schema, component: 'Input', required: true, componentProps }
  })
}

// 不同宿主/适配器保存群列表的位置不同：全局 Bot.gl、Bot.gml，或账号对象 Bot[uin].gl/gml。
function listGroups () {
  const groups = new Map()
  const uins = Array.isArray(Bot?.uin) ? Bot.uin : [Bot?.uin]
  const sources = []

  for (const uin of uins) {
    if (!uin) continue
    sources.push([String(uin), Bot?.bots?.[uin] ?? Bot?.[uin]])
  }
  if (Bot?.gl) sources.push([String(Bot.uin ?? ''), { gl: Bot.gl }])
  if (Bot?.gml) sources.push([String(Bot.uin ?? ''), { gml: Bot.gml }])

  for (const [uin, account] of sources) {
    const names = new Map()
    const ids = new Set()
    for (const group of account?.gl?.values?.() ?? []) {
      const id = group?.group_id ?? group?.id
      if (!id) continue
      ids.add(String(id))
      names.set(String(id), group?.group_name ?? group?.name ?? '')
    }
    for (const id of account?.gml?.keys?.() ?? []) ids.add(String(id))

    for (const id of ids) {
      const info = account?.gl?.get?.(id) ?? account?.gl?.get?.(Number(id))
      const botId = String(info?.bot_id ?? info?.uin ?? uin ?? '')
      if (!botId) continue
      const key = `${botId}:${id}`
      const name = names.get(id)
      const prev = groups.get(key)
      if (!prev || (name && !prev.name)) groups.set(key, { botId, id, name: name || prev?.name || '' })
    }
  }

  return [...groups.values()].map(({ botId, id, name }) => ({
    label: `${botId}-${name || id}-${id}`,
    value: `${botId}:${id}`
  }))
}

// 支持锅巴
export function supportGuoba() {
  const groupList = listGroups()
  return {
    // 插件信息，将会显示在前端页面
    // 如果你的插件没有在插件库里，那么需要填上补充信息
    // 如果存在的话，那么填不填就无所谓了，填了就以你的信息为准
    pluginInfo: {
      name: 'genshin',
      title: 'genshin',
      author: '@kissnavel',
      authorLink: 'https://github.com/kissnavel',
      link: 'https://github.com/kissnavel/genshin',
      isV3: true,
      isV2: false,
      description: '配置 genshin 的帮助菜单、体力、签到、兑换等功能',
      // 显示图标，此为个性化配置
      // 图标可在 https://icon-sets.iconify.design 这里进行搜索
      icon: 'bx:atom',
      // 图标颜色，例：#FF0000 或 rgb(255, 0, 0)
      iconColor: 'rgb(241,212,152)',
      // 如果想要显示成图片，也可以填写图标路径（绝对路径）
      // iconPath: path.join(_paths.pluginRoot, 'resources/images/icon.png'),
    },
    // 配置项信息
    configInfo: {
      // 配置项 schemas
      schemas: [
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '插件设置'
        },
        {
          field: 'config.priority',
          label: '插件优先级',
          component: 'InputNumber',
          required: true,
          componentProps: {
            placeholder: '请输入数字',
          },
        },
        {
          field: 'config.retrytime',
          label: '本体过码重试',
          bottomHelpMessage: '本体过码重试次数',
          component: 'InputNumber',
          required: true,
          componentProps: {
            min: 0,
            placeholder: '请输入数字',
          },
        },
        {
          field: 'config.invalid',
          label: '失效QQ每行显示',
          bottomHelpMessage: '(签到福利|社区)自动签到失效QQ每行显示个数',
          component: 'InputNumber',
          required: true,
          componentProps: {
            min: 1,
            placeholder: '请输入数字',
          },
        },
        {
          field: 'config.myspanel',
          label: '米游社更新面板',
          bottomHelpMessage: '是否开启米游社更新面板',
          component: 'Switch',
        },
        {
          field: 'config.myspanelCD',
          label: '米游社更新面板CD',
          bottomHelpMessage: '米游社更新面板CD，单位秒',
          component: 'InputNumber',
          required: true,
          componentProps: {
            min: 120,
            placeholder: '请输入CD',
          },
        },
        {
          field: 'config.challenge',
          label: '星铁深渊',
          bottomHelpMessage: '是否开启星铁深渊、模拟宇宙、差分宇宙和货币战争查询',
          component: 'Switch',
        },
        ...menuSchemas(),
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '自动兑换码设置'
        },
        {
          field: 'config.autoExchangeEnable',
          label: '自动兑换码',
          bottomHelpMessage: '仅支持原神、星铁、绝区零、星布谷地的国服绑定角色，跳过 B 服。首次检测只记录已有兑换码。后续检测新码、新绑定和失败重试。限流时遵守服务端冷却时间。',
          component: 'Switch',
        },
        {
          field: 'config.autoExchangeMorning',
          label: '上午检测时间',
          bottomHelpMessage: '第一个码源检测时段，格式 HH:mm，默认 10:30。时区固定为北京时间（Asia/Shanghai），不依赖服务器系统时区；每天仅在该时段请求一次码源，重启后不会补做已错过的时段。三个时段必须各不相同。',
          component: 'Input',
          required: true,
          componentProps: {
            placeholder: '10:30',
          },
        },
        {
          field: 'config.autoExchangeAfternoon',
          label: '下午检测时间',
          bottomHelpMessage: '第二个码源检测时段，格式 HH:mm，默认 14:30。时区固定为北京时间（Asia/Shanghai），每天仅在该时段请求一次码源。',
          component: 'Input',
          required: true,
          componentProps: {
            placeholder: '14:30',
          },
        },
        {
          field: 'config.autoExchangeEvening',
          label: '晚间检测时间',
          bottomHelpMessage: '第三个码源检测时段，格式 HH:mm，默认 22:30。时区固定为北京时间（Asia/Shanghai），每天仅在该时段请求一次码源。',
          component: 'Input',
          required: true,
          componentProps: {
            placeholder: '22:30',
          },
        },
        {
          field: 'config.autoExchangeMaxAttempts',
          label: '最大提交次数',
          bottomHelpMessage: '同一游戏、UID 和兑换码的总提交次数，包含首次和登录刷新后的提交。默认 3 次。只读预检失败另按相同上限计数。结果不明或要求验证时停止，需核实后手动重试。',
          component: 'InputNumber',
          required: true,
          componentProps: {
            min: 1,
            max: 10,
            placeholder: '3',
          },
        },
        {
          field: 'config.autoExchangeRetryIntervals',
          label: '重试间隔（分钟）',
          bottomHelpMessage: '单项任务的重试间隔，默认 5,10；超出列表沿用最后一项。不能缩短限流退避或服务端要求的冷却。',
          component: 'Input',
          required: true,
          componentProps: {
            placeholder: '5,10',
          },
        },
        {
          field: 'config.autoExchangeVerifyRole',
          label: '兑换前核实角色',
          bottomHelpMessage: '默认开启。向官方查询绑定角色，核对游戏、区服与 UID。关闭后仍核对本地绑定，登录续期后仍强制在线核实。不生成或更换设备。',
          component: 'Switch',
        },
        {
          field: 'config.autoExchangeRefreshCk',
          label: '登录失效自动刷新',
          bottomHelpMessage: '仅明确未登录时，调用已有登录续期服务，每条任务最多一次。不会自动处理安全验证。',
          component: 'Switch',
        },
        {
          field: 'config.autoExchangeNotifyFailure',
          label: '全部失败时通知',
          bottomHelpMessage: '默认开启。关闭后，本批最终结果全部失败时不推送批次汇总，仍保留失败记录。限流与熔断提醒单独设置。',
          component: 'Switch',
        },
        {
          field: 'config.autoExchangeDebug',
          label: '普通任务调试日志（脱敏）',
          bottomHelpMessage: '默认关闭。额外记录普通任务的游戏、脱敏 UID、阶段、状态码、分类及次数；与详细限流诊断分开设置。',
          component: 'Switch',
        },
        {
          field: 'config.autoExchangeAllowUnverified',
          label: '允许未验证兑换码',
          bottomHelpMessage: '是否允许自动兑换码源中标记为未验证的码；默认开启以保持原有行为。关闭后会跳过这些码，注意星布谷地来源目前全部标记为未验证。',
          component: 'Switch',
        },
        {
          field: 'config.autoExchangeDetectTime',
          label: '旧检测cron（已废弃）',
          bottomHelpMessage: '旧版每5分钟检测配置已废弃，不再用于实际调度，仅为兼容旧数据保留；实际检测时段请使用上方的三个检测时间配置，无需修改此项。',
          component: 'Input',
          componentProps: {
            placeholder: '已废弃，无需修改',
          },
        },
        {
          field: 'config.autoExchangeInterval',
          label: '单码兑换间隔',
          bottomHelpMessage: '同一米游社账号跨游戏串行，提交间隔不少于 6000 毫秒。旧设置小于该值时仍按 6000 执行。',
          component: 'InputNumber',
          required: true,
          componentProps: {
            min: 6000,
            placeholder: '请输入毫秒数（最低6000）',
          },
        },
        {
          field: 'config.autoExchangeConcurrency',
          label: '账号并发数',
          bottomHelpMessage: '同时处理的账号数（1–8，默认 3）。同账号或同一游戏仍串行提交，跨账号也遵守游戏间隔。',
          component: 'InputNumber',
          required: true,
          componentProps: {
            min: 1,
            max: 8,
            placeholder: '请输入1-8',
          },
        },
        {
          field: 'config.autoExchangePushGroup',
          label: '兑换结果推送群',
          bottomHelpMessage: '群聊仅发各游戏统计。失败明细单独私聊主人，UID 脱敏。留空则仅私聊主人一条汇总。',
          component: 'Select',
          componentProps: {
            allowAdd: true,
            allowDel: true,
            mode: 'multiple',
            options: groupList
          }
        },
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '自动兑换 · 星铁与限流保护'
        },
        ...exchangeLimitSchemas(),
        {
          component: 'SOFT_GROUP_BEGIN',
          label: 'api设置'
        },
        {
          field: 'api.type',
          label: '使用的平台',
          bottomHelpMessage: '0：test_nine；1：ttocr.com；2：2captcha.com。星布谷地Geetest v4支持test_nine（需服务端支持version=4）和ttocr',
          component: 'InputNumber',
          required: true,
          componentProps: {
            min: 0,
            max: 2,
            placeholder: '请输入类型',
          },
        },
        {
          field: 'api.api',
          label: '使用的api',
          bottomHelpMessage: 'test_nine、ttocr、2captcha必填',
          component: 'Input',
          componentProps: {
            placeholder: '例：https://api.example.com/recognize',
          },
        },
        {
          field: 'api.resapi',
          label: '使用的resapi',
          bottomHelpMessage: 'ttocr、2captcha必填',
          component: 'Input',
          componentProps: {
            placeholder: '例：https://api.example.com/results',
          },
        },
        {
          field: 'api.key',
          label: 'api、resapi需要的key',
          bottomHelpMessage: 'ttocr、2captcha必填',
          component: 'Input',
          componentProps: {
            placeholder: '例：appkey=***',
          },
        },
        {
          field: 'api.query',
          label: 'api需要的其他参数',
          bottomHelpMessage: '除“key、gt、challenge”以外的，ttocr、2captcha必填',
          component: 'Input',
          componentProps: {
            placeholder: '例: referer=***',
          },
        },
        {
          field: 'api.itemidV4',
          label: 'ttocr v4任务类型',
          bottomHelpMessage: 'ttocr识别Geetest v4使用的itemid，星布谷地签到默认488',
          component: 'Input',
          componentProps: {
            placeholder: '默认488',
          },
        },
        {
          field: 'api.referer',
          label: 'ttocr v4页面地址',
          bottomHelpMessage: 'ttocr识别Geetest v4使用的页面地址，星布谷地签到默认act.mihoyo.com',
          component: 'Input',
          componentProps: {
            placeholder: 'https://act.mihoyo.com/',
          },
        },
        {
          field: 'api.resquery',
          label: 'resapi需要的其他参数',
          bottomHelpMessage: '除“key”以外的，2captcha必填',
          component: 'Input',
          componentProps: {
            placeholder: '例: action=***',
          },
        },
        {
          component: 'SOFT_GROUP_BEGIN',
          label: 'GT-Manual设置'
        },
        {
          field: 'api.startApi',
          label: '开启或关闭手动api',
          bottomHelpMessage: '使用他人的手动api或者不想使用手动请关闭',
          component: 'Switch',
        },
        {
          field: 'api.Host',
          label: '手动ip',
          bottomHelpMessage: '你的手动ip',
          component: 'Input',
          componentProps: {
            placeholder: '例: 127.0.0.1',
          },
        },
        {
          field: 'api.Port',
          label: '手动端口',
          bottomHelpMessage: '你的手动端口',
          component: 'InputNumber',
          componentProps: {
            min: 0,
            placeholder: '例: 3000',
          },
        },
        {
          field: 'api.Address',
          label: '手动地址',
          bottomHelpMessage: '你的手动地址(反向代理需要，不使用反向代理请保持ip、端口一致)',
          component: 'Input',
          componentProps: {
            placeholder: '例: http://127.0.0.1:3000',
          },
        },
        {
          field: 'api.verifyAddr',
          label: '手动api',
          bottomHelpMessage: '使用他人的手动api请修改(使用自己的手动api请保持ip、端口一致)',
          component: 'Input',
          componentProps: {
            placeholder: '例: http://127.0.0.1:3000/GTest/register',
          },
        },
        {
          field: 'api.GtestType',
          label: '类型',
          bottomHelpMessage: '0:仅手动；1:仅自动；2:自动失败换手动',
          component: 'InputNumber',
          required: true,
          componentProps: {
            min: 0,
            max: 2,
            placeholder: '请输入类型',
          },
        },
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '游戏签到设置'
        },
        {
          field: 'config.AutoSign',
          label: '自动签到',
          bottomHelpMessage: '是否开启米游社签到福利每日自动签到',
          component: 'Switch',
        },
        {
          field: 'config.signTime',
          label: '自动签到cron',
          bottomHelpMessage: '自动签到定时表达式，不会写可以百度"cron定时表达式"',
          component: 'Input',
          required: true,
          componentProps: {
            placeholder: '请输入定时表达式',
          },
        },
        {
          field: 'config.game',
          label: '签到游戏',
          bottomHelpMessage: '可签到游戏设置，原神: gs；星铁: sr；绝区零: zzz；崩三: bh3；崩二: bh2；未定: wd；星布: pet',
          component: 'GTags',
          componentProps: {
            allowAdd: true,
            allowDel: true,
          },
        },
        {
          field: 'config.retry',
          label: '签到重试次数',
          bottomHelpMessage: '签到失败后重试次数',
          component: 'InputNumber',
          required: true,
          componentProps: {
            min: 0,
            placeholder: '请输入次数',
          },
        },
        {
          field: 'config.recall',
          label: '签到消息撤回',
          bottomHelpMessage: '签到消息撤回时间，单位秒',
          component: 'InputNumber',
          required: true,
          componentProps: {
            min: 0,
            placeholder: '请输入时间',
          },
        },
        {
          field: 'config.Autodelck',
          label: '自动删除ck',
          bottomHelpMessage: '是否开启自动删除ck',
          component: 'Switch',
        },
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '社区签到设置'
        },
        {
          field: 'config.bbsCheckIn', label: '社区打卡总开关', component: 'Switch',
          bottomHelpMessage: '控制个人打卡、主人批量任务和定时任务。关闭后也不会浏览或点赞，不影响游戏签到和米币查询。'
        },
        {
          field: 'config.bbsForums', label: '社区签到板块', component: 'Select',
          componentProps: { mode: 'multiple', options: forumOptions, allowClear: true, placeholder: '空列表不打卡' },
          bottomHelpMessage: '按选择顺序执行，可多选。清空后不执行；单独点名未选板块也不会改签其他板块。'
        },
        {
          field: 'config.bbsCoinLimit', label: '米币模式板块数', component: 'InputNumber', required: true,
          componentProps: { min: 0, max: forumOptions.length, precision: 0 },
          bottomHelpMessage: '0 为全部已选板块（兼容旧版）。填 N 时，米币模式的全部签到和批量任务只签前 N 个；指定单板块不受数量限制。'
        },
        {
          field: 'white.exQQ', label: '米币＋经验模式 QQ', component: 'GTags',
          componentProps: { allowAdd: true, allowDel: true },
          bottomHelpMessage: '这些用户不受米币模式数量限制，仍只签已选板块。用户可发送 #设置社区签到经验 或 #设置社区签到米币 切换。此项不授予自动签到资格。'
        },
        {
          field: 'config.bbsBrowse', label: '打卡后浏览帖子', component: 'Switch',
          bottomHelpMessage: '只想打卡请关闭此项，关闭浏览会同时跳过点赞。已完成板块当天不会重复互动。'
        },
        {
          field: 'config.bbsBrowseCount', label: '每板块浏览帖数', component: 'InputNumber', required: true,
          componentProps: { min: 0, max: 2, precision: 0 }, bottomHelpMessage: '0～2 个不同帖子，填 0 不浏览、不点赞。'
        },
        {
          field: 'config.bbsVote', label: '浏览后点赞', component: 'Switch',
          bottomHelpMessage: '关闭后仅浏览，不发送点赞请求。'
        },
        {
          field: 'config.bbsVoteCount', label: '每帖点赞次数', component: 'InputNumber', required: true,
          componentProps: { min: 0, max: 5, precision: 0 }, bottomHelpMessage: '0～5 次，仅对浏览成功的帖子执行，填 0 不点赞。次数不等于实际奖励。'
        },
        {
          field: 'config.AutobbsSign',
          label: '社区自动签到',
          bottomHelpMessage: '仅控制定时任务，不会禁用手动打卡。另需开启社区打卡总开关并选择板块。',
          component: 'Switch',
        },
        {
          field: 'config.bbsSignTime',
          label: '社区签到cron',
          bottomHelpMessage: '按云崽服务器时间。例如 0 30 8 * * ? 表示每天 08:30。修改时间后需重启云崽，其他打卡设置在下次启动任务时生效。',
          component: 'Input',
          required: true,
          componentProps: {
            placeholder: '请输入定时表达式',
          },
        },
        {
          field: 'config.bbsRetry',
          label: '社区签到重试',
          bottomHelpMessage: '社区签到失败后重试次数',
          component: 'InputNumber',
          required: true,
          componentProps: {
            min: 0,
            placeholder: '请输入次数',
          },
        },
        {
          field: 'config.ddos',
          label: '社区签到DDos',
          bottomHelpMessage: '开启后可加快社区自动签到速度，但不建议0-1点大量并发',
          component: 'Switch',
        },
        {
          field: 'config.ddostime',
          label: '社区ddos限制',
          bottomHelpMessage: '社区自动签到每15~30秒同时签到多少个',
          component: 'InputNumber',
          componentProps: {
            min: 0,
            placeholder: '请输入并发数',
          },
        },
        {
          field: 'config.Autodelsk',
          label: '自动删除sk',
          bottomHelpMessage: '是否开启自动删除sk',
          component: 'Switch',
        },
        {
          field: 'white.bbsQQ', label: '社区签到 QQ 白名单', component: 'GTags',
          bottomHelpMessage: '限制社区批量任务参与账号。也可用 #社区签到添加白名单 123456 维护；群限制见白名单设置。',
          componentProps: { allowAdd: true, allowDel: true }
        },
        {
          field: 'white.bbsPush', label: '社区签到推送', component: 'Select',
          bottomHelpMessage: '接收社区自动签到任务通知的群。',
          componentProps: { allowAdd: true, allowDel: true, mode: 'multiple', options: groupList }
        },
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '体力查询·推送设置'
        },
        {
          field: 'config.Note',
          label: '体力查询',
          bottomHelpMessage: '是否开启体力查询',
          component: 'Switch',
        },
        {
          field: 'config.NoteTask',
          label: '体力推送',
          bottomHelpMessage: '是否开启体力推送',
          component: 'Switch',
        },
        {
          field: 'config.TaskTime',
          label: '体力推送cron',
          bottomHelpMessage: '体力推送定时表达式，不会写可以百度"cron定时表达式"',
          component: 'Input',
          required: true,
          componentProps: {
            placeholder: '请输入定时表达式',
          },
        },
        {
          field: 'config.sendCD',
          label: '体力推送CD',
          bottomHelpMessage: 'uid推送过一次后多久才能再次推送，单位小时',
          component: 'InputNumber',
          required: true,
          componentProps: {
            min: 0,
            placeholder: '请输入CD',
          },
        },
        {
          field: 'config.TaskMsg',
          label: '体力推送文案',
          component: 'Input',
          componentProps: {
            placeholder: '请输入定时表达式',
          },
        },
        {
          field: 'config.gs_Resin',
          label: '原神默认阈值',
          bottomHelpMessage: '原神体力推送初始默认阈值，开启推送后变为每人单独配置',
          component: 'InputNumber',
          required: true,
          componentProps: {
            min: 100,
            placeholder: '请输入阈值，最低100',
          },
        },
        {
          field: 'config.sr_Resin',
          label: '星铁默认阈值',
          bottomHelpMessage: '星铁开拓力推送初始默认阈值，开启推送后变为每人单独配置',
          component: 'InputNumber',
          required: true,
          componentProps: {
            min: 150,
            placeholder: '请输入阈值，最低150',
          },
        },
        {
          field: 'config.zzz_Resin',
          label: '绝区零默认阈值',
          bottomHelpMessage: '绝区零电量推送初始默认阈值，开启推送后变为每人单独配置',
          component: 'InputNumber',
          required: true,
          componentProps: {
            min: 120,
            placeholder: '请输入阈值，最低120',
          },
        },
        {
          field: 'config.forward',
          label: '体力合并转发',
          bottomHelpMessage: '体力查询时，单次发送的文字消息+图片大于几条时合并转发',
          component: 'InputNumber',
          required: true,
          componentProps: {
            min: 2,
            placeholder: '请输入数字',
          },
        },
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '禁用/解禁UID设置'
        },
        {
          field: 'banuid.gs',
          label: '禁用/解禁原神UID',
          bottomHelpMessage: '禁用/解禁原神UID，依次添加或删除',
          component: 'GTags',
          componentProps: {
            allowAdd: true,
            allowDel: true,
          },
        },
        {
          field: 'banuid.sr',
          label: '禁用/解禁星铁UID',
          bottomHelpMessage: '禁用/解禁星铁UID，依次添加或删除',
          component: 'GTags',
          componentProps: {
            allowAdd: true,
            allowDel: true,
          },
        },
        {
          field: 'banuid.zzz',
          label: '禁用/解禁绝区零UID',
          bottomHelpMessage: '禁用/解禁绝区零UID，依次添加或删除',
          component: 'GTags',
          componentProps: {
            allowAdd: true,
            allowDel: true,
          },
        },
        {
          field: 'banuid.bh3',
          label: '禁用/解禁崩三UID',
          bottomHelpMessage: '禁用/解禁崩三UID，依次添加或删除',
          component: 'GTags',
          componentProps: {
            allowAdd: true,
            allowDel: true,
          },
        },
        {
          field: 'banuid.bh2',
          label: '禁用/解禁崩二UID',
          bottomHelpMessage: '禁用/解禁崩二UID，依次添加或删除',
          component: 'GTags',
          componentProps: {
            allowAdd: true,
            allowDel: true,
          },
        },
        {
          field: 'banuid.wd',
          label: '禁用/解禁未定UID',
          bottomHelpMessage: '禁用/解禁未定UID，依次添加或删除',
          component: 'GTags',
          componentProps: {
            allowAdd: true,
            allowDel: true,
          },
        },
        {
          field: 'banuid.pet',
          label: '禁用/解禁星布UID',
          bottomHelpMessage: '禁用/解禁星布UID，依次添加或删除',
          component: 'GTags',
          componentProps: {
            allowAdd: true,
            allowDel: true,
          },
        },
        {
          component: 'SOFT_GROUP_BEGIN',
          label: '白名单设置'
        },
        {
          field: 'config.whiteSign',
          label: '非自动签到群白名单',
          bottomHelpMessage: '非(签到福利|社区)自动签到时是否开启群白名单',
          component: 'Switch',
        },
        {
          field: 'config.whiteGroup',
          label: '自动签到群和QQ白名单',
          bottomHelpMessage: '(签到福利|社区)自动签到时是否同时开启群和QQ白名单，关闭则仅使用QQ白名单\n注意：部分适配器可能不支持群白名单',
          component: 'Switch',
        },
        {
          field: 'white.QQ',
          label: '自动签到QQ白名单',
          bottomHelpMessage: '仅这些QQ参与(签到福利)自动签到；留空则不限制。也可用 #签到添加白名单+QQ 命令维护',
          component: 'GTags',
          componentProps: {
            allowAdd: true,
            allowDel: true,
          },
        },
        {
          field: 'white.Group',
          label: '签到白名单群',
          bottomHelpMessage: '只让这些群可用签到',
          component: 'Select',
          componentProps: {
            allowAdd: true,
            allowDel: true,
            mode: 'multiple',
            options: groupList
          }
        },
        {
          field: 'white.signPush',
          label: '自动签到推送',
          bottomHelpMessage: '米游社签到福利自动签到消息推送至群',
          component: 'Select',
          componentProps: {
            allowAdd: true,
            allowDel: true,
            mode: 'multiple',
            options: groupList
          }
        }
      ],
      // 获取配置数据方法（用于前端填充显示数据）
      getConfigData() {
        const config = getGenshinConfig()
        Object.assign(config, exchangePolicy(config), bbsSettings(config))
        return {
          api: Cfg.getConfig('api'),
          white: { exQQ: [], ...Cfg.getConfig('white') },
          config: {
            autoExchangeVerifyRole: true, autoExchangeRefreshCk: true,
            autoExchangeNotifyFailure: true, autoExchangeDebug: false,
            autoExchangeMaxAttempts: 3, autoExchangeRetryIntervals: '5,10',
            ...config,
            autoExchangeInterval: Math.max(6000, Number(config.autoExchangeInterval) || 6000)
          },
          menu: menuStore.form(),
          banuid: Cfg.getConfig('banuid')
        }
      },
      // 设置配置的方法（前端点确定后调用的方法）
      setConfigData(data, { Result }) {
        // 锅巴通常提交平铺键；同时兼容按配置组提交的前端。先校验菜单，再更新现有配置。
        const menu = Object.create(null)
        const fields = new Map()
        function collect (group, key, value) {
          if (!key || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(key) || ['prototype', 'constructor'].includes(key)) return
          if (group === 'menu') menu[key] = value
          else if (['config', 'api', 'white', 'banuid'].includes(group)) fields.set(group + '.' + key, value)
        }
        for (const [name, value] of Object.entries(data)) {
          const [group, key] = name.split('.')
          if (key) collect(group, key, value)
          else if (_.isPlainObject(value)) for (const [k, v] of Object.entries(value)) collect(group, k, v)
        }
        if (menu.reset === 'all') fields.set('config.menuTheme', 'sigewinne')
        const theme = fields.get('config.menuTheme')
        if (fields.has('config.menuTheme') && !['sigewinne', 'klee', '希格雯', '可莉'].includes(theme)) return Result.error('请选择有效的菜单背景')
        const bbsError = validateBbsFields(fields)
        if (bbsError) return Result.error(bbsError)
        // 全部校验通过后才能保存；防止一张表中前几项已经落盘，后面的退避参数才报错。
        for (const [key, spec] of Object.entries(exchangeLimits)) {
          const name = `config.${key}`
          if (!fields.has(name)) continue
          const value = exchangeLimitValue(key, fields.get(name))
          if (value === undefined) return Result.error(`${spec.label}设置无效。${spec.help}`)
          fields.set(name, value)
        }
        try {
          if (Object.keys(menu).length) menuStore.save(menu)
        } catch (err) {
          if (err instanceof MenuError) return Result.error(err.message)
          console.error('[genshin菜单] 保存失败', err)
          return Result.error('帮助菜单保存失败，请检查配置目录权限和剩余空间。')
        }
        // 先同步扩展项（可能同时更新旧版 config.yaml），再读取普通设置的最新快照。
        for (const [key, value] of fields) {
          if (key.startsWith('config.') && saveExtra(key.slice(7), value)) fields.delete(key)
        }
        // 普通设置每组只写一次，避免总开关和板块列表逐项保存时读到中间状态。
        const pending = new Map()
        let restart = false
        for (const [key, value] of fields) {
          const [group, field] = key.split('.')
          if (!pending.has(group)) pending.set(group, { config: Cfg.getConfig(group), changed: false })
          const entry = pending.get(group)
          const config = entry.config
          if (_.isEqual(config[field], value)) continue
          if (key === 'config.bbsSignTime') restart = true
          config[field] = value
          entry.changed = true
        }
        for (const [group, entry] of pending) if (entry.changed) Cfg.setConfig(group, entry.config)
        return Result.ok({}, restart ? '保存成功，请重启云崽使新的社区签到时间生效。' : '保存成功~')
      },
    },
  }
}
