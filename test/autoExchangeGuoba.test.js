import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import yaml from 'yaml'

// 只替换宿主的配置读写，测试真正的锅巴表单、配置兼容和模板。
const hooks = registerHooks({
  resolve (specifier, context, next) {
    if (!['./model/Cfg.js', './Cfg.js'].includes(specifier)) return next(specifier, context)
    const module = 'export default { getConfig:k=>structuredClone(globalThis.files[k]||{}),setConfig:(k,v)=>{globalThis.files[k]=v} }'
    return { url: 'data:text/javascript,' + encodeURIComponent(module), shortCircuit: true }
  }
})
const { supportGuoba } = await import('../guoba.support.js')
hooks.deregister()
globalThis.Bot = { uin: 'offline' }
const context = { Result: { ok: () => true, error: msg => { throw Error(msg) } } }
const limits = {
  autoExchangeSrEnable: true,
  autoExchangeServiceCooldown: true,
  autoExchangeSrInterval: 15000,
  autoExchangeBackoffMinutes: '30,60',
  autoExchangeBreakerThreshold: 3,
  autoExchangeProbe: true,
  autoExchangeLimitNotify: true,
  autoExchangeDiagnostics: true
}

test('新装模板自动兑换默认关闭、上限 3；表单仅展示生效的开关', () => {
  const template = yaml.parse(readFileSync(new URL('../defSet/genshinExtra.yaml', import.meta.url), 'utf8'))
  globalThis.files = { genshinExtra: template }
  const { schemas, getConfigData } = supportGuoba().configInfo
  const config = getConfigData().config
  assert.equal(config.autoExchangeEnable, false)
  assert.equal(config.autoExchangeMaxAttempts, 3)
  assert.equal(config.autoExchangeRetryIntervals, '5,10')
  assert.equal(config.autoExchangeDeviceAutoGenerate, false)
  assert.equal(config.autoExchangeDeviceAutoReplace, false)
  const fields = schemas.map(s => s.field).filter(Boolean)
  assert.ok(!fields.some(field => field.startsWith('config.autoExchangeDevice')))
  for (const name of ['VerifyRole', 'RefreshCk', 'NotifyFailure', 'Debug']) {
    assert.equal(fields.filter(field => field === `config.autoExchange${name}`).length, 1)
    assert.equal(config[`autoExchange${name}`], name !== 'Debug')
  }
  for (const [key, value] of Object.entries(limits)) {
    const matches = schemas.filter(item => item.field === `config.${key}`)
    assert.equal(matches.length, 1, key)
    assert.equal(template[key], value, key)
    assert.equal(config[key], value, key)
    assert.equal(matches[0].component, { boolean: 'Switch', number: 'InputNumber', string: 'Input' }[typeof value])
  }
  for (const [key, min, max] of [['autoExchangeSrInterval', 6000, 60000], ['autoExchangeBreakerThreshold', 2, 10]]) {
    const props = schemas.find(item => item.field === `config.${key}`).componentProps
    assert.deepEqual([props.min, props.max, props.precision], [min, max, 0])
  }
})

test('锅巴读取旧配置不回写；平铺和嵌套开关都能保存，手工上限和菜单不变', () => {
  globalThis.files = {
    config: { autoExchangeMaxAttempts: 2, priority: 49 },
    genshinExtra: { menuTheme: 'klee', autoExchangeDeviceAutoReplace: true, autoExchangeInterval: 5200, autoExchangeMaxAttempts: 4 }
  }
  const original = structuredClone(files)
  const { getConfigData, setConfigData } = supportGuoba().configInfo
  const config = getConfigData().config
  assert.equal(config.autoExchangeMaxAttempts, 2)
  assert.equal(config.autoExchangeInterval, 6000)
  assert.equal(config.autoExchangeVerifyRole, true)
  for (const [key, value] of Object.entries(limits)) assert.equal(config[key], value, key)
  assert.deepEqual(files, original)
  assert.equal(setConfigData({ 'config.autoExchangeDebug': true, config: { autoExchangeNotifyFailure: false } }, context), true)
  assert.deepEqual(files.config, original.config)
  assert.deepEqual(files.genshinExtra, { ...original.genshinExtra, autoExchangeDebug: true, autoExchangeNotifyFailure: false })
})

test('星铁与限流保护：旧配置优先、平铺和嵌套同时保存，关闭值保留且不污染上游配置', () => {
  globalThis.files = {
    config: { autoExchangeSrEnable: false, autoExchangeBackoffMinutes: '10,20', priority: 50 },
    genshinExtra: { menuTheme: 'klee', autoExchangeSrEnable: true, autoExchangeBackoffMinutes: '20,30', autoExchangeInterval: 50000, autoExchangeDebug: true }
  }
  const original = structuredClone(files)
  const { getConfigData, setConfigData } = supportGuoba().configInfo
  const initial = getConfigData().config
  assert.equal(initial.autoExchangeSrEnable, false)
  assert.equal(initial.autoExchangeBackoffMinutes, '10,20')
  assert.equal(initial.autoExchangeSrInterval, 15000)
  assert.equal(initial.autoExchangeInterval, 50000)
  assert.deepEqual(files, original)
  const changes = {
    autoExchangeSrEnable: true,
    autoExchangeSrInterval: 6000,
    autoExchangeBreakerThreshold: 10,
    autoExchangeBackoffMinutes: '1,1,1440',
    autoExchangeProbe: false,
    autoExchangeServiceCooldown: false,
    autoExchangeLimitNotify: false,
    autoExchangeDiagnostics: false
  }
  assert.equal(setConfigData({
    'config.autoExchangeSrEnable': true, 'config.autoExchangeBreakerThreshold': '10',
    'config.autoExchangeProbe': false, 'config.autoExchangeLimitNotify': false,
    config: { autoExchangeSrInterval: '6000', autoExchangeBackoffMinutes: ' 1，1, 1440 ', autoExchangeDiagnostics: false, autoExchangeServiceCooldown: false }
  }, context), true)
  assert.deepEqual(files.config, { ...original.config, autoExchangeSrEnable: true, autoExchangeBackoffMinutes: '1,1,1440' })
  assert.deepEqual(files.genshinExtra, { ...original.genshinExtra, ...changes })
  const current = getConfigData().config
  for (const [key, value] of Object.entries(changes)) assert.equal(current[key], value, key)
  assert.equal(current.autoExchangeDebug, true)
  assert.equal(setConfigData({ config: { autoExchangeSrInterval: 60000, autoExchangeBreakerThreshold: 2, autoExchangeBackoffMinutes: '30' } }, context), true)
  assert.deepEqual(files.genshinExtra, { ...original.genshinExtra, ...changes, autoExchangeSrInterval: 60000, autoExchangeBreakerThreshold: 2, autoExchangeBackoffMinutes: '30' })
})

test('拒绝非法开关、间隔、熔断次数和递减或空项退避，整张表在首次写入前返回错误', () => {
  globalThis.files = { config: { priority: 49 }, genshinExtra: { ...limits, autoExchangeDebug: true } }
  const original = structuredClone(files)
  const { setConfigData } = supportGuoba().configInfo
  const invalid = {
    autoExchangeSrEnable: ['false', 0, null],
    autoExchangeServiceCooldown: ['0', 1],
    autoExchangeProbe: [null, 'true'],
    autoExchangeLimitNotify: [[], {}],
    autoExchangeDiagnostics: [undefined, 'false'],
    autoExchangeSrInterval: [5999, 60001, 6000.5, NaN, Infinity, '1e4', '', false, [6000]],
    autoExchangeBreakerThreshold: [1, 11, 2.1, '3.5', null, true, [3]],
    autoExchangeBackoffMinutes: ['', '  ', '0', '1441', '-1', '3.5', '1e2', ',30', '30,', '30,,60', '30,  ,60', '60,30', 30, [30, 60], null]
  }
  for (const [key, values] of Object.entries(invalid)) {
    for (const value of values) {
      const data = { 'config.priority': 51, 'config.autoExchangeDebug': false, config: { [key]: value } }
      assert.throws(() => setConfigData(data, context), /设置无效/, key)
      assert.deepEqual(files, original, key)
    }
  }
})

test('手工配置中的异常保护参数回退为面板默认值，只读取不改写文件', () => {
  globalThis.files = { config: {}, genshinExtra: { autoExchangeSrInterval: 'oops', autoExchangeBackoffMinutes: '60,2', autoExchangeBreakerThreshold: 0, autoExchangeProbe: null } }
  const original = structuredClone(files)
  const { config } = supportGuoba().configInfo.getConfigData()
  for (const [key, value] of Object.entries(limits)) assert.equal(config[key], value, key)
  assert.deepEqual(files, original)
})
