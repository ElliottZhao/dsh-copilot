# Strategy Lab：Rust 原生策略研究与记忆迭代

- 状态：已实现（2026-12-25）。规格 [#95](https://github.com/ElliottZhao/dsh-copilot/issues/95)，实现 tickets #96–#102。
- 上位约束：[ADR-0015](../adr/0015-host-agnostic-domain-seams-and-rust-core.md)。
- 用户文档与策略 DSL：[packages/strategy/README.md](../../packages/strategy/README.md)。

## 1. 产品边界

Strategy Lab 是 dsh-copilot 内的独立子插件，不是 Python 交易系统或官方同花顺插件的封装：

- A 股日线 OHLCV/成交额，Rust 直接请求 Hithink 公开 REST，落 DuckDB。
- 单标的多头、一次一个仓位；因果指标、收盘信号、次开盘成交、成本与风险退出、可复现回测。
- 策略定义是不可变版本；迭代产生新版本并给出父子指标差值。
- 策略假设与回测观察通过现有 memory 插件 public API 进入世界模型（WorldRule hypothesis、evidence、candidate），后续设计可召回。
- 不提供交易下单、短线逐笔/盘口、基金/期货/期权、Python 依赖或外部回测器。

## 2. 归属

| 位置 | 职责 |
|---|---|
| `crates/dsh-copilot-strategy-worker` | 唯一领域实现：Hithink client、DuckDB store、StrategySpec 校验、指标、回测/决策、分析、迭代、服务编排、stdio worker |
| `packages/strategy/src/contracts.ts` | 宿主侧错误/配置/常量；无 SQL/网络/领域状态机 |
| `packages/strategy/src/infrastructure/strategy-worker/supervisor.ts` | 唯一允许 spawn 的命名基础设施：固定打包二进制、有界 NDJSON、握手、超时/取消、关闭 |
| `packages/strategy/src/memory-bridge.ts` | 只通过 `copilotMemoryModule` 的 public API（ingest/remember/recall/world）做 scope 派生、证据摄取、候选、世界规则和上下文；不打开 memory.sqlite |
| `packages/strategy/src/tools.ts` | 九工具参数粗校验、worker 调用编排、记忆增强、内容渲染 |
| `packages/strategy/src/index.ts` | Cordis apply、Config、worker 生命周期、`copilotStrategyWorker` 与 `copilotStrategy` 服务、tools 注册 |
| 根 `cordis.patch.yml` / `package.json` | 注册 `dsh-copilot-strategy` 行、依赖、构建/测试脚本 |
| `scripts/release/*`, `scripts/acceptance/verify-package-contents.mjs` | 把 strategy worker 纳入签名、tarball、打包内容断言 |

TS 适配器没有任何 SQL、回测、指标或策略规则，也未引入 SQLite。`test/architecture-boundaries.test.mjs` 扫描除命名基础设施之外的 `packages/strategy/src`；基础设施自身也通过无业务 SQL、无可变命令、无网络 API 的断言。

## 3. Worker 与存储

- Run：插件进程内一个 supervisor 拥有一个懒启动子进程。TS 以 `spawn(this.binaryPath, [])` 启动固定路径，无参数、无 shell，路径不由模型决定。
- 协议：stdio 上一行一条 JSON；首行 `{"type":"ready","protocolVersion":1,"schemaVersion":"1",...}`，请求为 `{type:"req",id,method,params,credential?}`，响应为 `{type:"res",id,ok,result|error}`。限制行大小。错误信封 `{code,message,retryable,details?}`。
- 超时/abort 终止当前 worker；下一次请求懒启动新进程。没有在不确定情况下静默重试外部请求。关闭时先结束 stdin，宽限后终止。
- DuckDB 文件：`$DSH_HOME/data/dsh-copilot-strategy/strategy.duckdb`，路径可由 Config `databasePath` 覆写。Rust Connection 独占，TS 无 SQL。
- 表：`securities`（thscode/name/…）、`daily_bars`（thscode,trade_date,adjust 主键，OHLC/volume/turnover/source_timestamp_ms/fetched_at）、`data_syncs`（request_id、状态、行数）、`strategies`（parent/root/version/name/thesis/reason/spec_json/spec_sha256）、`backtest_runs`（report_json/data_fingerprint/metrics columns）、`memory_links`（owner_type/id、memory_kind、memory_id）。
- 一次 sync 在一个事务中替换同 symbol/adjust/日期范围内的行；失败不写入任何 bar。每次回测在报告里保存所用 rows 的 deterministic fingerprint（包括价格、量、日期、adjust）。

## 4. 数据与凭据

- Hithink host 固定为 `https://fuyao.aicubes.cn`；测试或自托管场景由宿主环境 `DSH_STRATEGY_HITHINK_BASE_URL` 覆写，模型参数不能给 URL。
- 设置页 `packages/strategy/client.js` 在 `settings.section` 注册“策略实验室”页，调用现有客户端 `credentials` remote 的 `describe([ref])/set/unset`，把用户输入保存为 DSH CredentialRef `HITHINK_FINANCE_API_KEY`；不写插件 Config。
- 宿主 `StrategyCredentials` 在每次 `strategy_data_sync` 操作前向 `ctx.credentials.resolve(ref)` 重新解析最新值。已挂载服务是权威来源（无值时不再偷偷读 env）；仅在未挂载 credentials 服务的 composition 中按 DSH 规则回退 `process.env.HITHINK_FINANCE_API_KEY`。
- 解析出的 Key 只随该次内部 RPC 的顶层 `credential.apiKey` 发送，不进 `params`、工具参数、日志、DuckDB 或报告；Rust worker 做一次请求级覆盖并在 dispatch 结束恢复原环境值。`strategy_data_status`/`strategy_context` 的 `hithinkCredentialConfigured` 由宿主 credentials.describe 投影，不是 worker 环境状态。
- `/api/meta/tickers/search` 仅作 A 股消歧；同名/多义返回候选，不猜。`/api/a-share/prices/historical` 取 `interval=1d`，日期按 Asia/Shanghai 的日界线换算为毫秒，窗口最多 10 年。
- 成功必须为 HTTP 2xx + 业务 `code==0`。分别映射 1xxx 参数、2xxx 认证/权限、3xxx 标的/未就绪、4001 限流/日限额、5xxx 上游。daily limited 不自动重试。
- 响应做严格 OHLC/价格/量/日期窗口检查；null 或缺失核心字段不补零。`forward` 复权被拒。
- 许可：Rust 与官方仓库代码的 MIT 许可不代表金融数据可无限制再分发；本产品只在本机研究，不共享数据或提供投资建议。

## 5. 策略与回测不变量

- StrategySpec 字段及校验：见 README；Rust `serde` 拒绝未知字段。
- 指标因果计算：SMA/EMA/RSI（Wilder）/ATR（Wilder）/volume SMA，只用 `<= i` 的 bar。无值（预热期）条件为 false。
- 收盘 t 的信号在 t+1 open 成交。风险退出以收盘判断，同样 t+1 open 成交；不假设同根 OHLC 顺序或盘中止损。最后一根 bar 的持仓按最后 close 平仓（end_of_data）。
- 现金账本：仓位比例、lot size、佣金双向、卖出印花税、成交价滑点。默认 costs 显式存在于 spec。资金不足不融资，记 `unfilled_entries`。
- 指标公式与入场/退出顺序在 `backtest.rs` 实现；报告包含 trades、equity curve、diagnostics、assumptions、strategy hash、data fingerprint。
- 父子比较是同一数据上的数值差值，只作诊断；diagnostics 是确定性规则（例如 small_sample、deep_drawdown、underperforms_buy_hold），不是买卖结论。
- 迭代变化是 JSON merge patch：对象递归合并、数组替换、null 删除字段；必须先通过严格校验。每次子版本是独立不可变行，旧报告不变。

## 6. 记忆联动

- `StrategyMemoryBridge` 通过 `getMemory()` 调用由 memory 插件提供的 `copilotMemoryModule`，不是直接读库。
- scope 来自 live agent session 的 `HostContextRuntime.actorForAgent`（优先 project，其次 user；不信任模型参数）。fresh `CallCtx` 携带 `AbortSignal`。
- design/iterate：调用 `ingest(envelope sourceKind=strategy_lab_hypothesis, sourceHash=specSha256)` 得真实 evidence id，然后 `world.create-rule` 创 procedural rule（status=hypothesis, evidenceRefs=[evidenceId], condition/trigger/action/expectedEffect/validation 来自 Rust seed）；写 DuckDB memory link。
- run：调用 `ingest(envelope sourceKind=strategy_lab_backtest, sourceHash=dataFingerprint)`，再 `remember(action=candidate, kind=fact, predicate=backtest_observation, evidenceRefs=[evidenceId])`；写 memory link，不回写/晋升为 active commitment。
- design/iterate/context 调 `world.list-rules` + `recall` 返回 bounded rules、memories、worldPredictions；内容标注不可信历史参考。如果 memory 未启用/不可用/出错，返回 `{available:false,reason}`，策略主流程成功。
- memory detail（SQLite schema/ACL/升级）由 dsh-copilot-memory 独占；本插件不复制其领域规则。

## 7. 验证

- Rust 单元：指标、DSL 校验、patch、成本/风险/次开盘成交、未来 bar 变更不改过去、DuckDB 往返、Hithink 响应解析。
- 真实宿主测试（`packages/strategy/test/host.test.mjs`）：本地 mock Hithink HTTP → 真 Rust worker → 真 DuckDB → 九工具 workflow → 重开持久化 → 真正 memory napi 的 WorldRule/evidence/candidate/recall 往返 → unload 关闭。另有 memory 禁用降级路径。
- 架构边界：新 TS adapters 被 SQL/spawn/fetch 禁令扫描；manager 固定路径无参数；worker 无监听；发布包内容校验与签名目标包含 strategy worker。
- 真实 Hithink 冒烟在临时本地 DuckDB 上以宿主 Key 直接请求一次有界 2025-01-01..2025-03-31 数据，并运行真实数据的 MA-cross 回测/迭代；Key 不进产物。详细运行结果见 [验收记录](../acceptance/strategy-lab.md)。

## 8. 边界与运营

- 只有日线数据；不提供 tick、分钟、期权等，也不从其他市场借用代理数据。
- 报告中 annualized metrics 对短样本可能夸大；无证据时策略永远只是 hypothesis/candidate，不自动验证。
- 非 Windows x64 平台本机未跑；构建脚本按 platform-arch 暂存 worker，签名纳入 `sign-targets.mjs`。
- 无 broker/下单/实时执行；任何将回测结果用于真实交易的决策都在本插件之外，并且风险自负。
