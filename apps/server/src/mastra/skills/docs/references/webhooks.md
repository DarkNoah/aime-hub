# Webhook 消息渠道

Webhook 把 JSON 事件送到连接绑定的聊天线程，或默认聊天室 Bot 的专属线程。用户可以在聊天右侧栏的「消息渠道」管理连接。Agent 可以在当前会话的 `exec_command` 中运行内置脚本，使用消息发送者的短期认证。

## 查找连接和投递目标

```sh
node "$APP_API_SCRIPT" list Webhook
node "$APP_API_SCRIPT" describe channels.createWebhook
node "$APP_API_SCRIPT" describe channels.triggerWebhook
node -e 'console.log(JSON.stringify({body:{scope:process.env.APP_PROJECT_ID ? {projectId:process.env.APP_PROJECT_ID} : {}}}))' \
  | node "$APP_API_SCRIPT" call channels.listWebhooks --file -
```

以上示例适用于个人或项目会话。个人范围传 `scope: {}`，项目传 `scope: {"projectId":"…"}`，插件传 `scope: {"pluginId":"…"}`。插件 ID 需显式指定。项目需要所有者或项目管理员权限，插件需要有插件访问权限的管理员。列表返回连接 ID、名称、状态、目标、附加提示词及接收路径。按 ID 区分同名连接。

`channels.threads` 使用相同的 `body.scope` 列出可绑定的线程。选择固定线程时传 `{"type":"thread","threadId":"实际线程ID"}`。省略 `threadId` 会沿用已绑定的线程，需要时创建线程。选择默认聊天室 Bot 时传 `{"type":"room"}`。

## 创建、修改和删除

以下示例创建个人范围的连接。首次运行可用 `node -p 'crypto.randomUUID()'` 生成 UUID，将它作为这次创建的 `WEBHOOK_REQUEST_ID`，在结果不明时复用它。示例从已配置的环境变量 `WEBHOOK_SECRET` 读取发送方共享密钥，通过标准输入提交。密钥为 16–256 个无空格的可打印 ASCII 字符。API 响应仅包含连接配置和接收路径。

```sh
node -e '
  const { WEBHOOK_REQUEST_ID: requestId, WEBHOOK_SECRET: secret } = process.env;
  if (!requestId || !secret) throw new Error("缺少创建请求 ID 或 Webhook 密钥");
  console.log(JSON.stringify({body: {scope: {}, requestId, data: {
    name: "构建通知", enabled: true, target: {type: "room"}, secret
  }}}));
' | node "$APP_API_SCRIPT" call channels.createWebhook --file -
```

- **修改或停用**。先从 `channels.listWebhooks` 取当前值，再调用 `channels.saveWebhook`，提交 `body.scope`、`body.connectionId` 和 `body.data`。每次传入期望的 `enabled` 和 `target`。停用时设 `enabled: false` 并沿用原目标。省略 `secret` 保留现有密钥，传新值会立即轮换。连接的执行身份随保存者更新。
- 在 `data.additionalPrompt` 中设置附加提示词，传空字符串可清除。每次投递时，指定聊天或默认聊天室 Bot 的专属线程都会先收到提示词原文，再收到事件正文。
- **删除**。调用 `channels.removeWebhook` 并提交 `body.scope` 和 `body.connectionId`。脚本成功返回 `null`。更新和删除时都应使用列表中的实际 ID，省略 ID 是旧版默认连接的兼容用法。

## 从 AI 会话直接投递

下例向个人范围内已启用的连接投递一个构建结果。将 `connectionId` 换成列表返回的真实 ID。投递沿用连接绑定的执行身份，当前用户须为最近保存该连接的用户。此调用使用会话短期令牌，无需读取渠道密钥。

```sh
node "$APP_API_SCRIPT" call channels.triggerWebhook \
  '{"body":{"scope":{},"connectionId":"<连接ID>","deliveryId":"build-172-finished","kind":"build.finished","payload":{"build":172,"status":"success"}}}'
```

每个新事件使用独立的 `deliveryId`，同一事件重试使用原 ID。`accepted: true` 表示事件已接收，Bot 后续处理可能仍在进行。同一连接再次收到相同 ID 时返回 `duplicate: true`。仅在用户要求发送或测试事件时执行投递。

## 接入外部发送方

将应用对发送方可访问的 HTTPS 域名与返回的 `webhookPath` 拼成回调地址。宿主机的 `APP_API_URL` 是本机管理地址。发送方对回调地址发起 POST，正文使用 JSON，最大 128 KiB。

- 普通发送方使用 `Content-Type: application/json`、`Authorization: Bearer <渠道密钥>`，并用 `Idempotency-Key` 标识同一事件。会话的 `APP_API_TOKEN` 仅用于本机管理脚本。
- GitHub 的 Webhook 配置选择 `application/json` 并填入相同密钥。服务用原始请求体验证 `X-Hub-Signature-256` 签名，从 `X-GitHub-Event` 读取事件类型。缺少 `Idempotency-Key` 时使用 `X-GitHub-Delivery` 去重。
- 外部回调成功返回 HTTP 200 和相同格式的接收回执。401 时核对渠道密钥或签名，404 时核对连接及其启用状态。503 或超时后如需重试，沿用原事件 ID。省略两个去重请求头时，每次接收都会分配新 ID。
