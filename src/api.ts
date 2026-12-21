import type { Http } from '@luckylillia-dev/plugin-sdk'

export interface HttpFile {
  data: ArrayBuffer
  type: string
  filename: string
}

export async function fetchHttpFile(http: Http, url: string, signal?: AbortSignal): Promise<HttpFile> {
  const response = await http(url, { method: 'GET', signal })
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim())
  const type = response.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream'
  let filename = ''
  const cd = response.headers.get('content-disposition')
  if (cd) {
    const utf8 = /filename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(cd)
    const plain = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(cd)
    filename = utf8 ? decodeURIComponent(utf8[1]) : (plain?.[1]?.trim() ?? '')
  }
  if (!filename && !url.startsWith('data:')) {
    try {
      const seg = new URL(url).pathname.split('/').pop() ?? ''
      filename = decodeURIComponent(seg)
    } catch {}
  }
  const data = await response.arrayBuffer()
  return { data, type, filename }
}
import type {
  AccessTokenResponse,
  DownloadFileResponse,
  RecallResponse,
  SendResponse,
  SessionWebhookPayload,
  SessionWebhookResponse,
  StreamOpenResponse,
  StreamSubscription,
  UploadMediaResponse,
  UploadMediaType,
} from './types.js'

const AUTH_ERROR_CODES = new Set([
  'invalidAppKey',
  'invalidAppSecret',
  'invalidClientId',
  'invalidClientSecret',
  'InvalidClientIdOrSecret',
  'invalidAppKeyOrAppSecret',
  'AppNotFound',
  '40089',
  '40096',
  '43003',
])

const TOKEN_EXPIRED_CODES = new Set([
  'InvalidAuthentication',
  'invalidAccessToken',
  '33001',
  '40014',
  '42001',
])

const MAX_RETRY_AFTER = 30
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000
const USER_AGENT = 'luckylillia-dingtalk/0.1.0'

/** Minimal 1x1 dark PNG used as fallback video cover when caller provides no poster image */
const FALLBACK_POSTER_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

export class DingTalkError extends Error {
  constructor(
    readonly method: string,
    readonly status: number,
    readonly code: string,
    readonly description: string,
    readonly retryAfter?: number,
  ) {
    super(`钉钉 ${method} 失败 (${code || status}): ${description}`)
    this.name = 'DingTalkError'
  }

  get isAuthError(): boolean {
    if (AUTH_ERROR_CODES.has(this.code)) return true
    if ((this.status === 401 || this.status === 403)
      && (this.method.includes('oauth2/accessToken') || this.method.includes('gateway/connections/open'))) {
      return true
    }
    return false
  }

  get isTokenExpired(): boolean {
    if (TOKEN_EXPIRED_CODES.has(this.code)) return true
    if (this.status === 401
      && !this.method.includes('oauth2/accessToken')
      && !this.method.includes('gateway/connections/open')) {
      return true
    }
    return false
  }
}

export interface ApiOptions {
  clientId: string
  clientSecret: string
  robotCode?: string
  /** Without trailing slash, e.g. https://api.dingtalk.com */
  apiBase: string
  /** Without trailing slash, e.g. https://oapi.dingtalk.com */
  oapiBase: string
}

interface TokenCache {
  value: string
  expiresAt: number
  expireIn: number
}

/** Redacts secrets, access tokens, webhook sessions, and stream tickets from strings. */
export function redactSecrets(message: string, secrets: readonly (string | undefined)[] = []): string {
  let result = message
  for (const secret of secrets) {
    if (secret && result.includes(secret)) {
      result = result.split(secret).join('<secret>')
    }
  }
  return result
    .replace(/([?&](?:access_token|session|ticket)=)[^&\s"'<>]+/gi, '$1<redacted>')
}

/**
 * DingTalk OpenAPI v1.0 & OAPI client over `ctx.http` with automatic OAuth2 token refresh,
 * 429 retry handling, and secret redaction.
 */
export class DingTalkApi {
  readonly apiBase: string
  readonly oapiBase: string
  readonly robotCode: string
  private tokenCache?: TokenCache
  private tokenPending?: Promise<AccessTokenResponse>
  private fallbackPosterMediaId?: string

  constructor(private readonly http: Http, private readonly options: ApiOptions) {
    this.apiBase = options.apiBase.replace(/\/+$/, '')
    this.oapiBase = options.oapiBase.replace(/\/+$/, '')
    this.robotCode = options.robotCode?.trim() || options.clientId
  }

  /** Fetches (or returns cached) v1.0 OAuth2 access token, refreshing proactively before expiry. */
  async getAccessToken(forceRefresh = false, signal?: AbortSignal): Promise<AccessTokenResponse> {
    const cached = this.tokenCache
    if (!forceRefresh && cached) {
      const margin = Math.min(TOKEN_REFRESH_MARGIN_MS, Math.floor((cached.expireIn * 1000) / 2))
      if (Date.now() < cached.expiresAt - margin) {
        return { accessToken: cached.value, expireIn: Math.max(1, Math.floor((cached.expiresAt - Date.now()) / 1000)) }
      }
    }
    if (!this.tokenPending || forceRefresh) {
      const pending = this.fetchAccessToken()
      this.tokenPending = pending
      pending.finally(() => {
        if (this.tokenPending === pending) this.tokenPending = undefined
      }).catch(() => {})
    }
    return awaitWithSignal(this.tokenPending, signal)
  }

  /** Invalidates the cached access token so the next call fetches a fresh one. */
  invalidateToken() {
    this.tokenCache = undefined
  }

  private async fetchAccessToken(): Promise<AccessTokenResponse> {
    const method = '/v1.0/oauth2/accessToken'
    const response = await this.rawFetch(`${this.apiBase}${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        appKey: this.options.clientId,
        appSecret: this.options.clientSecret,
      }),
    })
    const body = await parseJson<AccessTokenResponse & { code?: string; message?: string }>(response, method)
    if (!response.ok || !body.accessToken) {
      throw new DingTalkError(
        method,
        response.status,
        String(body.code ?? response.status),
        body.message || response.statusText || '获取 accessToken 失败',
      )
    }
    const expireIn = Number(body.expireIn) > 0 ? Number(body.expireIn) : 7200
    this.tokenCache = {
      value: body.accessToken,
      expiresAt: Date.now() + expireIn * 1000,
      expireIn,
    }
    return { accessToken: body.accessToken, expireIn }
  }

  /** Handshakes with DingTalk Stream gateway to obtain the WSS endpoint and ticket. */
  async openStreamConnection(subscriptions: StreamSubscription[], signal?: AbortSignal): Promise<StreamOpenResponse> {
    const method = '/v1.0/gateway/connections/open'
    const response = await this.rawFetch(`${this.apiBase}${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        clientId: this.options.clientId,
        clientSecret: this.options.clientSecret,
        subscriptions,
        ua: USER_AGENT,
      }),
      signal,
    })
    const body = await parseJson<StreamOpenResponse & { code?: string; message?: string }>(response, method)
    if (!response.ok || !body.endpoint || !body.ticket) {
      throw new DingTalkError(
        method,
        response.status,
        String(body.code ?? response.status),
        body.message || response.statusText || '建立 Stream 连接握手失败',
      )
    }
    return { endpoint: body.endpoint, ticket: body.ticket }
  }

  /** Calls a v1.0 OpenAPI endpoint with automatic access token injection, expiry retry, and 429 backoff. */
  async request<T = any>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`
    let retriedToken = false
    for (let attempt = 0; ; attempt++) {
      const { accessToken } = await this.getAccessToken(retriedToken, signal)
      const init: RequestInit = {
        method: method.toUpperCase(),
        headers: {
          'x-acs-dingtalk-access-token': accessToken,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal,
      }
      const response = await this.rawFetch(`${this.apiBase}${normalizedPath}`, init)
      const parsed = await parseJsonOrEmpty<T & { code?: string; message?: string }>(response, normalizedPath)
      if (response.ok) return parsed as T

      const retryAfter = parseRetryAfter(response.headers.get('retry-after'))
      const error = new DingTalkError(
        normalizedPath,
        response.status,
        String((parsed as { code?: string } | undefined)?.code ?? response.status),
        (parsed as { message?: string } | undefined)?.message || response.statusText || '未知错误',
        retryAfter,
      )
      if (error.isTokenExpired && !retriedToken && !signal?.aborted) {
        this.invalidateToken()
        retriedToken = true
        continue
      }
      if (response.status === 429 && retryAfter !== undefined && retryAfter <= MAX_RETRY_AFTER && attempt < 3 && !signal?.aborted) {
        await sleep(retryAfter * 1000, signal)
        continue
      }
      throw error
    }
  }

  /** Calls a legacy `oapi.dingtalk.com` endpoint with `access_token` query parameter. */
  async oapiRequest<T = any>(
    method: string,
    path: string,
    data?: unknown,
    params?: Record<string, string | number | boolean | undefined>,
    signal?: AbortSignal,
  ): Promise<T> {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`
    let retriedToken = false
    for (let attempt = 0; ; attempt++) {
      const { accessToken } = await this.getAccessToken(retriedToken, signal)
      const url = new URL(`${this.oapiBase}${normalizedPath}`)
      url.searchParams.set('access_token', accessToken)
      if (params) {
        for (const [k, v] of Object.entries(params)) {
          if (v !== undefined) url.searchParams.set(k, String(v))
        }
      }
      const init: RequestInit = { method: method.toUpperCase(), signal }
      if (data instanceof FormData) {
        init.body = data
      } else if (data !== undefined) {
        init.headers = { 'content-type': 'application/json' }
        init.body = JSON.stringify(data)
      }
      const response = await this.rawFetch(url.toString(), init)
      const body = await parseJson<T & { errcode?: number; errmsg?: string }>(response, normalizedPath)
      if (response.ok && (body.errcode === undefined || body.errcode === 0)) {
        return body
      }
      const error = new DingTalkError(
        normalizedPath,
        response.status,
        String(body.errcode ?? response.status),
        body.errmsg || response.statusText || '未知错误',
      )
      if (error.isTokenExpired && !retriedToken && !signal?.aborted) {
        this.invalidateToken()
        retriedToken = true
        continue
      }
      if (response.status === 429 && attempt < 3 && !signal?.aborted) {
        await sleep((attempt + 1) * 1000, signal)
        continue
      }
      throw error
    }
  }

  /** Sends a reply directly to a DingTalk `sessionWebhook` URL. */
  async sendSessionWebhook(
    webhookUrl: string,
    payload: SessionWebhookPayload | Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<SessionWebhookResponse> {
    const response = await this.rawFetch(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    })
    const body = await parseJsonOrEmpty<SessionWebhookResponse>(response, 'sessionWebhook')
    if (!response.ok || (body?.errcode !== undefined && body.errcode !== 0)) {
      throw new DingTalkError(
        'sessionWebhook',
        response.status,
        String(body?.errcode ?? response.status),
        body?.errmsg || response.statusText || '通过 sessionWebhook 发送失败',
      )
    }
    return body ?? { errcode: 0, errmsg: 'ok' }
  }

  /** Proactive DM send (`/v1.0/robot/oToMessages/batchSend`). */
  sendOToMessages(
    userIds: string[],
    msgKey: string,
    msgParam: string | Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<SendResponse> {
    return this.request<SendResponse>('POST', '/v1.0/robot/oToMessages/batchSend', {
      robotCode: this.robotCode,
      userIds,
      msgKey,
      msgParam: typeof msgParam === 'string' ? msgParam : JSON.stringify(msgParam),
    }, signal)
  }

  /** Proactive group send (`/v1.0/robot/groupMessages/send`). */
  sendGroupMessage(
    openConversationId: string,
    msgKey: string,
    msgParam: string | Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<SendResponse> {
    return this.request<SendResponse>('POST', '/v1.0/robot/groupMessages/send', {
      robotCode: this.robotCode,
      openConversationId,
      msgKey,
      msgParam: typeof msgParam === 'string' ? msgParam : JSON.stringify(msgParam),
    }, signal)
  }

  /** Recalls group messages by `processQueryKey` (`/v1.0/robot/groupMessages/recall`). */
  recallGroupMessages(
    openConversationId: string,
    processQueryKeys: string[],
    signal?: AbortSignal,
  ): Promise<RecallResponse> {
    return this.request<RecallResponse>('POST', '/v1.0/robot/groupMessages/recall', {
      openConversationId,
      robotCode: this.robotCode,
      processQueryKeys,
    }, signal)
  }

  /** Recalls one-to-one DM messages by `processQueryKey` (`/v1.0/robot/otoMessages/batchRecall`). */
  recallOToMessages(processQueryKeys: string[], signal?: AbortSignal): Promise<RecallResponse> {
    return this.request<RecallResponse>('POST', '/v1.0/robot/otoMessages/batchRecall', {
      robotCode: this.robotCode,
      processQueryKeys,
    }, signal)
  }

  /** Exchanges an inbound `downloadCode` for a temporary URL and downloads its binary bytes. */
  async downloadMessageFile(downloadCode: string, signal?: AbortSignal): Promise<HttpFile> {
    const info = await this.request<DownloadFileResponse>('POST', '/v1.0/robot/messageFiles/download', {
      downloadCode,
      robotCode: this.robotCode,
    }, signal)
    if (!info?.downloadUrl) {
      throw new DingTalkError('/v1.0/robot/messageFiles/download', 400, 'EMPTY_DOWNLOAD_URL', '未返回文件下载地址')
    }
    try {
      return await fetchHttpFile(this.http, info.downloadUrl, signal)
    } catch (e) {
      throw this.redactError(e)
    }
  }

  /** Uploads a media file via `POST ${oapiBase}/media/upload` and returns its reusable `media_id`. */
  async uploadMedia(type: UploadMediaType, file: Blob, filename: string, signal?: AbortSignal): Promise<string> {
    // Re-build FormData inside each attempt? We pass a single FormData; on token retry we rebuild cleanly.
    const makeForm = () => {
      const form = new FormData()
      form.append('media', file, filename || 'file')
      return form
    }
    let retriedToken = false
    for (let attempt = 0; ; attempt++) {
      const { accessToken } = await this.getAccessToken(retriedToken, signal)
      const url = new URL(`${this.oapiBase}/media/upload`)
      url.searchParams.set('access_token', accessToken)
      url.searchParams.set('type', type)
      const response = await this.rawFetch(url.toString(), {
        method: 'POST',
        body: makeForm(),
        signal,
      })
      const body = await parseJson<UploadMediaResponse>(response, '/media/upload')
      if (response.ok && body.errcode === 0 && body.media_id) {
        return body.media_id
      }
      const error = new DingTalkError(
        '/media/upload',
        response.status,
        String(body.errcode ?? response.status),
        body.errmsg || response.statusText || '媒体上传失败',
      )
      if (error.isTokenExpired && !retriedToken && !signal?.aborted) {
        this.invalidateToken()
        retriedToken = true
        continue
      }
      if (response.status === 429 && attempt < 3 && !signal?.aborted) {
        await sleep((attempt + 1) * 1000, signal)
        continue
      }
      throw error
    }
  }

  /** Uploads (and caches) a minimal 1x1 PNG thumbnail for `sampleVideo` when no poster is supplied. */
  async getFallbackPosterMediaId(signal?: AbortSignal): Promise<string> {
    if (!this.fallbackPosterMediaId) {
      const blob = new Blob([FALLBACK_POSTER_PNG], { type: 'image/png' })
      this.fallbackPosterMediaId = await this.uploadMedia('image', blob, 'poster.png', signal)
    }
    return this.fallbackPosterMediaId
  }

  private async rawFetch(url: string, init: RequestInit): Promise<Response> {
    try {
      const hdrs: Record<string, string> = init.headers instanceof Headers
        ? Object.fromEntries(init.headers.entries())
        : { ...(init.headers as Record<string, string> | undefined) }
      let payload: unknown = init.body
      if (payload instanceof FormData) {
        const encoded = new Response(payload)
        const ct = encoded.headers.get('content-type')
        if (ct) hdrs['content-type'] = ct
        payload = await encoded.arrayBuffer()
      }
      return await this.http(url, {
        method: init.method,
        headers: hdrs,
        ...(payload !== undefined && payload !== null ? { data: payload } : {}),
        signal: init.signal ?? undefined,
      })
    } catch (e) {
      throw this.redactError(e)
    }
  }

  private redactError(e: unknown): unknown {
    if (!(e instanceof Error)) return e
    e.message = redactSecrets(e.message, [this.options.clientSecret, this.tokenCache?.value])
    return e
  }
}

async function parseJson<T>(response: Response, method: string): Promise<T> {
  try {
    return await response.json() as T
  } catch {
    throw new DingTalkError(method, response.status, String(response.status), response.statusText || '返回的不是 JSON')
  }
}

async function parseJsonOrEmpty<T>(response: Response, method: string): Promise<T | undefined> {
  const text = await response.text()
  if (!text.trim()) return undefined
  try {
    return JSON.parse(text) as T
  } catch {
    if (!response.ok) {
      throw new DingTalkError(method, response.status, String(response.status), text.slice(0, 200) || response.statusText)
    }
    return undefined
  }
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined
  const seconds = Number(value)
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
  })
}
