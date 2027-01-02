'use strict'
// 「复制作品信息的格式」的旧设置迁移（src/ts/setting/ConvertOldSettings.ts 的 convertString）：
// 1. 旧设置里的换行标记 {n} 会转换成真正的换行符
// 2. 来自配置文件的 CRLF / CR 会统一成 LF
// 3. 不属于换行标记的花括号内容（如 {name}）不会被误替换
// 4. 其它设置项的转换不受影响
// 5. 旧设置名 widthTag（with 的拼写错误）会迁移到 withTag，且旧值仍然能转换
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { test } = require('node:test')
const ts = require('typescript')

/** 编译真实源码（这个模块没有外部依赖） */
function loadModule(file, globals = {}) {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'src/ts', file),
    'utf8'
  )
  const code = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText
  const exports = {}
  vm.runInNewContext(code, { exports, console, ...globals }, { filename: file })
  return exports
}

const { convertOldSettings } = loadModule('setting/ConvertOldSettings.ts')

/** 按设置项的方式转换一次 */
function convert(format) {
  return convertOldSettings.convertString('copyWorkInfoFormat', format)
}

test('把旧设置里的 {n} 转换成换行符', () => {
  assert.equal(
    convert('id: {id}{n}title: {title}{n}tags: {tags}'),
    'id: {id}\ntitle: {title}\ntags: {tags}'
  )
})

test('把 CRLF 和 CR 统一成 LF', () => {
  assert.equal(convert('a\r\nb\rc\nd'), 'a\nb\nc\nd')
  // 旧标记和 Windows 换行混在一起时也能正确处理
  assert.equal(convert('a{n}b\r\nc'), 'a\nb\nc')
})

test('已经是换行符的设置不会被改动', () => {
  const format = 'id: {id}\ntitle: {title}'
  assert.equal(convert(format), format)
})

test('不会误替换其它花括号内容', () => {
  // {name} 不是 {n}，{n2} 也不是
  assert.equal(convert('{name}{n2}{n}'), '{name}{n2}\n')
})

test('其它设置项的转换不受影响', () => {
  // 旧的单选值仍然会转换成新的设置值
  assert.equal(convertOldSettings.convertString('ratio', '1'), 'horizontal')
  assert.equal(convertOldSettings.convertString('userSetLang', '0'), 'zh-cn')
  // 已经是新值的不会被改动
  assert.equal(convertOldSettings.convertString('ratio', 'square'), 'square')
  // 无关的设置项原样返回
  assert.equal(convertOldSettings.convertString('tagsSeparator', ','), ',')
})

test('withTag 的旧值转换成新的语义值', () => {
  // 最早的值：1 / -1
  assert.equal(convertOldSettings.convertString('withTag', '1'), 'origin')
  assert.equal(convertOldSettings.convertString('withTag', '-1'), 'none')
  // 上一版的值：yes 对应“添加作品的原始标签”，no 对应“不添加”
  assert.equal(convertOldSettings.convertString('withTag', 'yes'), 'origin')
  assert.equal(convertOldSettings.convertString('withTag', 'no'), 'none')
  // 已经是新值的不被改动
  assert.equal(convertOldSettings.convertString('withTag', 'origin'), 'origin')
  assert.equal(convertOldSettings.convertString('withTag', 'transl'), 'transl')
  assert.equal(convertOldSettings.convertString('withTag', 'none'), 'none')
})

test('旧的设置名 widthTag 迁移到 withTag（with 曾经被拼错）', () => {
  // 改名后，老用户本地存储 / 导入的配置文件里的 widthTag 要写到新设置项上
  assert.equal(convertOldSettings.convertKey('widthTag'), 'withTag')
  // 已经是新名字的原样返回
  assert.equal(convertOldSettings.convertKey('withTag'), 'withTag')
  // 无关的设置名不受影响
  assert.equal(convertOldSettings.convertKey('restrict'), 'restrict')

  // 按 setSetting 的实际顺序：先改键名，再用新的键名转换旧值
  // （所以 stringSettingsMap 里必须写成 withTag，写成 widthTag 就转换不到）
  const key = convertOldSettings.convertKey('widthTag')
  assert.equal(convertOldSettings.convertString(key, '1'), 'origin')
  assert.equal(convertOldSettings.convertString(key, 'yes'), 'origin')
})

test('其它拼错的设置名也迁移到正确的键名', () => {
  // swicth（switch）、Dealy（Delay）
  assert.equal(
    convertOldSettings.convertKey('swicthImageByKeyboard'),
    'switchImageByKeyboard'
  )
  assert.equal(
    convertOldSettings.convertKey('slowCrawlDealy'),
    'slowCrawlDelay'
  )

  // convertKey 可能被重复调用（setSetting 里还会再转一次），所以必须是幂等的
  assert.equal(
    convertOldSettings.convertKey('switchImageByKeyboard'),
    'switchImageByKeyboard'
  )
  assert.equal(
    convertOldSettings.convertKey('slowCrawlDelay'),
    'slowCrawlDelay'
  )
})

const oldArtworkRule = 'pixiv/{user}-{user_id}/{id}-{title}'
const newArtworkRule = '{user}-{title} [[{id}]]'

test('旧规则仍生效时，候选列表已有新规则也要迁移', () => {
  const data = {
    userSetName: oldArtworkRule,
    namingRuleList: [newArtworkRule, 'custom/{id}', oldArtworkRule],
    noSerialNo: false,
    noSerialNoForMultiImg: true,
    serialNoStart: 1,
    zeroPadding: true,
  }
  convertOldSettings.migrateArtworkNameRule(
    data,
    oldArtworkRule,
    newArtworkRule
  )
  assert.equal(data.userSetName, newArtworkRule)
  assert.equal(
    JSON.stringify(data.namingRuleList),
    JSON.stringify([newArtworkRule, 'custom/{id}'])
  )
  assert.equal(data.noSerialNo, true)
  assert.equal(data.noSerialNoForSingleImg, true)
  assert.equal(data.noSerialNoForMultiImg, false)
  assert.equal(data.serialNoStart, 0)
  assert.equal(data.zeroPadding, false)
  assert.equal(data.artworkNameRuleMigrated, true)
})

test('迁移各页面旧内置规则，保留自定义和 Pixivision 规则', () => {
  const data = {
    userSetName: 'custom/{id}',
    setNameRuleForEachPageType: true,
    namingRuleList: [newArtworkRule],
    nameRuleForEachPageType: {
      bookmark: 'pixiv/{page_tag}/{user}-{user_id}/{id}-{title}',
      rank: 'pixiv/{page_title}/{rank}-{id}-{title}',
      series:
        'pixiv/{user}-{user_id}/{series_title}/{series_order}-{title}-{id}',
      contest: 'pixiv/{page_title}/{user}-{user_id}/{id}-{title}',
      custom: 'pixiv/custom/{id}',
      pixivision: 'pixivision/{page_title}/{id}',
    },
    artistBackupFolder: 'temp/pixiv',
    artistBackup: true,
  }
  convertOldSettings.migrateArtworkNameRule(
    data,
    oldArtworkRule,
    newArtworkRule
  )
  for (const key of ['bookmark', 'rank', 'series', 'contest']) {
    assert.equal(data.nameRuleForEachPageType[key], newArtworkRule)
  }
  assert.equal(data.userSetName, 'custom/{id}')
  assert.equal(data.nameRuleForEachPageType.custom, 'pixiv/custom/{id}')
  assert.equal(
    data.nameRuleForEachPageType.pixivision,
    'pixivision/{page_title}/{id}'
  )
  assert.equal(data.artistBackupFolder, 'temp/pixiv')
  assert.equal(data.artistBackup, true)
})

test('迁移完成后用户再次选择的规则不被改写', () => {
  const data = {
    userSetName: oldArtworkRule,
    namingRuleList: [oldArtworkRule],
    artworkNameRuleMigrated: true,
  }
  const before = JSON.stringify(data)
  convertOldSettings.migrateArtworkNameRule(
    data,
    oldArtworkRule,
    newArtworkRule
  )
  assert.equal(JSON.stringify(data), before)
})

const forkPolicy = loadModule('setting/ForkSettingsPolicy.ts')

test('fork 固定命名与保存路径：旧配置、手动修改、导入和标签页同步均不能绕过', async () => {
  const old = {
    artworkNameRuleMigrated: true,
    userSetName: 'custom/pixiv/{id}',
    setNameRuleForEachPageType: true,
    UseDifferentNameRuleIfWorkHasTagSwitch: true,
    rememberTheLastSaveLocation: true,
    noSerialNo: false,
    noSerialNoForSingleImg: false,
    noSerialNoForMultiImg: true,
    serialNoStart: 1,
    zeroPadding: true,
    exportIDList: true,
    saveMetaType0: true,
    artistBackup: true,
    artistBackupFolder: 'temp/pixiv',
    downloadThread: 2,
  }
  const on = {}
  let sync
  const noop = () => {}
  const EVT = { list: new Proxy({}, { get: (_, key) => key }), fire: noop }
  const imports = {
    'webextension-polyfill': {
      storage: {
        local: {
          async get() {
            return { xzSetting: old }
          },
        },
        onChanged: {
          addListener: (fn) => {
            sync = fn
          },
        },
      },
    },
    '../EVT': { EVT },
    '../utils/Utils': {
      Utils: {
        deepCopy: structuredClone,
        debounce: () => noop,
        loadJSONFile: async () => ({
          ...old,
          artistBackup: false,
          downloadThread: 3,
        }),
      },
    },
    './ConvertOldSettings': { convertOldSettings },
    './ForkSettingsPolicy': forkPolicy,
    '../Config': {
      Config: {
        settingStoreName: 'xzSetting',
        defaultNameRuleForArtwork: newArtworkRule,
        oldDefaultNameRuleForArtwork: oldArtworkRule,
        defaultNameRuleForNovel: '{follow_artwork}',
        downloadThreadMax: 6,
      },
    },
    '../PageType': { PageName: new Proxy({}, { get: (_, key) => key }) },
    '../utils/SecretSignal': { secretSignal: { register: noop } },
    '../PPDTask': { ppdTask: { register: noop } },
    '../Toast': { toast: { success: noop } },
    '../Language': { lang: { transl: (key) => key } },
  }
  const { settings, setSetting } = loadModule('setting/Settings.ts', {
    require: (name) => imports[name] || {},
    window: {
      addEventListener: (name, fn) => {
        on[name] = fn
      },
    },
  })
  await Promise.resolve()
  const check = () => {
    assert.equal(settings.userSetName, newArtworkRule)
    assert.equal(settings.setNameRuleForEachPageType, false)
    assert.equal(settings.UseDifferentNameRuleIfWorkHasTagSwitch, false)
    assert.equal(settings.rememberTheLastSaveLocation, false)
    assert.equal(settings.noSerialNo, true)
    assert.equal(settings.noSerialNoForSingleImg, true)
    assert.equal(settings.noSerialNoForMultiImg, false)
    assert.equal(settings.serialNoStart, 0)
    assert.equal(settings.zeroPadding, false)
    assert.equal(settings.exportIDList, false)
    assert.equal(settings.saveMetaType0, false)
    assert.equal(settings.artistBackup, true)
    assert.equal(settings.artistBackupFolder, 'temp/pixiv')
  }
  check()
  for (const [key, value] of Object.entries(old)) setSetting(key, value)
  check()
  sync({ xzSetting: { newValue: old } }, 'local')
  check()
  on.importSettings()
  for (let i = 0; i < 5; i++) await Promise.resolve()
  check()
  assert.equal(settings.downloadThread, 3, '保留日常设置和导入功能')
})

test('fork 隐藏设置不被重新显示或放进首页置顶区，Artist 自動保全仍可操作', () => {
  const EVT = { list: new Proxy({}, { get: (_, key) => key }) }
  const globals = { window: { addEventListener() {} } }
  const settings = { pinnedOptionsV2: [34, 60, 118] }
  const { optionConfigs } = loadModule('setting/OptionConfigs.ts', {
    ...globals,
    require: (name) =>
      ({ '../EVT': { EVT }, './Settings': { settings } })[name] || {},
  })
  const options = optionConfigs.options.map((option) => ({
    dataset: { no: String(option.no) },
    style: {},
  }))
  const byNo = new Map(
    options.map((element) => [Number(element.dataset.no), element])
  )
  const { hideOptions } = loadModule('setting/HideOptions.ts', {
    ...globals,
    require: (name) =>
      ({
        '../EVT': { EVT },
        '../Config': { Config: { mobile: false } },
        '../PageType': { pageType: { type: 1, list: { Pixivision: 2 } } },
        '../Tools': { Tools: { getOption: (_, no) => byNo.get(no) } },
        './OptionConfigs': { optionConfigs },
        './ForkSettingsPolicy': forkPolicy,
      })[name] || {},
  })
  hideOptions.init(options)
  for (const no of forkPolicy.forkHiddenOptionNos) {
    assert.equal(byNo.get(no)?.style.display, 'none', `隐藏设置 ${no}`)
  }
  hideOptions.showOption([34, 60])
  assert.equal(byNo.get(34).style.display, 'none')
  assert.equal(byNo.get(60).style.display, 'none')
  for (const no of [3, 32, 56, 62, 75, 118])
    assert.equal(byNo.get(no).style.display, 'flex')

  const pinned = []
  const canonical = { append() {} }
  const containers = new Map(
    optionConfigs.options.map((o) => [
      `${o.categoryLevel1}__${o.categoryLevel2}`,
      canonical,
    ])
  )
  const section = { root: { style: {} } }
  const { SettingsPanelPlacement } = loadModule(
    'setting/SettingsPanelPlacement.ts',
    {
      require: (name) =>
        ({
          './OptionConfigs': { optionConfigs },
          './ForkSettingsPolicy': forkPolicy,
          './Settings': { settings },
        })[name] || {},
    }
  )
  const placement = new SettingsPanelPlacement({
    optionElements: byNo,
    canonicalContainers: containers,
    homePinnedContent: { append: (el) => pinned.push(Number(el.dataset.no)) },
    foldableSections: new Map([['home__pinnedOptions', section]]),
    makeSectionKey: (a, b) => `${a}__${b}`,
    resetSearchHighlight() {},
  })
  placement.placeOptionsToDefaultContainers(true)
  assert.deepEqual(pinned, [118])
  placement.updatePinnedSectionVisibility()
  assert.equal(section.root.style.display, 'block')
  settings.pinnedOptionsV2 = [34, 60]
  placement.updatePinnedSectionVisibility()
  assert.equal(section.root.style.display, 'none')
})
