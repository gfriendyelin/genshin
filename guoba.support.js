import { supportGuoba as baseSupport } from './guoba.base.js'
import { menuStore } from './model/menu/store.js'
import { MenuError } from './model/menu/settings.js'

// 原有业务配置与菜单共用一个锅巴提交接口。恢复菜单时不把整张旧表单写回业务配置。
export function supportGuoba () {
  const support = baseSupport()
  Object.assign(support.pluginInfo, { title: '原神', description: '配置原神的帮助菜单、体力、签到、兑换等功能' })
  const info = support.configInfo
  const save = info.setConfigData
  info.setConfigData = (data, context) => {
    const reset = data['menu.reset'] ?? data.menu?.reset
    if (!reset || reset === 'none') return save(data, context)
    try {
      menuStore.save({ reset, revision: data['menu.revision'] ?? data.menu?.revision })
      return context.Result.ok({}, '已恢复菜单，请刷新锅巴。其他编辑未保存。')
    } catch (err) {
      return context.Result.error(err instanceof MenuError ? err.message : '恢复失败，请检查菜单文件及备份目录权限。')
    }
  }
  return support
}
