import browser from 'webextension-polyfill'
import { keepFilename } from './KeepFilename'
import {
  ArtistBackupReply,
  ArtistBackupRequest,
  FileState,
} from '../download/ArtistBackupType'

/** 当前浏览器会话的标记。浏览器重启后会变化，前台据此判断内存盘里的文件是否可能已经丢失 */
async function getSession() {
  const key = 'artistBackupSession'
  const data = await browser.storage.session.get(key)
  if (data[key]) {
    return data[key] as string
  }
  const session = Date.now().toString()
  await browser.storage.session.set({ [key]: session })
  return session
}

/** 保存一个文件，等它写入完成后返回下载项的 id */
async function download(url: string, filename: string, folder: string) {
  keepFilename.add(url, filename, 'overwrite')
  let id: number
  try {
    id = await browser.downloads.download({
      url,
      filename,
      conflictAction: 'overwrite',
      saveAs: false,
    })
  } catch (error) {
    keepFilename.cancel(url)
    throw error
  }
  while (true) {
    const [item] = await browser.downloads.search({ id })
    if (!item || item.state === 'interrupted') {
      throw new Error(`download failed: ${item?.error}`)
    }
    if (item.state === 'complete') {
      // 其他扩展程序可能会修改保存位置。位置不对时 NAS 不会取走文件，所以视为失败
      if (!item.filename.replaceAll('\\', '/').includes(`/${folder}/`)) {
        throw new Error(`unexpected location: ${item.filename}`)
      }
      return id
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** 检查文件是否还在下载目录里。查询时浏览器会重新检查文件是否存在，结果在下一次查询时体现 */
async function check(ids: number[]) {
  const files: { [id: number]: FileState } = {}
  for (const id of ids) {
    const [item] = await browser.downloads.search({ id })
    if (!item || item.state !== 'complete') {
      files[id] = 'lost'
    } else {
      files[id] = item.exists ? 'waiting' : 'collected'
    }
  }
  return files
}

// 前台需要得到返回值，而其他模块的 onMessage 监听器会抢先返回 false，所以这里使用 port
browser.runtime.onConnect.addListener((port) => {
  if (port.name !== 'artistBackup') {
    return
  }
  port.onMessage.addListener(async (data: unknown) => {
    const msg = data as ArtistBackupRequest
    let reply: ArtistBackupReply
    try {
      const session = await getSession()
      if (msg.action === 'download') {
        reply = {
          session,
          id: await download(msg.url, msg.filename, msg.folder),
        }
      } else {
        reply = { session, files: await check(msg.ids) }
      }
    } catch (error) {
      reply = { error: error instanceof Error ? error.message : String(error) }
    }
    port.postMessage(reply)
  })
})
