import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'
import { compileMenu } from './menu.js'
import { editMenu, menuDiff, MenuError, restoreMenu } from './settings.js'

function decode (content) {
  const saved = YAML.parse(content, { maxAliasCount: 0 })
  if (![1, 2].includes(saved?.version) || !Number.isSafeInteger(saved.revision) || saved.revision < 0 || !saved.changes) throw new MenuError('菜单版本或格式不正确')
  return { cfg: restoreMenu(saved.changes), revision: saved.revision }
}
function encode (cfg, revision) {
  const content = YAML.stringify({ version: 2, revision, changes: menuDiff(cfg) }, { lineWidth: 0 })
  if (!isDeepStrictEqual(decode(content).cfg, cfg)) throw new MenuError('无法完整回读菜单，未写入。请检查排序或编号。')
  return content
}
function write (file, content) {
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600 })
    fs.renameSync(temp, file)
  } catch (err) {
    if (err.code !== 'EEXIST') fs.rmSync(temp, { force: true })
    throw err
  }
}

// 一份快照包含菜单、主题和入口，不备份任何业务配置或账号数据。
export function createMenuStore (file) {
  let current, revision, broken = false
  const backup = n => `${file}.backup-${n}`
  function load () {
    try {
      let saved
      try {
        saved = decode(fs.readFileSync(file, 'utf8'))
      } catch (err) {
        if (err.code !== 'ENOENT') throw err
        saved = { cfg: restoreMenu(), revision: 0 }
      }
      current = compileMenu(saved.cfg)
      revision = saved.revision
      broken = false
    } catch (err) {
      if (!broken) console.warn('[原神菜单] 配置异常，保留上次有效设置：', err.message)
      broken = true
      current ??= compileMenu(restoreMenu({ enabled: false }))
    }
    return current
  }
  function form () {
    const { cfg } = load()
    return { ...structuredClone(cfg), reset: 'none', revision: broken ? '配置异常，请检查 helpMenu.yaml' : String(revision) }
  }
  function save (input) {
    const { cfg } = load()
    if (broken) throw new MenuError('菜单配置损坏，未覆盖原文件。请检查 config/helpMenu.yaml 后刷新。')
    const restore = /^backup:([123])$/.exec(input.reset)
    let next
    if (restore) {
      try { next = decode(fs.readFileSync(backup(restore[1]), 'utf8')).cfg } catch { throw new MenuError('所选备份不存在或损坏，未修改菜单。') }
    } else next = editMenu(cfg, input)
    if (isDeepStrictEqual(cfg, next)) return
    if (input.revision != null && String(input.revision) !== String(revision)) throw new MenuError('菜单已更新，请刷新后再编辑。')
    const snapshot = compileMenu(next)
    const content = encode(next, revision + 1)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    if (input.reset && input.reset !== 'none') {
      // 先成功备份，再替换正式文件。相同的重复恢复不会挤掉上次的备份。
      const previous = encode(cfg, revision)
      for (const n of [2, 1]) if (fs.existsSync(backup(n))) write(backup(n + 1), fs.readFileSync(backup(n)))
      write(backup(1), previous)
    }
    write(file, content)
    current = snapshot
    revision++
  }
  return { form, save, active: () => current || load() }
}
export const menuStore = createMenuStore(fileURLToPath(new URL('../../config/helpMenu.yaml', import.meta.url)))
