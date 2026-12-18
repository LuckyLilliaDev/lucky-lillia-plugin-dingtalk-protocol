import type { BotMessagePayload, DingTalkReferrer } from './types.js'

const PRIVATE = 'private:'
/** Safety margin before sessionWebhook expiry (ms) */
const EXPIRY_MARGIN = 5_000
/** Fallback TTL when DingTalk omits sessionWebhookExpiredTime (30 min) */
const DEFAULT_WEBHOOK_TTL = 30 * 60_000
const MAX_CACHE_ENTRIES = 2_000

export type ParsedChannel =
  | { isDirect: true; userId: string }
  | { isDirect: false; conversationId: string }

export function privateChannel(userId: string): string {
  return PRIVATE + userId
}

export function isPrivateChannel(channelId: string): boolean {
  return channelId.startsWith(PRIVATE)
}

export function parseChannel(channelId: string): ParsedChannel {
  if (channelId.startsWith(PRIVATE)) {
    return { isDirect: true, userId: channelId.slice(PRIVATE.length) }
  }
  return { isDirect: false, conversationId: channelId }
}

/** Staff userId for enterprise internal bots, falling back to encrypted senderId */
export function senderIdOf(payload: Pick<BotMessagePayload, 'senderStaffId' | 'senderId'>): string {
  return payload.senderStaffId || payload.senderId || ''
}

export function channelOf(
  payload: Pick<BotMessagePayload, 'conversationType' | 'conversationId' | 'senderStaffId' | 'senderId'>,
): string {
  if (payload.conversationType === '1') {
    return privateChannel(senderIdOf(payload) || payload.conversationId)
  }
  return payload.conversationId
}

interface WebhookEntry {
  webhook: string
  expiresAt: number
}

/**
 * Expiring in-memory cache of DingTalk `sessionWebhook` URLs keyed by channel ID and conversation ID,
 * allowing both immediate `referrer` replies and follow-up sends within the webhook's validity window.
 */
export class SessionWebhookCache {
  private readonly entries = new Map<string, WebhookEntry>()

  constructor(private readonly now: () => number = Date.now) {}

  remember(channelId: string, webhook: string | undefined, expiresAt?: number, conversationId?: string) {
    if (!webhook) return
    const expiry = typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > 0
      ? expiresAt
      : this.now() + DEFAULT_WEBHOOK_TTL
    this.set(channelId, { webhook, expiresAt: expiry })
    if (conversationId && conversationId !== channelId) {
      this.set(conversationId, { webhook, expiresAt: expiry })
    }
  }

  /** Resolves a fresh sessionWebhook from `options.referrer` first, then the channel cache. */
  resolve(channelId: string, referrer?: unknown): string | undefined {
    const current = this.now()
    if (isReferrer(referrer) && referrer.sessionWebhook) {
      const targetMatch = referrer.channelId
        ? referrer.channelId === channelId
        : !referrer.conversationId
          || referrer.conversationId === channelId
          || (isPrivateChannel(channelId) && this.entries.get(channelId)?.webhook === referrer.sessionWebhook)
          || (isPrivateChannel(channelId) && this.entries.get(referrer.conversationId)?.webhook === referrer.sessionWebhook)
      const expiresAt = typeof referrer.expiresAt === 'number' && Number.isFinite(referrer.expiresAt)
        ? referrer.expiresAt
        : current + DEFAULT_WEBHOOK_TTL
      if (targetMatch && expiresAt - EXPIRY_MARGIN > current) {
        return referrer.sessionWebhook
      }
    }
    const cached = this.entries.get(channelId)
    if (!cached) return undefined
    if (cached.expiresAt - EXPIRY_MARGIN <= current) {
      this.entries.delete(channelId)
      return undefined
    }
    return cached.webhook
  }

  /** Drops a webhook after DingTalk reports it expired or rejected. */
  invalidate(channelId: string, webhook?: string) {
    const cached = this.entries.get(channelId)
    if (cached && (!webhook || cached.webhook === webhook)) {
      this.entries.delete(channelId)
    }
    if (webhook) {
      for (const [key, entry] of this.entries) {
        if (entry.webhook === webhook) this.entries.delete(key)
      }
    }
  }

  clear() {
    this.entries.clear()
  }

  private set(key: string, entry: WebhookEntry) {
    this.entries.delete(key)
    this.entries.set(key, entry)
    while (this.entries.size > MAX_CACHE_ENTRIES) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }
}

function isReferrer(value: unknown): value is DingTalkReferrer {
  return typeof value === 'object' && value !== null && 'sessionWebhook' in value
}
