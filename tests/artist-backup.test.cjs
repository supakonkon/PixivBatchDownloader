'use strict'
// 画师自动保全：用真实的巡回与迁移逻辑，只替换浏览器、网络和文件下载。
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { test } = require('node:test')
const ts = require('typescript')

const artist = 42
const updated = '2026-12-25T00:00:00Z'
const date = Date.parse(updated) / 1000
const ids = ['105', '104']

function work(id, aiType = 2) {
  return {
    title: `work-${id}`,
    userName: 'Artist',
    createDate: updated,
    updateDate: updated,
    illustType: 0,
    aiType,
    tags: [],
  }
}

function pending(artist, work, overrides = {}) {
  return { artist, work, date, files: [{ id: work, size: 1 }], ...overrides }
}

/** 加载真实模块，直接调用巡回和确认回收文件的入口。 */
function setup(record, initialPending = [], aiType = 2) {
  const list = Object.fromEntries(ids.map((id) => [id, work(id, aiType)]))
  const notes = []
  const downloads = []
  const storage = {}
  const mocks = {
    'webextension-polyfill': {
      storage: {
        local: {
          async set(data) {
            Object.assign(storage, data)
          },
        },
      },
    },
    '../API': {
      API: {
        async getUserImageWorkIds() {
          return ids
        },
        async getUserImageWorks() {
          return list
        },
      },
    },
    '../setting/Settings': {
      settings: { artistBackupFolder: 'temp/pixiv', removeEmoji: false },
    },
    '../FileNameNormalize': {
      fileNameNormalize: { handleNormalName: (name) => name },
    },
    '../Tools': { Tools: { checkAIFromTags: () => false } },
    '../utils/Utils': {
      Utils: { isPixiv: () => false, replaceUnsafeStr: (name) => name },
    },
  }
  const source = fs.readFileSync(
    path.join(__dirname, '../src/ts/download/ArtistBackup.ts'),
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
  vm.runInNewContext(code, {
    exports,
    console,
    Blob,
    Uint32Array,
    require: (name) => mocks[name] || {},
  })
  const backup = exports.artistBackup
  backup.records.set(artist, {
    id: artist,
    checked: 0,
    // 100 已从 Pixiv 删除；104 仍在列表里。交错记录里的日期不是作品 ID。
    works: Uint32Array.of(100, date, 104, date),
    ...record,
  })
  backup.state = {
    known: new Uint32Array(),
    priority: [],
    pending: initialPending,
    session: 'test',
  }
  backup.waitRequest = async () => {}
  backup.interrupted = async () => false
  backup.backupWork = async (p) => {
    downloads.push(p.work)
  }
  backup.saveFile = async (blob, filename, root, p) => {
    notes.push({ filename, root, ids: (await blob.text()).split('\n') })
    p.files.push({ id: 999, size: blob.size })
  }
  return { backup, notes, downloads, storage }
}

test('AI 画师迁移包含已删除的历史作品、尚待回收的作品，且不会重新下载历史作品', async () => {
  const { backup, notes, downloads, storage } = setup({}, [
    pending(artist, 99),
    pending(43, 98),
  ])
  await backup.backupArtist(artist)
  assert.deepEqual(notes, [
    {
      filename: 'temp/pixiv-ai/Artist/_move-42.txt',
      root: 'temp/pixiv-ai',
      ids: ['105', '104', '100', '99'],
    },
  ])
  assert.deepEqual(downloads, [105])
  assert.equal(backup.getRecord(artist).ai, true)
  assert.notEqual(backup.getRecord(artist).movedWithHistory, true)
  // 文件还没取走时，不发送重复通知。
  await backup.backupArtist(artist)
  assert.equal(notes.length, 1)
  const note = backup.state.pending.find((p) => p.work === 0)
  note.files[0].collected = true
  await backup.settlePending()
  assert.equal(storage.artistBackupRecord_42.movedWithHistory, true)
  await backup.backupArtist(artist)
  assert.equal(notes.length, 1)
})

test('旧版已迁移的 AI 画师补送一次完整清单，不改变既有 AI 判定', async () => {
  const oldNote = pending(artist, 0)
  const { backup, notes } = setup({ ai: true, moved: true }, [oldNote], 0)
  await backup.backupArtist(artist)
  assert.equal(notes.length, 0, '先等待旧通知被回收')
  oldNote.files[0].collected = true
  await backup.settlePending()
  assert.notEqual(backup.getRecord(artist).movedWithHistory, true)
  await backup.backupArtist(artist)
  assert.deepEqual(notes[0].ids, ['105', '104', '100'])
  assert.equal(backup.getRecord(artist).ai, true)
  const note = backup.state.pending.find((p) => p.work === 0)
  note.files[0].collected = true
  await backup.settlePending()
  await backup.backupArtist(artist)
  assert.equal(notes.length, 1)
})
