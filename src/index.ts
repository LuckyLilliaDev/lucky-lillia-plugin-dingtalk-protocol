import type { Context } from '@luckylillia-dev/plugin-sdk'
import { DingTalkApi, DingTalkError } from './api.js'
import { DingTalkBot, Status, type DingTalkInternal } from './bot.js'
import { Config, DEFAULT_API_BASE, DEFAULT_OAPI_BASE } from './config.js'
import { MediaStore } from './media.js'
import { runStream, UpdateQueue } from './stream.js'
import { registerTestRoute } from './testRoute.js'

export { Config }
export { DingTalkApi, DingTalkBot, DingTalkError, Status, type DingTalkInternal }
export type * as DingTalk from './types.js'

export const name = 'dingtalk'
export const inject = ['bots', 'std:http', 'webuiServer']

declare module '@luckylillia-dev/plugin-sdk' {
  interface PlatformInternals {
    dingtalk: DingTalkInternal
  }
}

const HTTP_TIMEOUT = 60_000
const LOGIN_TIMEOUT = 20_000
const CLEANUP_INTERVAL = 12 * 60 * 60 * 1000

function validateHttpUrl(value: string, label: string): string {
  try {
    const parsed = new URL(value)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return value
  } catch {
    // Fall through
  }
  throw new Error(`${label}格式不正确，需要 http:// 或 https:// 开头`)
}

/** One DingTalk enterprise internal robot per entry; add another entry for another bot. */
export async function apply(ctx: Context, config: Config) {
  const logger = ctx.logger('dingtalk')
  registerTestRoute(ctx, () => config)

  const clientId = config.clientId.trim()
  const clientSecret = config.clientSecret.trim()
  if (!clientId || !clientSecret) {
    logger.info('还没有填写 Client ID 或 Client Secret，在设置中填好保存后连接')
    return
  }

  const apiBase = validateHttpUrl(config.apiBase.trim() || DEFAULT_API_BASE, '开放平台 API 地址')
  const oapiBase = validateHttpUrl(config.oapiBase.trim() || DEFAULT_OAPI_BASE, '旧版 OAPI 地址')
  const robotCode = config.robotCode.trim() || clientId

  const http = ctx.std.http.extend({ timeout: HTTP_TIMEOUT })
  const api = new DingTalkApi(http, { clientId, clientSecret, robotCode, apiBase, oapiBase })
  const sid = `dingtalk:${api.robotCode}`
  const media = config.mediaMaxSize > 0
    ? new MediaStore(api, () => ctx.storage.dir('bot', sid), config.mediaMaxSize, msg => logger.warn(msg))
    : undefined
  const bot = new DingTalkBot(ctx, api, http, { media })

  // Fail fast on wrong credentials so the plugin card reports why; retry transient network errors in background
  try {
    await api.getAccessToken(true, AbortSignal.timeout(LOGIN_TIMEOUT))
    logger.info('钉钉机器人 (%s) 凭证校验成功，正在建立 Stream 长连接', bot.selfId)
  } catch (e) {
    if (e instanceof DingTalkError && e.isAuthError) {
      throw new Error('Client ID 或 Client Secret 无效，请到钉钉开发者后台「凭证与基础信息」核对')
    }
    logger.warn('获取钉钉 accessToken 失败: %s，将在后台重试', (e as Error).message)
  }

  ctx.bots.register(bot)
  const controller = new AbortController()
  const { signal } = controller
  const queue = new UpdateQueue(bot, logger)

  ctx.effect(() => {
    run().catch(e => logger.error(e))
    const cleanup = media && setInterval(() => {
      media.cleanup(config.mediaCacheDays).catch(e => logger.warn('清理钉钉媒体缓存失败: %s', (e as Error).message))
    }, CLEANUP_INTERVAL)
    return () => {
      controller.abort()
      if (cleanup) clearInterval(cleanup)
      bot.dispose()
    }
  })

  async function run() {
    await media?.cleanup(config.mediaCacheDays).catch(e => logger.warn('清理钉钉媒体缓存失败: %s', (e as Error).message))
    if (signal.aborted) return
    await runStream(ctx, bot, api, queue, { useCardCallback: config.useCardCallback }, signal, logger)
  }
}
