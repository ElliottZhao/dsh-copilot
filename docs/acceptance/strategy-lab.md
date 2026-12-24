# Strategy Lab 验收记录（Spec #95）

- 日期：2026-12-25（Asia/Shanghai）
- 规格：[#95](https://github.com/ElliottZhao/dsh-copilot/issues/95)；tickets [#96](https://github.com/ElliottZhao/dsh-copilot/issues/96)–[#102](https://github.com/ElliottZhao/dsh-copilot/issues/102)
- 环境：Windows x64、Node v26.14.0、pnpm 12.25.1、cargo/rustc 1.100.1、DuckDB Rust crate 1.20001.0（bundled）、真实 Rust memory napi addon。
- 结论：**Strategy Lab 的完整实现与本地验收通过。** 没有以“阶段”保留未接工具或占位工具；九个工具均已注册，端到端使用真实 worker、真实 DuckDB 与真实 memory napi。

## 交付物

| 路径 | 内容 |
|---|---|
| `crates/dsh-copilot-strategy-worker/` | Rust 领域核心（Hithink REST、DuckDB、StrategySpec、指标、回测、分析、迭代、stdio worker）与 15 个 Rust 测试 |
| `packages/strategy/src/` | 薄 TS 宿主：Cordis 入口、九个工具、supervisor、memory public-API bridge；无业务 SQL/网络/回测 |
| `packages/strategy/test/host.test.mjs` | 真实 worker/DuckDB/memory napi/Cordis 端到端测试（4 个） |
| `packages/strategy/README.md`、`docs/architecture/strategy-lab.md`、`docs/adr/0016-strategy-lab-rust-duckdb.md` | 产品、DSL、流程、架构与安全边界文档 |
| `packages/strategy/bin/win32-x64/dsh-copilot-strategy-worker.exe` | 已构建的 release worker，44,665,344 字节（产物被 gitignore，由 build 脚本放入发布 tarball） |

## 验证命令与结果

| 检查 | 结果 |
|---|---|
| `pnpm typecheck` | **exit 0**；contracts、root、memory、media、**strategy** 全部通过。 |
| `DSH_STRATEGY_CARGO_TARGET_DIR=D:/t-strategy CARGO_BUILD_JOBS=1 RUST_MIN_STACK=33554432 pnpm build` | **exit 0**；包含 memory native、media worker、strategy TS 和 release strategy worker。DuckDB release 初始并行构建曾让 MSVC cl.exe 失败；单任务从已编译缓存继续后 **16m06s** 成功，最终 worker 已复制到 `packages/strategy/bin/win32-x64/`。构建脚本现在默认 `CARGO_BUILD_JOBS=1`。 |
| `CARGO_BUILD_JOBS=1 cargo test --manifest-path crates/dsh-copilot-strategy-worker/Cargo.toml --target-dir D:/t-strategy --offline` | **15 passed / 0 failed**。覆盖指标边界、DSL 严格校验与 merge patch、成本/风险/次开盘成交、未来 bar 不变性、Hithink 响应解析、DuckDB 持久化、worker 协议错误、完整 design/run/report/analyze/iterate 重开持久化和世界模型字段长度上限。 |
| `pnpm --filter dsh-copilot-strategy test` | **4 passed / 0 failed**，使用 release worker。测试场景：九工具设计→回测→分析→迭代→报告→重开；supervisor 超时终止卡住的 Hithink 请求并懒启动恢复；缺凭证无 HTTP/无 bar；真正 memory napi 的 WorldRule/evidence/candidate/recall/link。 |
| `pnpm test`（全仓） | **exit 0**：contracts 16、architecture/release 17、memory 46、media 64、strategy 4，共 **147 pass / 0 fail**。第一次全量调用曾在未改动的静态合约枚举校验上失败一次；单独/随后完整重跑均通过，未复现，非 strategy 改动。 |
| `pnpm verify:package` | **ok:true, failures:[]**。contracts 63 / memory 43 / media 49 / strategy 20 / root 9 个打包文件；strategy tarball 含 `package/bin/win32-x64/dsh-copilot-strategy-worker.exe` 和 built host。 |
| `node --test test/architecture-boundaries.test.mjs test/release-ci.test.mjs test/release-signing.test.mjs` | **17 passed / 0 failed**（在全量 test 的该分段）。新 TS 适配器被 SQL/spawn/network 扫描；命名基础设施是唯一可 spawn 的策略 TS 模块，且只以 `[]` 启动固定二进制；发布签名目标含 strategy worker。 |
| 真实 Hithink live smoke（release worker，fresh 临时 DuckDB） | `data.sync` 成功：`600519.SH`，2025-01-02–2025-03-31，**57 根**日线，adjust=backward，request_id 可见；没有 key 被输出。 |

## 真实 Hithink smoke 的证据

请求在 worker 子进程环境中使用应用 Key，Key 未出现在输出、报告、DuckDB 或仓库文本。用该 release worker 对全新临时 DuckDB 执行：

- `data.sync`：成功写入 57 行；首日 2025-01-02，末日 2025-03-31。返回的 Hithink request_id 如 `54126fb4d2754abcb831f5804ee15ee3`，写入 DuckDB 的同步记录保存来源 request_id。
- 设计并运行 MA fast=5 / slow=20 交叉、RSI(14)<72 过滤、止损 8% / trailing 12% / maxHoldDays 20，含 3 bp 佣金、2 bp 滑点、5 bp 卖出印花税、100 万初始资金、lotSize=1。结果：totalReturn **+8.35%**、buyHoldReturn **+4.22%**、maxDrawdown **-1.91%**、Sharpe **2.91**、tradeCount **1**、fees **1048.49**；确定性诊断仅 `small_sample`。
- `strategy.iterate` 将 maxHoldDays 调到 10，生成 v2 并运行；对比返回 `totalReturn delta -0.08278`、`fees delta -66.28`，显示收紧持有期失去交易机会。这只是单个短样本的敏感性观察，不是策略优劣的统计结论。

## 世界模型/记忆的验收细节

真实 `NapiMemoryModule` 测试（临时 memory SQLite）中：

1. `strategy_design` 先 `ingest` strategy hypothesis 作为来自 Hithink 策略设计的 evidence，然后 `world.create-rule` 创建 `ruleKind=procedural`、`status=hypothesis` 的 WorldRule；rule.evidenceRefs 等于真实 evidence id，非伪造成 session event。DuckDB 写 `memory_links`。
2. `strategy_run` 先 `ingest` 回测观察为 evidence，再以真实 evidence id `remember(action=candidate, kind=fact, predicate=backtest_observation)`；回读 status 仍为 `candidate`，没有自动晋升。
3. `strategy_context` 返回世界规则、recall 命中的 candidate、门控预测与本机 memory_links；所有记忆项带“不可信历史参考”提示。
4. 设计/迭代还包括当前 scope 的 world rules + bounded recall。
5. 记忆禁用/缺失时，工具返回结构化 `memory.available=false`，策略数据/回测仍完成。无策略组件打开 memory SQLite、无直接写入其私有表。

## 诚实边界与未验证项

- 仅在本机 **win32-x64 / Node 26.14.0** 跑通；CI 已配置 Linux/macOS/Windows 构建和 strategy 端到端，但本轮未实际在远端 CI 执行，不能宣称它已经全绿。
- 未在 DSH GUI 当前 profile 中点击安装/验证设置页；真实 Cordis 宿主在测试中挂载并注册全部工具，真实 napi 与真实 worker 均被驱动。没有新增 Client UI，这也是产品设计（Host-only 工具包）。
- 尚未对 Hithink 套餐配额做压力测试；只验证了有界单次取数。具体 QPS/日额度、长期数据许可不在仓库中承诺。
- 仅 A 股日线、单标的、long-only；没有分钟/tick/盘口、基金/期权、组合/做空或下单。报告里的收益是研究假设下的回测，不构成投资建议；小样本/样本内调参有过拟合风险。
- DuckDB release C++ 编译在 Windows 上较慢，构建默认单任务；资源不足时建议只增量重试，不要并行拉起多个构建。
- 未被 git 跟踪的构建产物（`packages/strategy/bin/`）由 `pnpm build` 生成；`pnpm verify:package` 已确认它们进入真实的 tarball，而不是只在本地存在。
