// Plain ES module, no build step: React and the SDK come from the WebUI's import map.
import { createElement as h, useEffect, useState } from 'react'
import {
  Icon,
  SchemaForm,
  useBots,
  usePluginConfig,
  usePluginContext,
  usePluginStatus,
} from '@luckylillia-dev/plugin-sdk/webui'

export const name = '@luckylillia-dev/plugin-dingtalk-protocol'

const LINKS = [
  { label: '钉钉开发者后台', href: 'https://open-dev.dingtalk.com/' },
  { label: 'Stream 模式文档', href: 'https://open.dingtalk.com/document/orgapp/stream' },
  { label: '使用说明', href: 'https://github.com/LuckyLilliaDev/lucky-lillia-plugin-dingtalk-protocol#readme' },
]

const PRIMARY_FIELDS = ['clientId', 'clientSecret', 'robotCode', 'useCardCallback']
const ADVANCED_FIELDS = ['apiBase', 'oapiBase', 'mediaMaxSize', 'mediaCacheDays']

const stack = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16, minWidth: 0 }
const sectionStack = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14, minWidth: 0 }
const cardPadding = 'clamp(14px, 4vw, 24px)'
const subCardPadding = 'clamp(14px, 4vw, 20px)'
const accordionHeaderPadding = '12px clamp(12px, 3.5vw, 18px)'
const accordionBodyPadding = '16px clamp(12px, 3.5vw, 20px)'
const mutedStyle = { fontSize: 12, lineHeight: 1.6, margin: 0, overflowWrap: 'anywhere', minWidth: 0 }
const errorStyle = { fontSize: 12, lineHeight: 1.6, margin: 0, color: 'rgb(239 68 68)', overflowWrap: 'anywhere', minWidth: 0 }
const actionBtnStyle = { whiteSpace: 'nowrap', flexShrink: 0, maxWidth: '100%' }
const iconBtnStyle = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 8,
  whiteSpace: 'nowrap',
  flexShrink: 0,
  maxWidth: '100%',
}

const BADGE_STYLE = {
  green: { color: 'rgb(22 163 74)', background: 'rgba(34, 197, 94, 0.14)' },
  blue: { color: 'rgb(0 137 255)', background: 'rgba(0, 137, 255, 0.14)' },
  amber: { color: 'rgb(217 119 6)', background: 'rgba(245, 158, 11, 0.14)' },
  red: { color: 'rgb(220 38 38)', background: 'rgba(239, 68, 68, 0.14)' },
}

const STATUS_INFO = {
  1: { label: '在线', ...BADGE_STYLE.green },
  2: { label: '连接中', ...BADGE_STYLE.blue },
  3: { label: '断开中', ...BADGE_STYLE.amber },
  4: { label: '重连中', ...BADGE_STYLE.amber },
  0: { label: '离线', ...BADGE_STYLE.red },
}

function statusOf(status) {
  return STATUS_INFO[status] ?? STATUS_INFO[0]
}

function pill(label, palette) {
  return h('span', {
    style: {
      fontSize: 12,
      fontWeight: 500,
      padding: '3px 10px',
      borderRadius: 9999,
      flexShrink: 0,
      whiteSpace: 'nowrap',
      maxWidth: '100%',
      color: palette.color,
      background: palette.background,
    },
  }, label)
}

function Chevron({ open }) {
  return h('svg', {
    xmlns: 'http://www.w3.org/2000/svg',
    viewBox: '0 0 24 24',
    width: 18,
    height: 18,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    style: {
      flexShrink: 0,
      transform: open ? 'rotate(180deg)' : 'rotate(0deg)',
      transition: 'transform 0.18s ease',
    },
  }, h('path', { d: 'm6 9 6 6 6-6' }))
}

function DingTalkLogo({ size = 48 }) {
  return h('svg', {
    xmlns: 'http://www.w3.org/2000/svg',
    viewBox: '0 0 512 512',
    width: size,
    height: size,
    style: { display: 'block', flexShrink: 0, borderRadius: size >= 44 ? 12 : '9999px' },
    'aria-hidden': 'true',
  },
  h('rect', { width: '512', height: '512', rx: '115.68', fill: '#007FFF' }),
  h('path', {
    transform: 'translate(144 70) scale(12)',
    fillRule: 'evenodd',
    fill: '#ffffff',
    d: 'M18.975 14.517C13.963 10.704 8.313 5.654 2.118.24 1.63-.187 1.197-.02.98.548-.416 4.18.936 7.405 3.123 9.265c2.195 1.867 5.459 3.586 7.458 4.498.078.035.01.148-.069.114C6.84 12.283 4.285 11.132.82 8.5c-.373-.284-.75-.174-.796.38-.283 3.472 1.972 6.198 4.489 7.12 1.557.571 3.261.887 4.842 1.075.082.01.064.13-.02.13-2.036.007-4.497-.474-6.626-1.28-.45-.17-.605.183-.535.463.363 1.467 2.205 3.71 5.136 4.18.548.089 1.133.1 1.653.085.124-.003.154.064.114.158 0 0-1.992 3.362-2.079 3.505-.068.112-.026.202.115.202h2.628c.121 0 .196.077.134.179-.062.101-3.509 5.733-3.672 6.002-.142.234.026.413.292.22l11.597-8.365c.144-.104.11-.245-.093-.245h-2.357c-.153 0-.188-.101-.083-.205.105-.103 2.675-2.627 3.587-3.57.952-.986 1.438-2.792-.171-4.016',
  }))
}

function formatTestSummary(data) {
  const parts = [`RobotCode: ${data.robotCode || data.clientId}`]
  if (data.endpointHost) parts.push(`网关: ${data.endpointHost}`)
  if (typeof data.latency === 'number') parts.push(`耗时 ${data.latency} ms`)
  return parts.join('，')
}

function BotStatusCard({ bots }) {
  if (!bots.length) return null
  return h('div', { className: 'card', style: { padding: subCardPadding, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, minWidth: 0 } },
    h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
      h('span', { className: 'text-sm font-semibold text-theme' }, '连接状态'),
      bots.length > 1 && h('span', { className: 'text-theme-muted', style: { ...mutedStyle, whiteSpace: 'nowrap' } }, `${bots.length} 个机器人`),
    ),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 10, minWidth: 0 } },
      bots.map((bot) => {
        const badge = statusOf(bot.status)
        const displayName = bot.name && bot.name !== bot.selfId ? bot.name : `钉钉机器人 (${bot.selfId})`
        return h('div', {
          key: bot.sid,
          className: 'bg-theme-item rounded-xl',
          style: { display: 'flex', alignItems: 'center', gap: 12, padding: '12px 14px', minWidth: 0 },
        },
        bot.avatar
          ? h('img', {
            src: bot.avatar,
            alt: displayName,
            style: { width: 40, height: 40, borderRadius: '9999px', objectFit: 'cover', flexShrink: 0 },
          })
          : h(DingTalkLogo, { size: 40 }),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', {
            className: 'text-sm font-medium text-theme',
            style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
          }, displayName),
          h('div', { className: 'text-xs text-theme-muted', style: { marginTop: 2, overflowWrap: 'anywhere', minWidth: 0 } }, `RobotCode: ${bot.selfId}`),
        ),
        pill(badge.label, badge))
      }),
    ),
    bots.length > 1 && h('p', { className: 'text-theme-muted', style: mutedStyle },
      '当前运行了多个钉钉机器人条目；下方配置对应第一个条目，其余条目请在「插件」页管理。'),
  )
}

function SetupGuide() {
  return h('div', {
    className: 'bg-theme-item rounded-xl',
    style: { padding: '12px 14px', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 6, minWidth: 0 },
  },
  h('span', { className: 'text-xs font-semibold text-theme' }, '钉钉开放平台配置要点'),
  h('ol', {
    className: 'text-theme-secondary',
    style: { ...mutedStyle, paddingLeft: 18, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4 },
  },
  h('li', null, '在钉钉开发者后台创建「企业内部应用」，添加「机器人」能力并发布上线；'),
  h('li', null, '在机器人配置的「消息接收模式」中选择 Stream 模式（无需公网 IP 或域名）；'),
  h('li', null, '在「凭证与基础信息」复制 Client ID 与 Client Secret 填入下方，点击「测试连接」验证后保存；'),
  h('li', null, '群聊注意：钉钉群聊中机器人仅能收到 @ 它的消息（单聊可直接发送）；主动推送和撤回需在权限管理中开启企业内机器人发送消息权限。')))
}

function useConnectionTest(value) {
  const ctx = usePluginContext()
  const plugin = usePluginStatus()
  const available = !!plugin && !plugin.disabled && plugin.state === 'active'
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState(null)

  const clientId = value?.clientId ?? ''
  const clientSecret = value?.clientSecret ?? ''
  const robotCode = value?.robotCode ?? ''
  const useCardCallback = value?.useCardCallback ?? true
  const apiBase = value?.apiBase ?? ''

  useEffect(() => {
    setResult(null)
  }, [clientId, clientSecret, robotCode, useCardCallback, apiBase])

  const testConnection = async () => {
    if (!value || testing || !available) return
    setTesting(true)
    setResult(null)
    try {
      const data = await ctx.api('/api/dingtalk/test', { method: 'POST', body: { config: value } })
      setResult({ ok: true, data })
      ctx.toast(`钉钉连接成功：${data.robotCode || data.clientId}`)
    } catch (e) {
      const message = e instanceof Error ? e.message : '连接测试失败'
      setResult({ ok: false, message })
      ctx.toast(message, 'error')
    } finally {
      setTesting(false)
    }
  }

  return { available, testing, result, testConnection }
}

function TestResultNotice({ result }) {
  if (!result) return null
  if (!result.ok) return h('p', { role: 'alert', style: errorStyle }, result.message)
  return h('div', {
    role: 'status',
    'aria-live': 'polite',
    className: 'bg-theme-item rounded-xl',
    style: { padding: '10px 14px', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4, minWidth: 0 },
  },
  h('p', { style: { ...mutedStyle, color: 'rgb(22 163 74)', fontWeight: 500 } },
    `Stream 握手与凭证校验成功（${formatTestSummary(result.data)}）`))
}

function AdvancedSettings({ formProps, hasAdvancedError }) {
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (hasAdvancedError) setOpen(true)
  }, [hasAdvancedError])

  return h('section', {
    className: 'rounded-xl border border-theme-divider',
    style: { overflow: 'hidden', minWidth: 0 },
  },
  h('button', {
    type: 'button',
    'aria-expanded': open,
    onClick: () => setOpen(prev => !prev),
    className: 'text-theme hover:bg-theme-item',
    style: {
      width: '100%',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      padding: accordionHeaderPadding,
      background: 'transparent',
      border: 0,
      cursor: 'pointer',
      textAlign: 'left',
    },
  },
  h('div', { style: { display: 'flex', alignItems: 'center', gap: '2px 10px', flexWrap: 'wrap', flex: 1, minWidth: 0 } },
    h('span', { className: 'text-sm font-semibold text-theme' }, '高级设置'),
    h('span', { className: 'text-theme-muted', style: mutedStyle }, 'API 端点地址与媒体缓存策略'),
  ),
  h('span', { className: 'text-theme-muted', style: { display: 'inline-flex', alignItems: 'center', flexShrink: 0 } },
    h(Chevron, { open }))),
  open && h('div', {
    className: 'border-t border-theme-divider',
    style: { padding: accordionBodyPadding, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 18, minWidth: 0 },
  },
  h('div', { style: sectionStack },
    h('h5', { className: 'text-xs font-semibold text-theme-secondary', style: { margin: 0 } }, '接口端点'),
    h(SchemaForm, formProps(['apiBase', 'oapiBase'])),
  ),
  h('div', {
    className: 'border-t border-theme-divider',
    style: { paddingTop: 18, ...sectionStack },
  },
  h('h5', { className: 'text-xs font-semibold text-theme-secondary', style: { margin: 0 } }, '媒体缓存'),
  h(SchemaForm, formProps(['mediaMaxSize', 'mediaCacheDays'])))))
}

function DingTalkFormBody({ schema, value, onChange, errors, onClearSecret }) {
  const hasAdvancedError = Boolean(errors && ADVANCED_FIELDS.some(field => errors[field]))

  const formProps = fields => ({
    schema,
    value,
    onChange,
    errors,
    fields,
    ...(onClearSecret ? { onClearSecret } : {}),
  })

  return h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 18, minWidth: 0 } },
    h(SetupGuide, null),
    h('div', { style: sectionStack },
      h(SchemaForm, formProps(PRIMARY_FIELDS)),
    ),
    h(AdvancedSettings, { formProps, hasAdvancedError }),
  )
}

function DingTalkConfigEditor({ value, onChange, schema, errors }) {
  return h(DingTalkFormBody, { schema, value, onChange, errors })
}

function DingTalkSettings() {
  const config = usePluginConfig()
  const bots = useBots()
  const dingtalkBots = (bots ?? []).filter(bot => bot.platform === 'dingtalk')
  const test = useConnectionTest(config.value)

  const onSubmit = (event) => {
    event.preventDefault()
    if (!config.value || config.saving) return
    void config.save()
  }

  return h('div', { style: stack },
    h(BotStatusCard, { bots: dingtalkBots }),
    h('form', { className: 'card', style: { padding: cardPadding, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 20, minWidth: 0 }, onSubmit },
      h('div', {
        style: {
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: '10px 16px',
          flexWrap: 'wrap',
          minWidth: 0,
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 12, flex: '1 1 280px', minWidth: 0 } },
        h(DingTalkLogo, { size: 44 }),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('h3', { className: 'text-lg font-semibold text-theme', style: { margin: 0, overflowWrap: 'anywhere' } }, '钉钉'),
          h('p', { className: 'text-sm text-theme-secondary', style: { margin: '4px 0 0', overflowWrap: 'anywhere' } },
            '通过钉钉官方 Stream 长连接接入企业内部机器人，无需公网 IP，支持单聊、群聊 @ 机器人、媒体文件与互动卡片'),
        ),
      ),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px 14px', flexWrap: 'wrap', maxWidth: '100%', paddingTop: 2 } },
        LINKS.map(link => h('a', {
          key: link.href,
          href: link.href,
          target: '_blank',
          rel: 'noopener noreferrer',
          className: 'text-sm text-pink-500 hover:underline',
          style: { display: 'inline-flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' },
        }, link.label)),
      )),
      config.error
        ? h('p', { role: 'alert', style: errorStyle }, `加载配置失败：${config.error}`)
        : !config.value
          ? h('p', { className: 'text-sm text-theme-muted', style: { margin: '12px 0' } }, '正在加载配置…')
          : h(DingTalkFormBody, {
            schema: config.schema,
            value: config.value,
            onChange: config.setValue,
            errors: config.errors,
            onClearSecret: config.clearSecret,
          }),
      h(TestResultNotice, { result: test.result }),
      config.errors?.[''] && h('p', { role: 'alert', style: errorStyle }, config.errors['']),
      config.value && !config.error && h('div', {
        style: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 10, flexWrap: 'wrap' },
      },
      h('button', {
        type: 'button',
        onClick: test.testConnection,
        disabled: test.testing || config.saving || !test.available,
        title: test.available
          ? '用当前表单配置校验 OAuth 凭证与 Stream 网关握手，无需先保存'
          : '启用并加载本插件后可测试连接',
        className: 'btn-glass',
        style: iconBtnStyle,
      },
      h(Icon, { name: 'zap', size: 16 }),
      test.testing ? '正在测试连接…' : '测试连接'),
      h('button', {
        type: 'submit',
        disabled: config.saving,
        className: 'btn-primary',
        style: actionBtnStyle,
      }, config.saving ? '保存中…' : '保存设置')),
    ),
  )
}

/** @type {import('@luckylillia-dev/plugin-sdk/webui').WebUIPlugin} */
export default function apply(ctx) {
  ctx.config(DingTalkConfigEditor)
  ctx.page({
    id: 'dingtalk',
    title: '钉钉',
    icon: 'zap',
    component: DingTalkSettings,
    order: 11,
    settings: true,
  })
}
