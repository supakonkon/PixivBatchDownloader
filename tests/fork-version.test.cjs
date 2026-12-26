'use strict'
// 这个 fork 的版本号格式是「{上游版本}s{自己的补丁版本}」，例如 19.7.0s1。
// manifest 的 version 只能使用数字和点，所以写成 19.7.0.1，显示用的 version_name 写成 19.7.0s1。
// 修改版本号时容易漏改其中一个，所以在这里检查两者是否一致。
const assert = require('node:assert/strict')
const { test } = require('node:test')
const manifest = require('../src/manifest.json')
const packageJSON = require('../package.json')

test('version_name 与 version、上游版本一致', () => {
  const match = manifest.version_name.match(/^(\d+\.\d+\.\d+)s([1-9]\d*)$/)
  assert.ok(match, 'version_name 的格式不对：' + manifest.version_name)
  const [, upstream, patch] = match
  assert.equal(manifest.version, `${upstream}.${patch}`)
  // package.json 保持上游的版本号
  assert.equal(packageJSON.version, upstream)
})
