import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { h } from '@luckylillia-dev/plugin-sdk'
import type { Http, NeutralResource } from '@luckylillia-dev/plugin-sdk'
import { fetchHttpFile, type DingTalkApi } from './api.js'
import { parseChannel, type SessionWebhookCache } from './ids.js'
import type { SessionWebhookAt, SessionWebhookPayload } from './types.js'

export interface EncoderHost {
  api: DingTalkApi
  http: Http
  webhooks: SessionWebhookCache
  rememberSent(processQueryKey: string, channelId: string): void
  warn(message: string): void
}

interface MediaItem {
  kind: 'image' | 'audio' | 'video' | 'file'
  element: h
}

interface ActionButton {
  title: string
  actionURL: string
  row: number
}

const TEXT_LIMIT = 4_000
const MARKDOWN_LIMIT = 18_000

let webhookSeq = 0
function nextWebhookId(): string {
  return `webhook:${Date.now()}-${++webhookSeq}`
}

/** Extracts plain text from Satori elements (e.g. button labels). */
export function plainText(elements: readonly h[]): string {
  return elements.map(e => {
    if (e.type === 'text') return String(e.attrs.content ?? '')
    if (e.type === 'br') return '\n'
    return plainText(e.children)
  }).join('')
}

/** Extracts raw text inside a `<markdown>` element without escaping Markdown syntax. */
export function extractMarkdownText(children: readonly h[]): string {
  let content = ''
  const newline = () => {
    if (content && !content.endsWith('\n')) content += '\n'
  }
  for (const child of children) {
    if (child.type === 'text') {
      let text = typeof child.attrs.content === 'string' ? child.attrs.content : ''
      while (text.startsWith('<markdown>')) text = text.slice(10)
      while (text.endsWith('</markdown>')) text = text.slice(0, -11)
      content += text
    } else if (child.type === 'br') {
      content += '\n'
    } else if (child.type === 'p') {
      newline()
      content += extractMarkdownText(child.children)
      newline()
    } else {
      content += extractMarkdownText(child.children)
    }
  }
  return content
}

/** Escapes characters that would trigger unintended Markdown formatting. */
export function escapeMarkdown(text: string): string {
  return text.replace(/([\\*_~`[\]])/g, '\\$1')
}

/** Splits long text at line boundaries without exceeding `limit`. */
export function splitText(text: string, limit: number): string[] {
  if (text.length <= limit) return [text]
  const chunks: string[] = []
  let remaining = text
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf('\n', limit)
    if (cut <= 0) cut = limit
    chunks.push(remaining.slice(0, cut))
    remaining = remaining.slice(cut === limit ? cut : cut + 1)
  }
  if (remaining) chunks.push(remaining)
  return chunks
}

function deriveTitle(explicit: string, body: string, fallback = '消息通知'): string {
  if (explicit.trim()) return explicit.trim().slice(0, 64)
  const firstLine = body
    .split(/\r?\n/)
    .map(line => line.replace(/^#+\s*/, '').replace(/[*_~`>[\]()!]/g, '').trim())
    .find(Boolean)
  return (firstLine || fallback).slice(0, 64)
}

function isLoopbackUrl(src: string): boolean {
  try {
    const url = new URL(src)
    return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1' || url.hostname === '[::1]'
  } catch {
    return false
  }
}

/**
 * Encodes Satori elements into DingTalk `sessionWebhook` replies (when fresh) or proactive
 * OpenAPI v1.0 messages (`sampleText`, `sampleMarkdown`, `sampleActionCard*`, `sampleImageMsg`,
 * `sampleAudio`, `sampleVideo`, `sampleFile`).
 */
export class MessageEncoder {
  private plain = ''
  private markdown = ''
  private rich = false
  private title = ''
  private atUserIds: string[] = []
  private isAtAll = false
  private buttons: ActionButton[] = []
  private buttonRow = 0
  private media: MediaItem[] = []
  private readonly results: NeutralResource[] = []
  private readonly target

  constructor(
    private readonly host: EncoderHost,
    private readonly channelId: string,
    private readonly referrer?: unknown,
  ) {
    this.target = parseChannel(channelId)
  }

  async send(elements: h[]): Promise<NeutralResource[]> {
    await this.render(elements)
    await this.flush()
    return this.results
  }

  private async render(elements: readonly h[]) {
    for (const element of elements) await this.visit(element)
  }

  private async wrapMarkdown(open: string, close: string, children: readonly h[]) {
    this.rich = true
    this.markdown += open
    const plainBefore = this.plain.length
    await this.render(children)
    if (this.plain.length === plainBefore) {
      // Children produced nothing; strip empty markers
      this.markdown = this.markdown.slice(0, -open.length)
      return
    }
    this.markdown += close
  }

  private async visit(element: h) {
    const { type, attrs, children } = element
    switch (type) {
      case 'text': {
        const text = String(attrs.content ?? '')
        this.plain += text
        this.markdown += escapeMarkdown(text)
        return
      }
      case 'br':
        this.plain += '\n'
        this.markdown += '  \n'
        return
      case 'p':
        if (this.plain && !this.plain.endsWith('\n')) this.plain += '\n'
        if (this.markdown && !this.markdown.endsWith('\n')) this.markdown += '\n\n'
        await this.render(children)
        this.plain += '\n'
        this.markdown += '\n\n'
        return
      case 'b': case 'strong':
        return this.wrapMarkdown('**', '**', children)
      case 'i': case 'em':
        return this.wrapMarkdown('*', '*', children)
      case 'u': case 'ins': case 'spl':
        return this.render(children)
      case 's': case 'del':
        return this.wrapMarkdown('~~', '~~', children)
      case 'code': {
        this.rich = true
        const code = attrs.content !== undefined ? String(attrs.content) : plainText(children)
        this.plain += code
        this.markdown += `\`${code.replace(/`/g, '\\`')}\``
        return
      }
      case 'pre': {
        this.rich = true
        const code = attrs.content !== undefined ? String(attrs.content) : plainText(children)
        const lang = typeof attrs.lang === 'string' ? attrs.lang : ''
        this.plain += (this.plain && !this.plain.endsWith('\n') ? '\n' : '') + code + '\n'
        this.markdown += `${this.markdown && !this.markdown.endsWith('\n') ? '\n' : ''}\`\`\`${lang}\n${code}\n\`\`\`\n`
        return
      }
      case 'a': {
        const href = String(attrs.href ?? '')
        if (!href) return this.render(children)
        this.rich = true
        const label = plainText(children) || href
        this.plain += label === href ? href : `${label} (${href})`
        this.markdown += `[${escapeMarkdown(label)}](${href})`
        return
      }
      case 'at': {
        if (attrs.type === 'all' || attrs.type === 'here') {
          this.isAtAll = true
          this.plain += '@所有人 '
          this.markdown += '@所有人 '
        } else if (attrs.id) {
          const id = String(attrs.id)
          if (!this.atUserIds.includes(id)) this.atUserIds.push(id)
          // DingTalk requires `@<userId>` in text for `atUserIds` highlighting
          this.plain += `@${id} `
          this.markdown += `@${id} `
        } else if (attrs.name) {
          const name = String(attrs.name)
          this.plain += `@${name} `
          this.markdown += `@${escapeMarkdown(name)} `
        }
        return
      }
      case 'sharp': {
        const tag = '#' + String(attrs.name || attrs.id || '')
        this.plain += tag
        this.markdown += escapeMarkdown(tag)
        return
      }
      case 'quote': {
        // DingTalk Bot API does not support native quote-by-messageId
        if (attrs.id !== undefined && !children.length) return
        const quoted = plainText(children).trim()
        if (!quoted) return
        this.rich = true
        const lines = quoted.split(/\r?\n/).map(line => `> ${line}`).join('\n')
        this.plain += (this.plain && !this.plain.endsWith('\n') ? '\n' : '') + lines + '\n'
        this.markdown += (this.markdown && !this.markdown.endsWith('\n') ? '\n\n' : '') + lines + '\n\n'
        return
      }
      case 'markdown': {
        this.rich = true
        if (typeof attrs.title === 'string' && attrs.title && !this.title) {
          this.title = attrs.title
        }
        const raw = typeof attrs.content === 'string' ? attrs.content : extractMarkdownText(children)
        this.plain += raw
        this.markdown += raw
        return
      }
      case 'card': {
        await this.flush()
        await this.sendCard(attrs)
        return
      }
      case 'button':
        this.addButton(attrs, plainText(children).trim())
        return
      case 'button-group':
        this.buttonRow++
        await this.render(children)
        this.buttonRow++
        return
      case 'img': case 'image':
        this.media.push({ kind: 'image', element })
        return
      case 'audio':
        this.media.push({ kind: 'audio', element })
        return
      case 'video':
        this.media.push({ kind: 'video', element })
        return
      case 'file':
        this.media.push({ kind: 'file', element })
        return
      case 'message':
        await this.flush()
        await this.render(children)
        await this.flush()
        return
      case 'author':
        return
      default:
        return this.render(children)
    }
  }

  private addButton(attrs: Record<string, any>, label: string) {
    if (attrs.type === 'link') {
      const href = String(attrs.href ?? '')
      if (!href) return
      this.buttons.push({ title: label || href, actionURL: href, row: this.buttonRow })
      return
    }
    if (attrs.type === 'action') {
      const href = typeof attrs.href === 'string' && attrs.href ? attrs.href : ''
      const text = String(attrs.text || label || attrs.id || '')
      const url = href || (text ? `dtmd://dingtalkclient/sendMessage?content=${encodeURIComponent(text)}` : '')
      if (!url) return
      this.buttons.push({ title: label || text, actionURL: url, row: this.buttonRow })
      return
    }
    const text = String(attrs.text ?? label)
    if (!text) return
    this.buttons.push({
      title: label || text,
      actionURL: `dtmd://dingtalkclient/sendMessage?content=${encodeURIComponent(text)}`,
      row: this.buttonRow,
    })
  }

  private async sendCard(attrs: Record<string, any>) {
    const cardTitle = String(attrs.title ?? '')
    const prompt = String(attrs.prompt || cardTitle || '卡片消息')
    const url = String(attrs.url ?? '')
    const desc = String(attrs.desc ?? '')
    const image = String(attrs.image ?? '')

    const lines: string[] = []
    if (image) lines.push(`![${escapeMarkdown(cardTitle || 'cover')}](${image})`)
    if (cardTitle) lines.push(`### ${escapeMarkdown(cardTitle)}`)
    if (desc) lines.push(escapeMarkdown(desc))
    const text = lines.join('\n\n') || prompt

    if (url) {
      await this.sendActionCard(prompt, text, [{
        title: String(attrs.buttonTitle || '查看详情'),
        actionURL: url,
        row: 0,
      }])
    } else {
      await this.sendMarkdown(prompt, text)
    }
  }

  private takeAt(): SessionWebhookAt | undefined {
    if (!this.atUserIds.length && !this.isAtAll) return undefined
    const at: SessionWebhookAt = {
      ...(this.atUserIds.length ? { atUserIds: [...this.atUserIds] } : {}),
      ...(this.isAtAll ? { isAtAll: true } : {}),
    }
    this.atUserIds = []
    this.isAtAll = false
    return at
  }

  private async flush() {
    const plain = this.plain.trim()
    const markdown = this.markdown.trim()
    const rich = this.rich
    const title = this.title
    const buttons = this.buttons
    const media = this.media
    const at = this.takeAt()

    this.plain = ''
    this.markdown = ''
    this.rich = false
    this.title = ''
    this.buttons = []
    this.buttonRow = 0
    this.media = []

    if (buttons.length > 0) {
      const body = markdown || plain || deriveTitle(title, buttons[0].title, '请选择操作')
      await this.sendActionCard(deriveTitle(title, body), body, buttons, at)
    } else if (rich && markdown) {
      const mdTitle = deriveTitle(title, markdown)
      const chunks = splitText(markdown, MARKDOWN_LIMIT)
      for (let i = 0; i < chunks.length; i++) {
        await this.sendMarkdown(mdTitle, chunks[i], i === 0 ? at : undefined)
      }
    } else if (plain) {
      const chunks = splitText(plain, TEXT_LIMIT)
      for (let i = 0; i < chunks.length; i++) {
        await this.sendPlainText(chunks[i], i === 0 ? at : undefined)
      }
    }

    for (const item of media) {
      await this.sendMedia(item)
    }
  }

  private async sendPlainText(content: string, at?: SessionWebhookAt) {
    const webhookPayload: SessionWebhookPayload = {
      msgtype: 'text',
      text: { content },
      ...(at ? { at } : {}),
    }
    await this.sendWithWebhookFallback(webhookPayload, 'sampleText', { content }, content)
  }

  private async sendMarkdown(title: string, text: string, at?: SessionWebhookAt) {
    const webhookPayload: SessionWebhookPayload = {
      msgtype: 'markdown',
      markdown: { title, text },
      ...(at ? { at } : {}),
    }
    await this.sendWithWebhookFallback(webhookPayload, 'sampleMarkdown', { title, text }, text)
  }

  private async sendActionCard(title: string, text: string, buttons: ActionButton[], at?: SessionWebhookAt) {
    const horizontal = buttons.length === 2 && buttons[0].row === buttons[1].row
    const webhookPayload: SessionWebhookPayload = buttons.length === 1
      ? {
        msgtype: 'actionCard',
        actionCard: {
          title,
          text,
          singleTitle: buttons[0].title,
          singleURL: buttons[0].actionURL,
        },
        ...(at ? { at } : {}),
      }
      : {
        msgtype: 'actionCard',
        actionCard: {
          title,
          text,
          btnOrientation: horizontal ? '1' : '0',
          btns: buttons.map(b => ({ title: b.title, actionURL: b.actionURL })),
        },
        ...(at ? { at } : {}),
      }

    // Build OpenAPI fallback payload (`sampleActionCard`..`sampleActionCard6`)
    const { msgKey, msgParam } = buildOpenApiActionCard(title, text, buttons, horizontal)
    await this.sendWithWebhookFallback(webhookPayload, msgKey, msgParam, text)
  }

  private async sendWithWebhookFallback(
    webhookPayload: SessionWebhookPayload,
    msgKey: string,
    msgParam: Record<string, unknown>,
    contentPreview: string,
  ) {
    const webhook = this.host.webhooks.resolve(this.channelId, this.referrer)
    if (webhook) {
      try {
        await this.host.api.sendSessionWebhook(webhook, webhookPayload)
        this.results.push({
          id: nextWebhookId(),
          content: contentPreview,
          created_at: Date.now(),
        })
        return
      } catch (e) {
        this.host.webhooks.invalidate(this.channelId, webhook)
        this.host.warn(`通过 sessionWebhook 回复失败，回退至主动 OpenAPI 发送: ${(e as Error).message}`)
      }
    }
    await this.sendOpenApi(msgKey, msgParam, contentPreview)
  }

  private async sendOpenApi(msgKey: string, msgParam: Record<string, unknown>, contentPreview: string) {
    const response = this.target.isDirect
      ? await this.host.api.sendOToMessages([this.target.userId], msgKey, msgParam)
      : await this.host.api.sendGroupMessage(this.target.conversationId, msgKey, msgParam)
    const id = response.processQueryKey || nextWebhookId()
    if (response.processQueryKey) {
      this.host.rememberSent(response.processQueryKey, this.channelId)
    }
    this.results.push({
      id,
      content: contentPreview,
      created_at: Date.now(),
    })
  }

  private async sendMedia(item: MediaItem) {
    const { element, kind } = item
    const existingMediaId = typeof element.attrs.dingtalkMediaId === 'string' && element.attrs.dingtalkMediaId
      ? element.attrs.dingtalkMediaId
      : undefined
    const src = String(element.attrs.src ?? element.attrs.url ?? '')

    if (kind === 'image') {
      let photoURL: string
      if (existingMediaId) {
        photoURL = existingMediaId
      } else if (/^https?:\/\//i.test(src) && !isLoopbackUrl(src)) {
        photoURL = src
      } else {
        const { blob, filename } = await this.loadFile(element, 'image.png')
        photoURL = await this.host.api.uploadMedia('image', blob, filename)
      }
      await this.sendOpenApi('sampleImageMsg', { photoURL }, '[图片]')
      return
    }

    if (kind === 'audio') {
      const mediaId = existingMediaId ?? await this.uploadElement('voice', element, 'audio.amr')
      const duration = Number(element.attrs.duration)
      await this.sendOpenApi('sampleAudio', {
        mediaId,
        duration: String(Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 1000),
      }, '[语音]')
      return
    }

    if (kind === 'video') {
      const { blob, filename } = await this.loadFile(element, 'video.mp4')
      const videoMediaId = existingMediaId ?? await this.host.api.uploadMedia('video', blob, filename)
      const videoType = extWithoutDot(filename) || 'mp4'
      let picMediaId: string
      if (typeof element.attrs.poster === 'string' && element.attrs.poster) {
        const poster = await this.loadFromSrc(element.attrs.poster, undefined, 'poster.png')
        picMediaId = await this.host.api.uploadMedia('image', poster.blob, poster.filename)
      } else {
        picMediaId = await this.host.api.getFallbackPosterMediaId()
      }
      const duration = Number(element.attrs.duration)
      const width = Number(element.attrs.width)
      const height = Number(element.attrs.height)
      await this.sendOpenApi('sampleVideo', {
        videoMediaId,
        picMediaId,
        videoType,
        duration: String(Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 1),
        width: String(Number.isFinite(width) && width > 0 ? Math.round(width) : 720),
        height: String(Number.isFinite(height) && height > 0 ? Math.round(height) : 1280),
      }, '[视频]')
      return
    }

    // file
    const { blob, filename } = await this.loadFile(element, 'file.bin')
    const mediaId = existingMediaId ?? await this.host.api.uploadMedia('file', blob, filename)
    const fileType = extWithoutDot(filename) || 'bin'
    await this.sendOpenApi('sampleFile', {
      mediaId,
      fileName: filename,
      fileType,
    }, `[文件 ${filename}]`)
  }

  private async uploadElement(type: 'image' | 'voice' | 'video' | 'file', element: h, fallbackName: string): Promise<string> {
    const { blob, filename } = await this.loadFile(element, fallbackName)
    return this.host.api.uploadMedia(type, blob, filename)
  }

  private async loadFile(element: h, fallbackName: string): Promise<{ blob: Blob; filename: string }> {
    const src = String(element.attrs.src ?? element.attrs.url ?? '')
    const explicitName = String(element.attrs.title ?? element.attrs.filename ?? '').trim() || undefined
    if (!src) throw new Error(`${element.type} 元素缺少 src`)
    return this.loadFromSrc(src, explicitName, fallbackName)
  }

  private async loadFromSrc(src: string, explicitName: string | undefined, fallbackName: string): Promise<{ blob: Blob; filename: string }> {
    if (src.startsWith('base64://')) {
      return {
        blob: new Blob([Buffer.from(src.slice(9), 'base64')]),
        filename: explicitName || fallbackName,
      }
    }
    if (/^(https?|data):/i.test(src)) {
      const file = await fetchHttpFile(this.host.http, src)
      return {
        blob: new Blob([file.data], { type: file.type }),
        filename: explicitName || file.filename || fallbackName,
      }
    }
    const local = src.startsWith('file:') ? fileURLToPath(src) : src
    const data = await readFile(local)
    return {
      blob: new Blob([data]),
      filename: explicitName || path.basename(local) || fallbackName,
    }
  }
}

function buildOpenApiActionCard(
  title: string,
  text: string,
  buttons: ActionButton[],
  horizontal: boolean,
): { msgKey: string; msgParam: Record<string, string> } {
  if (buttons.length === 1) {
    return {
      msgKey: 'sampleActionCard',
      msgParam: {
        title,
        text,
        singleTitle: buttons[0].title,
        singleURL: buttons[0].actionURL,
      },
    }
  }
  if (buttons.length === 2 && horizontal) {
    return {
      msgKey: 'sampleActionCard6',
      msgParam: {
        title,
        text,
        buttonTitle1: buttons[0].title,
        buttonUrl1: buttons[0].actionURL,
        buttonTitle2: buttons[1].title,
        buttonUrl2: buttons[1].actionURL,
      },
    }
  }
  const capped = buttons.slice(0, 5)
  const extra = buttons.slice(5)
  const fullText = extra.length
    ? `${text}\n\n${extra.map(b => `[${escapeMarkdown(b.title)}](${b.actionURL})`).join(' | ')}`
    : text
  const msgParam: Record<string, string> = { title, text: fullText }
  for (let i = 0; i < capped.length; i++) {
    msgParam[`actionTitle${i + 1}`] = capped[i].title
    msgParam[`actionURL${i + 1}`] = capped[i].actionURL
  }
  return {
    msgKey: `sampleActionCard${capped.length}`,
    msgParam,
  }
}

function extWithoutDot(filename: string): string {
  const ext = path.extname(filename).replace(/^\./, '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase()
  return ext
}
