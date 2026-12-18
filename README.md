# 钉钉协议

通过钉钉官方 **Stream 长连接模式** 将企业内部机器人接入 LuckyLillia，零运行时依赖、无需公网 IP 或回调域名。注册为中立层 Bot（平台 `dingtalk`），插件指令、`bot/message` 中间件和 Satori 客户端可直接在钉钉单聊与群聊中使用。

## 开始使用

1. 前往 [钉钉开发者后台](https://open-dev.dingtalk.com/) 创建 **企业内部应用**（个人可免费创建组织），添加 **机器人** 能力并发布版本。
2. 在机器人配置的 **消息接收模式** 中选择 **Stream 模式**。
3. 在应用 **权限管理** 中按需开通企业内机器人发送消息权限（用于主动推送、媒体发送与撤回）。
4. 复制 **凭证与基础信息** 中的 `Client ID`（原 `AppKey`）与 `Client Secret`（原 `AppSecret`），在 LuckyLillia WebUI 左侧「钉钉」页面填入，点击「测试连接」确认无误后保存。

一个插件条目对应一个机器人；需要接入多个机器人时，在「插件」页再添加一个条目即可。

### 群聊收不到消息？

钉钉开放平台限制企业机器人在群聊中 **只能收到 `@机器人` 的消息**（普通非 `@` 群消息不会推送给机器人）；单聊中可直接发送消息无需 `@`。收到群内 `@机器人` 消息时，本插件会自动转换为前导 `<at id="<selfId>"/>`，使 LuckyLillia 的 `Session.stripped` 与插件指令开箱即用。

## 特性与连接机制

- **零运行时依赖**：完全基于 Node `>=22.15` 内置 `fetch`、`WebSocket`、`FormData`、`Blob`。
- **Stream 长连接**：通过 `POST /v1.0/gateway/connections/open` 握手获取 WebSocket 地址与票据，自动响应 `SYSTEM` `ping` 心跳与 `disconnect` 优雅重连，立即 ACK `CALLBACK` / `EVENT` 帧，指数退避自动重连。
- **离线防重放**：通过顺序队列 `UpdateQueue` 保证消息有序，自动跳过启动前超过 5 分钟的离线积压消息，同时保留互动卡片点击回调。
- **回复通道与主动降级**：
  - 优先使用本次事件 `referrer` 或内存有效期缓存中的 `sessionWebhook` 回复（原生支持群内 `@` 提醒）；
  - 当 `sessionWebhook` 不存在、已过期或失败，或发送媒体消息时，自动降级为企业机器人主动 OpenAPI（单聊 `/v1.0/robot/oToMessages/batchSend`、群聊 `/v1.0/robot/groupMessages/send`）。

## ID 约定

| 对象 | ID |
|---|---|
| 私聊会话（单聊） | `private:<senderStaffId 或 senderId>`（`channel.type = 1`） |
| 群聊会话 | `<openConversationId>`（同时作为 `guild.id`，`channel.type = 0`） |
| 主动发送消息 | 钉钉返回的 `processQueryKey`（可用于 `deleteMessage` 撤回） |
| 互动卡片实例 | `outTrackId` |

## 消息与事件

- **接收**：支持 `text`、`picture`、`richText`、`audio`（含语音识别文本）、`video`、`file`。收到的媒体通过 `/v1.0/robot/messageFiles/download` 下载到插件本地数据目录，以 `file://` URL 提供给插件，不暴露访问凭证。
- **发送**：支持纯文本（`text`/`sampleText`）、Markdown（`markdown`/`sampleMarkdown`）、卡片与按钮（`actionCard`/`sampleActionCard*`，指令按钮通过 `dtmd://` 发送消息）、图片（`sampleImageMsg`）、语音（`sampleAudio`）、视频（`sampleVideo`）、文件（`sampleFile`，本地或内网资源自动经 `/media/upload` 上传）。
- **事件**：`message-created`、`interaction/button`（订阅 `/v1.0/card/instances/callback` 时），以及原始 `internal`（`_type` 为 `dingtalk/<topic>`）。
- **Bot 方法**：`sendMessage`、`sendPrivateMessage`、`createDirectChannel`、`deleteMessage`（基于 `processQueryKey` 调用群聊/单聊撤回接口），以及 `bot.internal`。

### `bot.internal`

```ts
import { internalOf } from '@luckylillia-dev/plugin-sdk'
import type {} from '@luckylillia-dev/plugin-dingtalk-protocol'

const dt = internalOf(session.bot, 'dingtalk')
await dt?.sendGroupMessage(session.guildId!, 'sampleText', { content: 'Hello from internal API' })
```

## 开发与测试

```sh
npm install
npm run check
npm test
npm run build
```

## 许可

GPL-2.0
