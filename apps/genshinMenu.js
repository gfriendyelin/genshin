import plugin from '../../../lib/plugins/plugin.js'
import Cfg from '../model/Cfg.js'
import { getGenshinConfig } from '../model/GenshinExtras.js'
import { readExchange } from '../model/AutoExchangeSettings.js'
import { buildMenu, groupFlags, textMenu } from '../model/menu/menu.js'
import { menuStore } from '../model/menu/store.js'
import { createMenuImages, imageMessage, sentOK } from '../model/menuImages.js'

const images = createMenuImages('genshin', 'genshinMenu/menu')

export class GenshinMenu extends plugin {
  constructor () {
    super({
      name: '原神·功能菜单',
      dsc: '插件指令分类、游戏前缀和功能状态',
      event: 'message',
      priority: (Number(Cfg.getConfig('config').priority) || 0) - 1,
      // TRSS 缓存插件实例；getter 确保保存后连旧实例也使用新触发词。
      rule: [{ get reg () { return menuStore.active().reg }, fnc: 'showMenu' }]
    })
  }

  async showMenu (e = this.e) {
    let menu = menuStore.active()
    if (!menu.parse(String(e.msg || ''))) return false
    const config = { ...getGenshinConfig() }
    // 管理页和自定义条目的开关标记都以自动兑换指令实际读写的独立配置为准。
    try {
      const { enabled, times } = readExchange()
      config.autoExchangeEnable = enabled
      config.autoExchangeTimes = times
    } catch (err) {
      config.autoExchangeEnable = null
      config.autoExchangeTimes = null
      globalThis.logger?.warn?.('[原神菜单] 自动兑换配置读取失败：' + err.name)
    }
    if (e.isGroup && menu.cfg.offMode !== 'show' && [...menu.rows.values()].some(rows => rows.some(r => ['news', 'announce', 'activity'].includes(r.feature)))) {
      try {
        const { default: gsCfg } = await import('../model/gsCfg.js')
        Object.assign(config, groupFlags(e, gsCfg.getConfig('mys', 'pushNews')))
      } catch (err) {
        globalThis.logger?.warn?.('[原神菜单] 群推送状态不可用：' + err.name)
      }
      menu = menuStore.active()
    }
    const page = buildMenu(e, config, menu)
    if (!page) return false
    if (page.error) return e.reply(page.error)
    let image
    try {
      const render = e.runtime?.render?.bind(e.runtime) || this.renderImg?.bind(this)
      image = await images.get(page, menu.cfg, render)
    } catch (error) {
      globalThis.logger?.warn?.(`[原神菜单] 图片渲染失败：${error.message}`)
    }
    const body = () => image ? imageMessage(image) : textMenu(page)
    if (page.buttons.length && typeof segment !== 'undefined' && typeof segment.button === 'function') {
      try {
        const rows = []
        for (let i = 0; i < page.buttons.length; i += page.buttonColumns) {
          rows.push(page.buttons.slice(i, i + page.buttonColumns).map(item => ({ text: item.title, callback: item.command })))
        }
        const buttons = segment.button(...rows)
        if (buttons) {
          const result = await e.reply([body(), buttons])
          if (sentOK(result)) return result
        }
      } catch (error) {
        globalThis.logger?.warn?.(`[原神菜单] 导航按钮不可用：${error.name}`)
      }
    }
    try {
      const sent = await e.reply(body())
      if (!image || sentOK(sent)) return sent
    } catch (error) {
      if (!image) throw error
    }
    return e.reply(textMenu(page))
  }
}
