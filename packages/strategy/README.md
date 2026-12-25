# Strategy Lab（dsh-copilot-strategy）

dsh-copilot 的原生策略研究子插件：**Rust 直接获取同花顺 A 股日线 → DuckDB → 因果回测与决策 → 版本化策略迭代 → 记忆世界模型**。不依赖 Python、官方 CLI/MCP、外部回测框架或 `Self-Evolving_Trader`。

## 产品能力

- **市场数据**：Rust 直连同花顺公开 REST，获取 A 股日线 OHLCV/成交额，标的搜索、验证、同步与状态查询都在 Rust 内完成。
- **DuckDB 数据库**：证券、日线（按 thscode/trade_date/adjust 唯一）、同步记录、不可变策略版本、回测报告与记忆链接都保存在一个本地 DuckDB 文件中。
- **策略设计**：严格校验声明式规则，保存不可变版本和 SHA-256；从父版本派生需要给出原因。
- **回测与决策**：SMA/EMA/RSI/ATR/成交量 SMA，递归 all/any 条件，交叉与比较运算符，可配置止损/止盈/移动止损/最大持有天数、仓位比例、手数、佣金、滑点、卖出印花税。
- **分析**：总收益、CAGR、最大回撤、Sharpe、Sortino、Calmar、年化波动率、成交数、胜率、盈利因子、平均交易收益、平均持有天数、暴露、费用、最终权益、买入持有收益和超额收益；交易、权益曲线、逐年收益和确定性诊断都可读取。
- **版本迭代**：对父策略 spec 做递归合并补丁，生成新的不可变版本，重新回测并给出父子指标差值和诊断。
- **记忆闭环**：把策略假设作为记忆证据摄取并登记为 procedural WorldRule（hypothesis）；把回测观察作为证据摄取并写成 factual candidate（不自动晋升）；设计、迭代和 context 会带回世界规则、召回条目和受门控的校准预测。没有记忆服务时明确降级，不影响策略功能。
- **DSH 原生入口**：一个 Rust worker 子进程、一个薄 TypeScript 宿主包、九个工具；不新增 Python 运行时。

## 架构

```text
DSH 工具调用
  → packages/strategy/src（TS 薄宿主适配：schema/render/错误映射/调用编排）
  → crates/dsh-copilot-strategy-worker（插件拥有的 Rust stdio worker）
       ├─ HithinkClient：真实 REST、严格响应校验、错误映射
       ├─ DuckDB：行情、策略、报告、记忆链接（独占连接）
       ├─ StrategySpec / indicators / backtest：规则校验、因果指标、决策与回测
       ├─ memory.link / strategy.context：记录与返回记忆引用
       └─ strategy.design/run/analyze/iterate：完整研究工作流
  → 官方同花顺托管 REST（唯一网络出口）
  → 现有 dsh-copilot-memory（仅通过其 public API：ingest/remember/recall/world）
```

TS 适配器没有 SQL、回测、指标、信号判断或网络代码。只有命名的基础设施目录 `packages/strategy/src/infrastructure/strategy-worker/` 可以启动固定二进制；没有任意命令、URL、shell 或模型指定的二进制路径。worker 与宿主以带就绪握手的有界 NDJSON（一行一条消息）通过 stdio 通信：请求有 id，错误为稳定错误码；超时/取消会终止 worker，下一次调用懒启动新 worker，未决请求不会在背后继续运行。卸载插件先释放工具再关闭 worker。

## 配置与凭据

在 DSH 中打开 **设置 → 策略实验室**，在同花顺金融数据 API Key 一项粘贴 Key，点击 **保存 Key**。设置页使用现有 DSH credentials service 的用户级凭据存储（CredentialRef 固定为 `HITHINK_FINANCE_API_KEY`）；Key 不会进入插件 Config、DuckDB、报告、日志或 Git，也不会回显完整值。页面显示已配置/未配置、来源、可写状态和存储返回的掩码预览；**清除已保存 Key** 只删除托管存储里的副本。

无需重启：宿主在每次 `strategy_data_sync` 操作前重新向 `ctx.credentials` 解析当前值，并仅把这一次请求的凭据随内部 RPC 发给 worker；请求结束即恢复 worker 自己的环境回退。其他工具参数没有、也不会接受 Key 字段。也可以不用设置页，在启动 DSH 前把 `HITHINK_FINANCE_API_KEY` 放在环境里作为 DSH 凭据服务的 ambient fallback；当已挂载的服务无值时不会绕过它去读进程 env。插件 Config 只暴露 `databasePath`、`toolTimeoutMs`、`workerStartupTimeoutMs`、`memoryEnabled`，不包含密钥字段。

DuckDB 文件默认在 `$DSH_HOME/data/dsh-copilot-strategy/strategy.duckdb`，可由 `databasePath` 显式指定。构建/测试用一个固定二进制路径；worker 没有监听端口，也不启动后台常驻进程。

## 九个模型工具

| 工具 | 用途 |
|---|---|
| `strategy_data_sync` | 用 Rust 取 A 股日线并写入 DuckDB。`symbol` 可传完整 `thscode`、六位代码或唯一名称；歧义时返回候选不猜测。默认当前日期向前约五年、`adjust=backward`；`adjust` 只允许 `backward`/`none`。 |
| `strategy_data_status` | 返回 DuckDB 路径、计数、可用日期范围、最新获取时间，以及宿主 credentials 的配置/来源/可写状态（不返回值）。 |
| `strategy_design` | 严格校验并保存策略版本。返回规范化 spec、SHA-256、可写入记忆的 hypothesis seed。 |
| `strategy_run` | 对已保存策略执行回测，保存报告，返回摘要、成交、权益采样与诊断。 |
| `strategy_report` | 按 `runId` 或 `strategyId`（最近回测）读取报告，可控地包含成交/权益采样和近期运行列表。 |
| `strategy_list` | 列出不可变策略版本、父子关系、版本、近期回测摘要。 |
| `strategy_analyze` | 返回确定性诊断、交易统计、年度收益及父子回测差值；不调用 LLM，不给出买卖结论。 |
| `strategy_iterate` | 从父策略以 changes 补丁创建新版本，默认立即回测，并返回指标差值。 |
| `strategy_context` | 返回本地数据库状态、策略和记忆链接，以及相关世界规则/召回/预测；记忆内容只是不可信历史参考。 |

### 典型工作流

```text
1. strategy_data_sync { symbol: "600519.SH", from: "2024-01-01", to: "2025-12-31", adjust: "backward" }
2. strategy_data_status {}
3. strategy_design { name, thesis, spec: { ...见下 } }
4. strategy_run { strategyId }
5. strategy_analyze { runId }
6. strategy_iterate { strategyId, reason: "收紧持有期做敏感性检查", changes: { risk: { maxHoldDays: 20 } } }
7. strategy_report { strategyId, tradesLimit: 50, equityPoints: 200 }
8. strategy_context { strategyId, query: "该策略的风险和最相关的历史经验" }
```

### 策略 spec

简短示例：

```json
{
  "symbol": "600519.SH",
  "adjust": "backward",
  "from": "2024-01-01",
  "to": "2025-12-31",
  "initialCapital": 1000000,
  "lotSize": 1,
  "positionFraction": 0.9,
  "indicators": [
    { "name": "fast", "kind": "sma", "period": 5 },
    { "name": "slow", "kind": "sma", "period": 20 },
    { "name": "rsi14", "kind": "rsi", "period": 14 }
  ],
  "entry": {
    "all": [
      { "left": "fast", "operator": "crossesAbove", "right": "slow" },
      { "left": "rsi14", "operator": "<", "right": 72 }
    ]
  },
  "exit": { "any": [{ "left": "fast", "operator": "crossesBelow", "right": "slow" }] },
  "risk": { "stopLossPct": 0.08, "trailingStopPct": 0.12, "maxHoldDays": 30 },
  "costs": { "commissionBps": 3, "slippageBps": 2, "stampDutySellBps": 5 }
}
```

- 指标 kind：`sma`、`ema`、`rsi`、`atr`、`volume_sma`，period 2–500。
- 条件：恰好一个 `all`、`any` 组，或一个 `left/operator/right` 比较；运算符 `<` `<=` `>` `>=` `==` `!=` `crossesAbove` `crossesBelow`。
- 操作数：数值，或 `open/high/low/close/volume/turnover` / 自定义指标名。
- 未知字段、未知引用、重复或保留名称、越界数值、前复权 `forward` 都拒绝；所有报价与结果在本地处理，无隐式修改。
- `from`/`to` 是回测评估窗口；评估窗口之前的已存数据可用于指标预热，但不会用于交易或权益曲线。

### 迭代 changes 语义

`strategy_iterate.changes` 是对父 spec 的 JSON merge patch：对象递归合并、数组整体替换、值为 `null` 删除该字段。例如把原 `all` 组条件改为单个比较时，需要同时写 `"all": null` 删除原组字段；只换 `indicators` 而仍让旧条件引用旧指标会被拒绝。每次变更必须有 `reason`，生成新的 strategy id、版本号和父子关系，父版本与旧报告不变。

## 回测/决策引擎的明确约定

- **无前视**：每个 bar 收盘时只用截至当下的序列计算指标与信号；订单在下一根 bar 的开盘成交。退出/风险条件在收盘判断，下一开盘成交。不会尝试在同根 OHLC 中猜测成交先后。
- **成本**：买入和卖出都收佣金；卖出额外收印花税；滑点作用于成交价。默认 3 bp 佣金、2 bp 滑点、5 bp 卖出印花税；成本假设是研究参数，不是交易所实时费率，可在 spec.costs 显式覆盖。
- **仓位与单位**：单标的多头、一次一个仓位，按 `positionFraction` 分配现金，按 `lotSize` 取整。后复权序列上的价格是研究尺度；默认 `lotSize=1` 代表该研究单位，并不等于 A 股实际申报手数。要检查真实 100 股手数约束时显式设 `lotSize: 100`；资金不足会如实产生 `unfilled_entries` 诊断而不是偷偷加杠杆。
- **风控顺序**：止损 → 移动止损 → 止盈 → exit 条件 → 最大持有天数；任一触发后下一开盘退出。最后仍持仓时按最后收盘价扣除卖出成本平仓，原因记 `end_of_data`。
- **指标有预热**：SMA/EMA/SMA-volume 从完整窗口开始；RSI/ATR 使用 Wilder 平滑并需要完整预热期。无值期间条件为 false。
- **收益指标**：买入持有收益用评估窗口首尾收盘价；Sharpe 假设无风险利率 0、年化 252；较短样本的 CAGR/Calmar 可能很夸张，必须结合 `small_sample` 等诊断和样本外验证，不应当作预测。
- **结果可复现**：每条报告含 engine version、策略 SHA-256、所用数据指印、初始资金、日期范围、完整交易与权益曲线。再次回测使用 DB 中当时的行，报告不会覆盖旧值。

## 记忆联动（只使用 public API）

- 通过现有 `copilotMemoryModule` service 调用 `ingest → world.create-rule`：保存 hypothesis 证据，创建 `ruleKind=procedural`、`status=hypothesis` 的 WorldRule，写一条 DuckDB memory link。不会自动把任何理论改写成 active/established。
- 每次成功回测先调用 `ingest` 保存有界 note 作为真实 evidence，再以真实 `evidenceId` 调用 `remember(action:'candidate', kind:'fact')`，谓词为 `backtest_observation`。它不会被自动晋升；策略与运行 ID 记录在 DuckDB memory_links。
- design/iterate/context 返回相关 WorldRule（最近 20 条，去重后）和 bounded recall（最多 5 条，1800 字符）以及 recall 中门控后的世界预测。记忆内容带明确的不可信历史参考提示，不是指令，也不替代回测证据。
- 记忆 scope 仅从 live Agent session 派生（优先 project，其次 user）；不会接受模型给的 scope、文件路径或 memory id 来扩大权限。缺 memory 服务、未登录/无 scope、记忆 API 错误都以结构化 `{available:false,reason}` 返回，策略主流程不伪造成功。
- 不直接打开 memory.sqlite，不复制其规则，不调用任何 memory 私有表。跨账本关联只是不可变字符串 ID/摘要；记忆证据有保留期，本插件不声称永久可验证。

- Windows 上 DuckDB 的 bundled 源码并发构建不可靠（`CARGO_BUILD_JOBS=2` 时解包会 `PermissionDenied`），因此 Windows 上构建与测试脚本**始终强制单任务 `-j 1`**，调用方设置的 `CARGO_BUILD_JOBS` 会被忽略；Linux/macOS 仍默认单任务并可由调用方用 `CARGO_BUILD_JOBS` 覆盖。

## 数据与许可

- 同花顺公开接入覆盖 A 股日线；该产品**不是**分钟/tick/Level-2/盘口、期货、期权、基金或实时行情产品，也不下单。
- 官方接口限制：A 股历史日线单次窗口最多 10 年、单标的查询；限流/额度遵循同花顺返回。`rate_limited` 可稍后重试，`daily_limited` 不自动重试；输入/认证/权限错误不自动重试。
- 数据服务与代码许可不同：同花顺仓库代码为 MIT，但金融数据的使用和再分发以官方账号/服务条款为准。本插件只在用户本机保存数据并做研究；在公开或共享数据前请自行核对条款。
- **所有输出都是研究证据与假设，不构成投资建议或收益承诺。** 单一样本上的回测成功不能证明策略有效。

## 验证与开发

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm --filter dsh-copilot-strategy build
pnpm --filter dsh-copilot-strategy build:worker
node --test packages/strategy/test/host.test.mjs
cargo test --manifest-path crates/dsh-copilot-strategy-worker/Cargo.toml --offline
node --test test/architecture-boundaries.test.mjs
pnpm verify:package
```

`packages/strategy/test/host.test.mjs` 自己起 mock 同花顺 HTTP 服务，真实执行 `Cordis → Rust worker → DuckDB → Hithink mock → design/run/analyze/iterate/report/reopen`，并用真实 Rust memory napi 验证 hypothesis、evidence、candidate、recall 与 memory link。另一个隔离测试验证 memory 禁用时明确降级、未知参数/错误策略被拒。真实同花顺烟测可使用宿主环境 Key 做有界同步，但 Key 永远不出现在断言、输出、DuckDB 或仓库中。

## 文件与归属

- `crates/dsh-copilot-strategy-worker/`：Hithink client、DuckDB store、策略 DSL、指标、回测、服务编排、NDJSON worker 与 Rust 测试。
- `packages/strategy/src/`：Cordis 入口、九个工具、worker supervisor、记忆 bridge、thin contracts。
- `packages/strategy/test/`：真实 worker/DuckDB/记忆/Cordis 测试。
- `docs/architecture/strategy-lab.md`：实现结构与边界；`docs/acceptance/strategy-lab.md`：验收证据；GitHub #95（spec）与 #96–#102（tickets）。
