import { isDeepStrictEqual } from 'node:util'
import Cfg from './Cfg.js'

const file = 'genshinExtra'
const isExtra = key => key === 'menuTheme' || key.startsWith('autoExchange')

function readExtra () {
  try {
    return Cfg.getConfig(file) || {}
  } catch (error) {
    // 热加载可能早于 index.js 首次复制模板。损坏的 YAML 不允许用默认值覆盖。
    if (error?.code !== 'ENOENT') throw error
    return Cfg.getdef(file) || {}
  }
}

// 原配置升级时只保留上游模板已有的字段。将自定义项单独保存，兼容旧配置和旧锅巴字段。
export function getGenshinConfig (syncLegacy = false) {
  const base = Cfg.getConfig('config')
  const extra = readExtra()
  if (syncLegacy) {
    let changed = false
    for (const [key, value] of Object.entries(base)) {
      if (isExtra(key) && !isDeepStrictEqual(extra[key], value)) {
        extra[key] = value
        changed = true
      }
    }
    if (changed) Cfg.setConfig(file, extra)
  }
  return { ...extra, ...base }
}

// 保持既有 config.yaml 的手工设置有效，不往上游配置内新增扩展键。
export function saveExtra (key, value) {
  if (!isExtra(key)) return false
  const extra = readExtra()
  const base = Cfg.getConfig('config')
  if (Object.hasOwn(base, key) && !isDeepStrictEqual(base[key], value)) {
    base[key] = value
    Cfg.setConfig('config', base)
  }
  if (!isDeepStrictEqual(extra[key], value)) {
    extra[key] = value
    Cfg.setConfig(file, extra)
  }
  return true
}
