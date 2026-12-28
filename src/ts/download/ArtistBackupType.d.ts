/** waiting：等待 NAS 取走；collected：已被取走；lost：下载记录不存在或下载未完成 */
export type FileState = 'waiting' | 'collected' | 'lost'

/** 前台发送给后台的请求 */
export type ArtistBackupRequest =
  | { action: 'download'; url: string; filename: string; folder: string }
  | { action: 'check'; ids: number[] }

/** 后台的返回值 */
export interface ArtistBackupReply {
  session?: string
  id?: number
  files?: { [id: number]: FileState }
  error?: string
}
