import plugin from '../../../lib/plugins/plugin.js'
import Cfg from '../model/Cfg.js'
import { getGenshinConfig } from '../model/GenshinExtras.js'
import { buildMenu, textMenu } from '../model/menu/menu.js'
import { menuStore } from '../model/menu/store.js'

export class GenshinMenu extends plugin {
  constructor () {
    super({
      name: 'genshin·功能菜单',
      dsc: '插件指令分类、游戏前缀和功能状态',
      event: 'message',
      priority: (Number(Cfg.getConfig('config').priority) || 0) - 1,
      // TRSS 缓存插件实例；getter 确保保存后连旧实例也使用新触发词。
      rule: [{ get reg () { return menuStore.active().reg }, fnc: 'showMenu' }]
    })
  }

  async showMenu (e = this.e) {
    const page = buildMenu(e, getGenshinConfig(), menuStore.active())
    if (!page) return false
    if (page.error) return e.reply(page.error)
    let image
    try {
      const render = this.renderImg?.bind(this) || e.runtime?.render?.bind(e.runtime)
      if (render) image = await render('genshin', 'genshinMenu/menu', page, { retType: 'base64', scale: 1 })
    } catch (error) {
      logger.warn(`[genshin菜单] 图片渲染失败：${error.message}`)
    }
    const body = image || textMenu(page)
    if (typeof segment !== 'undefined' && typeof segment.button === 'function') {
      try {
        const rows = []
        for (let i = 0; i < page.buttons.length; i += 3) {
          rows.push(page.buttons.slice(i, i + 3).map(item => ({
            text: item.id === '0' ? '返回首页' : item.title,
            callback: item.command
          })))
        }
        const buttons = segment.button(...rows)
        if (buttons) {
          const result = await e.reply([body, buttons])
          if (result !== false) return result
        }
      } catch (error) {
        logger.warn(`[genshin菜单] 导航按钮不可用：${error.name}`)
      }
    }
    try {
      const sent = await e.reply(body)
      if (!image || sent !== false) return sent
    } catch (error) {
      if (!image) throw error
    }
    return e.reply(textMenu(page))
  }
}
