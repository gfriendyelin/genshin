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
  const [name] = await readdir(join(dir, 'klee'))
  assert.match(name, /^1-[a-f0-9]{64}-[a-f0-9]{32}\.png$/)
  const index = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'))
  assert.equal(Object.values(index)[0].name, name)
  assert.deepEqual(await create().get(view, orig, render), png)
  assert.equal(count, 1)
  const file = join(dir, 'klee', name)
  const damaged = Buffer.from(png)
  damaged[40] ^= 1
  await writeFile(file, damaged)
  const again = create()
  assert.deepEqual(await again.get(view, orig, render), png)
  await again.flush()
  assert.equal(count, 2)
  assert.deepEqual(await readFile(file), png)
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

test('默认和旧版智能高清直接复用同一份 1560 px 原图，包括并发与重启', async t => {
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
  const [first, user] = await Promise.all([app.get(view, legacy, render), app.get(view, {}, render)])
  await app.flush()
  assert.equal(first, png)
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

test('内存与磁盘独立限容，旧版过期开关不再生效，不删除用户图片', async t => {
  const { dir } = await fixture(t)
  const cfg = { ...imageDefaults, imageDiskMB: 1, imageMemoryMB: 1, imageAutoClean: true }
  const key = n => String(n).repeat(64)
  const mem = imageCache(dir, assert.fail)
  mem.configure(cfg)
  for (const i of [1, 2]) await mem.put(key(i), Buffer.alloc(400000, i), true)
  assert.equal((await mem.get(key(1), false))[0], 1)
  await mem.put(key(3), Buffer.alloc(400000, 3), true)
  assert.equal(await mem.get(key(2), false), undefined)
  assert.equal((await mem.get(key(1), false))[0], 1)
  const folder = join(dir, 'sigewinne')
  assert.equal((await readdir(folder)).length, 2)
  const old = (await readdir(folder))[0]
  await utimes(join(folder, old), new Date(0), new Date(0))
  await writeFile(join(folder, 'user.png'), png)
  const disk = imageCache(dir, assert.fail)
  disk.configure(cfg)
  await disk.flush()
  assert((await readdir(folder)).includes(old))
  await disk.put(key(4), Buffer.alloc(400000, 4), true)
  assert(!(await readdir(folder)).includes(old))
  assert.deepEqual(await readFile(join(folder, 'user.png')), png)
})

test('跨重启：默认长期复用，修改时间或索引损坏不影响，资源变化只更新对应主题', async t => {
  const { dir, root, create } = await fixture(t)
  const art = join(root, 'menu/klee.webp')
  await mkdir(join(root, 'menu'))
  await writeFile(art, 'image A')
  const calls = []
  async function renderAll () {
    const app = create()
    for (const theme of ['klee', 'sigewinne']) {
      await app.get({ ...view, theme }, {}, () => { calls.push(theme); return png })
    }
    await app.flush()
  }
  await renderAll()
  const [name] = await readdir(join(dir, 'klee'))
  await utimes(join(dir, 'klee', name), new Date(0), new Date(0))
  await writeFile(join(dir, 'index.json'), '{broken')
  await utimes(art, new Date(0), new Date(0))
  await renderAll()
  assert.equal(Object.keys(JSON.parse(await readFile(join(dir, 'index.json')))).length, 2)
  await writeFile(art, 'image A')
  await renderAll()
  assert.deepEqual(calls, ['klee', 'sigewinne'])
  await writeFile(art, 'image B')
  await renderAll()
  assert.deepEqual(calls, ['klee', 'sigewinne', 'klee'])
  await writeFile(join(root, 'menu/menu.css'), 'body{color:red}')
  await renderAll()
  assert.deepEqual(calls.slice(3), ['klee', 'sigewinne'])
})

test('只更新变化的页，按钮和缓存参数不重绘；不同权限、分页不串图', async t => {
  const { create } = await fixture(t)
  const pages = [view, { ...view, id: '2' }, { ...view, role: 'master' }, { ...view, current: 2 }]
  const calls = []
  const render = (_, __, data) => { calls.push(data.title); return png }
  const first = create()
  for (const page of pages) await first.get(page, {}, render)
  await first.flush()
  assert.equal(calls.length, 4)
  const next = create()
  for (const page of pages) {
    await next.get({ ...page, title: page.id === '2' ? '新文案' : page.title, buttonColumns: 3, buttons: [{}] }, { imageDiskMB: 64 }, render)
  }
  await next.flush()
  assert.deepEqual(calls.slice(4), ['新文案'])
  await assert.rejects(next.get({ ...view, title: '新权限' }, {}, () => { throw Error('offline') }), /offline/)
})

test('创建实例不产生图片，只有实际请求的页面才落盘', async t => {
  const { create, dir } = await fixture(t)
  const app = create()
  await app.flush()
  await assert.rejects(readdir(dir), { code: 'ENOENT' })
  const cfg = { imagePreload: true, imageAutoClean: true }
  await app.get(view, cfg, () => png)
  await app.flush()
  assert.equal((await readdir(join(dir, 'klee'))).length, 1)
  assert.equal(await create().get({ ...view, id: '2' }, cfg), undefined)
  assert.deepEqual(await create().get(view, cfg), png)
})

test('磁盘单独启用、JPEG、不可写磁盘回退', async t => {
  const { create, dir, root } = await fixture(t)
  const jpeg = Buffer.concat([Buffer.from([255, 216]), Buffer.alloc(40), Buffer.from([255, 217])])
  const settings = { imageMode: 'fast', imageMemory: false }
  const disk = create()
  await disk.get(view, settings, () => jpeg)
  await disk.flush()
  const [name] = await readdir(join(dir, 'klee'))
  assert.match(name, /\.jpg$/)
  assert.deepEqual(await readFile(join(dir, 'klee', name)), jpeg)
  assert.deepEqual(await create().get(view, settings), jpeg)
  const file = join(root, 'no-dir')
  await writeFile(file, 'untouched')
  const app = create({ dir: file })
  assert.equal(await app.get(view, {}, () => png), png)
  await app.flush()
  assert.equal(await app.get(view, {}), png)
  assert.equal(await readFile(file, 'utf8'), 'untouched')
})
