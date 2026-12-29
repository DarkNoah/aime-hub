# 应用 API 的发现与调用

通过 `exec_command` 执行 `node "$APP_API_SCRIPT"`。脚本从运行中的后端读取 `/api/local-api/openapi.json`，自动发现已开放接口、HTTP 路径、参数、必填项和默认值。不要从记忆猜测参数，先查看最新定义。

## 通用用法

`APP_API_SCRIPT` 由服务端自动注入，指向内置 `app-api.mjs` 的完整绝对路径（`$BUILTIN_SKILLS_ROOT/docs/scripts/app-api.mjs`）；直接引用它，不拼接目录或硬编码机器路径。`BUILTIN_SKILLS_ROOT` 指向 `<WORKSPACE_ROOT>/.agents/skills/builtin`；`SKILLS_ROOT` 仍指向全局技能目录 `<WORKSPACE_ROOT>/.agents/skills`，`SKILL_HOME` 表示当前用户或项目的技能安装目录。通过 `write_stdin` 续接的 shell 会话保留 `exec_command` 启动时注入的这些变量，可以使用同样的命令。

```sh
node "$APP_API_SCRIPT" list
node "$APP_API_SCRIPT" list 项目
node "$APP_API_SCRIPT" describe projects.create
node "$APP_API_SCRIPT" call projects.create '{"body":{"name":"产品调研"}}'
node "$APP_API_SCRIPT" call threads.list '{"query":{"page":0}}'
```

- `list [关键词]`：列出接口 ID 和用途，可按名称或描述筛选。
- `describe <operationId>`：读取当前接口参数、请求体、默认值与响应定义。`parameters` 中的 `in:path` 对应 `params`，`in:query` 对应 `query`，`requestBody` 对应 `body`。有引用时随响应提供 `components`。
- `call <operationId> [JSON]`：根据实时定义调用现有接口；JSON 统一使用 `{"params":{},"query":{},"body":{}}`，不用的部分省略。
- 长文本使用 `call <operationId> --file request.json`，或 `--file -` 从 stdin 读取。文件只保存业务参数。成功返回原始 API JSON；204 返回 `null`；失败为非零退出码。

脚本处理 JSON API，不处理文件上传、二进制下载或 SSE。参数和业务规则最终由后端校验。部分接口响应仅定义了 TypeScript 类型，OpenAPI 不包含完整响应字段；不要把空 schema 当作空响应。

## 可用 Agent

查询当前可选的 Agent 配置使用 `agents.available`。先发现并查看接口，再按当前会话范围调用：

```sh
node "$APP_API_SCRIPT" list Agent
node "$APP_API_SCRIPT" describe agents.available
# 当前会话：有 APP_PROJECT_ID 时查询该项目，否则查询个人范围
node "$APP_API_SCRIPT" call agents.available "$(node -e 'console.log(JSON.stringify({query: process.env.APP_PROJECT_ID ? {projectId: process.env.APP_PROJECT_ID} : {}}))')"
```

- 用户明确查询个人范围时，使用 `node "$APP_API_SCRIPT" call agents.available`；查询其他项目时，先用 `projects.list` 确认真实项目 ID，再传 `query.projectId`。脚本不会自动把 `APP_PROJECT_ID` 加到请求里，项目范围需显式传入。
- 默认包含可见的代码／插件 Agent、已发布的数据库 Agent，以及全局与当前个人或项目范围内启用的本地 Agent。项目查询会校验当前用户的成员权限，不混入个人 Agent；草稿、归档、隐藏或停用的配置不作为可用项返回。只需非本地配置时传 `query.includeLocal: false`。
- 响应中的 `agents` 是配置列表，包含 `id`、`name`、`description`、`model`、`source`；`defaultAgentId` 是系统默认配置 ID，不代表当前线程选中的 Agent。按需展示名称、用途、ID 并标记默认项，选择时保留完整 `id`，不要把名称或本地文件名当作配置 ID。
- 该列表不是正在运行的 Agent 实例或群聊成员列表；群聊成员的 `memberId` 与 Agent 配置 `id` 不同。接口仅查询配置，不会启动 Agent 或修改当前线程。

## 线程、消息与项目的业务约定

- 查找已有线程，使用 `threads.list`；默认是当前用户个人线程。查询项目线程时指定项目，插件专属线程按插件筛选。先查真实 ID，再操作；分页从 0 开始，按 `hasMore` 翻页。
- 创建新会话用 `threads.create`；它只创建线程，不自动发送消息。用户明确要求发送内容或执行任务后，才调用 `threads.run`。
- 一次性任务可在 `threads.create` 的 `body` 传 `"cleanupAfterResult": true`，省略或传 `false` 会保留线程。由创建它的聊天以同一用户身份调用 `threads.get`。本机 API 脚本收到成功轮次的非空助手文本后会自动确认领取。个人线程进入归档，可恢复。项目线程删除，保留共享工作区。若需保留工具详情或附件，先通过 `threads.turn` 等接口保存内容，再领取最终结果。轮询进度使用 `threads.summary`。
- 领取成功时脚本返回原结果和 `resultCleanup`（`archived` 或 `deleted`）。`unconfirmed` 表示结果已读到、清理未获确认，可检查线程状态。直接使用 HTTP 的调用方应先保存结果，再把响应中的 `resultReceipt` 原样提交给 `threads.acknowledgeResult`；该回执只对同一线程的同一版结果有效。
- 发送前用 `threads.summary` 读取目标线程的状态和设置，沿用其中的模型、Agent 和推理设置，除非用户要求修改。该接口不加载消息历史。按 `describe threads.run` 构造请求体，每条新消息提供唯一消息 ID（例如 UUID）与消息内容。通用调用器不生成业务字段，也不补写模型设置。
- 发送返回 202 表示已接收，不表示回复完成。线程运行中，新消息默认在当前轮的下一步插入。需要等当前轮结束时，发送普通消息可传 `isImmediate: false`。消息被消费后会从队列移除，聊天记录保留。用 `threads.summary` 仅读取状态，或 `threads.get` 读取状态和最近 20 轮展示消息（`turns`）：保留用户消息、全部助手文本及需要直接展示的工具卡，普通工具显示为 `data-tool-summary`，包含名称、简述、分类、状态及调用标识，不包含输入输出。需要单次调用详情时使用 `threads.toolDetail`，传入 `threadId`、`turnId`、摘要中的 `toolCallId` 及轮次 `cursor`。较早轮次使用 `threads.history` 的 `view: "summary"` 和 `cursor`。遇到暂停、等待用户或失败时报告，不无限轮询。不要向当前线程重复发送正在执行的任务。
- 查历史消息使用 `threads.history`，不是 SSE 消息接口。读取更早的完整消息页时沿用首个响应的 `anchor`；摘要视图按 `cursor` 翻页，详情使用 `threads.turn`。
- `projects.list` 列出当前用户有权访问的项目；`projects.get` 读取详情；`projects.create` 创建项目并将当前用户设为所有者。自定义工作区或 GitHub 来源的字段以 `describe` 为准，克隆超时后先检查是否已创建。

这些描述负责解释用途和流程，接口字段不在此重复维护。需要其他能力时先 `list` 查找，不要求手改脚本增加命令。

## Webhook 消息渠道

通过 `node "$APP_API_SCRIPT" list Webhook` 发现连接管理、线程选择和事件投递接口。连接范围、创建示例、幂等重试和外部发送方认证见 [Webhook 消息渠道](webhooks.md)。

## MCP 管理入口

创建、修改、删除 MCP 服务见 [MCP 管理](mcp.md)。`mcp.*` 是管理员接口，当前未开放给本机 API 脚本；`list mcp` 不会列出这些管理操作，管理员聊天中的短期令牌也不能调用。使用“后台管理 → MCP”页面；不要把普通管理 API 的存在当成脚本已获授权。

## 自动认证

每次聊天运行时启动 `exec_command` 时，自动注入 `APP_API_URL`（`http://127.0.0.1:<实际端口>/api`）、当前消息发送者的 `APP_API_TOKEN`、`APP_THREAD_ID` 和 `APP_PROJECT_ID`（个人会话为空）。共享项目随消息发送者切换身份。

令牌有效期 15 分钟，仅能调用后端明确开放的接口，仍遵循线程所有权、项目成员权限和账号状态。它不写入数据库、提示词或文件，服务重启后失效。不要输出 token、打印全部环境变量、复制 Cookie 或把认证放到业务参数中。脚本仅访问本机地址，禁止跟随重定向。

401 时用新的 `exec_command` 获取新令牌，旧终端环境不会自动刷新；403/404 时检查权限和目标，不换用其他用户身份。没有当前用户的任务不会获得用户令牌。超时或连接中断后，写入结果可能未知，先查询再决定是否重试；脚本不会自动重试写操作。

## 开发维护约定

接口的唯一来源是 `packages/shared/src/rpc/` 的 oRPC 契约。后端开放某个接口时，在该 procedure 上添加 `.meta({ localApi: true })`，用途写入已有 `.route({ summary, description, ... })`，参数继续使用原有 `.input(...)` schema。发现目录和认证检查读取同一个标记，不再维护另一份接口白名单或脚本路由表。

后端加载新契约后，新接口及字段变化会自动出现在 `list` / `describe` 中，通用 `call` 即可使用。这里只需补充业务用途、选择规则或流程。该认证目录在生产环境也可用；公开的开发文档入口仍由原来的环境开关控制。
