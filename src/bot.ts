import { h } from '@luckylillia-dev/plugin-sdk'
import type {
  Bot, Context, Feature, Http, HttpFile, NeutralEvent, NeutralResource, SendOptions, Universal,
} from '@luckylillia-dev/plugin-sdk'
import type { DingTalkApi } from './api.js'
import { decodeBotMessage, decodeCardCallback, type DecodeContext, type EventData } from './decode.js'
import { MessageEncoder, type EncoderHost } from './encode.js'
import { channelOf, parseChannel, privateChannel, SessionWebhookCache } from './ids.js'
import type { MediaStore } from './media.js'
import {
  BOT_MESSAGE_TOPIC,
  CARD_CALLBACK_TOPIC,
  type BotMessagePayload,
  type CardCallbackPayload,
  type RecallResponse,
  type SendResponse,
  type SessionWebhookResponse,
  type StreamFrame,
  type UploadMediaType,
} from './types.js'

/** Satori's Status, which the SDK exports as a type only */
export const Status = {
  OFFLINE: 0,
  ONLINE: 1,
  CONNECT: 2,
  DISCONNECT: 3,
  RECONNECT: 4,
} as const satisfies Record<string, Universal.Status>

/**
 * `bot.internal`: exposes DingTalk OpenAPI v1.0 & OAPI helpers for plugins via
 * `internalOf(bot, 'dingtalk')?.sendGroupMessage(...)` or raw `.request(method, path, body)`.
 */
export type DingTalkInternal = {
  request<T = any>(method: string, path: string, body?: unknown): Promise<T>
  oapiRequest<T = any>(
    method: string,
    path: string,
    data?: unknown,
    params?: Record<string, string | number | boolean | undefined>,
  ): Promise<T>
  getAccessToken(forceRefresh?: boolean): Promise<string>
  sendSessionWebhook(webhookUrl: string, payload: Record<string, unknown>): Promise<SessionWebhookResponse>
  sendGroupMessage(openConversationId: string, msgKey: string, msgParam: string | Record<string, unknown>): Promise<SendResponse>
  sendOToMessages(userIds: string[], msgKey: string, msgParam: string | Record<string, unknown>): Promise<SendResponse>
  recallGroupMessages(openConversationId: string, processQueryKeys: string[]): Promise<RecallResponse>
  recallOToMessages(processQueryKeys: string[]): Promise<RecallResponse>
  downloadMessageFile(downloadCode: string): Promise<HttpFile>
  uploadMedia(type: UploadMediaType, file: Blob, filename: string): Promise<string>
} & Record<string, (...args: any[]) => Promise<any>>

export interface BotOptions {
  media?: MediaStore
}

const MAX_SENT_CACHE = 2_000

/** One DingTalk enterprise internal robot (by clientId / robotCode). */
export class DingTalkBot implements Bot, EncoderHost {
  readonly platform = 'dingtalk'
  readonly selfId: string
  readonly sid: string
  status: Universal.Status = Status.CONNECT
  readonly features: readonly Feature[] = [
    'guild.plain',
    'message.markdown',
    'message.card',
    'message.button',
    'message.proactive',
  ]
  user: NeutralResource
  readonly internal: DingTalkInternal
  readonly webhooks = new SessionWebhookCache()
  private sn = 0
  /** processQueryKey → channelId, for recall lookup */
  private readonly sentMessages = new Map<string, string>()

  constructor(
    readonly ctx: Context,
    readonly api: DingTalkApi,
    readonly http: Http,
    private readonly options: BotOptions = {},
  ) {
    this.selfId = api.robotCode
    this.sid = `${this.platform}:${this.selfId}`
    this.user = { id: this.selfId, name: this.selfId, is_bot: true }
    this.internal = createInternal(api)
  }

  get decodeContext(): DecodeContext {
    return { selfId: this.selfId, media: this.options.media }
  }

  warn(message: string) {
    this.ctx.logger('dingtalk').warn(message)
  }

  setStatus(status: Universal.Status) {
    if (this.status === status) return
    this.status = status
    this.ctx.parallel('bot/status', this).catch(e => this.warn(String(e)))
  }

  rememberSent(processQueryKey: string, channelId: string) {
    if (!processQueryKey) return
    this.sentMessages.delete(processQueryKey)
    this.sentMessages.set(processQueryKey, channelId)
    while (this.sentMessages.size > MAX_SENT_CACHE) {
      const oldest = this.sentMessages.keys().next().value
      if (oldest === undefined) break
      this.sentMessages.delete(oldest)
    }
  }

  event(data: EventData): NeutralEvent {
    return {
      sn: ++this.sn,
      self_id: this.selfId,
      platform: this.platform,
      timestamp: Date.now(),
      login: { sn: 1, user: this.user, platform: this.platform, status: this.status },
      referrer: undefined,
      ...data,
    } as NeutralEvent
  }

  private async dispatch(events: EventData[]) {
    for (const data of events) {
      await this.ctx.bots.dispatch(this, this.event(data))
    }
  }

  /** Handles one decoded DingTalk Stream `CALLBACK` or `EVENT` frame. */
  async handleFrame(frame: StreamFrame) {
    const topic = frame.headers?.topic ?? ''
    let parsed: unknown = frame.data
    if (typeof frame.data === 'string' && frame.data.trim()) {
      try {
        parsed = JSON.parse(frame.data)
      } catch {
        this.warn(`无法解析钉钉推送数据 (${topic})`)
        return
      }
    }

    const topicName = topic.replace(/^\/+/, '') || frame.type.toLowerCase()
    await this.dispatch([{
      type: 'internal',
      _type: `dingtalk/${topicName}`,
      _data: parsed,
    }])

    if (topic === BOT_MESSAGE_TOPIC && isRecord(parsed)) {
      const payload = parsed as BotMessagePayload
      const chId = channelOf(payload)
      this.webhooks.remember(chId, payload.sessionWebhook, payload.sessionWebhookExpiredTime, payload.conversationId)
      const event = await decodeBotMessage(payload, this.decodeContext)
      await this.dispatch([event])
      return
    }

    if (topic === CARD_CALLBACK_TOPIC && isRecord(parsed)) {
      const payload = parsed as CardCallbackPayload
      await this.dispatch([decodeCardCallback(payload)])
    }
  }

  async sendMessage(channelId: string, content: h.Fragment, options: SendOptions = {}): Promise<NeutralResource[]> {
    const elements = h.normalize(content)
    if (options.quote) elements.unshift(h('quote', { id: options.quote }))
    const outgoing = await this.ctx.bots.beforeSend(this, channelId, elements, options)
    if (!outgoing.length) return []
    return new MessageEncoder(this, channelId, options.referrer).send(outgoing)
  }

  sendPrivateMessage(userId: string, content: h.Fragment, options?: SendOptions): Promise<NeutralResource[]> {
    return this.sendMessage(privateChannel(userId), content, options)
  }

  async createDirectChannel(userId: string): Promise<NeutralResource> {
    return { id: privateChannel(userId), type: 1 }
  }

  async deleteMessage(channelId: string, messageId: string): Promise<void> {
    if (!messageId) throw new Error('撤回消息缺少 messageId')
    if (messageId.startsWith('webhook:')) {
      throw new Error('通过 sessionWebhook 回复的消息不支持撤回（钉钉未返回 processQueryKey）')
    }
    const effectiveChannel = channelId || this.sentMessages.get(messageId) || ''
    const target = parseChannel(effectiveChannel)
    if (target.isDirect) {
      await this.api.recallOToMessages([messageId])
    } else {
      if (!target.conversationId) throw new Error('撤回群消息缺少群会话 ID')
      await this.api.recallGroupMessages(target.conversationId, [messageId])
    }
    this.sentMessages.delete(messageId)
  }

  dispose() {
    this.webhooks.clear()
    this.sentMessages.clear()
  }
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function createInternal(api: DingTalkApi): DingTalkInternal {
  return {
    request: (method, path, body) => api.request(method, path, body),
    oapiRequest: (method, path, data, params) => api.oapiRequest(method, path, data, params),
    getAccessToken: async (forceRefresh) => (await api.getAccessToken(forceRefresh)).accessToken,
    sendSessionWebhook: (webhookUrl, payload) => api.sendSessionWebhook(webhookUrl, payload),
    sendGroupMessage: (openConversationId, msgKey, msgParam) => api.sendGroupMessage(openConversationId, msgKey, msgParam),
    sendOToMessages: (userIds, msgKey, msgParam) => api.sendOToMessages(userIds, msgKey, msgParam),
    recallGroupMessages: (openConversationId, processQueryKeys) => api.recallGroupMessages(openConversationId, processQueryKeys),
    recallOToMessages: (processQueryKeys) => api.recallOToMessages(processQueryKeys),
    downloadMessageFile: (downloadCode) => api.downloadMessageFile(downloadCode),
    uploadMedia: (type, file, filename) => api.uploadMedia(type, file, filename),
  }
}
