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
  assert.deepEqual(files, original)
  assert.equal(setConfigData({ 'config.autoExchangeDebug': true, config: { autoExchangeNotifyFailure: false } }, context), true)
  assert.deepEqual(files.config, original.config)
  assert.deepEqual(files.genshinExtra, { ...original.genshinExtra, autoExchangeDebug: true, autoExchangeNotifyFailure: false })
})
