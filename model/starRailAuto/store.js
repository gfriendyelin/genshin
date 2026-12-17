/** 五星汇总独立存储：按用户与 UID 分文件、进程内互斥、原子写入。 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { StarRailAutoError, isPlainObject } from './utils.js'

const activeLocks = new Set()

function safeSegment(value, label) {
  const text = String(value ?? '')
  if (!/^[\w-]{1,40}$/.test(text)) {
    throw new StarRailAutoError(`${label}格式异常`, { code: 'STORE_DATA', stage: 'store' })
  }
  return text
}

export function summaryFile(baseDir, userId, uid) {
  const user = safeSegment(userId, '用户标识')
  const id = String(uid ?? '')
  if (!/^\d{9}$/.test(id)) {
    throw new StarRailAutoError('UID 格式异常', { code: 'INVALID_UID', stage: 'store' })
  }
  return path.join(baseDir, user, `${id}.json`)
}

/** 完整逐抽同步状态独立于五星汇总文件，避免两套数据/状态互相覆盖。 */
export function historyStatusFile(baseDir, userId, uid) {
  const user = safeSegment(userId, '用户标识')
  const id = String(uid ?? '')
  if (!/^\d{9}$/.test(id)) {
    throw new StarRailAutoError('UID 格式异常', { code: 'INVALID_UID', stage: 'store' })
  }
  return path.join(baseDir, user, `${id}.history.json`)
}

function readJsonFile(file, uid, label) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw new StarRailAutoError(`读取${label}文件失败：${error?.message || '未知错误'}`, {
      code: 'STORE_ERROR', stage: 'store', cause: error
    })
  }
  let data
  try {
    data = JSON.parse(text)
  } catch (error) {
    throw new StarRailAutoError(`${label}文件损坏，已停止写入以保护原数据`, {
      code: 'STORE_CORRUPT', stage: 'store', cause: error
    })
  }
  if (!isPlainObject(data) || data.game !== 'sr' || String(data.uid) !== String(uid)) {
    throw new StarRailAutoError(`${label}内容与 UID 不匹配，已停止写入`, {
      code: 'STORE_CORRUPT', stage: 'store'
    })
  }
  return data
}

export function readSummary({ baseDir, userId, uid }) {
  return readJsonFile(summaryFile(baseDir, userId, uid), uid, '本地汇总')
}

export function readHistoryStatus({ baseDir, userId, uid }) {
  return readJsonFile(historyStatusFile(baseDir, userId, uid), uid, '逐抽同步状态')
}

export function writeJsonAtomic(file, data) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`
  let fd = null
  try {
    fd = fs.openSync(temp, 'w')
    fs.writeFileSync(fd, JSON.stringify(data, null, '\t'), 'utf8')
    try {
      fs.fsyncSync(fd)
    } catch { /* 个别文件系统不支持 fsync，不影响 rename 原子替换 */ }
    fs.closeSync(fd)
    fd = null
    fs.renameSync(temp, file)
  } catch (error) {
    try {
      if (fd !== null) fs.closeSync(fd)
    } catch { /* 忽略清理失败 */ }
    try {
      fs.unlinkSync(temp)
    } catch { /* 临时文件可能尚未创建 */ }
    throw new StarRailAutoError(`写入本地汇总文件失败：${error?.message || '未知错误'}`, {
      code: 'STORE_ERROR', stage: 'store', cause: error
    })
  }
}

/** 同一进程内同一文件只允许一个更新任务；写入本身为原子替换。 */
export function tryLock(key) {
  if (activeLocks.has(key)) return null
  activeLocks.add(key)
  let released = false
  return () => {
    if (released) return
    released = true
    activeLocks.delete(key)
  }
}

export function isLocked(key) {
  return activeLocks.has(key)
}
