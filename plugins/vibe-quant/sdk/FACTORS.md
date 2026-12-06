# Python 期货与加密货币因子

可选模型因子见 [Kronos 概率因子](KRONOS.md)：使用本地固定权重，将独立预测路径转换为看涨/看跌概率。

因子库与策略库一样保存在 ClickHouse，共享给已登录用户。修改、发布及运行因子需要管理员权限，Python 进程隔离不等于安全沙箱。支持国内期货（实际合约和 `KQ.m@` 主连）、Binance USDT 现货（`BINANCE.BTCUSDT`）和 USDT 永续（`BINANCE.BTCUSDT-PERP`）。三类市场分别分析，不能混池。

```python
from quant_sdk import Factor

class MovingAverageDistance(Factor):
    def lookback(self, params):
        return int(params.get('window', 20))

    def compute(self, bars, params):
        average = sum(bar.close for bar in bars) / len(bars)
        return bars[-1].close / average - 1 if average else None
```

- 每个脚本只定义一个具体 `Factor` 子类。`lookback(params)` 返回 1–500 的整数，默认 100。
- `compute(bars, params)` 收到同一合约、同一周期的已收盘 `quant_sdk.Bar` 元组，按时间升序排列，长度恰为 lookback。字段包括 open/high/low/close/volume/time/end_time/trading_day/symbol/duration。
- 返回有限数值或 `None`；历史条数不够时 SDK 自动返回 `None`。不要返回字符串、布尔值、NaN 或无穷值。
- compute 应为纯函数。不要依赖调用次数、可变实例状态、当前机器时间或外部文件，不访问网络、环境变量或进程；仅使用标准库和 quant_sdk。分析和策略使用相同 evaluate 路径。
- 因子默认参数随版本固定。修改草稿不会更改已发布版本，停用也不会使已有固定版本失效。

## 策略调用

将上面的示例以“均线偏离度”为名称保存并发布，策略中就可以写 `load_factor("均线偏离度")`。因子名称和因子 ID 都指向本次运行开始时的最新已发布版本。需要跨运行固定某一版时，传该版本的 ID。因子间引用使用同样的字符串字面量写法。

创建或改名时，名称在整个因子库中查重，忽略首尾空格和大小写。内置库中有同名公式时，用库名限定，例如 `load_factor("WorldQuant Alpha101/ALPHA001")`。已有同名的自定义因子可通过因子 ID 区分。

主机会收集脚本中直接调用 `load_factor` 的字符串字面量，递归保存实际版本、引用名称、源码和默认参数。本次运行使用同一份 `factor-library.json` 快照，回测产物的 `manifest.factor_versions` 也会记录这些版本。动态拼接、变量引用和循环依赖均不支持。

```python
from quant_sdk import Strategy, load_factor

class FactorStrategy(Strategy):
    def on_start(self, ctx):
        self.factor = load_factor("均线偏离度")
        ctx.data.subscribe(ctx.params['symbol'], ctx.params.get('duration', 86400))

    def on_bar(self, ctx, bar):
        if not bar.is_final:
            return
        value = self.factor.value(ctx, bar.symbol, bar.duration, window=20)
        if value is not None:
            ctx.log("因子值", value=value)
            # 根据用户指定的交易和风控规则处理 value。
```

`value` 从 `ctx.data.history` 读取当前策略时钟可见的已收盘 K 线。未覆盖的参数使用版本默认值，history_limit 不得小于 lookback；须订阅对应周期并提供足够预热历史。兼容内置回测、调优、TqSdk 回测、实时监控与历史回放。独立 SDK 运行时需自行提供相同格式的因子快照，或将 Factor 类直接放进脚本并实例化。

## 因子分析

至少三个标的，数量不小于分组数。只使用已经采集的基础 K 线，最多预热 500 根，只计算已收盘的 K 线。工具参数 `duration` 单位为秒，可选 60、180、300、900、1800、3600、86400，默认为日线。历史参数 `holding_days` 在所有周期均表示 K 线根数。盘中分析的起止日期可以相同，日期包含首尾。所有窗口以所选周期为单位，切换周期会改变原日线公式的含义。

- 国内期货按中国交易日历和 15:00 日线收盘，盘中夜盘归入下一交易日。年化使用 252 × 样本内日均 K 线数。
- Binance 全年连续交易，现货以北京时间零点切日，永续以 UTC 零点切日。年化使用 365 × 86400 / duration。真实 VWAP 按币安报价资产成交额除以基础资产成交量计算，缺成交额或零成交量时留空。国内期货不套用这个单位换算。
- 加密货币分组有四个时序因子，可用 `load_factor("加密货币/主动买卖比")` 等名称调用。主动买卖比取双方主动成交数量之比。其余三项选择永续合约，资金费率取收盘前 24 小时内最近一次实际结算费率，持仓量变化率取收盘持仓量相对上期的变化（最低 5 分钟，历史约一个月），现货永续基差率取永续收盘价除以同一时刻的现货价再减 1。
- 上述四项在分析、内置回测、回放和监控中按需通过配置的币安代理请求公开数据。策略以主标的和所选信号周期为准。缺失字段不会用价格代理。独立 SDK 需要自行向 Bar 提供 funding_rate、open_interest、taker_buy 或 spot_close。

- 信号为当前 K 线收盘因子，远期收益为下一根开盘到持有 H 根之后的开盘价格变化。
- IC 为每个时点的横截面 Pearson 相关系数，Rank IC 对并列值取平均排名；衰减展示不同持有期。IC 序列使用重叠窗口，t 值未修正自相关，缺少有效样本时显示空值。
- 调仓从第一个共同有效信号开始每 H 根调仓一次，不重叠。分组按方向调整后的因子从低到高排序，组内等权；并列值按合约代码排序。未来行情缺失时整期跳过，不能按未来是否有行情筛选合约。
- 多空组合是 50% 做多最高组、50% 做空最低组，总名义敞口为 1。收益复利累计，年化按对应市场和有效持有区间估计。净值在调仓点采样，回撤不含持有期内及盘中波动。换手率为两次等权目标权重差绝对值之和的一半，不计首次建仓，也不是考虑价格漂移后的实际成交换手。
- 分析不计手续费、滑点、资金费、保证金和主连换月执行成本，固定合约池未纠正幸存者偏差。结果是因子研究指标，不等于可执行策略回测。
- 分析记录保留当次源码、参数、哈希、配置和结果；行情使用当时最新修订的库内数据，再次运行可能因行情修订而变化。

## 分组与内置库

因子库以树状分组组织。未指定 `group_id` 的新因子及旧因子归入“未分类”。“未分类”、WorldQuant Alpha101、国泰君安、Qlib Alpha158、Qlib Alpha360、加密货币是固定分组，不能删除、改名或移动。管理员可创建多级自定义组、重命名和移动组；删除组及其子组后，因子归入“未分类”，代码、版本和报告保留。分组修改使用整个树的 revision 防止并发覆盖。

五套内置库包含 101 / 191 / 158 / 360 / 4 个公式。内置定义只读，已有 v1 固定版本，可直接分析，也可复制为自定义因子。详情展示原始公式、所需数据、预热条数、来源和原文歧义采用的解释。`factor_read` 支持 group_id/query 筛选，列表最多返回 100 条并返回 total/truncated；先按组缩小范围，再读取具体因子。

内置时序因子继承 `quant_sdk.alpha.ExpressionFactor`，适用前述 `value()` 调用。横截面因子需要固定标的池同一时点数据，不能以单合约时序排名替代；宿主分析会调用 `evaluate_panel`，独立 SDK 用法：

```python
factor = load_factor("WorldQuant Alpha101/ALPHA001")
# histories 的每个值都是按时间递增、只包含当前时钟已收盘 K 线的 Bar 列表。
# 不要传入未来数据。每个标的在同一周期只能有一根 K 线。
values = factor.evaluate_panel(histories)  # pandas.DataFrame：交易日或盘中开盘时间 × 标的
latest = values.iloc[-1]
```

基础行情提供 OHLCV 及已有成交额，币安可计算 VWAP。不会自动补齐行业分类、市值、基准指数或 MKT/SMB/HML。SDK Bar 可显式接收对应扩展字段，缺少公式所需数据会报错，不使用 OHLC 均价等代理。WorldQuant ADV 按论文取平均成交额。递推 SMA 使用最近 500 根固定预热窗口，首个有效输入初始化，标量与面板使用同一窗口。

完整来源、运算约定、勘误和验证范围见 [内置因子说明](../server/factors/builtins/README.md)。
