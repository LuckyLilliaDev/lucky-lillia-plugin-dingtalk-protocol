import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { StreamAckFrame, StreamFrame } from '../src/types.js'

export const CLIENT_ID = 'dingtestclient001'
export const CLIENT_SECRET = 'super-secret-value-xyz-987654321'
export const ROBOT_CODE = 'dingtestclient001'

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export interface RecordedCall {
  method: string
  path: string
  query: Record<string, string>
  headers: Record<string, string | string[] | undefined>
  body: any
  rawBody?: string
}

export class FakeWsConnection {
  readonly received: StreamAckFrame[] = []
  private buffer = Buffer.alloc(0)
  private closed = false
  private waiters: Array<{ predicate: (frame: StreamAckFrame) => boolean; resolve: (frame: StreamAckFrame) => void }> = []

  constructor(readonly socket: Duplex, readonly ticket: string) {
    socket.on('data', (chunk: Buffer) => this.onData(chunk))
    socket.on('close', () => { this.closed = true })
    socket.on('error', () => { this.closed = true })
  }

  sendFrame(frame: StreamFrame) {
    if (this.closed) return
    const payload = Buffer.from(JSON.stringify(frame), 'utf8')
    this.socket.write(encodeWsFrame(0x1, payload))
  }

  close(code = 1000, reason = '') {
    if (this.closed) return
    this.closed = true
    const reasonBuf = Buffer.from(reason, 'utf8')
    const payload = Buffer.alloc(2 + reasonBuf.length)
    payload.writeUInt16BE(code, 0)
    reasonBuf.copy(payload, 2)
    this.socket.write(encodeWsFrame(0x8, payload))
    this.socket.end()
  }

  waitForAck(predicate: (frame: StreamAckFrame) => boolean, timeoutMs = 5_000): Promise<StreamAckFrame> {
    const existing = this.received.find(predicate)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for Stream ACK')), timeoutMs)
      this.waiters.push({
        predicate,
        resolve: (frame) => {
          clearTimeout(timer)
          resolve(frame)
        },
      })
    })
  }

  private onData(chunk: Buffer) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0]
      const b1 = this.buffer[1]
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let length = b1 & 0x7f
      let offset = 2
      if (length === 126) {
        if (this.buffer.length < offset + 2) return
        length = this.buffer.readUInt16BE(offset)
        offset += 2
      } else if (length === 127) {
        if (this.buffer.length < offset + 8) return
        length = Number(this.buffer.readBigUInt64BE(offset))
        offset += 8
      }
      const maskOffset = offset
      if (masked) offset += 4
      if (this.buffer.length < offset + length) return

      const payload = Buffer.alloc(length)
      this.buffer.copy(payload, 0, offset, offset + length)
      if (masked) {
        for (let i = 0; i < length; i++) {
          payload[i] ^= this.buffer[maskOffset + (i % 4)]
        }
      }
      this.buffer = this.buffer.subarray(offset + length)

      if (opcode === 0x8) {
        this.close()
        return
      }
      if (opcode === 0x9) {
        this.socket.write(encodeWsFrame(0xa, payload))
        continue
      }
      if (opcode === 0x1) {
        try {
          const parsed = JSON.parse(payload.toString('utf8')) as StreamAckFrame
          this.received.push(parsed)
          const remaining: typeof this.waiters = []
          for (const waiter of this.waiters) {
            if (waiter.predicate(parsed)) waiter.resolve(parsed)
            else remaining.push(waiter)
          }
          this.waiters = remaining
        } catch {
          // Ignore malformed client text frame
        }
      }
    }
  }
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len])
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

export class FakeDingTalk {
  private server?: Server
  private port = 0
  readonly calls: RecordedCall[] = []
  readonly connections: FakeWsConnection[] = []
  private connWaiters: Array<(conn: FakeWsConnection) => void> = []
  private callWaiters: Array<{ predicate: (call: RecordedCall) => boolean; resolve: (call: RecordedCall) => void }> = []

  validClientId = CLIENT_ID
  validClientSecret = CLIENT_SECRET
  currentToken = 'tok-initial-001'
  tokenSeq = 1
  tokenExpireIn = 7200
  /** If > 0, next N authenticated OpenAPI/OAPI calls fail with expired token error before succeeding */
  failNextTokenChecks = 0
  /** If true, sessionWebhook requests fail as expired */
  failWebhooks = false
  /** Custom error override for specific paths */
  overrides: Record<string, (req: RecordedCall) => { status?: number; body: any } | undefined> = {}
  /** Stored downloadable files keyed by downloadCode */
  files = new Map<string, { data: Buffer; contentType: string; filename?: string }>()
  /** Stored remote HTTP media files keyed by path suffix */
  remoteMedia = new Map<string, { data: Buffer; contentType: string }>()
  private msgSeq = 0
  private mediaSeq = 0

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`
  }

  get wsEndpoint(): string {
    return `ws://127.0.0.1:${this.port}/stream`
  }

  webhookUrl(id = 'default'): string {
    return `${this.baseUrl}/webhook/${id}?session=secret-session-${id}`
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      void this.handleHttp(req, res)
    })
    this.server.on('upgrade', (req, socket) => {
      this.handleUpgrade(req, socket)
    })
    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address()
        this.port = typeof addr === 'object' && addr ? addr.port : 0
        resolve()
      })
    })
  }

  async stop(): Promise<void> {
    for (const conn of this.connections) conn.close()
    this.connections.length = 0
    if (!this.server) return
    await new Promise<void>((resolve) => this.server!.close(() => resolve()))
    this.server = undefined
  }

  waitForConnection(index = 0, timeoutMs = 5_000): Promise<FakeWsConnection> {
    if (this.connections[index]) return Promise.resolve(this.connections[index])
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for WS connection #${index}`)), timeoutMs)
      const check = (conn: FakeWsConnection) => {
        if (this.connections[index]) {
          clearTimeout(timer)
          resolve(this.connections[index])
        } else {
          this.connWaiters.push(check)
        }
        void conn
      }
      this.connWaiters.push(check)
    })
  }

  waitForCall(predicate: (call: RecordedCall) => boolean, timeoutMs = 5_000): Promise<RecordedCall> {
    const existing = this.calls.find(predicate)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for HTTP call')), timeoutMs)
      this.callWaiters.push({
        predicate,
        resolve: (call) => {
          clearTimeout(timer)
          resolve(call)
        },
      })
    })
  }

  private record(call: RecordedCall) {
    this.calls.push(call)
    const remaining: typeof this.callWaiters = []
    for (const waiter of this.callWaiters) {
      if (waiter.predicate(call)) waiter.resolve(call)
      else remaining.push(waiter)
    }
    this.callWaiters = remaining
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex) {
    const url = new URL(req.url || '/', this.baseUrl)
    const key = req.headers['sec-websocket-key']
    if (!key || Array.isArray(key) || url.pathname !== '/stream') {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
      socket.destroy()
      return
    }
    const accept = createHash('sha1').update(key + WS_MAGIC).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    const conn = new FakeWsConnection(socket, url.searchParams.get('ticket') || '')
    this.connections.push(conn)
    const waiters = this.connWaiters.splice(0)
    for (const w of waiters) w(conn)
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url || '/', this.baseUrl)
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const rawBuffer = Buffer.concat(chunks)
    const contentType = String(req.headers['content-type'] ?? '')
    const rawBody = rawBuffer.toString('utf8')
    let body: any = undefined
    if (contentType.includes('application/json') && rawBody) {
      try { body = JSON.parse(rawBody) } catch { body = rawBody }
    } else if (rawBody) {
      body = rawBody
    }

    const recorded: RecordedCall = {
      method: req.method || 'GET',
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      headers: req.headers,
      body,
      rawBody,
    }
    this.record(recorded)

    const custom = this.overrides[url.pathname]?.(recorded)
    if (custom) {
      sendJson(res, custom.status ?? 200, custom.body)
      return
    }

    // 1. OAuth2 Access Token
    if (url.pathname === '/v1.0/oauth2/accessToken') {
      if (body?.appKey !== this.validClientId || body?.appSecret !== this.validClientSecret) {
        sendJson(res, 400, { code: 'invalidAppKey', message: 'Invalid appKey or appSecret' })
        return
      }
      this.currentToken = `tok-${++this.tokenSeq}`
      sendJson(res, 200, { accessToken: this.currentToken, expireIn: this.tokenExpireIn })
      return
    }

    // 2. Stream Gateway Open
    if (url.pathname === '/v1.0/gateway/connections/open') {
      if (body?.clientId !== this.validClientId || body?.clientSecret !== this.validClientSecret) {
        sendJson(res, 403, { code: 'InvalidClientIdOrSecret', message: 'Invalid clientId or clientSecret' })
        return
      }
      sendJson(res, 200, { endpoint: this.wsEndpoint, ticket: `ticket-${Date.now()}` })
      return
    }

    // 3. Session Webhook
    if (url.pathname.startsWith('/webhook/')) {
      if (this.failWebhooks) {
        sendJson(res, 200, { errcode: 310000, errmsg: 'session webhook expired' })
        return
      }
      sendJson(res, 200, { errcode: 0, errmsg: 'ok' })
      return
    }

    // 4. Downloadable file URL
    if (url.pathname.startsWith('/files/')) {
      const code = decodeURIComponent(url.pathname.slice('/files/'.length))
      const entry = this.files.get(code)
      if (!entry) {
        res.statusCode = 404
        res.end('Not Found')
        return
      }
      res.statusCode = 200
      res.setHeader('content-type', entry.contentType)
      if (entry.filename) {
        res.setHeader('content-disposition', `attachment; filename="${entry.filename}"`)
      }
      res.end(entry.data)
      return
    }

    // 5. Remote test media
    if (url.pathname.startsWith('/remote/')) {
      const name = decodeURIComponent(url.pathname.slice('/remote/'.length))
      const entry = this.remoteMedia.get(name)
      if (!entry) {
        res.statusCode = 404
        res.end('Not Found')
        return
      }
      res.statusCode = 200
      res.setHeader('content-type', entry.contentType)
      res.end(entry.data)
      return
    }

    // 6. Legacy OAPI /media/upload
    if (url.pathname === '/media/upload') {
      const token = url.searchParams.get('access_token')
      const type = url.searchParams.get('type')
      if (this.failNextTokenChecks > 0 || token !== this.currentToken) {
        if (this.failNextTokenChecks > 0) this.failNextTokenChecks--
        sendJson(res, 200, { errcode: 40014, errmsg: 'invalid access_token' })
        return
      }
      if (!contentType.includes('multipart/form-data') || !rawBody.includes('name="media"')) {
        sendJson(res, 200, { errcode: 43008, errmsg: 'multipart required' })
        return
      }
      sendJson(res, 200, {
        errcode: 0,
        errmsg: 'ok',
        type,
        media_id: `@lAD_media_${++this.mediaSeq}`,
        created_at: Date.now(),
      })
      return
    }

    // 7. Authenticated v1.0 Robot OpenAPI endpoints
    const authToken = req.headers['x-acs-dingtalk-access-token']
    if (this.failNextTokenChecks > 0 || authToken !== this.currentToken) {
      if (this.failNextTokenChecks > 0) this.failNextTokenChecks--
      sendJson(res, 401, { code: 'InvalidAuthentication', message: 'access token expired' })
      return
    }

    if (url.pathname === '/v1.0/robot/oToMessages/batchSend' || url.pathname === '/v1.0/robot/groupMessages/send') {
      sendJson(res, 200, { processQueryKey: `pqk_${++this.msgSeq}` })
      return
    }

    if (url.pathname === '/v1.0/robot/groupMessages/recall' || url.pathname === '/v1.0/robot/otoMessages/batchRecall') {
      sendJson(res, 200, { successResult: body?.processQueryKeys ?? [], failedResult: {} })
      return
    }

    if (url.pathname === '/v1.0/robot/messageFiles/download') {
      const code = String(body?.downloadCode ?? '')
      if (!this.files.has(code)) {
        sendJson(res, 404, { code: 'FileNotFound', message: 'downloadCode not found' })
        return
      }
      sendJson(res, 200, { downloadUrl: `${this.baseUrl}/files/${encodeURIComponent(code)}` })
      return
    }

    sendJson(res, 404, { code: 'NotFound', message: `Unknown path ${url.pathname}` })
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify(body))
}
