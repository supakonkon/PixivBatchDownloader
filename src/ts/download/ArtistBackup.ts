import browser from 'webextension-polyfill'
import { API } from '../API'
import { canRequestInBatch } from '../AccountWarning'
import { Config } from '../Config'
import { convertUgoira } from '../ConvertUgoira/ConvertUgoira'
import { EVT } from '../EVT'
import { fileNameNormalize } from '../FileNameNormalize'
import { followingList } from '../FollowingList'
import { lang } from '../Language'
import { log } from '../Log'
import { setSetting, settings } from '../setting/Settings'
import { states } from '../store/States'
import { store } from '../store/Store'
import { Tools } from '../Tools'
import { UserImageWorksData } from '../crawl/CrawlResult'
import { IndexedDB } from '../utils/IndexedDB'
import { Utils } from '../utils/Utils'
import { ArtistBackupReply, ArtistBackupRequest } from './ArtistBackupType'

/** 一个画师的保存记录 */
interface ArtistRecord {
  id: number
  /** 上次检查完毕的时间（Unix 时间，秒） */
  checked: number
  /** 已保存的作品。每个作品占 2 个数字（8 字节）：作品 id、更新时间（Unix 时间，秒） */
  works: Uint32Array
  /** 是否为 AI 画师。用户开始关注这个画师时的状态就是正确的，所以只判断一次，之后不再改变 */
  ai?: boolean
  /** s9 的迁移完成标记。旧版只移了当前投稿，不能代表历史作品也已移动 */
  moved?: boolean
  /** 包含保全历史和待回收作品的迁移通知已被 NAS 取走 */
  movedWithHistory?: boolean
}

/** 已经放到下载目录里、正在等待 NAS 取走的作品 */
interface PendingWork {
  artist: number
  /** 作品 id。0 表示这是移动作品的通知，不是作品 */
  work: number
  date: number
  files: { id: number; size: number; collected?: boolean }[]
  /** 仅用于移动通知：清单包含历史作品，而非 s9 的仅当前投稿清单 */
  moveWithHistory?: boolean
  /** 有文件丢失了，需要重新下载 */
  lost?: boolean
}

interface BackupState {
  /** 上次见到的关注列表（包含非公开关注）。只用来判断关注是否有变化 */
  known: Uint32Array
  /** 公开关注的画师，从新到旧排列。只保存他们的作品 */
  publicFollowing?: Uint32Array
  /** 上次获取公开关注列表的时间（Unix 时间，秒） */
  publicTime?: number
  /** 新关注的画师，优先处理 */
  priority: number[]
  pending: PendingWork[]
  session: string
}

/** 保存在 storage.local 里的形式 */
type StoredRecord = Omit<ArtistRecord, 'works'> & { works: number[] }
type StoredState = Omit<BackupState, 'known' | 'publicFollowing'> & {
  known: number[]
  publicFollowing?: number[]
}

/** 需要停止本次任务的错误（不是某个作品自身的问题） */
class StopBackup extends Error {}

/** 自动保存公开关注的画师的作品。
 *
 * 文件先保存到浏览器下载目录里的 temp/pixiv/{画师名}/（可以在设置里修改），由 NAS 取走并确认保存后从那里删除。
 * 所以「文件从下载目录里消失」就表示这个文件已经保存好了。
 *
 * 同一时间只有一个标签页执行任务（使用 Web Locks）。该标签页关闭后，由其他标签页或下次打开的页面继续。 */
class ArtistBackup {
  constructor() {
    if (!Utils.isPixiv()) {
      return
    }

    // 打开页面、关注列表变化时检查一次
    window.addEventListener(EVT.list.settingInitialized, () => this.start())
    window.addEventListener(EVT.list.followingUsersChange, () => this.start())
    window.addEventListener(EVT.list.pageSwitch, () => this.start())
    window.addEventListener(EVT.list.settingChange, (ev: CustomEventInit) => {
      const data = ev.detail.data as any
      if (data.name === 'artistBackup' && data.value) {
        this.start()
      }
    })

    // 被 pixiv 警告后关闭此功能，避免刷新页面后又继续执行
    window.addEventListener(EVT.list.accountWarning, () => {
      if (settings.artistBackup) {
        setSetting('artistBackup', false)
        canRequestInBatch('_画师自动保存')
      }
    })
  }

  /** 每次检查同一个画师的间隔（秒） */
  private readonly checkInterval = 24 * 60 * 60
  /** 下载目录里等待取走的文件的体积上限 */
  private readonly maxPendingSize = 512 * 1024 * 1024
  /** 一次请求多少个作品的概要数据。这也是每次检查时，会检查多少个最新作品有没有被替换 */
  private readonly batch = 48
  /** 根据多少个最新作品判断是否为 AI 画师 */
  private readonly aiCheckCount = 10
  /** 长时间没有文件被取走时，显示提示 */
  private readonly stuckTime = 10 * 60 * 1000

  /** 记录保存在扩展自己的 storage.local 里。
   *
   * 不能保存在 pixiv.net 的 IndexedDB 里：用户清除 Cookie 和网站数据时它会一起被删除，
   * 导致所有作品（包括用户已经从 NAS 上删掉的）都被重新下载 */
  private readonly stateKey = 'artistBackupState'
  private readonly recordKey = 'artistBackupRecord_'
  private records = new Map<number, ArtistRecord>()
  private state!: BackupState

  private running = false
  /** 执行期间又触发了检查 */
  private again = false
  /** 本次任务里，上次检查时间早于它的画师需要检查 */
  private dueTime = 0
  private lastRequest = 0
  private lastDownload = 0
  private lastCheckFiles = 0
  private lastCollected = 0

  /** 保存作品的文件夹。NAS 只会从对应的位置取走文件 */
  private get rootFolder() {
    const folder = settings.artistBackupFolder.replaceAll('\\', '/')
    return /[^\/\s]/.test(folder)
      ? fileNameNormalize.handleNormalName(folder)
      : 'temp/pixiv'
  }

  /** AI 画师的文件夹在 rootFolder 旁边，名称以 -ai 结尾 */
  private getArtistFolder(artist: number, name: string) {
    const root = this.rootFolder + (this.getRecord(artist).ai ? '-ai' : '')
    return { root, path: `${root}/${this.safeName(name) || artist}` }
  }

  /** 用户启用此功能时，如果当前浏览器配置文件里没有保存记录，就需要用户确认，
   * 因为这会重新下载所有作品 */
  public async confirmEnable() {
    let data = await browser.storage.local.get()
    if (!data[this.stateKey]) {
      await this.importOldData()
      data = await browser.storage.local.get()
    }
    return (
      Object.keys(data).some((key) => key.startsWith(this.recordKey)) ||
      window.confirm(lang.transl('_启用画师自动保存的确认'))
    )
  }

  private get enabled() {
    return (
      settings.artistBackup &&
      !!store.loggedUserID &&
      !states.accountWarning &&
      // Firefox 和隐私窗口不能直接把 blob URL 交给后台下载，所以不支持
      !Config.isFirefox &&
      !Config.sendDataURL
    )
  }

  private async start() {
    if (this.running) {
      this.again = true
      return
    }
    if (!states.settingInitialized || !this.enabled) {
      return
    }

    this.running = true
    this.again = false
    let completed = false
    try {
      await navigator.locks.request('ppdArtistBackup', () => this.run())
      completed = true
    } catch (error) {
      console.error('画师自动保存已停止', error)
      if (error instanceof StopBackup && this.enabled) {
        log.error(
          lang.transl('_画师自动保存已停止的提示', error.message),
          'artistBackupError'
        )
      }
    }
    this.running = false
    // 任务结束的同时触发了新的检查。出错时不立即重试，等待下一次触发
    if (completed && this.again) {
      this.start()
    }
  }

  private async run() {
    if (!this.enabled) {
      return
    }
    await this.load()
    if (!(await this.waitFollowingList())) {
      return
    }
    await this.syncFollowing()

    /** 本次任务里处理过的画师，不论成功与否都不再处理 */
    const visited = new Set<number>()
    while (this.enabled) {
      if (this.again) {
        await this.syncFollowing()
      }
      const id = this.nextArtist(visited)
      if (id !== undefined) {
        if (await this.backupArtist(id)) {
          visited.add(id)
          this.state.priority = this.state.priority.filter((v) => v !== id)
          await this.saveState()
        }
        continue
      }

      // 全部处理完毕后，等待剩余的文件被取走
      if (this.state.pending.length === 0) {
        return
      }
      await Utils.sleep(10000)
      await this.checkFiles()
    }
  }

  // ---- 储存的数据 ----

  private async load() {
    let data = await browser.storage.local.get()
    if (!data[this.stateKey]) {
      await this.importOldData()
      data = await browser.storage.local.get()
    }

    this.records = new Map()
    for (const [key, value] of Object.entries(data)) {
      if (key.startsWith(this.recordKey)) {
        const record = value as StoredRecord
        this.records.set(record.id, {
          ...record,
          works: Uint32Array.from(record.works),
        })
      }
    }
    const state = data[this.stateKey] as StoredState | undefined
    this.state = {
      priority: [],
      pending: [],
      session: '',
      ...state,
      known: Uint32Array.from(state?.known || []),
      publicFollowing:
        state?.publicFollowing && Uint32Array.from(state.publicFollowing),
    }

    // 浏览器重启过，内存盘可能已被清空，不能把文件消失当作保存成功，所以重新下载
    const { session } = await this.send({ action: 'check', ids: [] })
    if (session !== this.state.session) {
      this.state.session = session!
      this.state.pending.forEach((work) => (work.lost = true))
    }
    this.lastCollected = Date.now()
    await this.settlePending()
  }

  /** 19.7.0s5 及以前，记录保存在 pixiv.net 的 IndexedDB 里。把它们搬到 storage.local。
   * 一次写入全部数据，所以不会只搬一部分。旧数据库保留不动 */
  private async importOldData() {
    const name = 'ArtistBackup'
    const databases = await indexedDB.databases()
    if (!databases.some((db) => db.name === name)) {
      return
    }
    const old = new IndexedDB()
    const db = await old.open(name)
    try {
      const state = (await old.get('state', 'state')) as BackupState | null
      if (!state) {
        return
      }
      const records = (await old.getAll('artists')) as ArtistRecord[]
      const data: { [key: string]: StoredRecord | StoredState } = {
        [this.stateKey]: this.packState(state),
      }
      for (const record of records) {
        data[this.recordKey + record.id] = this.packRecord(record)
      }
      await browser.storage.local.set(data)
    } finally {
      db.close()
    }
  }

  // storage.local 只能保存 JSON，所以需要把 Uint32Array 转换成普通数组

  private packRecord(record: ArtistRecord): StoredRecord {
    return { ...record, works: [...record.works] }
  }

  private packState(state: BackupState): StoredState {
    return {
      ...state,
      known: [...state.known],
      publicFollowing: state.publicFollowing && [...state.publicFollowing],
    }
  }

  private saveState() {
    return browser.storage.local.set({
      [this.stateKey]: this.packState(this.state),
    })
  }

  private getUnixTime() {
    return Math.floor(Date.now() / 1000)
  }

  private getRecord(id: number) {
    return this.records.get(id) || { id, checked: 0, works: new Uint32Array() }
  }

  private async saveRecord(record: ArtistRecord) {
    this.records.set(record.id, record)
    await browser.storage.local.set({
      [this.recordKey + record.id]: this.packRecord(record),
    })
  }

  // ---- 决定处理哪个画师 ----

  /** 首次使用时更新一次关注列表。之后由 FollowingList 自动更新 */
  private async waitFollowingList() {
    if (this.state.known.length === 0) {
      await followingList.getList()
      // 新的列表由后台派发，需要稍等
      for (let i = 0; i < 20 && followingList.following.length === 0; i++) {
        await Utils.sleep(500)
      }
    }
    return followingList.following.length > 0
  }

  /** 更新需要处理的画师。
   *
   * FollowingList 不区分公开和非公开关注，所以在关注有增加、或者距离上次获取超过 24 小时的时候，单独获取公开关注 */
  private async syncFollowing() {
    this.again = false
    const now = this.getUnixTime()
    this.dueTime = now - this.checkInterval
    const following = new Set(followingList.following.map(Number))
    if (following.size === 0) {
      return
    }

    const { state } = this
    const known = new Set(state.known)
    const old = state.publicFollowing
    let list = [...(old || [])]
    const added = known.size > 0 && [...following].some((id) => !known.has(id))
    if (!old || added || (state.publicTime || 0) <= this.dueTime) {
      if (added) {
        // 关注的变化是在发送请求时检测到的，需要等 pixiv 处理完毕
        await Utils.sleep(3000)
      }
      list = await this.getPublicFollowing()
      state.publicTime = now
      if (old) {
        const oldSet = new Set(old)
        const newArtists = list.filter((id) => !oldSet.has(id))
        state.priority = [...new Set([...newArtists, ...state.priority])]
      }
    }

    // 移除已取消关注的画师
    list = list.filter((id) => !known.has(id) || following.has(id))
    const current = new Set(list)
    state.priority = state.priority.filter((id) => current.has(id))
    state.publicFollowing = Uint32Array.from(list)
    state.known = Uint32Array.from(following)
    await this.saveState()
  }

  private async getPublicFollowing() {
    const result: number[] = []
    const limit = 100
    for (let offset = 0; ; offset += limit) {
      await this.waitRequest()
      const { body } = await API.getFollowingList(
        store.loggedUserID,
        'show',
        '',
        offset,
        limit
      )
      result.push(...body.users.map((user) => Number(user.userId)))
      if (body.users.length === 0 || offset + limit >= body.total) {
        return result
      }
    }
  }

  /** 关注列表是从新到旧排列的。为了尽早保存关注已久的画师，从末尾（最早的关注）开始处理。
   * 启用此功能之后新关注的画师在 priority 里，会优先处理 */
  private nextArtist(visited: Set<number>) {
    const { priority, publicFollowing } = this.state
    return (
      priority.find((id) => !visited.has(id)) ??
      publicFollowing?.findLast(
        (id) => !visited.has(id) && this.getRecord(id).checked <= this.dueTime
      )
    )
  }

  /** 是否需要中断当前的画师：功能被关闭，或者有新关注的画师需要优先处理 */
  private async interrupted(id: number) {
    if (this.again) {
      await this.syncFollowing()
    }
    const [first] = this.state.priority
    return !this.enabled || (first !== undefined && first !== id)
  }

  // ---- 保存作品 ----

  /** 保存一个画师的作品。返回 false 表示被中断，之后需要继续处理 */
  private async backupArtist(id: number): Promise<boolean> {
    let ids: string[]
    try {
      await this.waitRequest()
      ids = await API.getUserImageWorkIds(id.toString())
    } catch (error) {
      this.checkWorkError(error, `user ${id}`)
      return true
    }

    const saved = new Map<number, number>()
    const { works } = this.getRecord(id)
    for (let i = 0; i < works.length; i += 2) {
      saved.set(works[i], works[i + 1])
    }
    for (const work of this.state.pending) {
      if (work.artist === id) {
        saved.set(work.work, work.date)
      }
    }

    // 检查未保存的作品，以及最新的一些作品（它们可能被画师替换了）
    const target = ids.filter(
      (work, index) => index < this.batch || !saved.has(Number(work))
    )
    for (let i = 0; i < target.length; i += this.batch) {
      if (await this.interrupted(id)) {
        return false
      }
      const batch = target.slice(i, i + this.batch)
      let list
      try {
        await this.waitRequest()
        list = await API.getUserImageWorks(id.toString(), batch)
      } catch (error) {
        this.checkWorkError(error, `user ${id}`)
        return true
      }
      if (i === 0) {
        await this.checkAI(id, ids, list)
      }

      for (const workId of batch) {
        const work = list[workId]
        // isMasked 表示当前账号没有权限查看这个作品
        if (!work || work.isMasked) {
          continue
        }
        const date = Math.floor(Date.parse(work.updateDate) / 1000)
        const oldDate = saved.get(Number(workId))
        if (oldDate === date) {
          continue
        }
        if (await this.interrupted(id)) {
          return false
        }

        // 作品被替换过时使用不同的文件名，以保留旧版本
        let title = [...work.title].slice(0, 50).join('')
        // 文件的日期：首次保存时使用投稿时间，替换后的版本使用更新时间
        let fileDate = Math.floor(Date.parse(work.createDate) / 1000)
        if (oldDate !== undefined) {
          fileDate = date
          title += ` (${this.formatDate(work.updateDate)})`
        }
        try {
          await this.backupWork(
            { artist: id, work: Number(workId), date, files: [] },
            work.userName,
            title,
            fileDate,
            work.illustType === 2
          )
        } catch (error) {
          this.checkWorkError(error, `work ${workId}`)
        }
      }
    }

    // 需要重新读取，因为在此期间可能有作品保存完毕
    await this.saveRecord({
      ...this.getRecord(id),
      checked: this.getUnixTime(),
    })
    return true
  }

  /** 状态码错误等属于这个作品自身的问题，跳过它，下次检查时再试。网络断开等情况则停止任务 */
  private checkWorkError(error: any, target: string) {
    if (error instanceof StopBackup || error instanceof TypeError) {
      throw error
    }
    console.error(`画师自动保存跳过 ${target}`, error)
  }

  /** 最新的 10 个作品里，超过一半是 AI 生成的画师，视为 AI 画师 */
  private async checkAI(
    id: number,
    ids: string[],
    list: UserImageWorksData['body']['works']
  ) {
    const works = ids
      .slice(0, this.aiCheckCount)
      .map((workId) => list[workId])
      .filter((work) => work && !work.isMasked)
    if (works.length === 0) {
      return
    }

    if (this.getRecord(id).ai === undefined) {
      const count = works.filter(
        (work) => work.aiType === 2 || Tools.checkAIFromTags(work.tags || [])
      ).length
      await this.saveRecord({
        ...this.getRecord(id),
        ai: count > works.length / 2,
      })
    }

    // 以前保存的作品也要移动。NAS 根据文件名里的作品 id 查找它们
    const { ai, movedWithHistory, works: saved } = this.getRecord(id)
    const sent = this.state.pending.some(
      (work) => work.artist === id && work.work === 0
    )
    if (ai && !movedWithHistory && !sent) {
      // 当前投稿列表不包含已经被画师删除的作品。保全历史里的作品也要移走，
      // 包括还在等待 NAS 回收的作品；只收集 id，不把交错储存的更新时间当成 id。
      const moveIds = new Set(ids)
      for (let i = 0; i < saved.length; i += 2) {
        moveIds.add(saved[i].toString())
      }
      for (const work of this.state.pending) {
        if (work.artist === id && work.work !== 0) {
          moveIds.add(work.work.toString())
        }
      }
      const { root, path } = this.getArtistFolder(id, works[0].userName)
      const pending: PendingWork = {
        artist: id,
        work: 0,
        date: 0,
        files: [],
        moveWithHistory: true,
      }
      const blob = new Blob([[...moveIds].join('\n')], { type: 'text/plain' })
      await this.saveFile(blob, `${path}/_move-${id}.txt`, root, pending)
      this.state.pending.push(pending)
      await this.saveState()
    }
  }

  private async backupWork(
    pending: PendingWork,
    artistName: string,
    title: string,
    fileDate: number,
    isUgoira: boolean
  ) {
    const id = pending.work.toString()
    const { root, path } = this.getArtistFolder(pending.artist, artistName)
    const save = async (blob: Blob, fileId: string, ext: string) => {
      // 浏览器不能设置文件的日期，所以用 .t{Unix 时间} 传递给 NAS。NAS 设置日期后会从文件名里移除它
      const name = `${this.safeName(title)}-${fileId}.t${fileDate}.${ext}`
      await this.saveFile(blob, `${path}/${name}`, root, pending)
    }

    await this.waitRequest()
    if (isUgoira) {
      const meta = await API.getUgoiraMeta(id)
      const zip = await this.fetchFile(meta.body.originalSrc)
      const info = { ...meta.body, originalThumbnail: '' }
      const webp = await convertUgoira.webp(zip, info, pending.work, true)
      await save(webp, id, 'webp')
    } else {
      const { body } = await API.getArtworkPages(id)
      for (const [index, page] of body.entries()) {
        const url = page.urls.original
        const blob = await this.fetchFile(url)
        const fileId = body.length > 1 ? `${id}_p${index}` : id
        await save(blob, fileId, Utils.getExtension(url))
      }
    }

    this.state.pending.push(pending)
    await this.settlePending()
  }

  private safeName(str: string) {
    if (settings.removeEmoji) {
      str = Utils.removeEmojis(str)
    }
    return Utils.replaceUnsafeStr(str).trim()
  }

  /** 格式为 20261226-153000 */
  private formatDate(date: string) {
    return date.slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
  }

  private async fetchFile(url: string): Promise<Blob> {
    for (let retry = 0; ; retry++) {
      await this.waitDownload()
      const response = await fetch(url, {
        cache: retry > 0 ? 'reload' : 'default',
      })
      if (response.ok) {
        const blob = await response.blob()
        // 计入下载数量，以便 CheckWarningMessage 检查是否被警告
        states.downloadSuccessCount++
        return blob
      }
      if (retry >= 2 || response.status === 404) {
        throw { status: response.status }
      }
      await Utils.sleep(5000)
    }
  }

  /** root 是 path 开头的文件夹，后台用它检查保存位置 */
  private async saveFile(
    blob: Blob,
    path: string,
    root: string,
    pending: PendingWork
  ) {
    await this.waitSpace(blob.size, pending)
    const url = URL.createObjectURL(blob)
    try {
      const { id } = await this.send({
        action: 'download',
        url,
        filename: fileNameNormalize.handleNormalName(path),
        folder: root,
      })
      pending.files.push({ id: id!, size: blob.size })
    } finally {
      URL.revokeObjectURL(url)
    }
  }

  // ---- 控制频率 ----

  /** 两次 API 请求之间的间隔。使用“慢速抓取”设置的间隔时间 */
  private async waitRequest() {
    await this.waitInterval(this.lastRequest, settings.slowCrawlDelay)
    this.lastRequest = Date.now()
  }

  /** 两次下载之间的间隔。使用“下载间隔”设置的时间，但是不受作品数量的限制 */
  private async waitDownload() {
    await this.waitInterval(this.lastDownload, settings.downloadInterval * 1000)
    this.lastDownload = Date.now()
  }

  private async waitInterval(last: number, interval: number) {
    // 当用户在这个标签页里抓取或下载时，暂停自动保存
    while (this.enabled && (states.busy || states.downloading)) {
      await Utils.sleep(1000)
    }
    const time = last + interval - Date.now()
    if (time > 0) {
      await Utils.sleep(time)
    }
    if (!this.enabled) {
      throw new StopBackup()
    }
  }

  // ---- 确认文件是否已被取走 ----

  /** 如果下载目录里等待取走的文件太多，则等待 */
  private async waitSpace(size: number, current: PendingWork) {
    if (Date.now() - this.lastCheckFiles >= 10000) {
      await this.checkFiles(current)
    }
    while (true) {
      let used = 0
      for (const work of [...this.state.pending, current]) {
        for (const file of work.files) {
          used += file.collected ? 0 : file.size
        }
      }
      if (used === 0 || used + size <= this.maxPendingSize) {
        return
      }
      if (!this.enabled) {
        throw new StopBackup()
      }
      await Utils.sleep(10000)
      await this.checkFiles(current)
    }
  }

  /** current 是正在下载、尚未加入等待列表的作品 */
  private async checkFiles(current?: PendingWork) {
    this.lastCheckFiles = Date.now()
    const works = [...this.state.pending]
    if (current) {
      works.push(current)
    }
    const waiting = works.flatMap((work) =>
      work.files.filter((file) => !file.collected).map((file) => file.id)
    )
    if (waiting.length === 0) {
      this.lastCollected = Date.now()
      return
    }

    const { files } = await this.send({ action: 'check', ids: waiting })
    for (const work of works) {
      for (const file of work.files) {
        const result = files![file.id]
        if (result === 'collected') {
          file.collected = true
          this.lastCollected = Date.now()
        } else if (result === 'lost') {
          work.lost = true
        }
      }
    }
    if (Date.now() - this.lastCollected > this.stuckTime) {
      log.warning(lang.transl('_画师自动保存等待取走的提示'), 'artistBackup')
    }
    await this.settlePending()
  }

  /** 所有文件都被取走的作品，记录为已保存；有文件丢失的作品，下次重新下载 */
  private async settlePending() {
    const rest: PendingWork[] = []
    for (const work of this.state.pending) {
      const record = this.getRecord(work.artist)
      if (work.lost) {
        await this.saveRecord({ ...record, checked: 0 })
      } else if (work.files.every((file) => file.collected)) {
        await this.saveRecord(
          work.work === 0
            ? {
                ...record,
                moved: true,
                // s9 遗留的通知可能在更新后才被回收，不能算作完整历史已迁移。
                ...(work.moveWithHistory ? { movedWithHistory: true } : {}),
              }
            : {
                ...record,
                works: this.addWork(record.works, work.work, work.date),
              }
        )
      } else {
        rest.push(work)
      }
    }
    this.state.pending = rest
    await this.saveState()
  }

  private addWork(works: Uint32Array, id: number, date: number) {
    for (let i = 0; i < works.length; i += 2) {
      if (works[i] === id) {
        const copy = works.slice()
        copy[i + 1] = date
        return copy
      }
    }
    const result = new Uint32Array(works.length + 2)
    result.set(works)
    result.set([id, date], works.length)
    return result
  }

  // ---- 与后台通信 ----

  private async send(msg: ArtistBackupRequest) {
    const reply = await new Promise<ArtistBackupReply>((resolve) => {
      const port = browser.runtime.connect({ name: 'artistBackup' })
      port.onMessage.addListener((data: unknown) => {
        resolve(data as ArtistBackupReply)
        port.disconnect()
      })
      port.onDisconnect.addListener(() => {
        resolve({ error: 'disconnected' })
      })
      port.postMessage(msg)
    })
    if (reply.error) {
      throw new StopBackup(reply.error)
    }
    return reply
  }
}

const artistBackup = new ArtistBackup()
export { artistBackup }
