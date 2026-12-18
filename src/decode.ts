import { h } from '@luckylillia-dev/plugin-sdk'
import type { NeutralEvent, NeutralUser } from '@luckylillia-dev/plugin-sdk'
import { channelOf, privateChannel, senderIdOf } from './ids.js'
import type { MediaStore } from './media.js'
import type {
  BotMessagePayload,
  CardCallbackContent,
  CardCallbackPayload,
  DingTalkReferrer,
  MessageFileContent,
  RichTextSegment,
} from './types.js'

export interface DecodeContext {
  selfId: string
  media?: MediaStore
}

/** An event before the bot stamps it with sn, self_id, platform, and login */
export type EventData = Partial<NeutralEvent> & { type: string }

/** Satori channel types */
const TEXT = 0
const DIRECT = 1

function isAtBot(payload: BotMessagePayload, selfId: string): boolean {
  if (payload.isInAtList) return true
  if (!payload.atUsers?.length) return false
  return payload.atUsers.some(
    u => (payload.chatbotUserId && u.dingtalkId === payload.chatbotUserId)
      || u.staffId === selfId
      || u.dingtalkId === selfId,
  )
}

function fileBodyOf(payload: BotMessagePayload, key: 'picture' | 'audio' | 'video' | 'file'): MessageFileContent | undefined {
  return payload.content ?? payload[key]
}

function richTextSegmentsOf(payload: BotMessagePayload): RichTextSegment[] {
  const segments = payload.content?.richText
    ?? payload.richText?.richText
    ?? payload.richText?.content
    ?? payload.content?.content
  return Array.isArray(segments) ? segments : []
}

async function decodeMedia(
  elementType: 'img' | 'audio' | 'video' | 'file',
  downloadCode: string | undefined,
  label: string,
  ctx: DecodeContext,
  options: { fileName?: string; defaultExt?: string; duration?: number; title?: string } = {},
): Promise<h> {
  const src = downloadCode
    ? await ctx.media?.url(downloadCode, { fileName: options.fileName, defaultExt: options.defaultExt })
    : undefined
  if (!src) {
    const suffix = options.fileName ? ` ${options.fileName}` : (options.title ? ` ${options.title}` : '')
    return h.text(`[${label}${suffix}]`)
  }
  return h(elementType, {
    src,
    ...(options.fileName ? { title: options.fileName } : options.title ? { title: options.title } : {}),
    ...(options.duration !== undefined ? { duration: options.duration } : {}),
  })
}

/** Decodes a DingTalk inbound bot message payload into Satori elements. */
export async function decodeMessageElements(payload: BotMessagePayload, ctx: DecodeContext): Promise<h[]> {
  const elements: h[] = []

  switch (payload.msgtype) {
    case 'text': {
      const content = payload.text?.content
      if (typeof content === 'string' && content.length > 0) {
        elements.push(h.text(content))
      }
      break
    }
    case 'picture': {
      const body = fileBodyOf(payload, 'picture')
      const code = body?.downloadCode || body?.pictureDownloadCode
      elements.push(await decodeMedia('img', code, '图片', ctx, { defaultExt: '.jpg' }))
      break
    }
    case 'richText': {
      for (const segment of richTextSegmentsOf(payload)) {
        if (typeof segment.text === 'string' && segment.text.length > 0) {
          elements.push(h.text(segment.text))
        } else if (segment.type === 'picture' || segment.downloadCode || segment.pictureDownloadCode) {
          const code = segment.downloadCode || segment.pictureDownloadCode
          elements.push(await decodeMedia('img', code, '图片', ctx, { defaultExt: '.jpg' }))
        }
      }
      break
    }
    case 'audio': {
      const body = fileBodyOf(payload, 'audio')
      const recognition = typeof body?.recognition === 'string' ? body.recognition.trim() : ''
      const audioEl = await decodeMedia('audio', body?.downloadCode, '语音', ctx, {
        defaultExt: '.amr',
        duration: body?.duration,
        title: recognition || undefined,
      })
      elements.push(audioEl)
      if (recognition && audioEl.type === 'audio') {
        elements.push(h.text(' ' + recognition))
      }
      break
    }
    case 'video': {
      const body = fileBodyOf(payload, 'video')
      const ext = body?.videoType ? `.${body.videoType.replace(/^\./, '')}` : '.mp4'
      elements.push(await decodeMedia('video', body?.downloadCode, '视频', ctx, {
        defaultExt: ext,
        duration: body?.duration,
      }))
      break
    }
    case 'file': {
      const body = fileBodyOf(payload, 'file')
      elements.push(await decodeMedia('file', body?.downloadCode, '文件', ctx, {
        fileName: body?.fileName,
      }))
      break
    }
    default: {
      const fallback = payload.text?.content
      if (typeof fallback === 'string' && fallback.length > 0) {
        elements.push(h.text(fallback))
      } else {
        elements.push(h.text(`[${payload.msgtype || '未知消息'}]`))
      }
      break
    }
  }

  // Prepend `<at id="<selfId>"/>` in group chats where the bot was mentioned so `Session.stripped` works cleanly
  if (payload.conversationType !== '1' && isAtBot(payload, ctx.selfId)) {
    if (elements[0]?.type === 'text') {
      const trimmed = String(elements[0].attrs.content ?? '').trimStart()
      if (trimmed) {
        elements[0] = h.text(' ' + trimmed)
      } else {
        elements.shift()
      }
    }
    elements.unshift(h('at', { id: ctx.selfId }))
  }

  return elements
}

/** Decodes a DingTalk Stream bot message callback into a Satori `message-created` event. */
export async function decodeBotMessage(payload: BotMessagePayload, ctx: DecodeContext): Promise<EventData> {
  const isDirect = payload.conversationType === '1'
  const userId = senderIdOf(payload)
  const nick = payload.senderNick || undefined
  const user: NeutralUser = {
    id: userId,
    name: nick || userId,
    ...(nick ? { nick } : {}),
  }

  const channelId = channelOf(payload)
  const channel = isDirect
    ? { id: channelId, type: DIRECT }
    : { id: channelId, type: TEXT, ...(payload.conversationTitle ? { name: payload.conversationTitle } : {}) }

  const guild = isDirect
    ? undefined
    : { id: payload.conversationId, ...(payload.conversationTitle ? { name: payload.conversationTitle } : {}) }

  const member = isDirect
    ? undefined
    : {
      user,
      ...(nick ? { nick } : {}),
      ...(payload.isAdmin ? { roles: [{ id: 'admin', name: 'admin' }] } : {}),
    }

  const elements = await decodeMessageElements(payload, ctx)
  const parsedTime = Number(payload.createAt)
  const createdAt = Number.isFinite(parsedTime) && parsedTime > 0 ? parsedTime : Date.now()

  const referrer: DingTalkReferrer | undefined = payload.sessionWebhook
    ? {
      sessionWebhook: payload.sessionWebhook,
      expiresAt: payload.sessionWebhookExpiredTime,
      conversationId: payload.conversationId,
      channelId,
    }
    : undefined

  return {
    type: 'message-created',
    channel,
    ...(guild ? { guild } : {}),
    user,
    ...(member ? { member } : {}),
    message: {
      id: payload.msgId || String(createdAt),
      content: elements.join(''),
      created_at: createdAt,
    },
    ...(referrer ? { referrer } : {}),
    timestamp: createdAt,
  }
}

/** Decodes a DingTalk interactive card callback (`/v1.0/card/instances/callback`) into `interaction/button`. */
export function decodeCardCallback(payload: CardCallbackPayload): EventData {
  let contentObj: CardCallbackContent | undefined
  if (typeof payload.content === 'string') {
    try {
      contentObj = JSON.parse(payload.content) as CardCallbackContent
    } catch {
      contentObj = undefined
    }
  } else if (payload.content && typeof payload.content === 'object') {
    contentObj = payload.content
  }

  const privateData = contentObj?.cardPrivateData
  const actionId = privateData?.actionIds?.find(id => typeof id === 'string' && id.length > 0)
  const params = privateData?.params

  let buttonId = actionId || ''
  if (!buttonId && params && typeof params === 'object') {
    if (typeof params.id === 'string' && params.id) buttonId = params.id
    else if (typeof params.action === 'string' && params.action) buttonId = params.action
  }
  if (!buttonId) buttonId = payload.outTrackId || 'card-action'

  let data: string | undefined
  if (params && typeof params === 'object' && Object.keys(params).length > 0) {
    data = JSON.stringify(params)
  }

  const userId = payload.userId || ''
  const user: NeutralUser = { id: userId, name: userId }
  const spaceId = payload.conversationId || payload.spaceId || ''
  const isDirect = payload.conversationType === '1'
    || payload.spaceType === 'IM_SINGLE'
    || !spaceId

  const where = isDirect
    ? { channel: { id: privateChannel(userId), type: DIRECT } }
    : { channel: { id: spaceId, type: TEXT }, guild: { id: spaceId }, member: { user } }

  return {
    type: 'interaction/button',
    ...where,
    user,
    button: {
      id: buttonId,
      ...(data !== undefined ? { data } : {}),
    },
    message: {
      id: payload.outTrackId || buttonId,
    },
    timestamp: Date.now(),
  }
}
