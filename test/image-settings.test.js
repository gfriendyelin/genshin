import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { imageDefaults } from '../model/imageSettings.js'
import { menuSchemas } from '../model/menu/guoba.js'
import { editMenu, menuDiff, MenuError, restoreMenu } from '../model/menu/settings.js'
import { createMenuStore } from '../model/menu/store.js'

const images = cfg => Object.fromEntries(Object.keys(imageDefaults).map(key => [key, cfg[key]]))

test('原神菜单：锅巴图片参数与实际默认值、选项类型及范围一致', () => {
  assert.deepEqual(imageDefaults, {
    imageMode: 'lossless', imageWidth: 1560, imageMemory: true, imageDisk: true,
    imagePreload: true, imageMerge: true, imageMemoryMB: 32, imageDiskMB: 100, imageAutoClean: true
  })
  assert.deepEqual(images(restoreMenu()), imageDefaults)
  const fields = menuSchemas().filter(s => s.field?.startsWith('menu.image'))
  const field = key => fields.find(s => s.field === 'menu.' + key)
  assert.equal(fields.length, Object.keys(imageDefaults).length)
  for (const [key, value] of Object.entries(imageDefaults)) {
    assert.equal(field(key).defaultValue, value)
    if (typeof value === 'boolean') assert.equal(field(key).component, 'Switch')
  }
  assert.deepEqual(field('imageMode').componentProps.options.map(o => o.value), ['lossless', 'fast'])
  assert.equal(field('imageCompress'), undefined)
  assert.deepEqual(field('imageWidth').componentProps.options.map(o => o.value), [1040, 1300, 1560])
  assert.deepEqual(field('imageMemoryMB').componentProps, { min: 1, max: 256, precision: 0 })
  assert.deepEqual(field('imageDiskMB').componentProps, { min: 1, max: 2048, precision: 0 })
})

test('原神菜单：旧版智能高清和关闭压缩均保留原图，明确选择 JPEG 的配置不变', () => {
  for (const patch of [{ imageMode: 'smart', imageCompress: true }, { imageMode: 'fast', imageCompress: false }]) {
    const cfg = restoreMenu(patch)
    assert.equal(cfg.imageMode, 'lossless')
    assert.deepEqual(menuDiff(cfg), {})
  }
  assert.equal(restoreMenu({ imageMode: 'fast' }).imageMode, 'fast')
  assert.throws(() => restoreMenu({ imageCompress: 'false' }), MenuError)
})

test('原神菜单：旧版 YAML 只读补默认值，差异保存、热更新、恢复与撤销', t => {
  const dir = mkdtempSync(join(tmpdir(), 'genshin-image-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'helpMenu.yaml')
  const old = 'version: 1\nrevision: 6\nchanges:\n  title: 旅行手册\n  showButtons: false\n'
  writeFileSync(file, old)
  const store = createMenuStore(file)
  const before = store.active().cfg
  assert.deepEqual(images(before), imageDefaults)
  assert.deepEqual(menuDiff(before), { title: '旅行手册', showButtons: false })
  store.save(store.form())
  assert.equal(readFileSync(file, 'utf8'), old)

  const changes = {
    imageMode: 'fast', imageWidth: 1300, imageMemory: false, imageDisk: false,
    imagePreload: false, imageMerge: false, imageMemoryMB: 256, imageDiskMB: 2048, imageAutoClean: false
  }
  store.save({ ...changes, imageWidth: '1300', imageMemoryMB: '256', revision: '6' })
  assert.deepEqual(store.active().cfg, { ...before, ...changes })
  assert.deepEqual(menuDiff(store.active().cfg), { ...menuDiff(before), ...changes })
  assert.deepEqual(createMenuStore(file).active().cfg, store.active().cfg)
  assert.equal(store.form().revision, '7')
  const saved = readFileSync(file, 'utf8')
  assert.throws(() => store.save({ imageDiskMB: 2049 }), MenuError)
  assert.equal(readFileSync(file, 'utf8'), saved)
  store.save({ reset: 'home', imageMode: 'smart' })
  assert.deepEqual(images(store.active().cfg), changes)
  store.save({ reset: 'all' })
  assert.deepEqual(images(store.active().cfg), imageDefaults)
  store.save({ reset: 'backup:1' })
  assert.deepEqual(images(store.active().cfg), changes)
})

test('原神菜单：图片参数拒绝非法档位、开关和容量，接受边界值', () => {
  const cfg = restoreMenu()
  const low = { imageMode: 'lossless', imageWidth: 1040, imageMemoryMB: 1, imageDiskMB: 1 }
  assert.deepEqual(images(editMenu(cfg, low)), { ...imageDefaults, ...low })
  for (const patch of [
    { imageMode: 'jpeg' }, { imageWidth: 1200 }, { imageWidth: [1040] }, { imageMemoryMB: 0 },
    { imageMemoryMB: 257 }, { imageMemoryMB: true }, { imageDiskMB: null }, { imageDiskMB: 1.5 },
    { imageDiskMB: 2049 }, { imageDiskMB: '1e2' }
  ]) assert.throws(() => editMenu(cfg, patch), MenuError)
  for (const [key, value] of Object.entries(imageDefaults)) {
    if (typeof value === 'boolean') assert.throws(() => restoreMenu({ [key]: 'false' }), MenuError)
  }
})
