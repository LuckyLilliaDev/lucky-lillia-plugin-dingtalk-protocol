import { createHash } from 'node:crypto'
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { DingTalkApi } from './api.js'

const MB = 1024 * 1024
const DAY = 24 * 60 * 60 * 1000

const MIME_EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'audio/amr': '.amr',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/mp4': '.m4a',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
}

export interface MediaDownloadOptions {
  fileName?: string
  defaultExt?: string
}

/**
 * Downloads inbound DingTalk media files (keyed by one-time `downloadCode`) into the bot's local
 * storage directory so plugins receive safe `file://` URLs with no access token exposure.
 */
export class MediaStore {
  /** sha256 stem → filename on disk */
  private known?: Map<string, string>
  private pending = new Map<string, Promise<string | undefined>>()

  constructor(
    private readonly api: DingTalkApi,
    private readonly directory: () => Promise<string>,
    private readonly maxSize: number,
    private readonly warn: (message: string) => void,
  ) {}

  private async dir() {
    const dir = path.join(await this.directory(), 'media')
    if (!this.known) {
      await mkdir(dir, { recursive: true })
      this.known = new Map()
      for (const name of await readdir(dir)) this.known.set(stem(name), name)
    }
    return dir
  }

  /** Downloads and caches the file for `downloadCode`, returning a `file://` URL or undefined. */
  async url(downloadCode: string, options: MediaDownloadOptions = {}): Promise<string | undefined> {
    if (!downloadCode || this.maxSize <= 0) return undefined
    const key = hashCode(downloadCode)
    let task = this.pending.get(key)
    if (!task) {
      task = this.download(key, downloadCode, options).finally(() => this.pending.delete(key))
      this.pending.set(key, task)
    }
    return task
  }

  private async download(key: string, downloadCode: string, options: MediaDownloadOptions): Promise<string | undefined> {
    const dir = await this.dir()
    const cached = this.known!.get(key)
    if (cached) return pathToFileURL(path.join(dir, cached)).href
    try {
      const file = await this.api.downloadMessageFile(downloadCode)
      if (file.data.byteLength > this.maxSize * MB) {
        this.warn(`跳过下载超过 ${this.maxSize} MB 的媒体文件 (${options.fileName ?? key})`)
        return undefined
      }
      const ext = extOf(options.fileName)
        || extOf(file.filename)
        || mimeExt(file.type)
        || sanitizeExt(options.defaultExt)
      const name = key + ext
      await writeFile(path.join(dir, name), Buffer.from(file.data))
      this.known!.set(key, name)
      return pathToFileURL(path.join(dir, name)).href
    } catch (e) {
      this.warn(`下载钉钉媒体文件 ${options.fileName ?? key} 失败: ${(e as Error).message}`)
      return undefined
    }
  }

  /** Removes files older than `days` days. */
  async cleanup(days: number) {
    const dir = await this.dir()
    const before = Date.now() - days * DAY
    for (const name of await readdir(dir)) {
      const full = path.join(dir, name)
      const info = await stat(full).catch(() => undefined)
      if (!info?.isFile() || info.mtimeMs >= before) continue
      await rm(full, { force: true })
      this.known!.delete(stem(name))
    }
  }
}

function hashCode(downloadCode: string): string {
  return createHash('sha256').update(downloadCode).digest('hex').slice(0, 24)
}

function stem(name: string): string {
  const ext = path.extname(name)
  return ext ? name.slice(0, -ext.length) : name
}

function extOf(name?: string): string {
  if (!name) return ''
  return sanitizeExt(path.extname(name))
}

function sanitizeExt(ext?: string): string {
  if (!ext) return ''
  const cleaned = ext.replace(/[^.\w]/g, '').toLowerCase()
  return cleaned.startsWith('.') && cleaned.length > 1 ? cleaned : ''
}

function mimeExt(mime?: string): string {
  if (!mime) return ''
  const base = mime.split(';')[0].trim().toLowerCase()
  return MIME_EXTENSIONS[base] ?? ''
}
