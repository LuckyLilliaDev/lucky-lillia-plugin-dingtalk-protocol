import type { Context } from '@luckylillia-dev/plugin-sdk'
import { DingTalkApi, DingTalkError, redactSecrets, sleep } from './api.js'
import { Status, type DingTalkBot } from './bot.js'
import {
  BOT_MESSAGE_TOPIC,
  CARD_CALLBACK_TOPIC,
  type BotMessagePayload,
  type StreamAckFrame,
  type StreamFrame,
  type StreamSubscription,
} from './types.js'

type Logger = ReturnType<Context['logger']>

/** Messages older than 5 minutes before plugin startup are dropped to avoid answering stale commands. */
export const STALE_AFTER = 5 * 60

const MAX_SEEN_IDS = 1_000
const STABLE_CONNECTION_MS = 30_000

export function buildSubscriptions(useCardCallback: boolean): StreamSubscription[] {
  const subscriptions: StreamSubscription[] = [
    { type: 'CALLBACK', topic: BOT_MESSAGE_TOPIC },
  ]
  if (useCardCallback) {
    subscriptions.push({ type: 'CALLBACK', topic: CARD_CALLBACK_TOPIC })
  }
  return subscriptions
}

/** Extracts message timestamp in ms for bot message callbacks; returns undefined for interactive callbacks. */
function timestampOf(frame: StreamFrame): number | undefined {
  const topic = frame.headers?.topic
  // Interactive card button clicks remain valid regardless of startup time
  if (topic === CARD_CALLBACK_TOPIC) return undefined
  if (topic !== BOT_MESSAGE_TOPIC) return undefined
  try {
    const parsed = JSON.parse(frame.data) as Partial<BotMessagePayload>
    const createAt = Number(parsed.createAt)
    if (Number.isFinite(createAt) && createAt > 0) return createAt
  } catch {
    // Fall through to header time
  }
  const headerTime = Number(frame.headers?.time)
  return Number.isFinite(headerTime) && headerTime > 0 ? headerTime : undefined
}

/**
 * Serializes incoming Stream frames so plugins observe messages in order, dropping stale
 * bot messages from more than STALE_AFTER seconds before startup while preserving card callbacks.
 */
export class UpdateQueue {
  private tail: Promise<void> = Promise.resolve()
  private readonly cutoffMs: number
  private skipped = 0

  constructor(
    private readonly bot: Pick<DingTalkBot, 'handleFrame'>,
    private readonly logger: Logger,
    startedAt = Date.now(),
  ) {
    this.cutoffMs = startedAt - STALE_AFTER * 1000
  }

  push(frame: StreamFrame) {
    const timestamp = timestampOf(frame)
    if (timestamp !== undefined && timestamp < this.cutoffMs) {
      if (!this.skipped++) {
        this.logger.info('跳过机器人离线期间超过 %d 分钟的旧消息', STALE_AFTER / 60)
      }
      return
    }
    this.tail = this.tail
      .then(() => this.bot.handleFrame(frame))
      .catch((e) => {
        this.logger.warn('处理钉钉推送 %s 失败: %s', frame.headers?.messageId ?? frame.headers?.topic ?? '', (e as Error).message)
      })
  }

  /** Resolves once every pushed frame so far has finished processing. */
  idle() {
    return this.tail
  }
}

function backoff(failures: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.min(failures - 1, 5))
}

function makeAck(messageId: string, data: string): StreamAckFrame {
  return {
    code: 200,
    headers: {
      contentType: 'application/json',
      messageId,
    },
    message: 'OK',
    data,
  }
}

export function buildStreamUrl(endpoint: string, ticket: string): string {
  const separator = endpoint.includes('?') ? '&' : '?'
  return `${endpoint}${separator}ticket=${encodeURIComponent(ticket)}`
}

export interface StreamOptions {
  useCardCallback: boolean
}

/**
 * Connects to DingTalk Stream Mode over Node's built-in WebSocket, responds immediately to
 * `SYSTEM` `ping`/`disconnect` and `CALLBACK`/`EVENT` ACKs, and reconnects with exponential backoff.
 */
export async function runStream(
  ctx: Context,
  bot: DingTalkBot,
  api: DingTalkApi,
  queue: UpdateQueue,
  options: StreamOptions,
  signal: AbortSignal,
  logger: Logger,
) {
  const subscriptions = buildSubscriptions(options.useCardCallback)
  const seenMessageIds = new Set<string>()
  let failures = 0
  let warnedProxy = false

  while (!signal.aborted) {
    let wsUrl: string
    let ticket: string
    try {
      const opened = await api.openStreamConnection(subscriptions, signal)
      ticket = opened.ticket
      wsUrl = buildStreamUrl(opened.endpoint, opened.ticket)
    } catch (e) {
      if (signal.aborted) return
      if (e instanceof DingTalkError && e.isAuthError) {
        logger.error('钉钉凭证无效，已停止 Stream 连接: %s', e.description)
        bot.setStatus(Status.OFFLINE)
        return
      }
      failures++
      bot.setStatus(Status.RECONNECT)
      const delay = backoff(failures)
      logger.warn('建立钉钉 Stream 连接失败: %s，%d 秒后重试', (e as Error).message, Math.round(delay / 1000))
      await sleep(delay, signal)
      continue
    }

    if (signal.aborted) return

    if (!warnedProxy) {
      const proxyRes = { url: '' }
      try {
        ctx.emit('http/proxy' as never, new URL(wsUrl.replace(/^ws(s?):/i, 'http$1:')), proxyRes)
      } catch {}
      const proxy = proxyRes.url
      if (proxy) {
        warnedProxy = true
        logger.info('检测到已配置代理，钉钉 Stream WebSocket 将直连网关（HTTP 接口仍通过代理）')
      }
    }

    const result = await connectOnce(wsUrl, ticket, bot, queue, seenMessageIds, signal, logger)
    if (signal.aborted) {
      bot.setStatus(Status.OFFLINE)
      return
    }

    if (result.connectedAt && Date.now() - result.connectedAt >= STABLE_CONNECTION_MS) {
      failures = 0
    }
    if (result.gracefulDisconnect) {
      failures = 0
      bot.setStatus(Status.RECONNECT)
      await sleep(500, signal)
      continue
    }

    failures++
    bot.setStatus(Status.RECONNECT)
    const delay = backoff(failures)
    logger.warn('钉钉 Stream 连接已断开%s，%d 秒后重连', result.reason ? ` (${result.reason})` : '', Math.round(delay / 1000))
    await sleep(delay, signal)
  }
}

interface ConnectionOutcome {
  connectedAt?: number
  gracefulDisconnect: boolean
  reason?: string
}

function connectOnce(
  wsUrl: string,
  ticket: string,
  bot: DingTalkBot,
  queue: UpdateQueue,
  seenMessageIds: Set<string>,
  signal: AbortSignal,
  logger: Logger,
): Promise<ConnectionOutcome> {
  return new Promise((resolve) => {
    let settled = false
    let connectedAt: number | undefined
    let gracefulDisconnect = false
    let lastError: string | undefined

    let socket: WebSocket
    try {
      socket = new WebSocket(wsUrl)
    } catch (e) {
      return resolve({
        gracefulDisconnect: false,
        reason: redactSecrets((e as Error).message, [ticket]),
      })
    }

    const finish = (reason?: string) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      resolve({ connectedAt, gracefulDisconnect, reason: reason ?? lastError })
    }

    const onAbort = () => {
      try {
        socket.close(1000, 'shutdown')
      } catch {
        // Ignore close errors during shutdown
      }
      finish('aborted')
    }

    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })

    socket.addEventListener('open', () => {
      if (signal.aborted) return
      connectedAt = Date.now()
      bot.setStatus(Status.ONLINE)
      logger.info('钉钉 Stream 长连接已建立 (%s)', bot.selfId)
    })

    socket.addEventListener('message', (event) => {
      const raw = typeof event.data === 'string' ? event.data : String(event.data ?? '')
      let frame: StreamFrame
      try {
        frame = JSON.parse(raw) as StreamFrame
      } catch {
        logger.warn('收到无法解析的钉钉 Stream 帧')
        return
      }
      if (!frame || typeof frame !== 'object' || !frame.headers) return

      const { type, headers } = frame
      const topic = headers.topic ?? ''
      const messageId = headers.messageId ?? ''

      if (type === 'SYSTEM') {
        if (topic === 'ping') {
          if (messageId) {
            safeSend(socket, makeAck(messageId, typeof frame.data === 'string' ? frame.data : JSON.stringify(frame.data ?? {})))
          }
          return
        }
        if (topic === 'disconnect') {
          gracefulDisconnect = true
          logger.info('收到钉钉网关断开通知，准备重连')
          try {
            socket.close(1000, 'server-disconnect')
          } catch {
            // Server closes within ~10s anyway
          }
          return
        }
        return
      }

      if (type === 'CALLBACK' || type === 'EVENT') {
        // Acknowledge immediately so DingTalk does not time out (2s for card callbacks) or redeliver
        if (messageId) {
          const ackData = type === 'EVENT'
            ? JSON.stringify({ status: 'SUCCESS', message: 'success' })
            : topic === CARD_CALLBACK_TOPIC
              ? JSON.stringify({})
              : JSON.stringify({ response: null })
          safeSend(socket, makeAck(messageId, ackData))
        }
        if (messageId) {
          if (seenMessageIds.has(messageId)) return
          seenMessageIds.add(messageId)
          if (seenMessageIds.size > MAX_SEEN_IDS) {
            const oldest = seenMessageIds.values().next().value
            if (oldest !== undefined) seenMessageIds.delete(oldest)
          }
        }
        queue.push(frame)
      }
    })

    socket.addEventListener('error', (event) => {
      const err = (event as unknown as { error?: unknown; message?: string }).error
      const message = err instanceof Error
        ? err.message
        : (event as unknown as { message?: string }).message || 'WebSocket 错误'
      lastError = redactSecrets(message, [ticket])
    })

    socket.addEventListener('close', (event) => {
      const reason = event.reason ? `${event.code} ${event.reason}` : (event.code ? `code ${event.code}` : undefined)
      finish(lastError ?? reason)
    })
  })
}

function safeSend(socket: WebSocket, frame: StreamAckFrame) {
  try {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(frame))
    }
  } catch {
    // Socket closed between check and send; close handler will trigger reconnect
  }
}
