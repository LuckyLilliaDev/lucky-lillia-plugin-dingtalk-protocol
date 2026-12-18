import { Schema } from '@luckylillia-dev/plugin-sdk'

export interface Config {
  clientId: string
  clientSecret: string
  /** Optional robot code; defaults to clientId (same for DingTalk enterprise internal apps) */
  robotCode: string
  /** Subscribe to `/v1.0/card/instances/callback` in Stream mode */
  useCardCallback: boolean
  /** DingTalk OpenAPI v1.0 base URL */
  apiBase: string
  /** DingTalk legacy OAPI base URL (used for /media/upload) */
  oapiBase: string
  /** Max inbound media size downloaded to local storage, in MB (0 disables download) */
  mediaMaxSize: number
  /** Days to keep downloaded inbound media files */
  mediaCacheDays: number
}

export const DEFAULT_API_BASE = 'https://api.dingtalk.com'
export const DEFAULT_OAPI_BASE = 'https://oapi.dingtalk.com'

// Root Schema.object so WebUI SchemaForm renders native inputs instead of falling back to raw JSON.
export const Config: Schema<Config> = Schema.object({
  clientId: Schema.string().default('')
    .description('Client ID（AppKey）：在钉钉开发者后台「凭证与基础信息」中获取'),
  clientSecret: Schema.string().role('secret').default('')
    .description('Client Secret（AppSecret）：在钉钉开发者后台「凭证与基础信息」中获取'),
  robotCode: Schema.string().default('')
    .description('Robot Code：机器人编码，企业内部应用默认与 Client ID 相同，留空自动使用 Client ID'),
  useCardCallback: Schema.boolean().default(true)
    .description('互动卡片回调：在 Stream 长连接中订阅 /v1.0/card/instances/callback，接收互动卡片按钮点击事件'),
  apiBase: Schema.string().role('link').default(DEFAULT_API_BASE)
    .description('开放平台 API 地址：默认 https://api.dingtalk.com，用于 OAuth、Stream 握手与机器人 v1.0 接口'),
  oapiBase: Schema.string().role('link').default(DEFAULT_OAPI_BASE)
    .description('旧版 OAPI 地址：默认 https://oapi.dingtalk.com，用于媒体文件上传（/media/upload）'),
  mediaMaxSize: Schema.natural().min(0).max(20).default(20)
    .description('媒体下载上限（MB）：收到的图片、语音、视频和文件不超过此大小时下载到本地供插件使用（0 为不下载）'),
  mediaCacheDays: Schema.natural().min(1).default(7)
    .description('媒体缓存保留天数：下载到本地的媒体文件保留天数'),
}) as Schema<Config>
