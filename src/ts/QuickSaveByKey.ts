import { EVT } from './EVT'
import { ImageViewer } from './ImageViewer'
import { DonwloadSkipData, DonwloadSuccessData } from './download/DownloadType'
import { pageType } from './PageType'
import { previewWork } from './PreviewWork'
import { showOriginSizeImage } from './ShowOriginSizeImage'
import { states } from './store/States'
import { store } from './store/Store'
import { IDData } from './store/StoreType'
import { Tools } from './Tools'

interface Target {
  id: string
  /** 图片的序号，从 0 开始 */
  index: number
}

interface Request {
  id: string
  finish: (success: boolean) => void
}

/** 用按键保存图像作品：
 * - F1：保存鼠标下的作品的所有图片
 * - Alt + F1：只保存现在显示的这张图片
 *
 * 会在鼠标位置显示一个圆环：蓝色表示处理中，绿色表示浏览器已经保存完毕，红色表示失败。
 * 绿色不代表 NAS 已经转换完毕 */
class QuickSaveByKey {
  constructor() {
    window.addEventListener(
      'mousemove',
      (ev) => {
        this.mouse = [ev.clientX, ev.clientY]
      },
      { capture: true, passive: true }
    )

    window.addEventListener(
      'keydown',
      (ev) => {
        if (ev.code !== 'F1' || ev.ctrlKey || ev.shiftKey || ev.metaKey) {
          return
        }
        // 阻止浏览器打开帮助页面
        ev.preventDefault()
        ev.stopImmediatePropagation()
        if (!ev.repeat) {
          this.save(ev.altKey)
        }
      },
      true
    )

    this.bindResultEvents()
  }

  private mouse?: [number, number]
  private requests: Request[] = []
  /** 本次下载里已经保存的文件的 id */
  private saved = new Set<string>()

  private save(onlyCurrent: boolean) {
    const target = this.getTarget()
    if (!target) {
      return
    }

    const { id, index } = target
    const request = { id, finish: this.showRing() }
    this.requests.push(request)
    const data: IDData = {
      type: 'illusts',
      id,
      downloadIndexes: onlyCurrent ? [index] : undefined,
    }
    if (
      !states.busy &&
      states.quickCrawl &&
      states.hasUndownloadedCrawlResult
    ) {
      // 上一个作品抓取完毕、即将自动开始下载。此时直接开始抓取会显示确认窗口，所以排队
      store.waitingIdList.push(data)
    } else {
      EVT.fire('crawlIdList', [data])
    }
    // 没有开始抓取，也没有排队（例如过滤条件有错误）
    if (!states.busy && !this.isWaiting(id)) {
      this.finish(request, false)
    }
  }

  /** 优先使用预览图、原图、图片查看器里显示的图片，其次是鼠标下的图片 */
  private getTarget(): Target | undefined {
    return (
      ImageViewer.showing ||
      showOriginSizeImage.showing ||
      previewWork.showing ||
      this.getTargetUnderMouse()
    )
  }

  private getTargetUnderMouse(): Target | undefined {
    if (!this.mouse) {
      return
    }
    const els = document.elementsFromPoint(...this.mouse)

    // 图片网址里含有作品 id 和序号，例如 123_p0_master1200.jpg。动图没有序号
    for (const el of els) {
      if (el instanceof HTMLImageElement) {
        const match = el.src.match(
          /pximg\.net\/.*\/(\d+)_(?:p(\d+)|ugoira|square|master)/
        )
        // 小说封面的网址里也可能有数字，但路径里含有 novel
        if (match && !el.src.includes('/novel')) {
          return { id: match[1], index: Number(match[2] || 0) }
        }
      }
    }

    // 有些缩略图不是 img 元素
    for (const el of els) {
      const thumb = el.closest<HTMLElement>('.ppd-workThumbnail')
      if (thumb?.dataset.workid && thumb.dataset.worktype === 'illusts') {
        return { id: thumb.dataset.workid, index: 0 }
      }
    }

    // 作品页面里的动图是 canvas
    if (
      pageType.type === pageType.list.Artwork &&
      els.some((el) => el instanceof HTMLCanvasElement)
    ) {
      return { id: Tools.getIllustId(), index: 0 }
    }
  }

  private isWaiting(id: string) {
    return store.waitingIdList.some((data) => data.id === id)
  }

  private finish(request: Request, success: boolean) {
    this.requests = this.requests.filter((item) => item !== request)
    request.finish(success)
  }

  private finishWork(id: string, success: boolean) {
    this.requests
      .filter((request) => request.id === id && !this.isWaiting(id))
      .forEach((request) => this.finish(request, success))
  }

  private bindResultEvents() {
    window.addEventListener(EVT.list.crawlStart, () => this.saved.clear())

    window.addEventListener(EVT.list.downloadSuccess, (ev: CustomEventInit) => {
      const { id } = ev.detail.data as DonwloadSuccessData
      this.saved.add(id)
      const workId = Number.parseInt(id).toString()
      const files = store.result.filter(
        (result) => result.idNum.toString() === workId
      )
      if (files.length > 0 && files.every((file) => this.saved.has(file.id))) {
        this.finishWork(workId, true)
      }
    })

    window.addEventListener(EVT.list.skipDownload, (ev: CustomEventInit) => {
      const { id } = ev.detail.data as DonwloadSkipData
      this.finishWork(Number.parseInt(id).toString(), false)
    })

    // 流程已经结束，剩余的作品没有保存成功。仍在排队的作品除外
    const endEvents = [
      EVT.list.downloadComplete,
      EVT.list.crawlEmpty,
      EVT.list.downloadPause,
      EVT.list.downloadStop,
    ]
    endEvents.forEach((name) => {
      window.addEventListener(name, () => {
        this.requests
          .filter((request) => !this.isWaiting(request.id))
          .forEach((request) => this.finish(request, false))
      })
    })
  }

  /** 在鼠标位置显示圆环。返回一个函数，用来显示结果 */
  private showRing() {
    const [x, y] = this.mouse || [window.innerWidth / 2, window.innerHeight / 2]
    const ring = document.createElement('div')
    ring.className = 'ppd-quickSaveRing'
    Object.assign(ring.style, {
      position: 'fixed',
      left: `${x - 50}px`,
      top: `${y - 50}px`,
      width: '100px',
      height: '100px',
      boxSizing: 'border-box',
      border: '6px solid #1e90ff',
      borderRadius: '50%',
      boxShadow: '0 0 0 2px #fff',
      pointerEvents: 'none',
      zIndex: '2147483647',
    })
    document.documentElement.append(ring)
    const busy = ring.animate(
      [{ transform: 'scale(1)' }, { transform: 'scale(0.2)' }],
      { duration: 500, iterations: Infinity }
    )

    return (success: boolean) => {
      busy.cancel()
      ring.style.borderColor = success ? '#22c55e' : '#ef4444'
      ring.animate(
        [
          { transform: 'scale(0.3)', opacity: 1 },
          { transform: 'scale(1.5)', opacity: 0 },
        ],
        { duration: 600, fill: 'forwards' }
      ).onfinish = () => ring.remove()
    }
  }
}

new QuickSaveByKey()
