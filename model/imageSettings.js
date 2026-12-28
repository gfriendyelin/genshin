// 两个菜单可独立安装。表单、默认值和读写校验共用同一份字段定义。
const fields = [
  {
    field: 'imageMode', label: '图片模式', defaultValue: 'lossless',
    options: [['lossless', '原图 PNG（推荐）'], ['fast', 'JPEG 90（有损）']],
    help: '默认直接使用渲染器的无损 PNG 截图，不二次转码。仅手动选择 JPEG 时使用有损格式。'
  },
  {
    field: 'imageWidth', label: '目标宽度', defaultValue: 1560,
    options: [1040, 1300, 1560].map(width => [width, `${width} px`]),
    help: '菜单按目标宽度布局，默认 1560 px。高分屏不额外放大，原图模式不二次缩放。'
  },
  { field: 'imageMemory', label: '内存缓存', defaultValue: true, help: '在内存中复用近期生成的菜单图片。' },
  { field: 'imageMemoryMB', label: '内存上限（MB）', defaultValue: 32, max: 256, help: '可填 1～256 的整数，默认 32。' },
  { field: 'imageDisk', label: '磁盘缓存', defaultValue: true, help: '在本地保存菜单图片，重启后仍可复用。' },
  { field: 'imageDiskMB', label: '磁盘上限（MB）', defaultValue: 100, max: 2048, help: '可填 1～2048 的整数，默认 100。' },
  { field: 'imagePreload', label: '菜单预生成', defaultValue: true, help: '启动后优先预热普通用户的首页和常用分类，需要开启内存或磁盘缓存。' },
  { field: 'imageMerge', label: '合并重复请求', defaultValue: true, help: '同时请求同一张菜单图片时只生成一次。' },
  { field: 'imageAutoClean', label: '自动清理过期缓存', defaultValue: true, help: '关闭后不自动清理过期缓存，内存和磁盘容量上限始终生效。' }
]

export const imageDefaults = Object.freeze(Object.fromEntries(fields.map(f => [f.field, f.defaultValue])))

export function imageSchemas (prefix = '') {
  return fields.map(({ field, label, defaultValue, options, max, help }) => {
    const base = { field: prefix + field, label, defaultValue, bottomHelpMessage: help }
    if (options) return { ...base, component: 'Select', componentProps: { options: options.map(([value, label]) => ({ value, label })) } }
    if (max) return { ...base, component: 'InputNumber', componentProps: { min: 1, max, precision: 0 } }
    return { ...base, component: 'Switch' }
  })
}

export function imageSettings (data = {}, ConfigError = Error) {
  const result = {}
  // 兼容旧配置和备份。旧版智能高清、关闭压缩都表示保留原始 PNG。
  if (data.imageCompress !== undefined && typeof data.imageCompress !== 'boolean') throw new ConfigError('图片压缩必须是开关值')
  for (const { field, label, defaultValue, options, max } of fields) {
    let value = data[field] === undefined ? defaultValue : data[field]
    if (field === 'imageMode' && value === 'smart') value = 'lossless'
    // 部分表单把整数传成字符串；不能让 true、数组或空值被隐式转成数字。
    if (typeof defaultValue === 'number' && typeof value === 'string' && /^\d+$/.test(value)) value = Number(value)
    if (options) {
      if (!options.some(([key]) => key === value)) throw new ConfigError(label + '选项无效')
    } else if (max) {
      if (!Number.isInteger(value) || value < 1 || value > max) throw new ConfigError(`${label}应为 1～${max} 的整数`)
    } else if (typeof value !== 'boolean') throw new ConfigError(label + '必须是开关值')
    result[field] = value
  }
  if (data.imageCompress === false) result.imageMode = 'lossless'
  return result
}
