import type { Context, WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { DingTalkApi, DingTalkError, redactSecrets } from './api.js'
import { DEFAULT_API_BASE, DEFAULT_OAPI_BASE, type Config } from './config.js'
import { buildSubscriptions } from './stream.js'

export const DINGTALK_API_PREFIX = '/api/dingtalk'

const TEST_TIMEOUT = 15_000
const SECRET_MASK = /^\*{8}(?:#.*)?$/

interface RouteEntry {
  ctx: Context
  storedConfig: () => Config
}

interface RouteRegistry {
  entries: Map<symbol, RouteEntry>
  owner?: symbol
  dispose?: () => void
}

const registries = new WeakMap<WebUIServer, RouteRegistry>()

/**
 * Registers the private `/api/dingtalk/test` route shared across entries of this plugin on the same WebUI server.
 * Disposing the route owner hands it off to the next live entry until the last one unloads.
 */
export function registerTestRoute(ctx: Context, storedConfig: () => Config) {
  const server = ctx.webuiServer
  let registry = registries.get(server)
  if (!registry) {
    registry = { entries: new Map() }
    registries.set(server, registry)
  }
  const id = Symbol('dingtalk-entry')
  registry.entries.set(id, { ctx, storedConfig })
  if (!registry.owner) mount(server, registry, id)

  ctx.effect(() => () => {
    registry.entries.delete(id)
    if (registry.owner !== id) return
    registry.dispose?.()
    registry.owner = undefined
    registry.dispose = undefined
    const next = registry.entries.keys().next()
    if (!next.done) mount(server, registry, next.value)
    else registries.delete(server)
  })
}

function mount(server: WebUIServer, registry: RouteRegistry, owner: symbol) {
  registry.owner = owner
  registry.dispose = server.route(DINGTALK_API_PREFIX, {
    fetch: request => handleApiRequest(registry, request),
  }, { public: false })
}

function parseHttpUrl(value: string): URL | undefined {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined
  } catch {
    return undefined
  }
}

async function handleApiRequest(registry: RouteRegistry, request: Request): Promise<Response> {
  const pathname = new URL(request.url).pathname
  if (pathname !== `${DINGTALK_API_PREFIX}/test`) {
    return Response.json({ success: false, message: 'Not Found' }, { status: 404 })
  }
  if (request.method !== 'POST') {
    return Response.json({ success: false, message: 'Method Not Allowed' }, { status: 405 })
  }

  const primary = registry.entries.values().next().value
  if (!primary) {
    return Response.json({ success: false, message: '钉钉插件未就绪' }, { status: 503 })
  }

  const body = await request.json().catch(() => undefined) as { config?: unknown } | undefined
  if (body !== undefined && (typeof body !== 'object' || body === null || Array.isArray(body))) {
    return Response.json({ success: false, message: '请求参数格式不正确' }, { status: 400 })
  }

  const saved = primary.storedConfig()
  const raw = (body?.config && typeof body.config === 'object' && !Array.isArray(body.config)
    ? body.config
    : saved) as Record<string, unknown>

  const apiBaseInput = typeof raw.apiBase === 'string' && raw.apiBase.trim()
    ? raw.apiBase.trim()
    : DEFAULT_API_BASE
  const apiBaseUrl = parseHttpUrl(apiBaseInput)
  if (!apiBaseUrl) {
    return Response.json({ success: false, message: '开放平台 API 地址格式不正确，需要 http:// 或 https:// 开头' }, { status: 400 })
  }

  const oapiBaseInput = typeof raw.oapiBase === 'string' && raw.oapiBase.trim()
    ? raw.oapiBase.trim()
    : DEFAULT_OAPI_BASE
  if (!parseHttpUrl(oapiBaseInput)) {
    return Response.json({ success: false, message: '旧版 OAPI 地址格式不正确，需要 http:// 或 https:// 开头' }, { status: 400 })
  }

  const clientId = typeof raw.clientId === 'string' ? raw.clientId.trim() : ''
  const draftSecret = typeof raw.clientSecret === 'string' ? raw.clientSecret.trim() : ''
  const robotCode = typeof raw.robotCode === 'string' && raw.robotCode.trim()
    ? raw.robotCode.trim()
    : clientId
  const useCardCallback = typeof raw.useCardCallback === 'boolean' ? raw.useCardCallback : saved.useCardCallback

  let clientSecret = draftSecret
  if (SECRET_MASK.test(draftSecret)) {
    const savedSecret = saved.clientSecret.trim()
    if (!savedSecret) {
      return Response.json({ success: false, message: '未找到已保存的 Client Secret，请重新填写后再测试' }, { status: 400 })
    }
    const savedApiUrl = parseHttpUrl(saved.apiBase.trim() || DEFAULT_API_BASE)
    if (!savedApiUrl || savedApiUrl.origin !== apiBaseUrl.origin) {
      return Response.json({ success: false, message: '开放平台 API 地址已改变，请重新填写 Client Secret 后再测试' }, { status: 400 })
    }
    clientSecret = savedSecret
  }

  if (!clientId) {
    return Response.json({ success: false, message: '请先填写 Client ID（AppKey）' }, { status: 400 })
  }
  if (!clientSecret) {
    return Response.json({ success: false, message: '请先填写 Client Secret（AppSecret）' }, { status: 400 })
  }

  const http = primary.ctx.std.http.extend({ timeout: TEST_TIMEOUT })
  const api = new DingTalkApi(http, {
    clientId,
    clientSecret,
    robotCode,
    apiBase: apiBaseInput,
    oapiBase: oapiBaseInput,
  })

  const started = Date.now()
  const signal = AbortSignal.timeout(TEST_TIMEOUT)
  try {
    const token = await api.getAccessToken(true, signal)
    const stream = await api.openStreamConnection(buildSubscriptions(useCardCallback), signal)
    let endpointHost = ''
    try {
      endpointHost = new URL(stream.endpoint).host
    } catch {
      endpointHost = stream.endpoint
    }
    return Response.json({
      success: true,
      data: {
        clientId,
        robotCode: api.robotCode,
        endpointHost,
        expireIn: token.expireIn,
        latency: Date.now() - started,
      },
    })
  } catch (e) {
    if (e instanceof DingTalkError && e.isAuthError) {
      return Response.json({
        success: false,
        message: 'Client ID 或 Client Secret 无效，请到钉钉开发者后台「凭证与基础信息」核对',
      }, { status: 400 })
    }
    const rawMsg = e instanceof Error ? e.message : String(e)
    const cleanMsg = redactSecrets(rawMsg, [clientSecret])
    if (e instanceof DingTalkError) {
      return Response.json({ success: false, message: cleanMsg }, { status: 502 })
    }
    return Response.json({ success: false, message: `连接钉钉失败：${cleanMsg}` }, { status: 502 })
  }
}
