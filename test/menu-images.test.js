import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { createMenuImages, imageMessage, sentOK } from '../model/menuImages.js'
import { imageCache } from '../model/menuImageCache.js'
import { imageDefaults } from '../model/imageSettings.js'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const view = { id: '1', title: '测试', imgType: 'png', role: 0, theme: 'klee', status: [] }
const orig = { imageMode: 'lossless' }
async function fixture (t) {
  const root = await mkdtemp(join(tmpdir(), 'help-menu-images-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const dir = join(root, 'cache')
  const create = options => createMenuImages('menu-plugin', 'menu/index', {
    dir, resources: pathToFileURL(root + '/'), ...options
  })
  return { dir, root, create }
}

test('并发合并，热命中，重启复用，损坏重建，不复用可变消息段', async t => {
  const { dir, create } = await fixture(t)
  const images = create()
  let count = 0
  const render = () => { count++; return { type: 'image', file: png } }
  const results = await Promise.all(Array.from({ length: 20 }, () => images.get(view, orig, render)))
  assert.equal(count, 1)
  await images.flush()
  globalThis.segment = { image: file => ({ type: 'image', file }) }
  t.after(() => { delete globalThis.segment })
  imageMessage(results[0]).file.fill(0)
  assert.equal(imageMessage(results[1]).file[0], 137)
  assert.deepEqual(await images.get(view, orig), png)
  const [name] = await readdir(dir)
  assert.match(name, /^[a-f0-9]{64}\.img$/)
  assert.deepEqual(await create().get(view, orig, render), png)
  assert.equal(count, 1)
  const file = join(dir, name)
  await writeFile(file, Buffer.alloc(90))
  const again = create()
  assert.deepEqual(await again.get(view, orig, render), png)
  await again.flush()
  assert.equal(count, 2)
  assert.deepEqual((await readFile(file)).subarray(32), png)
  assert.equal(sentOK({ error: ['adapter'] }), false)
})

test('同页面复用；权限、状态、文案、样式、主题、输出模式及宽度变化时失效', async t => {
  const { create, root } = await fixture(t)
  const images = create()
  const cfg = { ...orig, imageDisk: false }
  let calls = 0
  const render = (_, __, data) => { calls++; return png }
  const request = async (page = {}, opt = {}) => {
    await images.get({ ...view, ...page }, { ...cfg, ...opt }, render)
    await images.flush()
  }
  await request(); await request({ saveId: 'another' })
  await request({ buttons: [{ title: '导航' }], buttonColumns: 2 })
  assert.equal(calls, 1)
  for (const page of [{ role: 2 }, { status: ['已开启'] }, { title: '改名' }, { theme: 'sigewinne' }]) await request(page)
  await request({}, { imageWidth: 1300 }); await request({}, { imageMode: 'fast' })
  assert.equal(calls, 7)
  await mkdir(join(root, 'menu'))
  await writeFile(join(root, 'menu/index.css'), 'body{}'); await request()
  await writeFile(join(root, 'menu/klee.webp'), 'replacement'); await request()
  assert.equal(calls, 9)
})

test('仅手动选择 JPEG 才有损；双缓存关闭时仍可关闭合并', async t => {
  const { create, dir } = await fixture(t)
  const off = { imageDisk: false, imageMemory: false, imageMerge: false }
  let n = 0
  const app = create()
  const job = () => app.get(view, { ...off, imageMode: 'fast' }, (_, __, data) => {
    assert.equal(data.imgType, 'jpeg'); assert.equal(data.quality, 90); n++; return png
  })
  await Promise.all([job(), job()]); await job(); assert.equal(n, 3)
  await app.get(view, { ...off, imageCompress: false, imageMode: 'fast' }, (_, __, data) => {
    assert.equal(data.imgType, 'png'); return png
  })
  await assert.rejects(readdir(dir), { code: 'ENOENT' })
})

test('搜索只缓存原始字节到内存；失败和外部路径不缓存', async t => {
  const { dir, create } = await fixture(t)
  const app = create()
  const page = { ...view, id: 'search' }
  await assert.rejects(app.get(page, {}, () => { throw Error('offline') }), /offline/)
  const link = { type: 'image', file: 'file:///not-a-cache-target.png' }
  assert.equal(await app.get(page, {}, () => link), link)
  assert.equal(await app.get(page, {}, () => false), false)
  assert.equal(await app.get(page, {}, () => ({ type: 'image', data: { file: png } })), png)
  await app.flush()
  assert.deepEqual(await app.get(page, {}), png)
  await assert.rejects(readdir(dir), { code: 'ENOENT' })
})

test('默认和旧版智能高清直接复用同一份 1560 px 原图，包括预生成与重启', async t => {
  const { create } = await fixture(t)
  const app = create()
  let calls = 0
  const render = (name, tpl, data, opts) => {
    calls++
    assert.equal(data.imgType, 'png')
    assert.equal(data.imageWidth, 1560)
    assert.equal(data.quality, undefined)
    assert.equal(data.pageGotoParams.waitUntil, 'load')
    assert.equal(opts.retType, 'base64')
    return { type: 'image', file: png }
  }
  const legacy = { imageMode: 'smart', imageCompress: true }
  const [warm, user] = await Promise.all([app.get(view, legacy, render, true), app.get(view, {}, render)])
  assert.equal(warm, png)
  assert.equal(user, png)
  assert.deepEqual(await create().get(view, {}, render), png)
  assert.equal(calls, 1)
})

test('渲染器忽略 PNG 参数时不把 JPEG 存进无损缓存', async t => {
  const { create } = await fixture(t)
  const app = create()
  const jpeg = Buffer.concat([Buffer.from([255, 216]), Buffer.alloc(40), Buffer.from([255, 217])])
  assert.equal(await app.get(view, {}, () => jpeg), jpeg)
  await app.flush()
  assert.equal(await app.get(view, {}), undefined)
  assert.equal(await create().get(view, {}), undefined)
  assert.deepEqual(await app.get(view, {}, () => 'base64://' + png.toString('base64')), png)
  await app.flush()
})

test('LRU 和磁盘执行独立容量上限；只清理本模块的过期缓存', async t => {
  const { dir } = await fixture(t)
  const cfg = { ...imageDefaults, imageDiskMB: 1, imageMemoryMB: 1 }
  const key = n => String(n).repeat(64)
  const mem = imageCache(dir, assert.fail)
  mem.configure(cfg)
  for (const i of [1, 2]) await mem.put(key(i), Buffer.alloc(400000, i), true)
  assert.equal((await mem.get(key(1), false))[0], 1)
  await mem.put(key(3), Buffer.alloc(400000, 3), true)
  assert.equal(await mem.get(key(2), false), undefined)
  assert.equal((await mem.get(key(1), false))[0], 1)
  assert.equal((await readdir(dir)).length, 2)
  const old = (await readdir(dir))[0]
  await utimes(join(dir, old), new Date(0), new Date(0))
  await writeFile(join(dir, 'user.png'), png)
  const disk = imageCache(dir, assert.fail)
  disk.configure({ ...cfg, imageAutoClean: false })
  await disk.flush()
  assert((await readdir(dir)).includes(old))
  disk.configure(cfg); await disk.flush()
  assert(!(await readdir(dir)).includes(old))
  assert.deepEqual(await readFile(join(dir, 'user.png')), png)
})
