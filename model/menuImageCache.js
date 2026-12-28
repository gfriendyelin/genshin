import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const MB = 1024 * 1024
const WEEK = 7 * 86400_000
const filePattern = /^[a-f0-9]{64}\.img$/
const tempPattern = /^[a-f0-9]{64}\.img\.[a-f0-9-]{36}\.tmp$/
const checksum = (key, bytes) => createHash('sha256').update(key).update(bytes).digest()

// 内存只保存图片字节，不缓存事件、用户对象、按钮、发送结果或可变消息段。
export function imageCache (dir, warn) {
  const memory = new Map()
  let bytes = 0, limit = 0, diskLimit = 0, autoClean = true, nextSweep = 0
  let queue = Promise.resolve()
  const expired = time => autoClean && Date.now() - time >= WEEK

  function drop (key) {
    const item = memory.get(key)
    if (!item) return
    bytes -= item.data.length
    memory.delete(key)
  }
  function trim () {
    while (bytes > limit) drop(memory.keys().next().value)
  }
  function keep (key, data, time = Date.now()) {
    drop(key)
    if (data.length > limit) return
    bytes += data.length
    memory.set(key, { data, time })
    trim()
  }

  // 只管理本插件目录内可识别的普通文件。容量上限独立于过期清理开关。
  async function sweep () {
    if (!diskLimit) return
    const files = []
    let total = 0
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch (err) {
      if (err.code === 'ENOENT') return
      throw err
    }
    for (const entry of entries) {
      const temp = tempPattern.test(entry.name)
      if (!entry.isFile() || (!temp && !filePattern.test(entry.name))) continue
      const file = join(dir, entry.name)
      const stat = await lstat(file).catch(() => null)
      if (!stat?.isFile()) continue
      if (temp || expired(stat.mtimeMs)) {
        if (!temp || Date.now() - stat.mtimeMs > 3600_000) await unlink(file).catch(() => {})
        continue
      }
      total += stat.size
      files.push({ file, size: stat.size, time: stat.mtimeMs })
    }
    for (const item of files.sort((a, b) => a.time - b.time)) {
      if (!diskLimit || total <= diskLimit) break
      await unlink(item.file).catch(() => {})
      total -= item.size
    }
  }
  function schedule (fn) {
    queue = queue.then(fn).catch(err => warn('磁盘缓存不可用，继续发送菜单', err))
    return queue
  }
  function configure (cfg) {
    limit = cfg.imageMemory ? cfg.imageMemoryMB * MB : 0
    trim()
    const capacity = cfg.imageDisk ? cfg.imageDiskMB * MB : 0
    if (capacity !== diskLimit || autoClean !== cfg.imageAutoClean) nextSweep = 0
    diskLimit = capacity
    autoClean = cfg.imageAutoClean
    if (Date.now() >= nextSweep) {
      nextSweep = Date.now() + 3600_000
      for (const [key, value] of memory) if (expired(value.time)) drop(key)
      if (diskLimit) schedule(sweep)
    }
  }
  async function get (key, disk) {
    const hit = memory.get(key)
    if (hit) {
      drop(key)
      if (!expired(hit.time)) {
        keep(key, hit.data, hit.time)
        return hit.data
      }
    }
    if (!disk || !diskLimit) return
    const file = join(dir, key + '.img')
    try {
      const stat = await lstat(file)
      if (!stat.isFile() || stat.size <= 32 || stat.size > diskLimit || expired(stat.mtimeMs)) return
      const buf = await readFile(file)
      const data = buf.subarray(32)
      if (!checksum(key, data).equals(buf.subarray(0, 32))) return
      keep(key, data, stat.mtimeMs)
      return data
    } catch (err) {
      if (err.code !== 'ENOENT') warn('读取图片缓存失败，将重新生成', err)
    }
  }
  function put (key, data, disk) {
    keep(key, data)
    if (!disk || !diskLimit || data.length + 32 > diskLimit) return
    return schedule(async () => {
      if (data.length + 32 > diskLimit) return
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const file = join(dir, key + '.img')
      const temp = `${file}.${randomUUID()}.tmp`
      await writeFile(temp, Buffer.concat([checksum(key, data), data]), { mode: 0o600, flag: 'wx' })
      try { await rename(temp, file) } catch (err) {
        await unlink(temp).catch(() => {})
        throw err
      }
      await sweep()
    })
  }
  return { configure, get, put, flush: () => queue }
}
