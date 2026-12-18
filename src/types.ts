/** DingTalk Stream & Robot OpenAPI types */

export const BOT_MESSAGE_TOPIC = '/v1.0/im/bot/messages/get'
export const CARD_CALLBACK_TOPIC = '/v1.0/card/instances/callback'

export interface AccessTokenResponse {
  accessToken: string
  expireIn: number
}

export interface StreamSubscription {
  type: 'CALLBACK' | 'EVENT'
  topic: string
}

export interface StreamOpenRequest {
  clientId: string
  clientSecret: string
  subscriptions: StreamSubscription[]
  ua?: string
  localIp?: string
}

export interface StreamOpenResponse {
  endpoint: string
  ticket: string
}

export interface StreamFrameHeaders {
  appId?: string
  connectionId?: string
  contentType?: string
  messageId?: string
  time?: string | number
  topic?: string
  [key: string]: unknown
}

export interface StreamFrame {
  specVersion?: string
  type: 'SYSTEM' | 'CALLBACK' | 'EVENT' | (string & {})
  headers: StreamFrameHeaders
  data: string
}

export interface StreamAckFrame {
  code: number
  headers: {
    contentType: string
    messageId: string
  }
  message: string
  data: string
}

export interface AtUser {
  dingtalkId?: string
  staffId?: string
}

export interface RichTextSegment {
  text?: string
  type?: 'picture' | 'text' | (string & {})
  downloadCode?: string
  pictureDownloadCode?: string
}

export interface MessageFileContent {
  downloadCode?: string
  pictureDownloadCode?: string
  fileName?: string
  fileId?: string
  spaceId?: string
  duration?: number
  recognition?: string
  videoType?: string
  richText?: RichTextSegment[]
  content?: RichTextSegment[]
  [key: string]: unknown
}

export interface BotMessagePayload {
  conversationId: string
  /** '1' = private (DM), '2' = group chat */
  conversationType: '1' | '2' | (string & {})
  conversationTitle?: string
  msgId: string
  createAt?: number | string
  senderId?: string
  senderStaffId?: string
  senderNick?: string
  senderCorpId?: string
  chatbotCorpId?: string
  chatbotUserId?: string
  robotCode?: string
  isAdmin?: boolean
  isInAtList?: boolean
  atUsers?: AtUser[]
  sessionWebhook?: string
  sessionWebhookExpiredTime?: number
  msgtype: 'text' | 'picture' | 'richText' | 'audio' | 'video' | 'file' | 'unknownMsgType' | (string & {})
  text?: { content?: string }
  content?: MessageFileContent
  /** Alternate nested forms used by some SDKs / payloads */
  picture?: MessageFileContent
  richText?: MessageFileContent
  audio?: MessageFileContent
  video?: MessageFileContent
  file?: MessageFileContent
  [key: string]: unknown
}

export interface CardPrivateData {
  actionIds?: string[]
  params?: Record<string, unknown>
}

export interface CardCallbackContent {
  cardPrivateData?: CardPrivateData
  [key: string]: unknown
}

export interface CardCallbackPayload {
  type?: string
  outTrackId?: string
  corpId?: string
  userId?: string
  userIdType?: number
  spaceType?: string
  spaceId?: string
  conversationId?: string
  conversationType?: string
  content?: string | CardCallbackContent
  extension?: string
  [key: string]: unknown
}

export interface SendResponse {
  processQueryKey?: string
  invalidStaffIdList?: string[]
  flowControlledStaffIdList?: string[]
}

export interface RecallResponse {
  successResult?: string[]
  failedResult?: Record<string, string>
}

export interface DownloadFileResponse {
  downloadUrl: string
}

export type UploadMediaType = 'image' | 'voice' | 'video' | 'file'

export interface UploadMediaResponse {
  errcode: number
  errmsg?: string
  media_id?: string
  type?: string
  created_at?: number
}

export interface SessionWebhookAt {
  atUserIds?: string[]
  atMobiles?: string[]
  isAtAll?: boolean
}

export interface SessionWebhookActionCardButton {
  title: string
  actionURL: string
}

export type SessionWebhookPayload =
  | {
    msgtype: 'text'
    text: { content: string }
    at?: SessionWebhookAt
  }
  | {
    msgtype: 'markdown'
    markdown: { title: string; text: string }
    at?: SessionWebhookAt
  }
  | {
    msgtype: 'actionCard'
    actionCard: {
      title: string
      text: string
      btnOrientation?: '0' | '1'
      singleTitle?: string
      singleURL?: string
      btns?: SessionWebhookActionCardButton[]
    }
    at?: SessionWebhookAt
  }

export interface SessionWebhookResponse {
  errcode?: number
  errmsg?: string
}

export interface DingTalkReferrer {
  sessionWebhook?: string
  expiresAt?: number
  conversationId?: string
  channelId?: string
}
