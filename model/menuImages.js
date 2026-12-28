import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { imageCache } from './menuImageCache.js'
import { imageSettings } from './imageSettings.js'

// retType: 'base64' 在云崽内置渲染器上通常返回 segment.image(Buffer)。
// 只提取完整的单张图片，绝不打开消息段中的文件路径或网络地址。
function extract (result) {
  const item = Array.isArray(result) && result.length === 1 ? result[0] : result
  let data = item?.type === 'image' ? item.file ?? item.data?.file ?? item.data : item
  if (typeof data === 'string') {
    const raw = data.replace(/^(?:base64:\/\/|data:image\/(?:jpeg|png);base64,)/i, '')
    if (!/^(?:iVBORw0KGgo|\/9j\/)/.test(raw)) return
    data = Buffer.from(raw, 'base64')
  }
  if (!(data instanceof Uint8Array) || data.length < 32 || data.length > 16 * 1024 * 1024) return
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data)
  const png = bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' && bytes.subarray(-8).toString('hex') === '49454e44ae426082'
  const jpeg = bytes.readUInt16BE(0) === 0xffd8 && bytes.readUInt16BE(bytes.length - 2) === 0xffd9
  if (png || jpeg) return bytes
}

// 每次发送（含按钮失败后的重发）都创建新的消息段，适配器可能修改传入的 file。
export function imageMessage (image) {
  if (!Buffer.isBuffer(image)) return image
  const copy = Buffer.from(image)
  return globalThis.segment?.image ? globalThis.segment.image(copy) : copy
}

export function sentOK (result) {
  return result !== false && result != null && !result.error
}

function stamp (url) {
  try {
    const s = statSync(url, { bigint: true })
    return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
  } catch { return '-' }
}

export function createMenuImages (name, template, {
  dir = fileURLToPath(new URL(`../../../data/menu-images/${name}/`, import.meta.url)),
  resources = new URL('../resources/', import.meta.url)
} = {}) {
  const warnings = new Set()
  function warn (message, err) {
    if (warnings.has(message)) return
    warnings.add(message)
    globalThis.logger?.warn?.(`[${name}菜单] ${message} (${err?.code || err?.name || '未知'})`)
  }
  const cache = imageCache(dir, warn)
  const pending = new Map()
  const folder = template.split('/')[0]
  const files = [template + '.html', `${folder}/menu.css`, `${folder}/navigation.css`,
    ...(name === 'menu-plugin' ? [`${folder}/index.css`] : []), 'font/MiSans-Medium.ttf', 'font/HYWenHei-85W.ttf']
    .map(path => new URL(path, resources))
  let started = false, busy = 0

  // 文件名和消息按钮不参与截图；仍按权限、文案、功能状态和主题隔离。
  function fingerprint (page, mode, width) {
    const art = page.theme === 'klee' ? 'klee' : 'sigewinne'
    const resourcesVersion = [...files, new URL(`${folder}/${art}.webp`, resources)].map(stamp)
    const view = { ...page, saveId: undefined, buttons: undefined, buttonColumns: undefined }
    return createHash('sha256').update(JSON.stringify(['menu-v3', name, mode, width, resourcesVersion, view])).digest('hex')
  }

  async function get (page, settings, render, warming = false) {
    const cfg = imageSettings(settings)
    cache.configure(cfg)
    const key = fingerprint(page, cfg.imageMode, cfg.imageWidth)
    // 用户搜索结果不写本插件的磁盘缓存。
    const disk = cfg.imageDisk && page.id !== 'search'
    const flight = `${key}:${cfg.imageMemory}:${disk}`
    if (cfg.imageMerge && pending.has(flight)) return pending.get(flight)

    async function run () {
      const hit = await cache.get(key, disk)
      if (hit || !render) return hit
      // 菜单只加载本地资源。支持逐次配置的宿主等 load 即可；不改写宿主强制的等待策略。
      const data = {
        ...page, saveId: 'menu-' + key.slice(0, 32), imageWidth: cfg.imageWidth,
        imgType: 'png', pageGotoParams: { waitUntil: 'load' }
      }
      if (cfg.imageMode === 'fast') Object.assign(data, { imgType: 'jpeg', quality: 90 })
      const raw = await render(name, template, data, { retType: 'base64' })
      const input = extract(raw)
      if (!input) {
        if (raw) warn('渲染器未返回单张 PNG/JPEG，按原结果发送，不缓存')
        return raw
      }
      // 原始字节直接发送；put 同步放入内存，磁盘写入由缓存队列异步完成。
      if (cfg.imageMode === 'lossless' && input[0] !== 0x89) {
        warn('渲染器未按请求输出 PNG，本次发送实际截图，不写入无损缓存')
      } else if (cfg.imageMemory || disk) finish = cache.put(key, input, disk)
      return input
    }
    let finish
    busy++
    const task = run()
    if (cfg.imageMerge) pending.set(flight, task)
    try { return await task } finally {
      busy--
      const release = () => { if (pending.get(flight) === task) pending.delete(flight) }
      if (finish) finish.then(release)
      else release()
      if (warming) await finish
    }
  }

  // init() 不能等待浏览器启动。仅预热普通用户可见页，不伪造真实事件，不调用 reply。
  function preload (readConfig, buildPages) {
    if (started) return
    started = true
    const timer = setTimeout(async () => {
      try {
        const cfg = readConfig()
        if (!cfg.enabled || !cfg.imagePreload || !(cfg.imageMemory || cfg.imageDisk)) return
        const { default: Runtime } = await import('../../../lib/plugins/runtime.js')
        const runtime = new Runtime({})
        for (const page of buildPages(cfg)) {
          if (!page || page.error) continue
          // 用户正在请求时让出浏览器，空闲后继续预热，不跳过首页。
          while (busy && readConfig() === cfg) await delay(500, undefined, { ref: false })
          if (readConfig() !== cfg) break // 锅巴热更新后不再预热旧快照
          try { await get(page, cfg, runtime.render.bind(runtime), true) } catch (err) {
            warn('当前页预生成失败，实际请求时再渲染', err)
          }
          await delay(1200, undefined, { ref: false })
        }
      } catch (err) { warn('跳过预生成，实际请求时再渲染', err) }
    }, name === 'genshin' ? 2000 : 5000)
    timer.unref?.()
  }
  return { get, preload, flush: cache.flush }
}
