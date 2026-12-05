# Vibe Quant

行情入口为 `/vibe-quant`，原入口 `/p/vibe-quant` 仍可使用。在 **后台 → 插件管理 → Vibe Quant → 参数配置** 选择股票与指数行情源，填写连接参数后启用。期货、主连和期权使用 TqSdk；股票可选 TqSdk、Tushare 或通达信。配置天勤账号后，期货可与其他股票行情源并行。

“启用 Binance 现货与永续行情”默认开启。搜索 BTC、ETH、BTC/USDT 或完整代码 `BINANCE.BTCUSDT`，即可和国内合约一起查看或加入自选。Binance 使用无需密钥的公开接口，覆盖在市 USDT 现货和 USDT 本位永续（如 `BINANCE.BTCUSDT-PERP`），报价统计为滚动 24 小时，盘口为买卖一档，成交量按基础币、成交额按 USDT。现货日线按北京时间零点切分，永续日线沿用 Binance 合约的 UTC 零点。

需要代理时，在参数配置的「数据引擎」中填写「Binance 行情代理地址」，例如 `http://proxy.example:7890` 或 `socks5h://proxy.example:1080`。交易对目录、报价和 K 线共用此地址。支持 HTTP、HTTPS、SOCKS5 和 SOCKS5H，其中 SOCKS5H 由代理解析 Binance 域名。需要认证时可填写 `http://用户名:密码@主机:端口`，凭据中的特殊字符应按 URL 百分号编码。留空使用采集进程原有的网络设置。代理地址须能从采集器访问，容器内的 `127.0.0.1` 指向容器自身。显式代理使用 curl 7.84 或更高版本，服务镜像已包含 curl。

BTCUSDT 和 ETHUSDT 支持两项主图指标。在「主图指标」中启用「Footprint 成交气泡」可按价位查看主动买卖量（BTC 或 ETH）。「GEX · 期权 Gamma 敞口」显示 Binance 看涨、看跌期权在标的指数变动 1% 时的估算敞口（USDT），可选最近到期、第二个到期日或两者合计。

只要 BTC 或 ETH 有行情订阅，持有 Binance 采集租约的实例就会通过已有代理统一读取现货聚合成交和期权行情。足迹优先处理最近五分钟，再在 `historyBars` 分钟窗口内回补缺口，按成交 ID 续取。行情库按分钟保存各价位的基础币数量和游标，关闭的 K 线仅展示覆盖完整的成交。期权目录和全市场标记行情由两个标的共享，每个标的约每分钟保存一次指数、最近两个到期日的合约与持仓快照。历史 GEX 使用所选时点之前三分钟内的最近快照，更早的行情需已有采集记录。独立只读实例的内存窗口为每个标的最多 180 个成交分钟和 60 份期权快照。

自选、图表和 SDK 订阅在每个引擎内按标的合并，写入实例共享 ClickHouse 采集租约。Binance 全天增量采集分钟、小时和日线，首次按 `historyBars` 回补，重新订阅从已保存的最后一根续取（最多回补配置的窗口），其余图表周期在本地聚合。页面、SDK 与 AI 行情工具使用同一 MarketStore，合并相同的并发查询并短时复用结果。

## 已实现

- 用户隔离的自选列表；添加即订阅，Switch 暂停/恢复，删除释放当前用户的订阅。同一标的跨用户合并，单个用户暂停不影响其他用户。
- 搜索代码、名称与分类。`000852` 展示带交易所的结果；`IM2610` 对应 `CFFEX.IM2610`；`MOxxx` 按 `MO` 前缀搜索；`IM主连` 对应连续合约 `KQ.m@CFFEX.IM`，保留动态标的字段。
- TradingView Lightweight Charts 5：下拉切换 1/3/5/15/30/60 分钟、2/3/4 小时、日线和月线，周期与指标同栏；今开、最高、最低、昨收、成交量和持仓量位于右侧盘口上方。支持历史分页、实时增量更新、主题跟随、窄屏布局，历史数据更新保留查看位置。
- 主图 SMC 智能资金参照 stock-rl：BOS/CHoCH、订单块、EQH/EQL、FVG、强弱高低点及溢价折价区；通过主图指标菜单开关及配置，参数本地保存。多周期依赖已加载历史，具体口径与来源见 [指标说明](web/indicators/README.md)。
- 图内信息栏随十字光标显示对应 K 线的日期时间（UTC+8）、开高低收、成交量和成交额；移出图表后显示当前加载区间最新一根，空白区域显示缺失标记。分钟周期的时间轴、十字光标和信息栏统一按 K 线结束时间标注，例如 `[09:30, 09:31)` 显示为 09:31，与 stock-rl 的收盘时间标注约定一致；分时图也使用分钟结束时间，日线/月线保留原有日期/月标签。日期跳转指定时间时按同一显示时间定位，时间留空仍从当天 00:00 定位。存储/API、翻页游标、划线锚点和 Tick 汇总区间继续使用原始起始时间。成交额保留数据源的单根 K 线值，国内品种统一为元，Binance USDT 现货以 USDT 计，Tushare 历史日线的千元单位乘以 1000；TqSdk 缺失值尝试从已保存的同合约 Tick 汇总，覆盖不足时显示“—”，不通过收盘价乘成交量估算。
- 视图周期另含分时图，以最近交易日的 1 分钟收盘价绘制折线，按日线起点保留期货夜盘。选择通过 localStorage 保存，刷新后恢复。名称、当前标的、报价及红涨绿跌的涨跌幅集中展示在左侧自选中，选中项提供同步开关和移除操作。
- 3 分钟线和 2/3/4 小时线从 1 分钟 K 线聚合，按 UTC epoch 起始时间划分固定周期；月线从日线时间按上海时区的自然月聚合（接口周期标识 `2592000`，不代表固定 30 天）。聚合前先合并实时数据，保留 OHLC 和累加成交量；可见历史范围取决于已采集的基础周期数据。小时图表周期也适用于行情查询与回放，策略执行周期仍以策略表单支持范围为准。
- 行情、自选、合约目录、运行状态和采集租约统一存储到 ClickHouse；插件配置（含账号、密码、开关）仍由宿主 PostgreSQL 管理。行情按引擎隔离，失败批次保留在内存并重试。
- 共享 ClickHouse 通过租约选择每个引擎的入库实例，失去租约后拒绝行情写入。引擎配置变化自动重启，停用回收 Python 子进程，异常退避重连。每天按上海日期刷新目录，过期/移除的合约不再开放新订阅。
- 可开启“不写入行情数据”：查询 ClickHouse 历史，实时行情、盘口和 K 线仅在当前服务内存中合并展示；自选、目录和状态仍正常保存。
- TqSdk 最近 Tick 窗口回补与持续采集，保存原始累计成交量、累计成交额和精确时间；自动检查序号缺口、累计量回退，并与已覆盖分钟 K 线对账。本版不实现 Volume Profile 指标。
- 资讯聚合页 `/p/vibe-quant/news` 收录 12 个行业的 106 个 RSS/Atom 源和东方财富期货资讯网页，支持来源筛选、标题与摘要搜索、翻页及正文阅读。

## 搜索与查看行情

在行情页搜索代码或名称，点击结果中的标的即可打开走势图和盘口，右侧“加入自选”单独保存个人关注。地址栏保留交易所和合约代码，例如 `/vibe-quant?symbol=CFFEX.IM2612`。可复制链接、直接打开或在浏览器前进和后退。

查看挂牌标的会临时申请实时订阅，与自选、策略共享同一标的的采集。离开后释放临时订阅，连接意外中断时订阅会在两分钟后过期。查看已退出行情目录的标的或实时名额已满时，可以直接读当前引擎存入 ClickHouse 的 K 线。曾经移除自选的合约，例如 `CFFEX.IM2610`，也能通过搜索或链接打开已存历史；本地没有的数据不会补造。

## 期货与期权自动同步

使用 TqSdk 时，在行情页打开 **自动同步品种**，可以搜索当前合约目录中的品种。勾选 `CFFEX.MO` 会采集所有挂牌月份、行权价与看涨／看跌合约，勾选 `CFFEX.IM` 会采集所有挂牌月份的 IM 期货。点品种右侧的箭头可以查找、分页浏览并单独勾选合约。整品种选择随目录更新自动纳入新挂牌合约。取消整品种后，单独勾选的合约继续同步。

选择按用户保存。共享数据库的服务合并所有选择，由当前写入实例统一订阅实时报价和分钟线，并归档已收盘的 1 分钟 K 线。首次按“首次订阅回补 K 线数量”读取近期分钟线，之后从上次保存的分钟线续采。实际可用范围取决于数据源窗口和账号权限。升级前勾选的品种与合约会自动沿用这一规则，原有各周期历史仍可查看。取消勾选或合约到期后，已归档的数据也会保留。行情页、模拟交易面板和智能选约共用本地行情。自选与普通策略需要更多周期或 Tick 时，采集器只新增缺少的订阅。智能选约规则按账号和图表标的保存，主连换月后沿用同一设置。

行情页的「三分之一时间价值」从已同步、仍有效的期权中，看涨和看跌各选一份。优先按最新已收盘分钟的规则选约，过滤零成交分钟。若有成交但按参与率折算不足一手，仍按时间价值占比排序。缺少当分钟价格时，回看最近 5 分钟内标的与期权同一分钟的价格，并显示实际使用的时间。权利金低于内在价值的报价仅在缺少有效配对报价时作为备选。如果没有可配对的报价，就从本交易日已有成交记录的合约中选行权价最接近标的价格的一份。股指现货缺价时使用对应期货价。界面标明备选依据，单侧全日尚无成交记录时显示等待成交。

“已就绪 / 匹配合约”统计当前用户所选的有效合约，整品种和单张合约重叠只计一次。在行情搜索中，点击带有“本地 K 线可用”的合约即可查看历史，也可以单独加入个人自选。

TqSdk 服务需要读取两张状态表。保存选择需能写入 `quant_product_sync_selections`，入库服务另需写入 `quant_product_sync_progress` 来记录各合约的分钟线进度。

## 资讯聚合

**东方财富期货资讯** 位于「财经/宏观」分类，默认启用，可在资讯源管理中单独关闭。采集器首次读取首页最近 50 篇，后续按页面提供的时间戳翻页，遇到已归档的页尾即停止，每轮最多发现 200 篇。从详情页提取正文和北京时间，保存后进入已启用的正文影响筛选流程。[东方财富期货资讯](https://qhweb.eastmoney.com/news)

资讯源清单移植自 [Vibe-Research 的 rss_sources.json](https://github.com/simonlin1212/Vibe-Research/blob/main/datasources/rss_sources.json)，上游为 [investment-news](https://github.com/simonlin1212/investment-news)。本次锁定源清单 blob `fd04152cb0c076dbdcc0e1df093cd63ffda98073`，实际 106 个源、12 个行业；来源和 MIT 许可保留在 `server/news/sources.json` 与 `server/news/LICENSE.investment-news`。只复用源清单，不导入上游的内容屏蔽词表；完整性和站点可用性以实际抓取结果为准。

在 **后台 → 插件管理 → Vibe Quant → 参数配置 → 资讯聚合** 中使用 **资讯同步** 开关（`newsEnabled`，默认开启），点击保存后生效。关闭会中止当前 RSS/正文抓取、停止后续同步并释放采集租约，已有资讯仍可阅读，来源配置保留；重新开启后继续轮询和处理待抓取正文。此开关独立于行情同步；保存参数沿用宿主的插件重载流程。多实例分别管理配置时，每个实例都需关闭，才能停止共享资讯库的全部采集。

同组还可设置目标轮询间隔（默认 120 秒）、正文并发（默认 3）、连续失败停用阈值（默认 3）及资讯数据库（默认 `vibe_quant_news`）。沿用插件 ClickHouse HTTP 地址和凭据，启用时执行幂等建库建表；账号需具有目标库的 CREATE DATABASE / CREATE TABLE / ALTER / SELECT / INSERT 权限。新闻存储与“不写入行情数据”开关独立。源新增、编辑、删除和启停是管理员操作，对同库的所有用户生效。删除使用持久化标记，保留历史新闻，服务重启不会重新导入已删除的内置源；再次添加同一地址可恢复来源。

| 表                  | 内容                                                                                                     |
| ------------------- | -------------------------------------------------------------------------------------------------------- |
| `news_sources`      | 来源 ID、名称、行业、RSS 地址、启停/删除状态、正文连续失败次数、停用原因和自动停用标记                   |
| `news_source_state` | 最近尝试/成功、ETag、Last-Modified、下次轮询、错误及连续失败次数                                         |
| `news_articles`     | 标题、URL、摘要、来源、原始发布时间、UTC epoch 发布时间、首次发现时间、正文状态/提供方/截断标记/重试信息 |
| `news_contents`     | 完整 Markdown 正文，独立存储以避免列表读取正文                                                           |
| `news_lease`        | 共享采集租约与心跳，失去租约后拒绝写入                                                                   |

没有发布时间时保持 `publishedAt=null`，页面标注发现时间，所有展示时间为北京时间。同一来源的规范化 URL 去重，仅剥离明确的跟踪参数；保留 `?p=` / `?id=` 等文章标识，同一文章的不同来源记录分别保留。重复轮询不会覆盖已保存正文。正文失败保留摘要、错误及退避重试时间，不将摘要标为完整正文；不按字符数截断正文，不将部分正文标为成功；响应超过 5 MB 的安全读取上限会失败重试。旧截断记录应重新入队，阅读器不再展示它们为完整正文。

RSS 使用宿主的安全 HTTP 传输（逐跳地址校验、响应体大小限制、条件请求），正文直接按 URL 调用宿主文章读取器，优先 Playwright 渲染（35 秒总时限），失败后尝试 HTTP 读取（20 秒）。它不调用 Agent 的 `web_fetch` 工具，也不受该工具启用状态、供应商或 `maxChars` 限制。两者仅共享底层安全传输和正文解析代码。微信文章等待 `#js_content`，解析懒加载图片、代码段和部分 `JsDecode` 内嵌正文；验证页、失效文章或空壳会记录具体错误，不保存为成功。Playwright 不保证解决验证码，遇到验证不会绕过。资讯源与正文队列独立运行，不需要打开页面，非交易时段也采集；正文批次一半优先最新资讯，另一半处理积压和到期重试。单篇正文失败按 30 秒起指数退避，RSS 失败按轮询间隔起退避，上限均一小时。同一源正文连续失败达到阈值或 RSS 连续失败达到阈值时自动停用，持久保存错误码（例如 `WECHAT_VERIFICATION_REQUIRED`）并在源管理中解释原因；RSS 成功不会清除正文失败计数。停用后不再派发新请求，已在途请求会结束；管理员重新启用时清除计数和停用原因，恢复轮询及到期正文重试。停用插件会中止请求并释放租约。多实例必须直连同一 ClickHouse 24.8+ 服务，共享新闻库；租约及写入采用同一查询锁，负载均衡到不同服务器不提供此保证。

来源可选择「读取原文网页」（默认）或「仅保存 RSS 自带正文」。后者只读取 RSS `content:encoded` / Atom `content`，转换并完整保存为 Markdown；没有正文字段、仅有 `description` / `summary`、或清理后正文为空的条目不入库，也不进入网页抓取队列。正文标记 `contentProvider=rss`；来源模式保存到 ClickHouse `news_sources.contentMode`，在来源编辑中可查看与更改。AIHOT 的 `https://aihot.news/feed/full.xml` 使用此模式。

页面每 15 秒检查新数据，用「新资讯」按钮插入列表以保持阅读位置。源目标间隔不等于交易所行情推送：源更新频率、网络和队列都会影响延迟。初次采集每个源最多读取 200 条当前条目，不承诺历史全量回补，也不绕过付费墙。数据没有自动 TTL，部署方按自己的保留策略管理。

会话 API：`GET /news`（industry/source/q/cursor/limit）、`GET /news/overview`、`GET /news/:id`；管理员可 `POST /news/sources`、`PATCH /news/sources/:id`（name/industry/url/enabled/contentMode）和 `DELETE /news/sources/:id`。路径前缀均为 `/api/plugins/vibe-quant`。

验证：`node --import tsx --test plugins/vibe-quant/tests/news.test.ts`；微信适配及实际浏览器测试使用 `TEST_WEB_FETCH_BROWSER=1 node --import tsx --test scripts/wechat-fetch.test.ts scripts/web-fetch.test.ts`；真实数据库隔离测试使用 `QUANT_INTEGRATION=1 TEST_WEB_FETCH_BROWSER=1 node --import tsx --test plugins/vibe-quant/tests/news-integration.test.ts`，连接本机 `18124` 测试 ClickHouse，并在唯一临时数据库中创建/清理数据。

## 多服务共享 ClickHouse

在 **后台 → 插件管理 → Vibe Quant → 参数配置 → ClickHouse** 开启 **不写入行情数据**（沿用配置键 `clickhouseReadOnly`，默认关闭）。各服务可以使用相同或不同的 ClickHouse 账号，各自的 PostgreSQL 无需共享。所有服务必须连接 **同一台 ClickHouse 24.8+ 服务器、同一个数据库**；当前并发协调不支持请求分散到多个 ClickHouse 节点的负载均衡地址。

开启后，实时行情、盘口和 K 线与历史合并展示，不创建或写入 `quotes`、`bars`、`order_books`、`ticks`，也不额外订阅 Tick。行情表由入库服务预先创建。行情引擎仍需有效连接；每个标的、周期最多保留最近 1000 根内存 K 线，取消订阅后释放缓存，重启后重新采集。行情页显示“行情不落库”和“最近接收”。

采集订阅来自共享 ClickHouse 中所有用户启用标的的并集，因此其他服务添加自选也会被入库服务采集。多个入库服务按引擎竞争共享租约，只有持有租约的实例可写入行情；TqSdk 不落库实例检测到同库写入租约时读取共享行情，进程状态为 `standby`。使用 SDK 实时事件会话时应连接当前采集实例。独立运行时使用本机采集和内存缓存。Binance 不落库实例也优先复用同库写入实例；Tushare、通达信的不落库实例各自采集。租约、订阅上限检查使用同一服务器全局查询 ID 序列化单条条件插入，市场数据写入再次校验租约。此机制不会清理既有行情，也不承诺阻止绕过插件的外部写入。

策略监听按宿主用户库隔离执行权限。PostgreSQL 的 `plugin_vibe_quant_signal_service` 保存稳定服务标识，重启及共用同一用户库的副本沿用该标识；新监听将其保存到 ClickHouse `quant_signal_monitors.payload.service_id`。执行器只抢占属于本服务的任务，其他服务不会因自己的用户库中缺少加载者或角色不同而覆盖其运行状态。旧监听没有服务标识时，仅找到对应本地用户的服务可以通过版本比较补齐归属，之后不再自动变更。旧数据若在不同用户库中存在相同用户 ID，无法还原原始来源，由首次成功补齐的服务负责；独立部署若复制整个 PostgreSQL，应为副本重新生成服务标识。所有共用 ClickHouse 的服务均需完成数据库迁移并升级重启，旧执行器不会识别新归属字段。

监听暂停时分别显示策略停用、归档、删除、账号删除、账号封禁或管理员权限丢失的具体原因；权限由任务所属服务检查。手动暂停计算也有独立提示，账号和策略恢复可运行后会自动重试。

## 状态存储与旧数据迁移

以下表位于 `clickhouseDatabase` 指定的数据库中，不存储插件配置对象或连接凭据。运行状态保留模式、交易窗口等展示字段。

| 表                  | 内容                               | 逻辑主键             |
| ------------------- | ---------------------------------- | -------------------- |
| `quant_watchlist`   | 用户自选、启停、创建时间、删除标记 | `userId, symbol`     |
| `quant_instruments` | 引擎合约目录与过期状态             | `engine, symbol`     |
| `quant_status`      | 每个服务进程的运行状态和心跳       | `engine, instanceId` |
| `quant_leases`      | 行情入库实例及租约到期时间         | `engine`             |
| `quant_migrations`  | 旧 PostgreSQL 数据导入指纹         | `id`                 |

状态表使用 `ReplacingMergeTree`，查询使用 `FINAL`，不按时间分区。自选删除保存墓碑记录，避免未合并的数据或重复迁移恢复旧记录。用户仍按宿主 `userId` 隔离：不同服务只有使用相同用户 ID 才能看到同一份自选；同名登录账号不代表 ID 相同。宿主账号删除不会自动跨库删除 ClickHouse 中的自选。

升级后首次启用插件会读取本服务原来的 `plugin_vibe_quant_instruments`、`plugin_vibe_quant_watchlist` 和 `plugin_vibe_quant_status`，自动导入 ClickHouse。仅补充目标中不存在的记录，不覆盖已有编辑、停用或删除；导入中断可重试。旧 PostgreSQL 表保留作为备份，后续业务读写全部使用 ClickHouse。原有配置迁移维持不变。各服务应完成升级并重新启用，旧版本服务不会参与新的共享协调。

首次建表需要数据库内的 `CREATE TABLE` 权限。所有服务需要读取上述状态表，并写入 `quant_watchlist`、`quant_instruments`、`quant_status`、`quant_migrations`；TqSdk 的目录刷新日期和选约偏好分别保存在 `quant_catalog_refresh`、`quant_option_preferences`。目录批量导入使用 ClickHouse `input()`，还需 `CREATE TEMPORARY TABLE ON *.*` 权限。入库服务另外需要写入 `quant_leases` 和四张行情表（包括 `ticks`）。已建好状态表后，不落库服务无需创建持久表，也无需行情表 INSERT 权限；账号不能设置为全局 `readonly=1`，因为仍要保存自选等信息。

## 引擎

配置使用 Tabs 分为数据引擎、行情连接、ClickHouse、同步策略。引擎使用下拉选择，只展示所选引擎的连接参数；切换引擎保留其他账号配置。参数由宿主统一校验和保存。账号权限不足会显示同步异常，不会生成模拟行情或自动改用其他数据源。

| 引擎      | 本版支持范围                                 | 必需参数                       | 数据方式                                                                                                                                    |
| --------- | -------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `tqsdk`   | SDK 支持的股票、指数、基金、期货、期权、主连 | `tqUser`、`tqPassword`         | `query_quotes` / `query_symbol_info` 批量目录，`get_quote_list` 推送，`get_kline_serial` 多周期历史与增量，`get_tick_serial` 最近窗口和增量 |
| `tushare` | 沪深股票、交易所指数                         | `tushareToken`                 | HTTPS 批量 `rt_k` / `rt_idx_k`；分钟 `rt_min` / `rt_idx_min`；首次回补历史日线                                                              |
| `tdx`     | 沪深 A 股、交易所指数                        | `tdxServers`（预填服务器列表） | PyTDX 批量报价与分页股票/指数 K 线                                                                                                          |

TqSdk 官方为 Python SDK，宿主通过受管理的子进程和 JSONL 接收数据。Tushare 直接请求官方 HTTP API，不依赖 Tushare Python 包。当前适配器共用 Python 工作进程；后续可以为 HTTP 引擎替换执行端，保持存储/API 契约。

Tushare 的股票和指数实时日线、分钟线各自需要对应权限。实时分钟每分钟刷新，日线/报价使用 `pollSeconds`；本版不申请额外历史分钟权限或假定具备无限历史回补能力。首次只加载接口返回的实时分钟窗口与历史日线。

通达信的本版接口没有可靠完整 Tick 日期：以最新日 K 日期标识报价，日内覆盖最新快照，不能作为逐 Tick 历史使用。K 线保留分钟历史；分钟标签转换为起始时刻，股票/指数成交量从手转换为股。该引擎不接扩展期货服务器，期货/期权/主连请选 TqSdk。

通达信使用“行情服务器列表” Textarea，每行填写 `IPv4:端口`，默认预填 8 个节点，来源于 [Mootdx 服务器清单](https://github.com/mootdx/mootdx/blob/master/mootdx/consts.py)。列表可修改、排序，最多 32 行，重复地址自动合并。采集器仅使用该列表，按顺序连接；连接超时、请求异常或无效响应时切换下一节点并重试原请求，空历史窗口正常返回。单次请求每节点最多尝试一次，全池失败后 30 秒退避重试。状态显示当前节点。旧的单独主机/端口字段会迁移到列表，原自定义节点保留在首位。

公共服务器的实际可用性以运行环境验证为准；能建立连接不代表能返回全部股票/指数行情。

## 盘口同步

添加自选后，盘口与报价使用相同订阅、交易时段及开收市偏移，无需另行配置。满宽行情页右侧展示最新买卖价格、委托数量、数据源时间及接收时间，窄屏移至图表下方。开启“不写入行情数据”后会合并当前进程接收的实时盘口。

- TqSdk：读取 `bid_price1..5` / `ask_price1..5`、`bid_volume1..5` / `ask_volume1..5`。任何行情对象更新都会采集，只有委托量变化或尚无最新成交价时也可保存。具体有效档位由标的和账号权限决定。
- 通达信：读取 `bid1..5` / `ask1..5`、`bid_vol1..5` / `ask_vol1..5`。不依赖日 K 请求成功才保存盘口。协议缺少可靠完整交易所时间，`sourceTime` 留空，`timePrecision=unknown`，只记录真实接收时间，不将轮询快照称作交易所 Tick。
- Tushare：股票 `rt_k` 显式申请 `bid_price1,bid_volume1,ask_price1,ask_volume1`，当前接口为一档，数量单位为股；指数 `rt_idx_k` 不请求盘口字段。指数本身没有可交易委托盘口。
- TqSdk、通达信委托量保留源接口单位，并记录 `volumeUnit=source`；不与已换算的成交量混用。缺档、零价格、NaN/Infinity 转为空值；有效价格下的零委托量保留为 0。空盘口也保存，以清除上一快照的旧挂单。

盘口独立保存在 `order_books`，包含 `snapshotId`、`symbol`、`sourceTime`、`receivedAt`（UTC epoch 秒）、`timePrecision`、买卖价格/数量数组（下标 0 为一档）、`volumeUnit`、主连的 `underlying`。按接收月份分区，替换键为 `(engine, symbol, receivedAt, snapshotId)`：同一源时间的多次盘口变化均保留，重试沿用原始 ID 防止重复。`GET /snapshot` 新增 `orderBooks`，默认返回当前用户自选、当前引擎的最新快照，传入 `symbol` 时同时返回该标的的快照。所有已接收快照保留在库中，不自动清理。

盘口是实时订阅/轮询期间观察到的快照，不回补订阅之前或断线期间的逐笔委托。TqSdk 的 `wait_update` 可能合并更新，轮询源按 `pollSeconds` 采样；不保证交易所每次盘口变化都被捕获。

## Tick 采集与成交量校验

TqSdk 入库服务自动对自选的股票、基金、期货和期权调用 `get_tick_serial()`；指数不采集成交 Tick。`historyTicks` 默认 10000，可配置 1–10000。首次订阅和进程重连回补最近窗口，后续读取窗口内全部新增行，包含一次 `wait_update` 合并到达的多条记录。最近一行重新读取以接收修正。Tick 更新独立于行情页刷新和开收市偏移处理，避免过滤迟到的收盘数据。

主连订阅映射到当前实际合约，Tick 以实际合约代码存储，同时订阅该合约的分钟 K 线用于对账。换月后切换实际合约；不会用当前标的给主连过去的 Tick 标注合约，也不会将旧合约与新合约合并计算。Tick 查询主连时返回当前实际合约；查询旧合约需将该合约加入自选。

原始数据存入 `ticks`，按交易月份分区，替换键为 `(engine, symbol, tradingDay, timeNs, tickId)`，查询使用 `FINAL`：

- `tickId` 为 SDK Tick 序号，`timeNs` 为源时间纳秒；JSON 使用十进制字符串，ClickHouse 使用 UInt64，避免 JavaScript 数值精度损失。
- `tradingDay` 根据源时间及官方交易日历确定，夜盘、跨午夜、周五夜盘按所属交易日归组。
- 保存 `last`、累计 `volume` / `amount`、`openInterest`、买卖一价量、`priceTick`、`volumeMultiple`、原始数量单位标记及 `receivedAt`。
- 累计量不直接当成单笔量，不把相邻快照之间的全部增量宣称为最新价上的成交。NaN/Infinity 字段转为空值；异常累计量保留以供校验。
- 重试、重连窗口重放按相同源标识逻辑去重；同一时间不同 Tick 序号保留。所有 Tick 写入复用采集租约校验和队列背压。

入库后自动轮流检查各合约最新采集交易日，每个处理周期最多检查一个合约，同一合约至少间隔 60 秒。结果写入 ClickHouse `quant_status` 的 `tickValidation`，随 `GET /snapshot` 返回当前自选及指定查看标的范围内的结果；校验失败记为 `tickValidationError`，不使已成功入库的批次重放或停止采集。无需打开行情页才会执行校验。

也可调用插件 API `GET /ticks/validation?symbol=CFFEX.IM2611&tradingDay=2026-10-19`，按自选权限重新校验指定交易日：

| 字段                                                        | 含义                                                                         |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `baselineVolume`                                            | 第一条已保存 Tick 的累计量；不计入已知增量，非零意味着无法确认开头覆盖       |
| `observedVolume`                                            | 相邻序号连续、累计量有效且未回退的增量之和                                   |
| `sequenceGaps` / `gapVolume`                                | 相邻 Tick 序号异常次数及缺口两端可见的正成交量差；缺口成交量不分配到某个价位 |
| `volumeRegressions` / `amountRegressions`                   | 同一交易日累计成交量或成交额回退次数                                         |
| `invalidRows`                                               | 缺失/负成交量，或已有成交量却没有有效价格的记录数                            |
| `checkedMinutes` / `mismatchedMinutes` / `uncheckedMinutes` | 与同源分钟 K 线完成对账、不一致、暂不具备对账条件的分钟数                    |

分钟校验仅比较有前序基线、序号连续、数值有效、已由后续 Tick 证明结束且有参考 K 线的分钟；首个不完整分钟、最后未结束分钟、缺口或缺 K 线均保留为未校验。`state` 区分 `empty`、`partial`、`warning`、`consistent`；`consistent` 仅表示已覆盖区间的一致性，**不代表全天完整或交易所逐笔完整**。校验从 `FINAL` 原始数据重新计算，因此后续回补能修复此前的缺口结果。

成交量分布独立使用与 stock-rl 相同的通达信分笔接口（`node-tdx-market@0.2.1`），按图表请求补齐历史分页并保存到 `tdx_trade_days`。此表按标的、北京时间自然日保存整日分笔数组，原子替换并保留重复分笔，避免将每笔成交量与 TqSdk 的累计量混用。当前日按需刷新，历史日读取存储；K 线和盘口采集流程不变。分笔连接位于插件参数「分笔成交」，股票默认 `124.71.187.122:7709`，期货默认 `116.205.143.214:7727`；行情只读模式只读已有分笔。配色及时间范围见 [指标说明](web/indicators/README.md#成交量分布)。

K 线查询会从 `ticks FINAL` 同时重建 OHLC 并补齐缺失成交额，直接按请求周期计算。要求序号连续、累计成交量有效且不回退、区间起点有基线、末尾有连续的后续 Tick 证明结束，并与该根源 K 线成交量对账。OHLC 只采用成交量增量大于 0 的 Tick 最新价：首条为开盘、最后一条为收盘、最大/最小值为最高/最低，排除前一根收盘价及无成交的报价变化。区间存在缺口、未结束、成交量不一致、成交 Tick 价格无效或无成交时，整组 OHLC 保留源 K 线，不混用部分重建值。历史分页、日期跳转、主副图指标均使用查询返回的同一组价格。

成交额仍按累计额差分汇总，不把累计额直接相加；额还须有效、不回退且与成交量变化一致。缺失累计额不影响满足条件的 OHLC 重建，但成交额继续返回 NULL（界面“—”）。零成交量且累计额不变可返回 0，数据源已有单根成交额时保留原值。换交易日重置累计基线；日线和月线按 Tick 的 `tradingDay` 归属，涵盖前一晚夜盘、跨周末和跨月夜盘。

实际期货和期权合约统一使用上述重建逻辑，不限定合约代码；切换合约、周期、分页或日期跳转都会重新校验。主连 `KQ.m@` 根据已保存的历史 `quotes.underlying` 连续记录选择当时的实际合约，要求整根 K 线落在同一个已观察到的合约区间内。日线/月线还会根据 Tick 实际时间向前查找夜盘映射，包含跨周末和跨月夜盘。历史映射不足、映射为空或一根 K 线跨越换月时保留源数据，不用最新合约倒推历史，也不把不同合约的 Tick 拼接；加权指数 `KQ.i@` 没有单一实际合约，保留源 K 线。

该计算只读已有数据，不增加 Tick 订阅或覆盖原始 K 线；后续查询都会重新校验，回补或更正 Tick/历史映射后可修复结果。只读服务有 `ticks`（主连还需要 `quotes`）的 SELECT 权限即可使用；旧库没有所需表、无读取权限或查询超过保护限额时保留源 K 线和缺失成交额。完整性以已采集的同源快照为准；快照并非交易所逐笔，不能据此承诺任意区间与另一数据源逐点一致。

免费最近窗口不等于任意历史日期下载；中断超过窗口、首次订阅前的数据以及进程强杀丢失的窗口外记录无法自动恢复。需要更早数据时应另行接入具备相应权限的历史接口。本版没有 Volume Profile / POC / VAH / VAL 或价位分配算法。

## 安装和配置

```sh
pnpm install --frozen-lockfile
pnpm db:migrate
pnpm dev
```

不需要配置 Python 路径。宿主需有 Python 3.10+（建议 3.11）和 venv/pip；插件通过宿主运行上下文，在 `<WORKSPACE_ROOT>/plugins/vibe-quant/.venv` 自动创建独立环境并安装 `worker/requirements.txt`。依赖指纹不变且导入检查通过时复用环境，首次安装显示准备状态，失败后 30 秒重试。停用会中止准备任务。Docker 镜像预构建依赖 wheel，运行时可离线安装；本地首次安装需要访问 Python 包仓库。Workspace 应挂载持久卷。

清单的 `workspace: true` 申请插件专属空间；代码通过 `context.runtime.paths.pluginRoot` 读取采集脚本和依赖清单，通过 `context.runtime.ensureWorkspace()` 取得持久化目录。迁移自动移除旧的 `pythonPath` 参数，保留账号和行情数据。插件清单默认参与构建；新安装仍由宿主默认停用。

ClickHouse 使用 HTTP(S) 地址 `clickhouseUrl`，以及 `clickhouseDatabase`、`clickhouseUser`、`clickhousePassword`。数据库需预先创建，入库服务在启用时幂等创建 `quotes`、`bars`、`order_books` 与 `ticks`；状态表按需创建。升级后重新启用插件即可建表。账号权限见上方“状态存储与旧数据迁移”。密码仅在后端使用，浏览器行情响应不包含账号信息。

K 线成交额升级由入库服务幂等添加 `bars.amount Nullable(Float64)`，需该表的 `ALTER ADD COLUMN` 权限；已有记录默认 NULL，后续源数据回补才会填入。只读行情模式不执行此升级，仍可查询尚未添加成交额列的旧表。

`maxSubscriptions` 限制共享 ClickHouse 下当前引擎所有用户的合并标的数，建议同引擎各服务使用一致上限。降低上限前先暂停多余订阅；存量超额时拒绝启用并提示调整。回补上限是 `historyBars`，TqSdk 最大 8000，通达信每批最多 800。

## 同步窗口

- 全部时钟与展示使用 `Asia/Shanghai`。
- TqSdk：官方交易日历 + 各标的白盘/夜盘交易时段，支持午休、跨午夜以及周五夜盘。
- Tushare：`trade_cal` 交易日历 + 沪深交易时段。
- 通达信：`chinese-calendar` 已公布节假日 + 周一至周五 + 沪深交易时段；未知年份拒绝同步。它不能识别交易所临时停市，遇此情况应暂停订阅。
- `beforeOpenMinutes`、`afterCloseMinutes` 分别在每段交易时段前后扩展，默认提前 5 分钟、延后 10 分钟。
- 初次订阅允许在休市回补历史。TqSdk 保留推送连接，报价和普通 K 线在窗口内持久化增量；Tick 持续消费已订阅序列，保留迟到记录。国内轮询引擎休市不轮询行情。

浏览器每 2 秒读取报价/状态、每 3 秒读取 K 线，隐藏标签页降频。此版本没有下单入口。

## 验证

```sh
pnpm --filter @plugins/vibe-quant test
pnpm test:plugins
pnpm build
# 集成测试只连接本地临时 ClickHouse 18124，并自动创建/删除隔离 PG schema。
QUANT_INTEGRATION=1 node --import dotenv/config --import tsx --test plugins/vibe-quant/tests/*.test.ts
# Tick OHLC/成交额及主连映射测试使用本地临时 ClickHouse 18126（default / fixture-only），自动清理隔离数据库及账号。
QUANT_AMOUNT_INTEGRATION=1 node --import tsx --test plugins/vibe-quant/tests/tick-bars.test.ts plugins/vibe-quant/tests/continuous-bars.test.ts
```

测试覆盖交易时段偏移、午休、周末、跨夜、节假日前夜、未知日历、NaN 数据、搜索别名、引擎能力、数据库参数化、用户隔离、订阅上限、真实 ClickHouse 去重与引擎隔离，以及不落库模式实时合并、分页、缓存上限和独立采集。真实 ClickHouse 测试覆盖状态共享、用户隔离、同账号/跨账号并发订阅上限、租约接管后的旧实例写入拒绝、自动迁移重试及墓碑保留；受限账号验证行情仅 SELECT、状态仍可保存。

Tick 测试另外覆盖最近窗口完整读取、多 Tick 合并到达、纳秒精度、同时间不同序号、主连实际合约映射、跨夜交易日、窗口溢出、重试与重新回补、累计量异常、分钟对账、只含 Tick 的进程批次和失效租约拒绝写入。Python Tick 测试使用 pandas（TqSdk 运行依赖）。

实时行情验证需要使用者提供有效账号/Token/行情服务器；通过构建和隔离测试不代表已验证付费行情权限或生产逐笔数据完整性。断线重连按接口最近窗口回补 K 线和 Tick，不承诺重放窗口之外的中断数据。进程强杀可能丢失尚未入库的内存批次。

接口依据：[TqSdk](https://doc.shinnytech.com/tqsdk/latest/reference/tqsdk.api.html)、[Tushare 股票实时行情](https://tushare.pro/document/2?doc_id=372)、[Tushare 指数实时行情](https://tushare.pro/document/2?doc_id=403)、[PyTDX](https://github.com/rainx/pytdx)、[TradingView Lightweight Charts](https://tradingview.github.io/lightweight-charts/)。

## Python 策略 SDK

`sdk/` 提供独立 Python `quant_sdk` 包，覆盖 IM／商品期货主连及股票的数据、回测和实时计算接口。安装、空白模板、结果协议和当前边界见 [SDK 文档](sdk/README.md)。具体策略源码、参数、说明、专属测试与回测产物仅保留在本地或策略数据库，不纳入 Git；行情指标的计算与展示代码继续跟踪。

## 策略管理

行情页的「策略 → 添加策略 → 内置模拟」和资金回测的「实际合约价格」均提供「智能合约选择器」。开启「三分之一时间价值」后，入场时优先选时间价值占比最接近 1/3 的一手期权。并列时比较当日累计成交量与 1000 手的距离，到期周再以权利金接近 200 点择优。IM、IF、IH 及其主连自动匹配同月 MO、IO、HO，其他标的按目录关联。无关联期权时沿用原标的；有期权但成交量不足时跳过入场。盈亏按实际选中的期权计算。[SDK 自动选约](sdk/README.md#根据信号自动选择一手期权)

回测的「成交模式」可选择 **点数回测**（`execution_model: points`）：指数、股票、期货或主连均按所选价格序列模拟多空，固定每个标的 1 单位，策略目标仓位的大小只保留方向。盈亏为有符号价格点差，扣除滑点和 `point_cost` 单边点数成本；不使用初始资金、合约乘数、保证金、成交量参与率或 T+1 约束，主连无需实际合约映射。止盈止损仍按下一根执行 K 线及既有跳空/同根止损优先规则生效。结果明确标为点数，展示累计/已实现/未平仓点数、最大点数回撤、平均每笔、胜率、PF 和月年点数；不计算资金收益率、CAGR 或夏普。Optuna 可选择累计点数、点数回撤或 PF。此模式仅限历史回测，不改变行情目录或实时模式的可交易校验，不代表实际资金收益。

入口：侧边栏 **Vibe Quant → 策略**（`/plugins/vibe-quant/strategies`）。支持创建策略、编辑或导入 `.py` 脚本、下载脚本、保存草稿、发布固定版本、从旧版本恢复到草稿、停用新回测。

- **行情策略提示**：行情页每个自选标的下都有「策略提示」区域，只需选择策略和已发布版本；参数和计算周期统一使用所选版本的默认值，不受图表周期影响。后台持续计算，K 线或分时图标记新的入场／离场，显示策略输出的当前止盈／止损保护线及实际合约价格。每条提示分别开关「计算」与「通知」；关闭通知不停止计算或图表更新。同一策略绑定不同标的时配置独立，支持移除提示。同一标的可绑定多个策略，每条提示独立运行并标明所属策略。策略页仅管理脚本、版本与回测，不再提供触发或通知配置。
- **历史记录**：行情中的策略提示使用独立的 `quant_signal_history` 表，不再复用普通回测。首次加入即从该标的、所选周期已有行情的最早时间全量计算，无需设置区间；随后持续处理实时行情。主连默认使用 `continuous_price`，按所选主连序列模拟信号与成交，页面标注「主连价格模拟」，不依赖实际主力合约历史映射，不计实际合约价差与换月成交成本；普通合约沿用实际合约价格。沪深指数（如 `SSE.000852`、`SZSE.399006`）默认使用 `points`，固定 1 单位模拟多空，收益与回撤以点数展示；无需可交易合约、资金或 T+1 条件，普通 SDK 的指数不可交易校验保留。面板自动更新当前模拟持仓、已完成交易、入场／离场信号、收益与月／年统计。全量计算采用分页读取，并在计算期间缓冲实时事件。胜率仅统计已完成的 FIFO 平仓片段。移除策略提示会清空其历史、检查点和保护价快照，再次加入创建新记录并重新计算；暂停则保留历史。
- **图表价格与状态**：入场／离场标记使用源 K 线／报价时间定位，不使用网络送达时间。止盈止损来自 `ctx.set_risk_levels` / `RiskLevels`，未输出时显示空状态，历史交易保留入场至离场的保护价变化，行情图复用交易回放的分段止盈止损线与色块；持仓中的区间随实时数据更新，已平仓区间止于真实离场时间。旧版行情历史首次恢复时自动补算保护价快照。主连价格模拟直接使用主连价位；实际合约模式的当前保护线仍按同期观测价差投影，未投影的历史实际合约价格不直接画到主连图上。
- **实时计算配置**：每位用户最多保留 8 条策略提示；同一进程最多运行 8 条，其他提示等待空位。脚本执行沿用管理员权限，停用策略、归档、删除或撤销管理员权限都会停止监听。添加时统一使用所选版本参数中的 `duration` 作为计算周期；未配置有效周期时使用 SDK 默认的 1 分钟。图表周期不参与提示的创建，也不会改变已添加提示的计算周期。版本及参数在添加时固定，修改草稿不会更改已绑定版本。暂停／恢复保留检查点；更换版本时移除旧提示并重新添加。指数提示使用点数模拟，默认零点数成本；其他标的的模拟持仓沿用默认资金 100 万、零费用和既有规则假设（期货乘数 200、保证金 12%；股票 100 股、T+1、全额资金），不在添加弹窗中要求填写回测参数。
- **K 线回放与策略联动**：行情图下方可点选 K 线或按北京时间定位，支持播放、暂停、变速、重播及按住按钮／方向键连续步进。已启用的策略沿用固定版本、参数和各自计算周期，只处理当前 K 线结束时已可用的数据；图表信号、模拟持仓、止盈止损和策略菜单中的「回放记录」同步更新，回退恢复对应快照。回放从已加载窗口之前的预热区间重算（监听配置 `warmup_days`，默认 7 日），统计以该区间为准。分批计算尚未追上时暂停推进并等待；失败可重试，会话过期会重新计算到当前时点。回放使用独立临时检查点，退出后清理，不写实时监听的历史或持仓。通知沿用各策略的入场／离场及 Toast、桌面、声音设置，并提供回放总开关；定位、重播和回退不补发旧通知，再次前进到信号时重新提示，消息标注「回放」。桌面与声音由当前打开的浏览器页面发送。
- **通知渠道**：行情中的每条策略提示可配置前台 Toast、浏览器桌面通知和提示音。提示音可单独开关并试听；入场为两声上行音，离场为两声下行音。声音由打开的应用页面播放，刷新后需要一次页面交互以激活音频；关闭全部应用页面后的系统通知声音仍由操作系统控制。相同账号的标签页通过 Web Locks 与本地存储去重；超过 30 秒的旧通知不补响。新建提示默认开启通知、Toast 和提示音，桌面通知默认关闭；按该提示的渠道发送。旧记录未设置独立渠道时兼容读取历史策略通知配置，新的提示只使用自己的配置。Toast 通过宿主通知事件流在应用其他页面也能收到；桌面通知复用 Service Worker / Web Push，需宿主 `WEB_PUSH_PUBLIC_KEY`、`WEB_PUSH_PRIVATE_KEY`、`WEB_PUSH_SUBJECT` 及当前浏览器授权。未配置推送会禁用桌面通知的开启操作；页面内 Toast 和信号记录仍可使用。`notifications.channels` 按渠道 ID 保存，附加选项及未来渠道在编辑时保留，旧客户端省略整个字段时保留原设置。
- **触发与恢复**：SDK `target_position` 的新目标持仓增加触发入场、减少或归零触发离场，反向开仓产生两条；`risk_exit` 触发止损/止盈离场，自定义 `ctx.emit('entry'/'exit', symbol=..., side='long'/'short')` 也可通知。通知表示策略意图，不是实际账户成交；SDK 模拟成交器维护持仓以支持 `ctx.position` 和保护性退出，不连接交易账户。行情源确认收盘后的 K 线才交给策略，报价回调按实际接收数据计算。全量历史和重启补算会保存交易与信号，但不补发历史通知。检查点恢复会先执行新策略实例的 `on_start`，再加载已保存的状态与持仓，确保周期等实例属性已初始化；修复前的旧检查点会自动重新回放一次，稳定 ID 保持历史记录去重。信号 ID、检查点与租约写入 ClickHouse，前后台按稳定 ID 去重；最近 50 条信号可在页面查看。
- **运行与存储**：`quant_signal_monitors` 保存监听配置，`quant_signal_runtime` 保存运行租约，`quant_signal_checkpoints` 保存 SDK 检查点，`quant_signal_history` 独立保存交易、信号与增量汇总，`quant_signal_overlays` 保存当前保护价快照（写入同样受租约校验），启用插件时按需建表。删除配置先阻止所有旧进程写入，再同步清理相关表；清理中断由后台重试。自动重试间隔 30 秒，行情游标缺失会重新订阅并从检查点补算；数据或主力合约映射不足时展示异常，补齐数据后自动重试。旧预热配置仅兼容读取，不再限制计算起点。检查点超过 32 MiB 时显示异常并提示重新添加标的；SDK 升级导致检查点不兼容时也需重新添加。Python 与宿主之间用进程管道复用 SDK 数据路由，不传递浏览器会话、数据库或行情账户凭证。

- **归档与软删除**：列表可切换「当前策略 / 已归档 / 回收站」，策略右上角操作菜单支持归档、删除和恢复。删除只移入回收站，源码、参数、版本、回测与调优记录和结果均保留；恢复回到当前策略并保留原启用/停用设置。归档与回收站内的策略只读，不可保存、发布或发起新任务，已提交任务继续执行。操作需要最新 revision，对同库的所有已登录用户生效；旧记录缺少状态时视为当前策略，无需表结构迁移。HTTP `GET /strategies?status=active|archived|deleted|all` 默认只返回当前策略；`PATCH /strategies/:id/status` 接受 `{ "status": "archived", "revision": 1 }`，其中 status 也可为 `active`（恢复）或 `deleted`（软删除）。

- **策略编辑**：默认参数和回测参数共用表单 / JSON 编辑器，保留数字、文本、布尔和嵌套 JSON 类型，错误输入不能切换成有效表单或保存。Python 脚本支持带行号的语法高亮预览、编辑和复制；历史版本只读。入口无需配置，运行时自动选择本文件中唯一可实例化的 `Strategy` 子类（同一继承链选择最末级）；多个独立策略类需拆分为单独脚本。旧记录中的入口字段不再影响新回测。
- **脚本与版本解耦**：ClickHouse `quant_strategy_sources` 以 SHA-256 存放脚本正文，读写均校验哈希。`quant_strategies` 保存创建者、策略信息、草稿引用及已发布版本列表（固定正文哈希、默认参数和说明）。发布版本和更新 revision 在同一条记录中原子完成，已发布版本不可覆盖。保存草稿使用 revision 防止多个窗口相互覆盖；标签页内的未保存编辑可恢复。SDK 接口类仍随插件源码发布，不存入数据库。
- **每次运行都有记录**：ClickHouse `quant_strategy_runs` 固定用户、版本、数据引擎、时间区间、策略参数、资金、保证金、乘数、滑点、成交量参与率、手续费和基准，并保存队列状态、执行者与心跳。策略可调项集中在版本的默认参数中，脚本通过 `ctx.params` 读取；新回测先合并版本默认参数与本次覆盖值，再冻结完整参数，HTTP、页面和 Agent 工具保持一致。失败与取消同样保留，历史记录可用原参数创建新回测。
- **冻结数据**：执行前保存原始行情与 SDK Dataset，完成后保存结果和 SDK manifest；这些 JSON 存入 ClickHouse `quant_strategy_run_artifacts`；大产物在传输前使用带版本前缀的 gzip/base64 编码，并以单线程解析入库，降低数据库解析内存，表层仍使用 ZSTD。读取兼容旧明文 JSON，解压受大小上限约束，按运行 ID 和产物类型保持不可覆盖，并校验原始 JSON 的 SHA-256。与当前行情解耦，也不依赖某个服务进程的临时文件。导出包含版本源码、运行参数、Dataset、结果及 manifest。SDK manifest 记录 Python/SDK 版本和运行时源码哈希。
- **使用插件 venv**：调用现有 `ensurePython()`，运行 `<WORKSPACE_ROOT>/plugins/vibe-quant/.venv/bin/python`（Windows 为 `Scripts/python.exe`），要求 Python 3.10+。行情采集和回测共用环境，初始化/修复有文件锁。SDK 源码复制到本次运行目录并加入 Python 导入路径；用户额外依赖可安装到此 venv。
- **执行权限**：venv 是依赖环境，不是安全沙箱。只有管理员可提交运行服务器 Python 代码的回测；策略、版本、回测及调优结果在同一 ClickHouse 数据库内向所有已登录用户共享，支持共同编辑、发布和管理；`user_id` 仅记录创建者或任务提交者，编辑时保留原创建者，队列名额仍按提交者计算。已有记录立即共享，无需迁移用户 ID。子进程不继承数据库、行情账号、会话等环境变量。工作目录位于插件空间 `strategy-runs/`，产物入库后移除临时副本；脚本仍是具有宿主文件访问能力的受信任代码。
- **队列生命周期**：ClickHouse 的单条条件 INSERT 同时检查修订号或用户队列容量，并写入新状态；通过共享查询 ID 串行执行这些单条语句，不把跨请求读写当成事务。此机制沿用“同一台 ClickHouse 24.8+ 服务器”的要求，不支持多节点负载均衡。每进程同时认领一个与自身行情引擎匹配的任务，每用户最多三个未完成任务；两秒心跳用于取消和断线发现。普通回测、天勤回测、调参单次试验和留出验证均无固定执行时限；取消先请求 SDK 停止，再终止不响应的进程组。服务异常退出后超时的记录标记为失败，不自动重复执行。插件停用会停止本进程运行。
- **结果与回放**：显示总收益/收益率、年化、最大回撤、夏普、交易笔数、最终权益、基准收益/年化、索提诺、卡玛、PF、净值曲线、月度/年度收益和交易表。交易表同时展示已平仓及未平仓记录，未平仓按已保存的开仓成交减去对应平仓数量还原，历史回测无需重新运行；部分平仓只展示剩余数量及其开仓手续费，离场与净收益留空。点击「查看入场」可定位原始入场 K 线，未平仓回放不绘制离场标记，止盈止损范围截止本次回测最后观测时间；交易笔数仍按已平仓片段统计，权益与总收益继续计入未平仓头寸的市值变化。交易回放与行情页共用完整的 `MarketChartPanel`，包含分时/多周期 K 线、指标及参数、划线、日期跳转和边缘分页，额外提供入场/离场定位。K 线通过 `useMarketBars` 和行情页相同的历史数据查询按需加载实际成交合约，使用该次回测的数据引擎，不受回测起止时间限制。成交标记仍取自回测记录，行情库后续修订不会改写成交结果。划线按回测、标的、周期保存，支持跨周期显示，与实时行情的划线隔离。打开时定位入场，入场/离场按钮只跳转视窗；拖至边缘继续双向加载，每页 200 根并保留视窗位置。冻结快照仍随回测保留、供导出和结果核验使用，不再限制图表可浏览的范围。

回测仅使用已经采集/导入的行情。所选日期可以超出已有数据范围，结束时间也可晚于当前时间；仅处理区间内已收盘的可用 K 线，不要求数据覆盖起止边界，没有可用行情时明确提示。默认 `actual_contract` 模式缺少历史主力映射或对应实际合约分钟线时明确失败，不替换成当前主力。显式选择 `continuous_price` 时，将所选主连作为保留原符号的合成期货，按主连价格模拟成交；原始行情目录不变，配置、Dataset、manifest 和结果页标明模拟口径，不计实际合约价差及换月成交成本，策略需支持此模式。单次最多十年（3,660 天）、500,000 根输入 K 线、24 个实际合约；单份产物最多 128 MiB。默认交易日历按实际行情和历史映射所需日期生成，使用 venv 中 `chinese-calendar` 的已公布节假日并排除周末，不因所选区间内无数据的未来日期要求额外日历；可在配置中提供完整日期到布尔值的交易所日历以覆盖特殊休市，未知日期失败。股票与期货交易规则需要根据品种明确填写；目录选择股票会填入 100 股、T+1、全额资金的默认配置。保证金和手续费都是回测假设，不代表交易所或经纪商当前标准。

数据模型与撮合范围沿用 [Python SDK](./sdk/README.md)。这里提供回测管理和实时信号监控，不接入实盘委托；支持固定版本上的 Optuna 参数优化，其他通知渠道可继续扩展。

5 分钟回测在冻结快照时，若有同标的的五根连续、已收完的 1 分钟 K 线，会优先以它们聚合信号 K 线，使信号与分钟成交使用同一价格序列；没有完整分钟数据时保留已存 5 分钟 K 线。缺分钟、跨休市或尚未收完的组合不会聚合，也不会改写行情表。原始快照和 Dataset 元数据记录派生来源、数量及替换数量，避免较短或不同口径的 5 分钟历史影响回测。

### 回测结果页面的数据加载

页面使用 `GET /strategies/runs/:runId/view` 获取指标、月度/年度统计、概览曲线和首批 20 条交易。概览曲线最多 2,400 点，按时间排序并保留首尾及每区段策略/基准的高低点，只传图表需要的字段；收益、最大回撤等统计使用原始完整报告，不从取样曲线重算。交易通过 `/view/trades?page=1` 服务端分页，订单/日志在打开标签页时通过 `/view/logs` 获取最近 100 条及完整数量，止盈止损在选择交易时通过 `/view/risk?trade=...` 获取该笔记录。上述 JSON 按 `Accept-Encoding` 压缩。脚本标签页不会预加载结果。

服务端按当前 `StrategyStore` 隔离缓存精简后的读取模型，最多 4 条、序列化大小合计 16 MiB、保留 60 秒；不缓存完整逐分钟曲线或行情快照。缓存命中前仍检查记录存在性及访问权限，缺失结果不缓存。原 `/result`、导出、数据库产物和 Agent 结果协议不变，完整曲线仍可导出。回归：`node --import tsx --test plugins/vibe-quant/tests/backtest-view.test.ts`。

### Optuna 参数调优

点击策略页独立的 **调优参数** 按钮，或调用 `plugin_vibe_quant_backtest_optimize`。调优任务在独立面板查看，不出现在普通回测记录中；底层共用执行队列、固定版本、共享访问和交易规则，占用一个任务名额。

先选择一个已发布版本，再配置其默认参数的搜索范围。成功后自动在当前策略中创建新版本：保留所选版本源码，仅替换参与搜索的默认参数，未搜索的参数沿用原版本默认值，忽略回测参数覆盖。名称使用 `原版本名.opt.vN`，例如 `v6.opt.v1`：前半部分 `v6` 是原版本，后半部分 `v1` 是该原版本的调优序号；再次基于 `v6` 调优生成 `v6.opt.v2`。序号包含已删除版本，避免复用名称；普通发布仍使用独立的 `vN` 序号。新版本按现有发布规则设为主要版本；已有工作草稿和原版本保持不变。重复请求返回同一版本，关闭页面不影响后台创建；保存失败可重试「保存调优版本」。取消或失败的任务不创建版本。

HTTP 使用 `GET/POST /strategies/:id/optimizations` 查询和提交，`/strategies/optimizations/:runId/result`、`/cancel`、`/version` 获取结果、取消和重试保存版本；结果包含 `version` 和 `strategy`，保存返回 `{ strategy, version }`。普通 `/strategies/:id/runs` 仅返回普通回测并拒绝带 `optimization` 的提交。Agent 保留工具 ID，状态/结果中返回 `optimization_version_id`。历史记录中的 `optimization_draft_id` 仅保留用于追溯。

`optimization` 配置示例（HTTP 与 Agent 共用）：

```json
{
  "search_space": {
    "fast": { "type": "int", "low": 2, "high": 10 },
    "slow": { "type": "int", "low": 15, "high": 60 },
    "stop_loss_pct": {
      "type": "float",
      "low": 0.005,
      "high": 0.03,
      "step": 0.005
    },
    "trailing_stop": { "type": "categorical", "choices": [false, true] }
  },
  "metric": "sharpe",
  "n_trials": 30,
  "timeout_seconds": 0,
  "seed": 42,
  "min_trades": 1
}
```

- 使用固定版本、同一份冻结 Dataset 和固定费用/滑点；每次试验启动新的 Python 进程，重置策略模块、实例和账户。未搜索的参数沿用回测参数。行情标的、周期、成交模式不参与搜索。
- 使用 Optuna 4.5.0 的 `TPESampler`，最多 200 次，默认搜索时间不限（timeout_seconds=0）；可主动设置 1–3600 秒搜索预算。单次试验受剩余搜索预算约束，无额外固定时限；留出验证无固定执行时限。默认种子 42；策略自身的随机源仍需策略自行固定。每次试验仅保留指标和参数，最佳训练试验保留原始完整结果及 manifest，不通过重跑替代最佳结果。
- 目标可选 `sharpe`、`total_return`、`annual_return`、`max_drawdown`、`sortino`、`calmar`、`profit_factor`。最大回撤取最小，其余取最大。交易不足或指标为 null 的试验不入选；策略错误记录为失败，继续其余试验。全部无效时整个任务失败。
- 可选 `validation_start`（UTC epoch 秒）将区间按时间拆分：之前用于搜索，之后只用最佳参数验证一次。验证重新初始化资金和仓位，之前的行情仅用于 SDK 历史预热，不调用交易回调；建议按完整交易日划分。验证没有固定执行时限，仍可手动取消。未设置时明确标记为仅样本内；这是单次留出验证，不是 walk-forward，训练最佳值不代表泛化表现。
- 调优面板单独展示训练目标、验证指标、最佳参数和分页试验记录，完成后可直接查看新版本，并按普通流程创建回测。训练/验证的完整结果和 manifest 仍作为内部产物保存，`optimization` / `validation` 使用现有产物表，无需新表。
- 运行中通过状态消息显示试验进度；用户取消、插件停止或超时后尽可能保存最后完成的试验和最佳结果，状态仍为取消/失败。不会自动续跑崩溃任务。Agent 可使用现有 `backtest_status`、`backtest_cancel`；`backtest_result` 的 `optimization` 返回摘要，`section=optimization_trials` 每页 50 条。
- 插件 Python 环境按 requirements 指纹自动安装/更新 Optuna；离线部署的 wheel 包需包含更新后的 `worker/requirements.txt` 及其依赖。

验证真实 Optuna 和 Worker 产物保存：

```sh
<plugin-venv>/bin/python -B -m unittest discover -s plugins/vibe-quant/tests -p test_strategy_optimize.py -v
QUANT_OPTUNA_PYTHON=<plugin-venv>/bin/python node --import tsx --test plugins/vibe-quant/tests/optimization-worker.test.ts
node --import tsx --test plugins/vibe-quant/tests/optimization.test.ts plugins/vibe-quant/tests/quant-agent.test.ts
```

升级时先停止旧版本执行进程，再启用新版插件。首次启用自动创建上述 ClickHouse 表和 `quant_strategy_migrations`，读取旧 PostgreSQL 策略、版本、任务与 gzip 产物，分批复制并校验，完成后记录迁移指纹。中断可重试，已有 ClickHouse 记录不会被旧数据覆盖；旧 PostgreSQL 表保留为备份，正常策略业务不再读写这些表。旧的排队任务继续排队，迁移时仍在执行的任务标记失败，避免重复运行。宿主账号、插件配置和连接凭据仍由宿主管理。

所有服务均需对策略表有 SELECT、INSERT 权限；首次建表还需 CREATE TABLE，使用 `input()` 写入需 `CREATE TEMPORARY TABLE ON *.*`。开启“不写入行情数据”只影响行情表，策略及回测仍写入 ClickHouse。更换 ClickHouse 地址或数据库前需迁移这些表；旧 PostgreSQL 备份不包含升级后新保存的数据。

验证命令（集成测试使用本地 18124 ClickHouse 的独立数据库和 PostgreSQL schema 并自动清理，`QUANT_PYTHON` 可指定测试用插件 venv）：

```sh
node --import tsx --test plugins/vibe-quant/tests/strategies.test.ts plugins/vibe-quant/tests/strategy-storage.test.ts plugins/vibe-quant/tests/strategy-lifecycle.test.ts
QUANT_STRATEGY_INTEGRATION=1 node --import dotenv/config --import tsx --test plugins/vibe-quant/tests/strategies.test.ts plugins/vibe-quant/tests/strategy-storage.test.ts plugins/vibe-quant/tests/strategy-lifecycle.test.ts
# 加 QUANT_INTEGRATION=1 可连接既有测试约定的 localhost:18124 ClickHouse 验证真实快照查询。
```

策略回调支持返回 `RiskLevels`（或调用 `ctx.set_risk_levels`），每次计算的止盈止损快照写入 `risk_levels` 并通过 live 回调输出。回测和 paper 实时模拟会按执行 K 线开盘前的最新有效价格检查触发并自动平仓，计入成交量、T+1、手续费和滑点；monitor 仅输出计算结果。交易记录及行情回放显示离场原因、触发价格和对应的计算记录，并按入场信号绘制动态分段范围。开盘跳空按开盘价为基准，同根盘中两侧都触发时优先止损；OHLC 盘中成交注明时间精度。详见 [SDK 止盈止损接口](sdk/README.md#止盈止损范围与动态更新)。

## Quant Agent

插件启用后，聊天 Agent 列表提供 **Quant Agent**（`plugin:vibe-quant:quant-agent`），模型沿用宿主设置。Agent 定义位于 `mastra/agents/`，工具及共享执行上下文位于 `mastra/tools/`，由 `mastra/index.ts` 统一注册，不需要单独的模型凭据。可描述入场、离场、仓位和风控要求，让 Agent 创建或更新 Python 策略，再发布固定版本并提交历史回测。

所有工具 ID 均以 `plugin_vibe_quant_` 开头：

| 工具                                    | 用途                                                               |
| --------------------------------------- | ------------------------------------------------------------------ |
| `strategy_guide`、`instrument_search`   | 当前 SDK 文档、模板、权限和标的目录                                |
| `market_chart_image` | 按标的、周期（秒）、北京时间起止日期或时刻生成 PNG；可传指标 ID 数组，例如 `["ma","volume","macd"]` |
| `chart_indicators` | 列出可绘制指标的 ID、名称、说明、主副图位置和支持周期 |
| `market_bars` | 按标的、周期、北京时间日期范围及游标分页查询 K 线 |
| `strategy_list`、`strategy_read`        | 共享策略列表、草稿及指定版本源码                                   |
| `strategy_create`、`strategy_update`    | 创建草稿、按 revision 更新；支持启停，省略字段保留原值             |
| `strategy_versions`、`strategy_publish` | 查看版本摘要、固定当前草稿版本                                     |
| `backtest_start`、`backtest_list`       | 提交回测、分页读取历史记录                                         |
| `backtest_status`、`backtest_result`    | 即时查询进度、指标与说明、分页读取交易/委托/成交/信号/日志/权益/风险线 |
| `backtest_compare`                      | 同一策略不同版本的整体指标、逐年/逐月收益及中文描述对比            |
| `backtest_optimize`                     | 提交独立的 Optuna 调优任务，成功后在当前策略中创建调优版本                 |
| `backtest_cancel`                       | 取消排队或运行中的回测                                             |
| `news_search`、`news_read`              | 搜索已采集资讯、读取正文及来源；采集关闭后仍可读取已有数据         |
| `factor_guide`、`factor_read`           | 因子 SDK、模板、列表、草稿、版本和分析摘要                         |
| `factor_save`、`factor_publish`        | 保存因子草稿、发布不可变因子版本                                   |
| `factor_analyze`                       | 对已采集期货日线执行横截面因子分析                                 |

典型流程是 `guide → list/read → create/update → publish → backtest_start（默认前台阻塞；显式 _background 启用原生后台）→ 完成后自动返回策略指标`，中途按需调用 status，详细记录用 result 查询。创建策略只需 `name`、`source`，`parameters` 默认空对象；更新传 `strategy_id`、`revision` 和要改的字段，`source`、`parameters` 直接放在顶层，无需 `draft`。省略字段保留原值，`parameters` 如提供则整体替换。读取结果仍保留 `strategy.draft` 结构。

`backtest_start` 和 `backtest_optimize` 默认前台阻塞执行；由 Agent 调用时显式传 `"_background": { "enabled": true }` 或 `"_background": { "disposition": "deferred" }` 才进入 Mastra 原生后台任务。`enabled: false` 或 `disposition: "foreground"` 保持前台执行。两种模式均由现有持久化回测队列运行，工具的 `execute` 持续等待队列任务到达终态才返回结果，不再把入队记录作为工具结果提前返回。后台模式的任务卡片展示状态变化和 `run_id`，完成后自动返回 `{ run_id, run, terminal, message, result, optimization }`：`result.metrics` 是策略指标，同时保留指标单位、解释、交易数量和最近 20 条日志，不携带完整交易或权益曲线。调优的 `result.metrics` 来自最佳训练试验；`optimization` 返回最佳参数、目标值、留出验证指标及试验数量，`run.optimization_version_id` 指向新版本。调优成功后，工具自动用新版本的最佳默认参数在原 `start/end` 完整区间内再执行一次普通回测，沿用原行情、资金及交易设置，并保存到普通回测历史。前台和原生后台都等待该回测结束才返回，新增 `backtest` 包含这次回测的 `run_id`、`run`、`terminal`、`message` 和 `result`；`backtest.result.metrics` 是完整区间指标，不能当作独立样本外验证。进度包含 `phase`（`optimization` / `backtest`）、当前 `run_id` 和 `optimization_run_id`。无需 Agent 再调用 `backtest_start`。调优失败或取消时不追加回测；后续回测失败时保留调优结果和已保存回测记录，提交或读取异常则通过 `backtest.error` 说明，并在已入队时保留 `backtest.run_id`。取消会作用于当前执行阶段。前台和无原生后台上下文的直接执行同样等待终态。后台请求必须由 Agent 直接调用，不能放进 `exec`；前台调用可以放进 `exec`，但受其执行时限和取消信号约束。`_background` 使用 Mastra 注入的原生参数，不另设业务层的 `background` 开关。

聊天前台停止不会取消原生后台回测；聊天后台任务卡片取消、`backtest_cancel` 或回测页面取消会停止对应任务。Mastra 1.72 的原生后台计时器不能禁用（`timeoutMs=0` 会立即超时），这两个工具使用 Node 最大安全延时 `2_147_483_647` 毫秒（约 24.9 天），到期会取消对应回测；原生自动重试设为 0，避免重复提交。回测 Worker 本身不增加固定执行时限，调优搜索预算仍由 `optimization.timeout_seconds` 控制。

`backtest_status` 默认只读取一次当前状态，仍兼容显式 `wait=true` 最多等待 10 秒；此等待结束不会终止回测。后续按 `run_id` 查询进度和结果，不在本轮持续轮询。只取消回测执行时限；网络请求、环境安装和失联心跳检测仍有各自的故障处理，`factor_analyze` 保持原行为。

K 线工具 `market_bars` 复用标的对应引擎的行情存储及主连修复、派生周期聚合，登录用户可读已采集行情，无需先添加自选，不启动采集或补历史。参数示例：

```json
{"symbol":"SSE.000852","duration":300,"start_date":"2026-10-19","end_date":"2026-10-23","order":"asc","limit":100}
```

只查一天时仅填 `start_date`，默认 `end_date` 同一天；均为北京时间自然日，按 K 线起始时间筛选，期货夜盘自然日不等于交易日。省略日期默认读取最新 100 根，`order` 默认 `desc`，每页 1–500 根。返回 `bars`、`count`、`has_more`、`next_cursor`；翻页时将 `next_cursor` 作为 `cursor`，保持其他条件不变，末页游标为 null。行情先按标的及范围筛选再分页；3 分钟/月线保留完整聚合周期。没有数据返回空列表，成交额缺失不推算。沿用通用工具结果展示和现有行情连接配置，无需新增专属渲染器或后台配置；取消查询立即返回“用户中止了操作”。

版本效果对比：先用 `backtest_list` 找到同一策略各版本已完成的普通回测，调用 `backtest_compare({"run_ids":["版本1回测ID","版本2回测ID"]})`，每个版本选一条，第一条作为差值基准，支持多个版本。返回 `metrics`（总收益、年化、回撤、夏普、胜率、PF 等）、`yearly`、`monthly` 及可直接阅读的中文 `description`；每项含原值、相对基准的差值和描述。结构化收益率及其差值使用小数比例，描述用百分比/百分点；点数回测使用点，不转换成资金收益率。年度/月度直接采用原回测报告，按交易日所属期间对齐，不把月收益率相加作为年收益率；缺失期间为 null，首尾部分年/月不折算成完整期间。

对比同时返回版本、源码/结果哈希、实际回测配置、指标口径说明和观测范围。标的、区间、周期、引擎、交易规则或成本等条件不同，或权益观测覆盖不同/缺失，会提示并停止相关排名；参数差异单独说明。`comparable` 仅表示已记录的设置和权益观测覆盖一致，不证明底层行情快照完全相同。资金和点数结果不能混比，不同策略、同版本多条记录、未完成/失败任务和调优训练结果不用于版本对比；调优后可按选定参数单独运行普通回测。工具只读已有产物，无需新增后台配置或专属渲染器，沿用通用工具结果展示；中止读取立即返回“用户中止了操作”。

内置回测只需 `version_id`、`symbol`、`start`、`end`、`rules`，策略归属由版本自动确定；仍兼容可选 `strategy_id` 并校验归属。`backtest_start.parameters` 覆盖固定版本的同名参数。默认使用 1 分钟 K 线、初始资金 100 万、滑点 1 tick、参与率 10%、年化交易日 252，均为可覆盖的研究假设；乘数、保证金、手数、T+1 和手续费规则必须明确提供。`rules.fees.mode` 可选 `fixed`（按手／股固定金额）、`rate`（按成交额比例）、`combined`（两者叠加，省略时沿用历史口径）；页面新建回测默认选择固定模式，最低手续费与卖出税费在所有模式下生效。日期使用 UTC epoch 秒。工具参数保持简单，实际保存和回测仍执行后端校验；参数错误会返回具体字段或错误码。结果明细每页固定 50 条，用 `next_offset` 继续。数据缺失、执行错误和无成交保留为实际结果，不会被当作验证成功。

新增可选的 `backtest_engine="tqsdk"`：使用 **TqBacktest + TqSim** 回测单个期货实际合约，沿用现有策略接口、报告和交易行情回放。不传该字段仍使用内置回测。该模式直接读取天勤历史行情，支持手动输入已到期合约，需配置天勤账号与对应历史数据权限；不依赖 ClickHouse 已采集的行情，但队列与回测产物仍保存到 ClickHouse。可选 `tq_options.commission_per_lot`、`margin_per_lot` 按手覆盖费用和保证金，留空继承插件默认手续费与保证金（插件未设置时使用天勤默认）；`rules` 与成交量参与率不适用。首版不支持主连、股票、点数回测或调优。撮合、止盈止损、快照与限制详见 [SDK 天勤历史回测说明](sdk/README.md#天勤历史回测)。

资讯查询无需策略指南：`news_search` 可直接留空查看最新资讯，或传 `query` 和可选行业名称/`industry` key，每页 20 条，用 `next_cursor` 继续。把返回的资讯 `id` 传给 `news_read.article_id` 读取正文；返回原文链接、来源、发布时间、采集时间及正文状态，不触发额外抓取。引用时区分发布时间与采集时间，说明正文缺失、截断或同步关闭的限制。

工具以当前消息作者的可信 `userId` 校验登录、记录创建者或任务提交者，每次执行检查账号和插件状态；策略和关联回测共享访问；Python 回测沿用 HTTP 接口的管理员限制，并重新查询账号角色。工具自动出现在后台工具配置中，可单独启停；聊天使用已有通用工具结果及原生后台任务展示。中止工具读取会立即返回“用户中止了操作”；前台阻塞调用被中止时会取消对应回测；已派发的原生后台任务不受前台对话中止影响，需通过后台任务入口或 `backtest_cancel` 明确取消。提交过程中延迟写入的任务会在检测到中止后补充取消。数据库写入如已提交仍可能保留，恢复操作前应重新读取状态。

### 工具输入参数完整说明

模拟账户支持两个手动交易工具。

- `paper_order` 指定 `group_id`。立即买入传 `action="buy"`、实际标的 `symbol` 和 `quantity`。离场传 `action="close"` 和持仓的 `entry_id`，可传 `quantity` 部分离场，省略则全部离场。重试同一笔委托可复用 `order_id`（UUID）。国内股票按股、期货与期权按手。加密账户用 USDT 结算。现货使用 `BINANCE.BTCUSDT`，USDT 永续使用 `BINANCE.BTCUSDT-PERP`，数量按基础币填写。永续支持 `short` 开空和委托参数 `leverage`（模拟范围 1–20）。手续费按完整名义成交额计收，保证金按开仓杠杆锁定。
- `paper_positions` 默认查询模拟交易页选中的个人账户，可传 `group_id` 指定其他个人模拟账户。返回每笔持仓的成本均价、剩余数量、最新报价及时间、浮动盈亏和收益率，以及账户权益、可用资金、已实现盈亏和累计手续费。金额单位见 `currency`（CNY 或 USDT），`return_pct` 为百分数。缺少持仓估值时，对应盈亏和账户总估值为 `null`。

临时模拟策略通过 `paper_strategy_guide` 读取脚本接口，`paper_strategy_list` 查询账户与当前注册，`paper_strategy_create` 绑定指定账户和创建线程，`paper_strategy_stop` 立即停止。脚本监听缓存行情、提交方向信号，国内账户由 SDK 智能选约，加密账户直接交易信号指定的现货或永续，成交与持仓计入账户。完整示例见 [临时模拟交易脚本](sdk/PAPER-SCRIPTS.md)。

以下工具由 `mastra/index.ts` 注册，省略公共 ID 前缀 `plugin_vibe_quant_`。`?` 表示可省略，`=值` 表示省略时的默认值；`object` 表示 JSON 对象。标记必填以工具输入为准，额外业务校验见下文。所有工具都要求登录、账号可用且插件启用；`sql_query`、`backtest_start`、`backtest_optimize`、`factor_save`、`factor_publish`、`factor_analyze` 另要求管理员。

| 工具 | 输入参数 | 解析与行为 |
| --- | --- | --- |
| `sql_query` | `sql: string`，`save_path?: string` | 使用插件 ClickHouse 账号执行单条只读 SQL，默认库为量化主库，返回列名、类型和数据行。用 `SELECT database, name FROM system.tables WHERE database IN ({market_db:String}, {news_db:String}) ORDER BY database, name` 列出主库和资讯库的表。直接输出最多 4000 字符，截断时返回 `truncated: true` 和预览。传相对路径（例如 `reports/prices.csv`）即可将完整结果写入工作区。按扩展名识别 JSON 或 CSV，缺少扩展名或其他格式会报错。JSON 包含列名、类型与数据行，CSV 含表头。导出返回文件路径、短样例、字节数和 ClickHouse 报告的行数。 |
| `strategy_guide` | `{}` | 读取 SDK、Python 模板、回调签名和执行权限；编写策略前调用 |
| `instrument_search` | `query: string=""`；`symbol?: string` | 有非空 `symbol` 时精确读取，忽略 `query`；否则按关键词搜索所有已启用行情引擎的目录，不提供完整费用规则 |
| `strategy_list` | `query: string=""`；`offset: integer=0` | 按名称/描述筛选，offset ≥ 0，每页 50 条，返回 `next_offset` |
| `strategy_read` | `strategy_id: string`；`version_id?: string` | 读取当前草稿与 revision；指定版本时额外返回该版本，并校验属于同一策略 |
| `strategy_create` | `name: string`；`source: string`；`parameters: object={}`；`description: string=""`；`enabled: boolean=true` | 保存完整 Python 源码，不执行；名称去除首尾空白后 1–100 字符，源码 1–60000 字符，描述最多 2000 字符 |
| `strategy_update` | `strategy_id: string`；`revision: number`；`name?: string`；`description?: string`；`enabled?: boolean`；`source?: string`；`parameters?: object` | revision 必须匹配刚读取的值；省略的字段保留，source/parameters 整体替换；拒绝未声明字段；保存约束同创建 |
| `strategy_versions` | `strategy_id: string` | 返回不可变版本摘要及参数，源码需通过 `strategy_read` 读取 |
| `strategy_publish` | `strategy_id: string`；`revision: positive integer`；`note: string=""` | note 最多 2000 字符；固定当前草稿，返回 `strategy.revision` 与 `version.id`，不启动回测 |
| `backtest_start` | 见“回测公共参数” | 默认前台阻塞；显式 _background 启用原生后台；终态返回策略指标 |
| `backtest_optimize` | 回测公共参数 + `optimization: object` | 默认前台阻塞；显式 _background 启用原生后台；成功后创建调优版本并完成一次普通回测，返回记录 ID 与指标 |
| `backtest_list` | `strategy_id: UUID`；`before?: UUID` | 最近 30 条普通回测；before 传上一页最后一条 ID，返回 `next_before`；不含调优记录 |
| `backtest_status` | `run_id: UUID`；`wait: boolean=false` | 默认读取一次当前状态与 `terminal`；wait=true 最多等待 10 秒或至结束；queued/preparing/running 为进行中，completed/failed/cancelled 为终态 |
| `backtest_result` | `run_id: UUID`；`section: enum="summary"`；`offset: integer=0` | section 可为 summary/trades/orders/fills/signals/logs/equity_curve/risk_levels/optimization_trials；offset ≥ 0，明细每页 50 条；summary 含指标、年/月收益、数量与最近 20 条日志；未产生报告时 `result=null` |
| `backtest_compare` | `run_ids: string[]` | 同一策略至少两个不同版本的已完成普通回测，各版本选一条，第一条为基准；去重后校验；不接受调优训练结果，配置/覆盖不同会提示并停止相关排名 |
| `backtest_cancel` | `run_id: UUID` | 排队任务立即取消，运行任务提交取消请求后由 Worker 停止；可继续查询确认终态 |
| `news_search` | `query: string=""`；`industry?: string`；`cursor?: string` | 搜索已采集标题/摘要；industry 接受行业名称或返回的 key，cursor 原样传回 `next_cursor`；每页 20 条 |
| `news_read` | `article_id: string` | 读取已存正文、来源及完整性状态，不触发新抓取 |
| `factor_guide` | `{}` | 读取因子 SDK、Python 模板和执行权限 |
| `factor_read` | `factor_id?: string`；`version_id?: string`；`analysis_id?: string`；`group_id?: string`；`query?: string` | 优先级 analysis_id → version_id → factor_id → 列表；列表才应用 group_id/query，最多返回 100 条并标记 truncated；factor_id 返回草稿、版本目录和分析记录 |
| `factor_save` | `name: string`；`source: string`；`description: string=""`；`enabled: boolean=true`；`parameters: object={}`；`group_id?: UUID`；`factor_id?: string`；`revision?: number` | 不传 factor_id 创建；更新必须传 factor_id 及正整数 revision。源码和参数整体替换，name/source 始终必填；省略 description/enabled/parameters 会采用默认值；group_id 省略时保留原分组，新建归入未分组。名称/描述/源码长度约束同策略 |
| `factor_publish` | `factor_id: string`；`revision: number`；`note: string=""` | revision 必须匹配；先校验 Python 入口，再发布不可变版本；因子必须启用 |
| `factor_analyze` | `factor_id: string` + 见“因子分析参数” | 同步执行分析；AbortSignal 会中止任务 |

#### 回测公共参数

`backtest_start` 与 `backtest_optimize` 共用下表。即使页面有主版本，工具调用仍必须明确传入不可变 `version_id`。

| 参数 | 类型、必填与默认值 | 含义与校验 |
| --- | --- | --- |
| `version_id` | 必填 string，后端校验 UUID | 已发布策略版本 ID |
| `strategy_id` | 可选 string | 省略时由版本推导；提供时必须匹配版本归属 |
| `symbol` | 必填 string | 标准标的代码，仅字母/数字/下划线/点/@/短横线，长度 1–100 |
| `start`、`end` | 必填 number | UTC epoch **秒**，后端要求正整数；end > start，跨度最多 10 × 366 天；中文日期按 Asia/Shanghai 转换 |
| `backtest_engine` | 可选 builtin/tqsdk，缺省 builtin | builtin 使用已采集数据；tqsdk 使用 TqBacktest + TqSim |
| `tq_options` | 可选 object | `commission_per_lot?: number ≥ 0`（元/手）、`margin_per_lot?: number > 0`（元/手）；覆盖插件配置，再回退到 TqSim 默认 |
| `duration` | number=60 | 仅 60/180/300/900/1800/3600/86400，单位秒 |
| `initial_cash` | number=1000000 | 初始资金，必须 > 0；点数模式内部固定为 1 |
| `parameters` | object={} | 合并到固定版本参数中，同名字段覆盖 |
| `rules` | 条件必填 object | 内置资金回测必填；点数与天勤模式可省略，具体字段见下表 |
| `execution_model` | 可选 actual_contract/continuous_price/points，缺省 actual_contract | 实际历史合约 / 主连价格模拟 / 固定 1 单位点差；continuous_price 仅用于 `KQ.m@` 主连 |
| `point_cost` | number=0，≥ 0 | 每次开仓或平仓成本，单位点；仅点数模式适用 |
| `slippage_ticks` | number=1，≥ 0 | 滑点 tick 数 |
| `participation_rate` | number=0.1，0 < 值 ≤ 1 | 内置资金撮合的成交量参与率；点数和天勤模式内部固定为 1 |
| `annualization` | integer=252，1–366 | 年化交易日数；点数模式固定为 252 |
| `risk_free_rate` | number=0 | 无风险收益率，小数比例；点数模式固定为 0 |
| `benchmark_symbol` | string/null=null | 基准标的；天勤模式只能为空或与 symbol 一致 |
| `calendar` | 可选 `Record<YYYY-MM-DD, boolean>` | 交易日覆盖；天勤模式不支持 |

`rules` 的所有下列字段均需提供，只有 `fees.mode` 可省略；两个平今字段可以显式传 `null`。

| 字段 | 类型与约束 | 含义 |
| --- | --- | --- |
| `multiplier` | number > 0 | 合约乘数；股票内部固定为 1 |
| `margin_rate` | number，0 < 值 ≤ 1 | 保证金率；股票内部固定为 1 |
| `lot_size` | positive integer | 最小交易数量单位 |
| `t_plus_one` | boolean | 是否启用 T+1 |
| `fees.mode` | 可选 fixed/rate/combined | 固定费用 / 成交额比例 / 两者叠加；省略沿用历史组合口径 |
| `fees.per_unit` | number ≥ 0 | 每手/股固定手续费 |
| `fees.rate` | number ≥ 0 | 成交额手续费率，小数比例 |
| `fees.minimum` | number ≥ 0 | 最低手续费 |
| `fees.close_today_per_unit` | number ≥ 0 / null | 平今每单位手续费覆盖，null 沿用普通值 |
| `fees.close_today_rate` | number ≥ 0 / null | 平今比例手续费覆盖，null 沿用普通值 |
| `fees.sell_tax_rate` | number ≥ 0 | 卖出税率，小数比例 |

天勤回测只接受 CFFEX/SHFE/DCE/CZCE/INE/GFEX 的单个实际期货合约（包括已到期合约），须配置天勤凭据；不支持主连、股票、点数、调优和自定义日历。点数模式忽略资金、保证金、乘数、成交量和 T+1。普通回测与调优共用持久化队列，HTTP 提交接口返回任务 ID 和 `queued` 状态；Agent 工具在后台等待结束后返回指标，不限制同一提交者的排队数量；每个 Worker 一次执行一个任务，按提交时间领取对应引擎的任务，排队中可取消。工具描述要求 end 不晚于当前时间，但当前 `parseBacktestConfig` 只校验正整数、先后顺序和十年跨度，没有单独校验未来时间。

#### 调优参数 optimization

| 字段 | 类型、默认值与限制 | 含义 |
| --- | --- | --- |
| `search_space` | 必填 object，1–30 个参数 | key 为策略参数名（1–100 字符），value 为下面的搜索分布 |
| `metric` | enum="sharpe" | 资金模式支持 sharpe/total_return/annual_return/max_drawdown/sortino/calmar/profit_factor；点数模式仅支持 total_points/max_drawdown_points/profit_factor，需显式选择匹配目标 |
| `n_trials` | integer=30，1–200 | 最多试验次数 |
| `timeout_seconds` | integer=0，0–3600 | 调优搜索预算，单位秒；0 表示不限时 |
| `seed` | integer=42，0–4294967295 | TPE 随机种子 |
| `min_trades` | integer=1，≥ 1 | 试验有效所需的最低交易数 |
| `validation_start` | 可选 positive integer | UTC epoch 秒，严格位于 start/end 之间；后段作为独立验证 |

搜索分布为三选一：`{ type: "int", low: integer, high: integer, step?: positive integer, log?: boolean }`；`{ type: "float", low: number, high: number, step?: positive number, log?: boolean }`；`{ type: "categorical", choices: (string|number|boolean|null)[] }`。high ≥ low；对数搜索 low > 0，不能同时指定 step（整数 step=1 除外）；choices 为 1–100 项。不得搜索 `symbol`、`duration`、`execution_model`、`__proto__`、`constructor`、`prototype`。回撤目标最小化，其余目标最大化。

#### 因子分析参数

| 字段 | 类型、默认值与限制 | 含义 |
| --- | --- | --- |
| `factor_id` | 必填 string | 因子 ID |
| `version_id` | UUID/null=null | 固定版本；省略或 null 使用当前已保存草稿 |
| `symbols` | 必填 string[]，3–50 个，不重复 | 期货合约；数量不能少于 groups |
| `start`、`end` | 必填 YYYY-MM-DD | 与回测工具的 epoch 秒不同；end > start，最多十年 |
| `holding_days` | integer=5，1–60 | 持有天数 |
| `groups` | integer=5，2–10 | 横截面分组数；默认 5 组时至少需要 5 个合约 |
| `direction` | 1/-1，默认 1 | 因子方向 |

参数定义来源：`mastra/tools/{strategies,backtests,backtest-compare,news,factors}.ts`，后端约束来源：`server/strategies/{schema,optimization}.ts` 和 `server/factors/schema.ts`。

```sh
node --import tsx --test plugins/vibe-quant/tests/quant-agent.test.ts
node --import tsx --test plugins/vibe-quant/tests/backtest-background.test.ts plugins/vibe-quant/tests/backtest-timeout.test.ts plugins/vibe-quant/tests/market-bars-tool.test.ts
# 使用上述隔离测试数据库和插件 Python 环境，验证工具到真实回测的完整链路
QUANT_STRATEGY_INTEGRATION=1 node --import dotenv/config --import tsx --test plugins/vibe-quant/tests/quant-agent.test.ts
```

行情策略现在可选择 TqSim：历史使用 TqApi + TqBacktest + TqSim，随后切换为 TqApi + TqSim 并持久化模拟账户及成交。添加策略时可编辑自动填充的计算标的，将信号绑定到其他标的图表。原生绩效直接使用天勤指标，详见 [行情 TqSim 模拟引擎](sdk/README.md#行情策略的-tqsim-模拟引擎)。
