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

async function palette (sharp, input, width) {
  const output = await sharp(input, { limitInputPixels: 40_000_000 })
    .resize({ width, withoutEnlargement: true })
    .png({ palette: true, colours: 256, dither: 0, effort: 1, compressionLevel: 6 }).toBuffer()
  return output.length < input.length ? output : input
}

export function createMenuImages (name, template, {
  dir = fileURLToPath(new URL(`../../../data/menu-images/${name}/`, import.meta.url)),
  loadSharp = () => import('sharp').then(mod => mod.default),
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
  let codec, started = false, busy = 0, queued = 0, background = Promise.resolve()

  // saveId 不是页面内容（如原神首页不显示群订阅状态）。权限筛选已在构建 page 时完成。
  function fingerprint (page, mode, width) {
    const art = page.theme === 'klee' ? 'klee' : 'sigewinne'
    const resourcesVersion = [...files, new URL(`${folder}/${art}.webp`, resources)].map(stamp)
    const view = { ...page, saveId: undefined }
    return createHash('sha256').update(JSON.stringify(['menu-v2', name, mode, width, resourcesVersion, view])).digest('hex')
  }

  async function get (page, settings, render, warming = false) {
    const cfg = imageSettings(settings)
    cache.configure(cfg)
    let mode = cfg.imageCompress ? cfg.imageMode : 'lossless'
    if (mode === 'smart') {
      codec ??= Promise.resolve().then(loadSharp).catch(err => { warn('未加载 sharp，使用原图 PNG 缓存', err); return null })
      if (!(await codec)) {
        // sharp 是可选依赖。没有它时仍让渲染器尝试输出 JPEG，不能静默退回到每次都发送原图。
        mode = 'fast'
        warn('未加载 sharp，智能高清改用渲染器 JPEG 回退')
      }
    }
    const key = fingerprint(page, mode, cfg.imageWidth)
    // 用户搜索结果不写本插件的磁盘缓存。
    const disk = cfg.imageDisk && page.id !== 'search'
    const flight = `${key}:${cfg.imageMemory}:${disk}`
    if (cfg.imageMerge && pending.has(flight)) return pending.get(flight)

    async function run () {
      const hit = await cache.get(key, disk)
      if (hit || !render) return hit
      const data = { ...page, saveId: 'menu-' + key.slice(0, 32), imageWidth: cfg.imageWidth }
      if (mode === 'fast') Object.assign(data, { imgType: 'jpeg', quality: 90 })
      const raw = await render(name, template, data, { retType: 'base64', scale: 1 })
      const input = extract(raw)
    if (!input) {
      warn('渲染器返回的不是可处理的单张 PNG/JPEG，按原结果发送')
      return raw
    }
      const convert = async () => {
        if (mode !== 'smart' || input[0] !== 0x89) return { data: input, cacheable: true }
        try { return { data: await palette(await codec, input, cfg.imageWidth), cacheable: true } } catch (err) {
          warn('图片压缩失败，使用原图', err)
          // 不把压缩失败的原图写进 smart 缓存，否则修好依赖后仍会一直命中失败结果。
          return { data: input, cacheable: false }
        }
      }
      const converted = await convert()
      // 先完成压缩再发送。之前这里直接返回 input，导致用户第一次、并发中的请求必定收到原图。
      if ((!cfg.imageMemory && !disk) || !converted.cacheable) return converted.data
      const write = Promise.resolve(cache.put(key, converted.data, disk)).catch(err => warn('图片缓存写入失败', err))
      background = Promise.all([background, write]).then(() => {})
      finish = write
      return converted.data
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
          if (readConfig() !== cfg) break // 锅巴热更新后不再预热旧快照
          if (!busy && !queued) await get(page, cfg, runtime.render.bind(runtime), true)
          await delay(1200, undefined, { ref: false })
        }
      } catch (err) { warn('跳过预生成，实际请求时再渲染', err) }
    }, name === 'genshin' ? 12000 : 24000)
    timer.unref?.()
  }
  return { get, preload, async flush () { await background; await cache.flush() } }
}
