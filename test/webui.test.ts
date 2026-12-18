import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FetchHandler, WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import * as plugin from '../src/index.js'
import { DINGTALK_API_PREFIX } from '../src/testRoute.js'
import { CLIENT_ID, CLIENT_SECRET, FakeDingTalk } from './fakeDingTalk.js'

vi.mock('react', () => ({
  createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
  useEffect: () => {},
  useId: () => 'dt-id-1',
  useMemo: (fn: () => unknown) => fn(),
  useState: (initial: unknown) => [initial, () => {}],
}))

vi.mock('@luckylillia-dev/plugin-sdk/webui', () => ({
  Icon: () => null,
  SchemaForm: () => null,
  useBots: () => [{ platform: 'dingtalk', sid: 'dingtalk:ding001', selfId: 'ding001', name: '钉钉测试', status: 1 }],
  usePluginConfig: () => ({
    value: { clientId: 'ding001', clientSecret: '********', robotCode: '', useCardCallback: true },
    setValue: () => {},
    schema: null,
    error: '',
    errors: {},
    saving: false,
    save: async () => true,
    clearSecret: () => {},
  }),
  usePluginContext: () => ({ api: async () => ({}), toast: () => {} }),
  usePluginStatus: () => ({ state: 'active', disabled: false }),
}))

describe('webui sidebar page module', () => {
  it('exposes a flat object Config schema with expected DingTalk fields', () => {
    const json = plugin.Config.toJSON() as {
      type?: string
      dict?: Record<string, unknown>
      uid?: number
      refs?: Record<string, { type?: string; dict?: Record<string, unknown> }>
    }
    const root = json.refs && json.uid !== undefined ? json.refs[json.uid] : json
    expect(root.type).toBe('object')
    expect(Object.keys(root.dict ?? {})).toEqual([
      'clientId', 'clientSecret', 'robotCode', 'useCardCallback',
      'apiBase', 'oapiBase', 'mediaMaxSize', 'mediaCacheDays',
    ])
  })

  it('registers sidebar page and custom config editor matching package.json metadata', async () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    expect(pkg.llbot.webui).toBe('webui/index.js')
    expect(pkg.llbot.category).toBe('protocol')
    expect(pkg.llbot.title).toBe('钉钉')
    expect(pkg.files).toContain('webui')
    expect(pkg.dependencies).toBeUndefined()

    const mod = await import('../webui/index.js')
    expect(mod.name).toBe(pkg.name)

    const pages: Record<string, any>[] = []
    const editors: Array<(...args: any[]) => any> = []
    mod.default({
      page(options: Record<string, any>) {
        pages.push(options)
        return () => {}
      },
      config(component: (...args: any[]) => any) {
        editors.push(component)
        return () => {}
      },
    })

    expect(editors).toHaveLength(1)
    expect(pages).toHaveLength(1)
    expect(pages[0]).toMatchObject({
      id: 'dingtalk',
      title: '钉钉',
      icon: 'zap',
      order: 11,
      settings: true,
    })

    // Smoke-render both components with mocked React to ensure no runtime exceptions
    const pageTree = pages[0].component()
    expect(pageTree).toBeDefined()
    const editorTree = editors[0]({ value: { clientId: 'ding001' }, onChange: () => {}, schema: {}, errors: {} })
    expect(editorTree).toBeDefined()
  })
})

describe('connection test route (/api/dingtalk/test)', () => {
  let app: TestApp
  let fake: FakeDingTalk
  let routes: Map<string, { handler: FetchHandler; public?: boolean }>
  let mounts: number

  beforeEach(async () => {
    fake = new FakeDingTalk()
    await fake.start()
    app = await createTestApp()
    routes = new Map()
    mounts = 0
    const server: WebUIServer = {
      route(prefix, handler, options) {
        mounts++
        routes.set(prefix, { handler, public: options?.public })
        return () => {
          if (routes.get(prefix)?.handler === handler) routes.delete(prefix)
        }
      },
    }
    app.ctx.provide('webuiServer')
    app.ctx.set('webuiServer', server)
  })

  afterEach(async () => {
    await app.dispose()
    await fake.stop()
  })

  async function postTest(body?: unknown, path = `${DINGTALK_API_PREFIX}/test`, method = 'POST') {
    const route = routes.get(DINGTALK_API_PREFIX)
    expect(route).toBeDefined()
    expect(route!.public).toBe(false)
    const response = await route!.handler.fetch(new Request(`http://localhost${path}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: response.status, json: await response.json() as any }
  }

  it('mounts before credentials are saved and validates draft OAuth + Stream handshake', async () => {
    await app.ctx.plugin(plugin, { clientId: '', clientSecret: '' })
    const res = await postTest({
      config: {
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        robotCode: 'custom-robot',
        useCardCallback: true,
        apiBase: fake.baseUrl,
        oapiBase: fake.baseUrl,
      },
    })
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({
      success: true,
      data: {
        clientId: CLIENT_ID,
        robotCode: 'custom-robot',
        expireIn: 7200,
      },
    })
    expect(typeof res.json.data.endpointHost).toBe('string')
    expect(typeof res.json.data.latency).toBe('number')
    // Never leaks secrets or stream tickets
    expect(JSON.stringify(res.json)).not.toContain(CLIENT_SECRET)
    expect(JSON.stringify(res.json)).not.toContain('ticket-')
  })

  it('reuses masked clientSecret when apiBase origin matches and blocks changed apiBase origin', async () => {
    await app.ctx.plugin(plugin, {
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      apiBase: fake.baseUrl,
      oapiBase: fake.baseUrl,
    })
    await fake.waitForConnection(0)

    const ok = await postTest({
      config: {
        clientId: CLIENT_ID,
        clientSecret: '********',
        apiBase: fake.baseUrl,
        oapiBase: fake.baseUrl,
      },
    })
    expect(ok.status).toBe(200)
    expect(ok.json.success).toBe(true)

    const okTagged = await postTest({
      config: {
        clientId: CLIENT_ID,
        clientSecret: '********#1',
        apiBase: fake.baseUrl,
        oapiBase: fake.baseUrl,
      },
    })
    expect(okTagged.status).toBe(200)
    expect(okTagged.json.success).toBe(true)

    const changed = await postTest({
      config: {
        clientId: CLIENT_ID,
        clientSecret: '********',
        apiBase: 'https://evil.example.com',
        oapiBase: fake.baseUrl,
      },
    })
    expect(changed.status).toBe(400)
    expect(changed.json.success).toBe(false)
    expect(changed.json.message).toContain('API 地址已改变')
  })

  it('validates input, reports invalid credentials, and redacts secrets on failure', async () => {
    await app.ctx.plugin(plugin, { clientId: '', clientSecret: '' })

    const noId = await postTest({ config: { clientId: '', clientSecret: CLIENT_SECRET, apiBase: fake.baseUrl } })
    expect(noId.status).toBe(400)
    expect(noId.json.message).toContain('Client ID')

    const noSecret = await postTest({ config: { clientId: CLIENT_ID, clientSecret: '', apiBase: fake.baseUrl } })
    expect(noSecret.status).toBe(400)
    expect(noSecret.json.message).toContain('Client Secret')

    const badApiUrl = await postTest({ config: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, apiBase: 'ftp://bad' } })
    expect(badApiUrl.status).toBe(400)
    expect(badApiUrl.json.message).toContain('开放平台 API 地址')

    const badOapiUrl = await postTest({ config: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, apiBase: fake.baseUrl, oapiBase: 'not-a-url' } })
    expect(badOapiUrl.status).toBe(400)
    expect(badOapiUrl.json.message).toContain('旧版 OAPI 地址')

    const invalidCreds = await postTest({
      config: { clientId: 'bad', clientSecret: 'wrong', apiBase: fake.baseUrl, oapiBase: fake.baseUrl },
    })
    expect(invalidCreds.status).toBe(400)
    expect(invalidCreds.json.message).toContain('无效')

    const unreachable = await postTest({
      config: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, apiBase: 'http://127.0.0.1:1', oapiBase: fake.baseUrl },
    })
    expect(unreachable.status).toBe(502)
    expect(unreachable.json.message).not.toContain(CLIENT_SECRET)

    const notFound = await postTest(undefined, `${DINGTALK_API_PREFIX}/unknown`, 'POST')
    expect(notFound.status).toBe(404)

    const wrongMethod = await postTest(undefined, `${DINGTALK_API_PREFIX}/test`, 'GET')
    expect(wrongMethod.status).toBe(405)
  })

  it('shares the route across multiple entries and hands off on disposal', async () => {
    const first = app.ctx.plugin(plugin, { clientId: '', clientSecret: '' })
    await first
    expect(mounts).toBe(1)

    const second = app.ctx.plugin(plugin, {
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      apiBase: fake.baseUrl,
      oapiBase: fake.baseUrl,
    })
    await second
    await fake.waitForConnection(0)
    expect(mounts).toBe(1)

    await first.dispose()
    expect(routes.has(DINGTALK_API_PREFIX)).toBe(true)
    const res = await postTest({
      config: { clientId: CLIENT_ID, clientSecret: '********', apiBase: fake.baseUrl, oapiBase: fake.baseUrl },
    })
    expect(res.status).toBe(200)
    expect(res.json.data.clientId).toBe(CLIENT_ID)

    await second.dispose()
    expect(routes.has(DINGTALK_API_PREFIX)).toBe(false)
  })

  it('removes the route if plugin startup fails on invalid credentials', async () => {
    await expect(app.ctx.plugin(plugin, {
      clientId: 'bad',
      clientSecret: 'wrong',
      apiBase: fake.baseUrl,
      oapiBase: fake.baseUrl,
    })).rejects.toThrow('无效')
    expect(routes.has(DINGTALK_API_PREFIX)).toBe(false)
  })
})
