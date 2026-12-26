'use strict'
// 这个 fork 不显示更新说明、赞助提示、推广入口，也不自动弹出帮助信息。
// 合并上游更新时，这些入口很容易被重新带回来，所以在这里检查。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const ts = require('typescript')

const SRC = path.join(__dirname, '..', 'src', 'ts')
const read = (file) => fs.readFileSync(path.join(SRC, file), 'utf8')

/** 从入口文件开始，收集所有会被打包的本地 ts 模块 */
function collectModules(entry) {
  const visited = new Set()
  const queue = [path.join(SRC, entry)]
  while (queue.length > 0) {
    const file = queue.pop()
    if (visited.has(file)) {
      continue
    }
    visited.add(file)
    const { importedFiles } = ts.preProcessFile(fs.readFileSync(file, 'utf8'))
    for (const { fileName } of importedFiles) {
      const target = path.resolve(path.dirname(file), fileName + '.ts')
      if (fileName.startsWith('.') && fs.existsSync(target)) {
        queue.push(target)
      }
    }
  }
  return new Set([...visited].map((file) => path.basename(file, '.ts')))
}

test('前台入口不会加载更新说明、赞助提示、检查新版本的模块', () => {
  const modules = collectModules('content.ts')
  // 确认依赖收集本身是有效的
  assert.ok(modules.has('SettingsPanelHelp'))
  for (const name of [
    'ShowWhatIsNew',
    'RequestSponsorship',
    'CheckNewVersion',
  ]) {
    assert.ok(!modules.has(name), name + ' 不应该被加载')
  }
})

test('设置面板里没有赞助、推广、最近更新的入口', () => {
  const help = read('setting/SettingsPanelHelp.ts')
  for (const id of ['recentUpdates', 'sponsorship', 'fanbox', 'airport']) {
    assert.ok(!help.includes(`'${id}'`), '帮助页面里不应该有 ' + id)
  }
  assert.doesNotMatch(read('setting/SettingsPanelShell.ts'), /sponsor|_赞助/i)
})

test('一次性的帮助信息不会弹出消息框，也不会修改设置', () => {
  const { outputText } = ts.transpileModule(read('ShowOneTimeMsg.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  })
  const exports = {}
  // 不提供任何依赖：如果这个模块重新开始使用 msgBox 或 setSetting，这里就会报错
  new Function('exports', 'require', outputText)(exports, (name) => {
    assert.fail('不应该依赖 ' + name)
  })
  exports.showOneTimeMsg.show('tipHowToUse', 'msg')
  exports.showOneTimeMsg.showList([{ key: 'tipAltSToSelectWork', msg: 'msg' }])
})

test('保留旧的设置项，以兼容已有的设置数据', () => {
  const settings = read('setting/Settings.ts')
  assert.match(settings, /^    whatIsNewFlag: Config\.whatIsNewFlagDefault,/m)
  assert.match(settings, /^    requestSponsorshipTime: 0,/m)
})
