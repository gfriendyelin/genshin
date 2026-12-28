import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const MB = 1024 * 1024
const themes = ['klee', 'sigewinne']
// 文件自带内容指纹和校验值。索引丢失或写入中断时从目录重建，不信任索引提供的路径。
const pattern = /^(?:home|page|[0-9-]{1,48})-([a-f0-9]{64})-([a-f0-9]{32})\.(?:png|jpg)$/
const checksum = (key, bytes) => createHash('sha256').update(key).update(bytes).digest('hex').slice(0, 32)

async function atomicWrite (file, data) {
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, data, { mode: 0o600, flag: 'wx' })
    await rename(temp, file)
  } catch (err) {
    if (err.code !== 'EEXIST') await unlink(temp).catch(() => {})
    throw err
  }
}

// 只缓存图片字节，不缓存事件、账号、按钮或可变消息段。磁盘任务按顺序提交。
export function imageCache (dir, warn) {
  const memory = new Map(), files = new Map()
  let bytes = 0, limit = 0, diskLimit = 0
  let queue = Promise.resolve()
  function schedule (fn) {
    const task = queue.then(fn).catch(err => { warn('磁盘缓存不可用，继续发送菜单', err) })
    queue = task.then(() => {}) // 磁盘独立模式下不持有上次读出的图片
    return task
  }
  function drop (key) {
    const item = memory.get(key)
    if (!item) return
    bytes -= item.length
    memory.delete(key)
  }
  function trim () {
    while (bytes > limit) drop(memory.keys().next().value)
  }
  function keep (key, data) {
    drop(key)
    if (data.length > limit) return
    bytes += data.length
    memory.set(key, data)
    trim()
  }

  async function folder (theme, create = false) {
    const path = join(dir, theme)
    if (create) await mkdir(dir, { recursive: true, mode: 0o700 })
    if (!(await lstat(dir)).isDirectory()) throw Error('缓存目录不是普通目录')
    if (create) await mkdir(path, { recursive: true, mode: 0o700 })
    if (!(await lstat(path)).isDirectory()) throw Error('主题目录不是普通目录')
    return path
  }
  async function remove (item) {
    const path = await folder(item.theme)
    await unlink(join(path, item.name)).catch(err => { if (err.code !== 'ENOENT') throw err })
  }
  async function saveIndex () {
    const entries = [...files].sort(([a], [b]) => a.localeCompare(b))
    const index = join(dir, 'index.json')
    const text = JSON.stringify(Object.fromEntries(entries), null, 2) + '\n'
    const stat = await lstat(index).catch(() => null)
    if (!stat && !entries.length) return
    if (stat?.isFile() && stat.size === Buffer.byteLength(text) && await readFile(index, 'utf8') === text) return
    await atomicWrite(index, text)
  }
  async function prune () {
    let total = 0
    for (const item of files.values()) total += item.size
    if (total <= diskLimit) return
    for (const [key, item] of [...files].sort((a, b) => a[1].time - b[1].time)) {
      if (!diskLimit || total <= diskLimit) break
      await remove(item)
      files.delete(key)
      total -= item.size
    }
  }
  // 首次使用及容量调整时核对实际文件；不读取整套图片，不扫描其他目录。
  async function scan () {
    if (!diskLimit) return
    files.clear()
    for (const theme of themes) {
      let path
      try { path = await folder(theme) } catch (err) {
        if (err.code === 'ENOENT') continue
        throw err
      }
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (!diskLimit) return
        if (!entry.isFile()) continue
        const match = pattern.exec(entry.name)
        if (!match) continue
        const [, key, hash] = match
        const stat = await lstat(join(path, entry.name)).catch(() => null)
        if (!stat?.isFile()) continue
        const item = { theme, name: entry.name, size: stat.size, time: stat.mtimeMs, hash }
        const old = files.get(key)
        if (old && old.time >= item.time) {
          await remove(item)
        } else {
          if (old) await remove(old)
          files.set(key, item)
        }
      }
    }
    await prune()
    await saveIndex()
  }
  function configure (cfg) {
    limit = cfg.imageMemory ? cfg.imageMemoryMB * MB : 0
    trim()
    const capacity = cfg.imageDisk ? cfg.imageDiskMB * MB : 0
    if (capacity !== diskLimit) {
      diskLimit = capacity
      if (diskLimit) schedule(scan)
    }
  }
  async function get (key, disk) {
    const hit = memory.get(key)
    if (hit) {
      memory.delete(key)
      memory.set(key, hit)
      return hit
    }
    if (!disk || !diskLimit) return
    return schedule(async () => {
      const item = files.get(key)
      if (!item || item.size > Math.min(diskLimit, 16 * MB)) return
      try {
        const file = join(await folder(item.theme), item.name)
        const stat = await lstat(file)
        if (!stat.isFile() || stat.size !== item.size) return
        const data = await readFile(file)
        if (checksum(key, data) !== item.hash) return
        keep(key, data)
        return data
      } catch (err) {
        if (err.code !== 'ENOENT') throw err
      }
    })
  }
  function put (key, data, disk, page = {}) {
    keep(key, data)
    if (!disk || !diskLimit || data.length > diskLimit) return
    return schedule(async () => {
      if (data.length > diskLimit || !/^[a-f0-9]{64}$/.test(key)) return
      const theme = page.theme === 'klee' ? 'klee' : 'sigewinne'
      const id = page.home ? 'home' : /^[0-9-]{1,48}$/.test(page.id) ? page.id : 'page'
      const hash = checksum(key, data)
      const name = `${id}-${key}-${hash}.${data[0] === 0xff ? 'jpg' : 'png'}`
      const path = await folder(theme, true)
      const file = join(path, name)
      await atomicWrite(file, data)
      const old = files.get(key)
      files.set(key, { theme, name, size: data.length, time: (await lstat(file)).mtimeMs, hash })
      if (old && (old.name !== name || old.theme !== theme)) await remove(old)
      await prune()
      await saveIndex()
    })
  }
  return { configure, get, put, flush: () => queue }
}
