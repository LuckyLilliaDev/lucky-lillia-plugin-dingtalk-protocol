import { readFile, utimes } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { h, internalOf, type FetchHandler, type Session, type WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import * as plugin from '../src/index.js'
import { DingTalkApi, DingTalkError, redactSecrets } from '../src/api.js'
import { DingTalkBot, Status } from '../src/bot.js'
import { decodeBotMessage, decodeCardCallback } from '../src/decode.js'
import { splitText } from '../src/encode.js'
import { parseChannel, privateChannel, SessionWebhookCache } from '../src/ids.js'
import { MediaStore } from '../src/media.js'
import { buildSubscriptions, STALE_AFTER, UpdateQueue } from '../src/stream.js'
import {
  BOT_MESSAGE_TOPIC,
  CARD_CALLBACK_TOPIC,
  type BotMessagePayload,
  type StreamFrame,
} from '../src/types.js'
import { CLIENT_ID, CLIENT_SECRET, FakeDingTalk, ROBOT_CODE } from './fakeDingTalk.js'

function mockWebUIServer(app: TestApp) {
  const routes = new Map<string, { handler: FetchHandler; public?: boolean }>()
  const server: WebUIServer = {
    route(prefix, handler, options) {
      routes.set(prefix, { handler, public: options?.public })
      return () => routes.delete(prefix)
    },
  }
  app.ctx.provide('webuiServer')
  app.ctx.set('webuiServer', server)
  return routes
}

function makeBotFrame(payload: Partial<BotMessagePayload>, messageId = `msg-${Date.now()}-${Math.random()}`): StreamFrame {
  const full: BotMessagePayload = {
    conversationId: 'cid-group-1',
    conversationType: '2',
    conversationTitle: '研发测试群',
    msgId: `dt-${messageId}`,
    createAt: Date.now(),
    senderId: '$:LWCP_v1:$enc-user-1',
    senderStaffId: 'staff001',
    senderNick: '张三',
    chatbotUserId: '$:LWCP_v1:$bot-uid',
    robotCode: ROBOT_CODE,
    isAdmin: false,
    isInAtList: true,
    atUsers: [{ dingtalkId: '$:LWCP_v1:$bot-uid' }],
    msgtype: 'text',
    text: { content: ' hello' },
    ...payload,
  }
  return {
    specVersion: '1.0',
    type: 'CALLBACK',
    headers: {
      topic: BOT_MESSAGE_TOPIC,
      contentType: 'application/json',
      messageId,
      time: Date.now(),
    },
    data: JSON.stringify(full),
  }
}

describe('unit helpers: ids, webhook cache, decode, split, redaction', () => {
  it('parses private and group channels cleanly', () => {
    expect(privateChannel('staff001')).toBe('private:staff001')
    expect(parseChannel('private:staff001')).toEqual({ isDirect: true, userId: 'staff001' })
    expect(parseChannel('cidGroup123==')).toEqual({ isDirect: false, conversationId: 'cidGroup123==' })
  })

  it('caches sessionWebhooks with expiry and respects referrer channel matching', () => {
    let now = 100_000
    const cache = new SessionWebhookCache(() => now)
    cache.remember('cid-1', 'https://oapi.dingtalk.com/robot/sendBySession?session=aaa', now + 60_000, 'cid-1')
    expect(cache.resolve('cid-1')).toBe('https://oapi.dingtalk.com/robot/sendBySession?session=aaa')
    // Referrer for same channel wins
    expect(cache.resolve('cid-1', {
      sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=ref',
      expiresAt: now + 60_000,
      conversationId: 'cid-1',
    })).toBe('https://oapi.dingtalk.com/robot/sendBySession?session=ref')
    // Referrer for a DIFFERENT channel is ignored
    expect(cache.resolve('cid-2', {
      sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=ref',
      expiresAt: now + 60_000,
      conversationId: 'cid-1',
    })).toBeUndefined()
    // Expired entry is evicted
    now += 56_000 // within 5s safety margin
    expect(cache.resolve('cid-1')).toBeUndefined()
  })

  it('redacts secrets and query credentials from error text', () => {
    const raw = `POST https://oapi.dingtalk.com/media/upload?access_token=tok123&session=sess456&ticket=t789 secret=${CLIENT_SECRET}`
    const cleaned = redactSecrets(raw, [CLIENT_SECRET])
    expect(cleaned).not.toContain(CLIENT_SECRET)
    expect(cleaned).not.toContain('tok123')
    expect(cleaned).not.toContain('sess456')
    expect(cleaned).not.toContain('t789')
  })

  it('decodes DM, group @bot, admin roles, media placeholders, and card callbacks', async () => {
    const dm = await decodeBotMessage({
      conversationId: 'cid-dm-1',
      conversationType: '1',
      msgId: 'm-dm',
      createAt: 1700000000000,
      senderStaffId: 'u42',
      senderNick: '李四',
      msgtype: 'text',
      text: { content: '你好' },
      sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=dm',
      sessionWebhookExpiredTime: 1700003600000,
    }, { selfId: ROBOT_CODE })
    expect(dm.channel).toEqual({ id: 'private:u42', type: 1 })
    expect(dm.guild).toBeUndefined()
    expect(dm.user).toEqual({ id: 'u42', name: '李四', nick: '李四' })
    expect(dm.message?.content).toBe('你好')
    expect(dm.referrer).toEqual({
      sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=dm',
      expiresAt: 1700003600000,
      conversationId: 'cid-dm-1',
      channelId: 'private:u42',
    })

    const grp = await decodeBotMessage({
      conversationId: 'cid-grp-1',
      conversationType: '2',
      conversationTitle: '产品群',
      msgId: 'm-grp',
      createAt: 1700000000000,
      senderStaffId: 'u99',
      senderNick: '王五',
      isAdmin: true,
      isInAtList: true,
      msgtype: 'text',
      text: { content: '  /ping' },
    }, { selfId: ROBOT_CODE })
    expect(grp.channel).toEqual({ id: 'cid-grp-1', type: 0, name: '产品群' })
    expect(grp.guild).toEqual({ id: 'cid-grp-1', name: '产品群' })
    expect(grp.member?.roles).toEqual([{ id: 'admin', name: 'admin' }])
    expect(grp.message?.content).toBe(`<at id="${ROBOT_CODE}"/> /ping`)

    const noMedia = await decodeBotMessage({
      conversationId: 'cid-dm-1',
      conversationType: '1',
      msgId: 'm-pic',
      senderStaffId: 'u42',
      msgtype: 'file',
      content: { downloadCode: 'dc-1', fileName: 'spec.pdf' },
    }, { selfId: ROBOT_CODE })
    expect(noMedia.message?.content).toBe('[文件 spec.pdf]')

    const cardGroup = decodeCardCallback({
      type: 'actionCallback',
      outTrackId: 'card-001',
      userId: 'u42',
      spaceType: 'im',
      spaceId: 'cid-grp-1',
      content: JSON.stringify({
        cardPrivateData: {
          actionIds: ['approve_btn'],
          params: { orderId: 'ORD-7', ok: true },
        },
      }),
    })
    expect(cardGroup).toMatchObject({
      type: 'interaction/button',
      channel: { id: 'cid-grp-1', type: 0 },
      guild: { id: 'cid-grp-1' },
      user: { id: 'u42' },
      button: { id: 'approve_btn', data: JSON.stringify({ orderId: 'ORD-7', ok: true }) },
      message: { id: 'card-001' },
    })

    const cardDm = decodeCardCallback({
      outTrackId: 'card-002',
      userId: 'u42',
      spaceType: 'IM_SINGLE',
      content: JSON.stringify({ cardPrivateData: { params: { action: 'confirm' } } }),
    })
    expect(cardDm).toMatchObject({
      type: 'interaction/button',
      channel: { id: 'private:u42', type: 1 },
      button: { id: 'confirm' },
    })
  })

  it('splits long text cleanly at line boundaries and builds subscriptions', () => {
    expect(splitText('line1\nline2\nline3', 10)).toEqual(['line1', 'line2', 'line3'])
    expect(buildSubscriptions(true)).toEqual([
      { type: 'CALLBACK', topic: BOT_MESSAGE_TOPIC },
      { type: 'CALLBACK', topic: CARD_CALLBACK_TOPIC },
    ])
    expect(buildSubscriptions(false)).toEqual([
      { type: 'CALLBACK', topic: BOT_MESSAGE_TOPIC },
    ])
  })

  it('drops stale bot messages in UpdateQueue while keeping interactive card callbacks', async () => {
    const handled: string[] = []
    const fakeBot = {
      async handleFrame(frame: StreamFrame) {
        handled.push(frame.headers.messageId ?? '')
      },
    }
    const logs: string[] = []
    const fakeLogger = { info: (msg: string) => logs.push(msg), warn: () => {}, error: () => {}, debug: () => {} } as any
    const startedAt = 1_700_000_000_000
    const queue = new UpdateQueue(fakeBot, fakeLogger, startedAt)

    // Stale bot message (> 5 min before startup) -> dropped
    queue.push(makeBotFrame({ createAt: startedAt - (STALE_AFTER + 30) * 1000 }, 'stale-msg'))
    // Fresh bot message -> kept
    queue.push(makeBotFrame({ createAt: startedAt - 60_000 }, 'fresh-msg'))
    // Card callback with old timestamp -> kept!
    queue.push({
      specVersion: '1.0',
      type: 'CALLBACK',
      headers: { topic: CARD_CALLBACK_TOPIC, messageId: 'old-card-click', time: startedAt - 999_999 },
      data: JSON.stringify({ outTrackId: 'c1', userId: 'u1', content: '{}' }),
    })

    await queue.idle()
    expect(handled).toEqual(['fresh-msg', 'old-card-click'])
    expect(logs.length).toBe(1)
  })
})

describe('DingTalkApi OAuth token management & retry', () => {
  let app: TestApp
  let fake: FakeDingTalk

  beforeEach(async () => {
    fake = new FakeDingTalk()
    await fake.start()
    app = await createTestApp()
  })

  afterEach(async () => {
    await app.dispose()
    await fake.stop()
  })

  it('caches access tokens, coalesces concurrent refreshes, and auto-retries expired tokens', async () => {
    const api = new DingTalkApi(app.ctx.std.http, {
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      apiBase: fake.baseUrl,
      oapiBase: fake.baseUrl,
    })

    // Concurrent initial fetches coalesce into a single OAuth call
    const [t1, t2] = await Promise.all([api.getAccessToken(), api.getAccessToken()])
    expect(t1.accessToken).toBe(t2.accessToken)
    expect(fake.calls.filter(c => c.path === '/v1.0/oauth2/accessToken')).toHaveLength(1)

    // Cached token is reused
    const t3 = await api.getAccessToken()
    expect(t3.accessToken).toBe(t1.accessToken)
    expect(fake.calls.filter(c => c.path === '/v1.0/oauth2/accessToken')).toHaveLength(1)

    // Simulate expired token on OpenAPI call -> automatic refresh + single retry succeeds
    fake.failNextTokenChecks = 1
    const sent = await api.sendGroupMessage('cid-grp-1', 'sampleText', { content: 'hi' })
    expect(sent.processQueryKey).toBe('pqk_1')
    expect(fake.calls.filter(c => c.path === '/v1.0/oauth2/accessToken')).toHaveLength(2)

    // Simulate expired token on legacy /media/upload -> automatic refresh + single retry succeeds
    fake.failNextTokenChecks = 1
    const mediaId = await api.uploadMedia('image', new Blob(['png-bytes'], { type: 'image/png' }), 'a.png')
    expect(mediaId).toMatch(/^@lAD_media_/)
    expect(fake.calls.filter(c => c.path === '/v1.0/oauth2/accessToken')).toHaveLength(3)
  })

  it('recognizes DingTalk auth errors and surfaces DingTalkError cleanly', async () => {
    const api = new DingTalkApi(app.ctx.std.http, {
      clientId: 'bad-id',
      clientSecret: 'bad-secret',
      apiBase: fake.baseUrl,
      oapiBase: fake.baseUrl,
    })
    try {
      await api.getAccessToken()
      expect.unreachable('should have thrown')
    } catch (e) {
      expect(e).toBeInstanceOf(DingTalkError)
      expect((e as DingTalkError).isAuthError).toBe(true)
    }
  })
})

describe('full plugin integration: Stream gateway, Satori events, sending, media, recall', () => {
  let app: TestApp
  let fake: FakeDingTalk

  beforeEach(async () => {
    fake = new FakeDingTalk()
    await fake.start()
    app = await createTestApp()
    mockWebUIServer(app)
  })

  afterEach(async () => {
    await app.dispose()
    await fake.stop()
  })

  async function startPlugin(extra: Partial<plugin.Config> = {}) {
    await app.ctx.plugin(plugin, {
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      apiBase: fake.baseUrl,
      oapiBase: fake.baseUrl,
      ...extra,
    })
    const conn = await fake.waitForConnection(0)
    const bot = app.ctx.bots.get(`dingtalk:${extra.robotCode || CLIENT_ID}`) as DingTalkBot
    expect(bot).toBeDefined()
    // Wait briefly until open handler marks ONLINE
    for (let i = 0; i < 40 && bot.status !== Status.ONLINE; i++) {
      await new Promise(r => setTimeout(r, 25))
    }
    expect(bot.status).toBe(Status.ONLINE)
    return { bot, conn }
  }

  it('handles Stream handshake, SYSTEM ping ACK, SYSTEM disconnect reconnect, and CALLBACK ACK + dedup', async () => {
    const { conn } = await startPlugin()

    // Verify Stream open subscriptions
    const openCall = fake.calls.find(c => c.path === '/v1.0/gateway/connections/open')
    expect(openCall?.body.subscriptions).toEqual([
      { type: 'CALLBACK', topic: BOT_MESSAGE_TOPIC },
      { type: 'CALLBACK', topic: CARD_CALLBACK_TOPIC },
    ])

    // 1. SYSTEM ping -> exact opaque ACK echo
    conn.sendFrame({
      specVersion: '1.0',
      type: 'SYSTEM',
      headers: { topic: 'ping', messageId: 'ping-1', contentType: 'application/json' },
      data: '{"opaque":"keep-alive-99"}',
    })
    const pingAck = await conn.waitForAck(a => a.headers.messageId === 'ping-1')
    expect(pingAck).toEqual({
      code: 200,
      headers: { contentType: 'application/json', messageId: 'ping-1' },
      message: 'OK',
      data: '{"opaque":"keep-alive-99"}',
    })

    // 2. CALLBACK message ACK + deduplication of identical messageId
    const received: Session[] = []
    app.ctx.on('bot/message', (session, next) => {
      received.push(session)
      return next()
    })

    const frame = makeBotFrame({ text: { content: ' hello' } }, 'dup-msg-1')
    conn.sendFrame(frame)
    const msgAck = await conn.waitForAck(a => a.headers.messageId === 'dup-msg-1')
    expect(msgAck.code).toBe(200)
    expect(msgAck.data).toBe('{"response":null}')

    // Send same messageId again -> ACKed but NOT processed twice
    conn.sendFrame(frame)
    await new Promise(r => setTimeout(r, 80))
    expect(received).toHaveLength(1)

    // 3. SYSTEM disconnect -> graceful reconnect opens connection #1
    conn.sendFrame({
      specVersion: '1.0',
      type: 'SYSTEM',
      headers: { topic: 'disconnect', contentType: 'application/json' },
      data: '{"reason":"connection is expired"}',
    })
    const conn2 = await fake.waitForConnection(1)
    expect(conn2).toBeDefined()
    expect(conn2).not.toBe(conn)
  })

  it('decodes @bot group messages for Session.stripped and replies via sessionWebhook, then falls back to OpenAPI', async () => {
    const { bot, conn } = await startPlugin()

    const replies: Session[] = []
    app.ctx.on('bot/message', async (session, next) => {
      replies.push(session)
      if (session.stripped.content === 'ping') {
        await session.send('pong!')
      }
      return next()
    })

    const webhook = fake.webhookUrl('grp1')
    conn.sendFrame(makeBotFrame({
      conversationId: 'cid-grp-1',
      conversationType: '2',
      text: { content: '  ping' },
      isInAtList: true,
      sessionWebhook: webhook,
      sessionWebhookExpiredTime: Date.now() + 120_000,
    }, 'cmd-1'))

    const webhookCall = await fake.waitForCall(c => c.path === '/webhook/grp1')
    expect(replies).toHaveLength(1)
    expect(replies[0].stripped).toEqual({ content: 'ping', atSelf: true })
    expect(webhookCall.body).toEqual({
      msgtype: 'text',
      text: { content: 'pong!' },
    })

    // Follow-up sendMessage without referrer still uses cached fresh sessionWebhook
    await bot.sendMessage('cid-grp-1', [h('at', { id: 'staff001' }), h.text('跟进通知')])
    const webhookCalls = fake.calls.filter(c => c.path === '/webhook/grp1')
    expect(webhookCalls).toHaveLength(2)
    expect(webhookCalls[1].body).toEqual({
      msgtype: 'text',
      text: { content: '@staff001 跟进通知' },
      at: { atUserIds: ['staff001'] },
    })

    // When webhook fails/expires, automatically falls back to proactive OpenAPI groupMessages/send!
    fake.failWebhooks = true
    const fallbackSent = await bot.sendMessage('cid-grp-1', '主动降级消息')
    expect(fallbackSent).toHaveLength(1)
    expect(fallbackSent[0].id).toMatch(/^pqk_/)
    const openApiGroupCall = fake.calls.find(c => c.path === '/v1.0/robot/groupMessages/send')
    expect(openApiGroupCall?.body).toMatchObject({
      robotCode: ROBOT_CODE,
      openConversationId: 'cid-grp-1',
      msgKey: 'sampleText',
      msgParam: JSON.stringify({ content: '主动降级消息' }),
    })

    // Proactive DM with no webhook uses oToMessages/batchSend
    const dmSent = await bot.sendPrivateMessage('staff002', '主动私聊')
    expect(dmSent[0].id).toMatch(/^pqk_/)
    const dmCall = fake.calls.find(c => c.path === '/v1.0/robot/oToMessages/batchSend')
    expect(dmCall?.body).toMatchObject({
      robotCode: ROBOT_CODE,
      userIds: ['staff002'],
      msgKey: 'sampleText',
      msgParam: JSON.stringify({ content: '主动私聊' }),
    })
  })

  it('downloads inbound media (picture, richText, audio, video, file) into MediaStore file:// URLs', async () => {
    const { conn } = await startPlugin()
    fake.files.set('dc-pic', { data: Buffer.from('FAKEPNG'), contentType: 'image/png' })
    fake.files.set('dc-rich-pic', { data: Buffer.from('FAKEJPG'), contentType: 'image/jpeg' })
    fake.files.set('dc-audio', { data: Buffer.from('FAKEAMR'), contentType: 'audio/amr' })
    fake.files.set('dc-video', { data: Buffer.from('FAKEMP4'), contentType: 'video/mp4' })
    fake.files.set('dc-file', { data: Buffer.from('FAKEPDF'), contentType: 'application/pdf', filename: 'report.pdf' })

    const sessions: Session[] = []
    app.ctx.on('bot/message', (session, next) => {
      sessions.push(session)
      return next()
    })

    const payloads: Partial<BotMessagePayload>[] = [
      { conversationType: '1', senderStaffId: 'u1', msgtype: 'picture', content: { downloadCode: 'dc-pic' } },
      {
        conversationType: '1', senderStaffId: 'u1', msgtype: 'richText',
        content: { richText: [{ text: '看图：' }, { type: 'picture', downloadCode: 'dc-rich-pic' }] },
      },
      {
        conversationType: '1', senderStaffId: 'u1', msgtype: 'audio',
        content: { downloadCode: 'dc-audio', duration: 3500, recognition: '今天天气不错' },
      },
      {
        conversationType: '1', senderStaffId: 'u1', msgtype: 'video',
        content: { downloadCode: 'dc-video', duration: 9000, videoType: 'mp4' },
      },
      {
        conversationType: '1', senderStaffId: 'u1', msgtype: 'file',
        content: { downloadCode: 'dc-file', fileName: 'report.pdf' },
      },
    ]

    for (let i = 0; i < payloads.length; i++) {
      conn.sendFrame(makeBotFrame(payloads[i], `media-${i}`))
    }
    for (let i = 0; i < 60 && sessions.length < payloads.length; i++) {
      await new Promise(r => setTimeout(r, 25))
    }
    expect(sessions).toHaveLength(5)

    // 1. picture
    const picEl = sessions[0].elements.find(e => e.type === 'img')
    expect(picEl?.attrs.src).toMatch(/^file:\/\/.*\.png$/)
    expect((await readFile(fileURLToPath(picEl!.attrs.src))).toString()).toBe('FAKEPNG')

    // 2. richText
    expect(sessions[1].elements[0]).toMatchObject({ type: 'text', attrs: { content: '看图：' } })
    expect(sessions[1].elements[1]?.type).toBe('img')
    expect(sessions[1].elements[1]?.attrs.src).toMatch(/^file:\/\/.*\.jpg$/)

    // 3. audio + recognition
    const audioEl = sessions[2].elements.find(e => e.type === 'audio')
    expect(audioEl?.attrs.src).toMatch(/^file:\/\/.*\.amr$/)
    expect(sessions[2].content).toContain('今天天气不错')

    // 4. video
    const videoEl = sessions[3].elements.find(e => e.type === 'video')
    expect(videoEl?.attrs.src).toMatch(/^file:\/\/.*\.mp4$/)

    // 5. file
    const fileEl = sessions[4].elements.find(e => e.type === 'file')
    expect(fileEl?.attrs.src).toMatch(/^file:\/\/.*\.pdf$/)
    expect(fileEl?.attrs.title).toBe('report.pdf')

    // Verify MediaStore cleanup deletes stale cached files
    const store = new MediaStore(
      new DingTalkApi(app.ctx.std.http, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, apiBase: fake.baseUrl, oapiBase: fake.baseUrl }),
      () => app.ctx.storage.dir('bot', `dingtalk:${ROBOT_CODE}`),
      20,
      () => {},
    )
    const oldFile = fileURLToPath(picEl!.attrs.src)
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
    await utimes(oldFile, tenDaysAgo, tenDaysAgo)
    await store.cleanup(7)
    await expect(readFile(oldFile)).rejects.toThrow()
  })

  it('encodes markdown, card, buttons, media uploads (image/audio/video/file), recall, and internal API', async () => {
    const { bot } = await startPlugin()

    // 1. Markdown & formatting
    await bot.sendMessage('cid-grp-1', [
      h('b', '加粗'),
      h.text(' '),
      h('a', { href: 'https://open.dingtalk.com' }, '钉钉文档'),
    ])
    const mdCall = fake.calls.find(c => c.path === '/v1.0/robot/groupMessages/send' && c.body.msgKey === 'sampleMarkdown')
    expect(mdCall).toBeDefined()
    expect(JSON.parse(mdCall!.body.msgParam).text).toBe('**加粗** [钉钉文档](https://open.dingtalk.com)')

    // 2. Native <card> -> sampleActionCard
    await bot.sendMessage('cid-grp-1', h('card', {
      title: '发布通知',
      desc: '版本 v1.0 已上线',
      url: 'https://example.com/release',
      image: 'https://example.com/banner.png',
    }))
    const cardCall = fake.calls.find(c => c.body?.msgKey === 'sampleActionCard')
    expect(cardCall).toBeDefined()
    expect(JSON.parse(cardCall!.body.msgParam)).toMatchObject({
      title: '发布通知',
      singleTitle: '查看详情',
      singleURL: 'https://example.com/release',
    })

    // 3. Horizontal 2 buttons -> sampleActionCard6 with dtmd:// command & link
    await bot.sendMessage('cid-grp-1', [
      h.text('请选择操作'),
      h('button-group', {}, [
        h('button', { text: '/approve' }, '同意'),
        h('button', { type: 'link', href: 'https://example.com/detail' }, '详情'),
      ]),
    ])
    const btn2Call = fake.calls.find(c => c.body?.msgKey === 'sampleActionCard6')
    expect(btn2Call).toBeDefined()
    expect(JSON.parse(btn2Call!.body.msgParam)).toMatchObject({
      buttonTitle1: '同意',
      buttonUrl1: 'dtmd://dingtalkclient/sendMessage?content=%2Fapprove',
      buttonTitle2: '详情',
      buttonUrl2: 'https://example.com/detail',
    })

    // 4. Public URL image passes photoURL directly; base64 image uploads via /media/upload
    await bot.sendMessage('cid-grp-1', h('img', { src: 'https://cdn.example.com/cat.png' }))
    const publicImgCall = fake.calls.find(c => c.body?.msgKey === 'sampleImageMsg')
    expect(JSON.parse(publicImgCall!.body.msgParam)).toEqual({ photoURL: 'https://cdn.example.com/cat.png' })

    await bot.sendMessage('cid-grp-1', h('img', { src: 'base64://' + Buffer.from('PNGDATA').toString('base64') }))
    const uploadedImgCalls = fake.calls.filter(c => c.body?.msgKey === 'sampleImageMsg')
    expect(uploadedImgCalls).toHaveLength(2)
    expect(JSON.parse(uploadedImgCalls[1].body.msgParam).photoURL).toMatch(/^@lAD_media_/)

    // 5. Audio, Video, File upload + send
    fake.remoteMedia.set('clip.mp4', { data: Buffer.from('MP4DATA'), contentType: 'video/mp4' })
    await bot.sendMessage('cid-grp-1', [
      h('audio', { src: 'base64://' + Buffer.from('AMR').toString('base64'), duration: 2500 }),
      h('video', { src: `${fake.baseUrl}/remote/clip.mp4`, duration: 12 }),
      h('file', { src: 'base64://' + Buffer.from('PDF').toString('base64'), title: 'doc.pdf' }),
    ])
    const audioCall = fake.calls.find(c => c.body?.msgKey === 'sampleAudio')
    expect(JSON.parse(audioCall!.body.msgParam)).toMatchObject({ duration: '2500' })
    const videoCall = fake.calls.find(c => c.body?.msgKey === 'sampleVideo')
    expect(JSON.parse(videoCall!.body.msgParam)).toMatchObject({ videoType: 'mp4', duration: '12' })
    expect(JSON.parse(videoCall!.body.msgParam).picMediaId).toMatch(/^@lAD_media_/)
    const fileCall = fake.calls.find(c => c.body?.msgKey === 'sampleFile')
    expect(JSON.parse(fileCall!.body.msgParam)).toMatchObject({ fileName: 'doc.pdf', fileType: 'pdf' })

    // 6. Recall group & DM messages using returned processQueryKey
    const [grpMsg] = await bot.sendMessage('cid-grp-1', '待撤回群消息')
    await bot.deleteMessage('cid-grp-1', grpMsg.id)
    const grpRecall = fake.calls.find(c => c.path === '/v1.0/robot/groupMessages/recall')
    expect(grpRecall?.body).toEqual({
      openConversationId: 'cid-grp-1',
      robotCode: ROBOT_CODE,
      processQueryKeys: [grpMsg.id],
    })

    const [dmMsg] = await bot.sendPrivateMessage('staff009', '待撤回私聊')
    await bot.deleteMessage('private:staff009', dmMsg.id)
    const dmRecall = fake.calls.find(c => c.path === '/v1.0/robot/otoMessages/batchRecall')
    expect(dmRecall?.body).toEqual({
      robotCode: ROBOT_CODE,
      processQueryKeys: [dmMsg.id],
    })

    await expect(bot.deleteMessage('cid-grp-1', 'webhook:123-1')).rejects.toThrow('不支持撤回')

    // 7. bot.internal via internalOf
    const internal = internalOf(bot, 'dingtalk')
    expect(internal).toBeDefined()
    const res = await internal!.sendGroupMessage('cid-grp-1', 'sampleText', { content: 'from internal' })
    expect(res.processQueryKey).toMatch(/^pqk_/)
  })

  it('dispatches interaction/button and internal events for card callbacks', async () => {
    const { conn } = await startPlugin()
    const events: Session[] = []
    app.ctx.on('bot/event', (session) => {
      events.push(session)
    })

    conn.sendFrame({
      specVersion: '1.0',
      type: 'CALLBACK',
      headers: {
        topic: CARD_CALLBACK_TOPIC,
        contentType: 'application/json',
        messageId: 'card-cb-1',
        time: Date.now(),
      },
      data: JSON.stringify({
        type: 'actionCallback',
        outTrackId: 'track-88',
        userId: 'staff001',
        spaceType: 'im',
        spaceId: 'cid-grp-1',
        content: JSON.stringify({
          cardPrivateData: {
            actionIds: ['btn_ok'],
            params: { step: 2 },
          },
        }),
      }),
    })

    const ack = await conn.waitForAck(a => a.headers.messageId === 'card-cb-1')
    expect(ack.code).toBe(200)
    expect(ack.data).toBe('{}')

    for (let i = 0; i < 40 && !events.some(e => e.type === 'interaction/button'); i++) {
      await new Promise(r => setTimeout(r, 25))
    }
    const btnEvent = events.find(e => e.type === 'interaction/button')
    expect(btnEvent?.event.button).toEqual({ id: 'btn_ok', data: '{"step":2}' })
    expect(btnEvent?.channelId).toBe('cid-grp-1')
    const internalEvent = events.find(e => e.type === 'internal' && e.event._type === 'dingtalk/v1.0/card/instances/callback')
    expect(internalEvent).toBeDefined()
  })

  it('handles empty credentials without throwing and fails fast on invalid credentials', async () => {
    await app.ctx.plugin(plugin, { clientId: '', clientSecret: '' })
    expect(app.ctx.bots.size).toBe(0)

    await expect(app.ctx.plugin(plugin, {
      clientId: 'wrong-id',
      clientSecret: 'wrong-secret',
      apiBase: fake.baseUrl,
      oapiBase: fake.baseUrl,
    })).rejects.toThrow('Client ID 或 Client Secret 无效')
  })

  it('handles EVENT frames, <markdown>, 6-button overflow, <message> batches, sessionWebhook ActionCard, and transient startup recovery', async () => {
    // 1. Transient initial token 500 -> plugin still registers bot and recovers in background
    let oauthAttempts = 0
    fake.overrides['/v1.0/oauth2/accessToken'] = () => {
      oauthAttempts++
      if (oauthAttempts === 1) return { status: 500, body: { code: 'InternalError', message: 'temporary outage' } }
      return undefined
    }
    const { bot, conn } = await startPlugin()
    expect(oauthAttempts).toBeGreaterThanOrEqual(1)

    // 2. EVENT frame -> ACK with { status: 'SUCCESS', message: 'success' } and internal event dispatch
    const internals: Session[] = []
    app.ctx.on('bot/event', (session) => {
      if (session.type === 'internal') internals.push(session)
    })
    conn.sendFrame({
      specVersion: '1.0',
      type: 'EVENT',
      headers: { topic: 'user_add_org', messageId: 'evt-1', contentType: 'application/json' },
      data: JSON.stringify({ UserId: ['u100'] }),
    })
    const evtAck = await conn.waitForAck(a => a.headers.messageId === 'evt-1')
    expect(evtAck.data).toBe('{"status":"SUCCESS","message":"success"}')
    for (let i = 0; i < 40 && !internals.some(s => s.event._type === 'dingtalk/user_add_org'); i++) {
      await new Promise(r => setTimeout(r, 20))
    }
    expect(internals.some(s => s.event._type === 'dingtalk/user_add_org')).toBe(true)

    // 3. <markdown> and <message> batch splitting + 6-button overflow (5 ActionCard buttons + 1 markdown link)
    await bot.sendMessage('cid-grp-2', [
      h('message', {}, h('markdown', { title: '日报' }, '### 今日总结\n- 完成接入')),
      h('message', {}, [
        h.text('请选择'),
        h('button', { text: '1' }, '一'),
        h('button', { text: '2' }, '二'),
        h('button', { text: '3' }, '三'),
        h('button', { text: '4' }, '四'),
        h('button', { text: '5' }, '五'),
        h('button', { type: 'link', href: 'https://example.com/6' }, '六'),
      ]),
    ])
    const mdBatch = fake.calls.find(c => c.body?.openConversationId === 'cid-grp-2' && c.body?.msgKey === 'sampleMarkdown')
    expect(JSON.parse(mdBatch!.body.msgParam)).toEqual({ title: '日报', text: '### 今日总结\n- 完成接入' })
    const btn5 = fake.calls.find(c => c.body?.openConversationId === 'cid-grp-2' && c.body?.msgKey === 'sampleActionCard5')
    expect(btn5).toBeDefined()
    const btn5Param = JSON.parse(btn5!.body.msgParam)
    expect(btn5Param.actionTitle5).toBe('五')
    expect(btn5Param.text).toContain('[六](https://example.com/6)')

    // 4. sessionWebhook ActionCard with horizontal 2 buttons via DM referrer even when cache updated
    const refUrl1 = fake.webhookUrl('dm-ref-1')
    const refUrl2 = fake.webhookUrl('dm-ref-2')
    bot.webhooks.remember('private:u7', refUrl2, Date.now() + 60_000, 'cid-dm-7')
    await bot.sendPrivateMessage('u7', [
      h.text('确认执行？'),
      h('button-group', {}, [
        h('button', { text: '确认' }, '确认'),
        h('button', { text: '取消' }, '取消'),
      ]),
    ], {
      referrer: {
        sessionWebhook: refUrl1,
        expiresAt: Date.now() + 60_000,
        conversationId: 'cid-dm-7',
        channelId: 'private:u7',
      },
    })
    const refCall = fake.calls.find(c => c.path === '/webhook/dm-ref-1')
    expect(refCall?.body).toMatchObject({
      msgtype: 'actionCard',
      actionCard: {
        btnOrientation: '1',
        btns: [
          { title: '确认', actionURL: 'dtmd://dingtalkclient/sendMessage?content=%E7%A1%AE%E8%AE%A4' },
          { title: '取消', actionURL: 'dtmd://dingtalkclient/sendMessage?content=%E5%8F%96%E6%B6%88' },
        ],
      },
    })
  })
})
