import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { fileURLToPath } from 'node:url'
import YAML from 'yaml'
import { compileMenu } from './menu.js'
import { editMenu, menuDiff, MenuError, restoreMenu } from './settings.js'

// 一次提交只替换一个文件。成功后交换快照，消息匹配时不读磁盘。
export function createMenuStore (file) {
  let current, revision, broken = false
  function load () {
    try {
      let saved
      try {
        saved = YAML.parse(fs.readFileSync(file, 'utf8'), { maxAliasCount: 0 })
      } catch (err) {
        if (err.code !== 'ENOENT') throw err
        saved = { version: 1, revision: 0, changes: {} }
      }
      if (saved?.version !== 1 || !Number.isSafeInteger(saved.revision) || !saved.changes) throw new Error('版本或格式不正确')
      current = compileMenu(restoreMenu(saved.changes))
      revision = saved.revision
      broken = false
    } catch (err) {
      // 不在损坏时回到完全公开的默认菜单，也不自动覆盖已有文件。
      if (!broken) console.warn('[genshin菜单] 无法读取 helpMenu.yaml，保留上次有效配置：', err.message)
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
    const next = editMenu(cfg, input)
    if (isDeepStrictEqual(cfg, next)) return
    if (input.revision != null && String(input.revision) !== String(revision)) {
      throw new MenuError('菜单已在其他页面更新，请刷新后再编辑。')
    }
    const snapshot = compileMenu(next)
    const content = YAML.stringify({ version: 1, revision: revision + 1, changes: menuDiff(next) }, { lineWidth: 0 })
    if (!isDeepStrictEqual(restoreMenu(YAML.parse(content).changes), next)) {
      throw new MenuError('无法保留当前排序，请给同类条目填写不同的排序值后重试。')
    }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const temp = `${file}.${randomUUID()}.tmp`
    try {
      fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600 })
      fs.renameSync(temp, file)
    } catch (err) {
      if (err.code !== 'EEXIST') fs.rmSync(temp, { force: true })
      throw err
    }
    current = snapshot
    revision++
  }
  return { form, save, active: () => current || load() }
}

export const menuStore = createMenuStore(fileURLToPath(new URL('../../config/helpMenu.yaml', import.meta.url)))
