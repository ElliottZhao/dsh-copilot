# DeepSeek Harness 副驾驶（dsh-copilot）

**DeepSeek Harness 副驾驶** 是一个 DeepSeek Harness 插件集合。仓库坚持 **Rust 领域内核 + 薄 TypeScript 宿主适配器**：记忆领域是进程内 napi-rs 原生模块，媒体领域是插件拥有的本地 stdio RPC worker，**Strategy Lab（策略实验室）** 是插件拥有的 Rust stdio worker + DuckDB 金融数据库 + Hithink 直取/因果回测/版本迭代/记忆世界模型联动。旧 TypeScript 领域实现、旧测试与 SQLite 运行时依赖已在 #73/#78 切换时删除；策略能力没有 Python、CLI/MCP 代理、双实现或回退开关。

> 最终验收报告（逐条验收项、实测证据与未完成项）：[docs/acceptance/spec-67-final-acceptance.md](docs/acceptance/spec-67-final-acceptance.md)。当前架构基线：[ADR-0015](docs/adr/0015-host-agnostic-domain-seams-and-rust-core.md)。

## 当前架构

| 上下文 | 唯一领域实现 | 宿主适配器（薄） | 存储 |
| --- | --- | --- | --- |
| 记忆 | [`crates/dsh-copilot-memory-core`](crates/dsh-copilot-memory-core/)：napi-rs `MemoryCore`，独占 SQLite/FTS5/vec0/图 CTE | [`packages/memory/src/`](packages/memory/src/)：Cordis 生命周期、工具 schema/render、身份/Scope 派生、设置 remote、`MemoryModels` 端口 | `$DSH_HOME/data/dsh-copilot-memory/memory.sqlite`（schema v10） |
| 媒体 | [`crates/dsh-copilot-media-worker`](crates/dsh-copilot-media-worker/)：本地 CBOR RPC worker，独占媒体 SQLite/Schema v10、ffprobe/ffmpeg、有界媒体侦察、检索/维护/运行时 | [`packages/media/src/`](packages/media/src/)：五工具 schema/render、当前 turn 授权、图像能力/附件回写、设置 remote、进程监督 | `$DSH_HOME/data/dsh-copilot-media/media.sqlite`（schema v10） |
| 策略研究 | [`crates/dsh-copilot-strategy-worker`](crates/dsh-copilot-strategy-worker/)：Rust 直取 Hithink REST、DuckDB 数据库、因果指标/策略 DSL/回测/分析/迭代、memory 引用 | [`packages/strategy/src/`](packages/strategy/src/)：九工具 schema/render、固定 worker 监督、记忆 public API bridge、Cordis 生命周期 | `$DSH_HOME/data/dsh-copilot-strategy/strategy.duckdb` |
| 共享契约 | [`crates/dsh-copilot-contracts`](crates/dsh-copilot-contracts/)：与 TS 对齐的 DTO/错误码/端口 | [`packages/contracts/`](packages/contracts/)：纯类型、常量、端口；无运行时依赖 | 无 |

宿主适配器禁止写业务 SQL、spawn 领域进程、fetch 业务数据或实现领域状态机；仅有两处命名的基础设施例外：[`packages/media/src/infrastructure/media-worker/`](packages/media/src/infrastructure/media-worker/) 和 [`packages/strategy/src/infrastructure/strategy-worker/`](packages/strategy/src/infrastructure/strategy-worker/) 的固定二进制监督/协议代码。边界由 [`test/architecture-boundaries.test.mjs`](test/architecture-boundaries.test.mjs) 与 CI 强制。

## 仓库结构

| 路径 | 用途 |
| --- | --- |
| [`packages/contracts/`](packages/contracts/) | 宿主无关、版本化的领域契约（TS），与 Rust contract crate 共用黄金样本。 |
| [`packages/memory/`](packages/memory/) | `dsh-copilot-memory` 子插件、napi-rs addon 暂存与冒烟脚本；见 [`packages/memory/README.md`](packages/memory/README.md)。 |
| [`packages/media/`](packages/media/) | `dsh-copilot-media` 子插件、Rust worker 二进制暂存与冒烟脚本；见 [`packages/media/README.md`](packages/media/README.md)。 |
| [`packages/strategy/`](packages/strategy/) | `dsh-copilot-strategy` 策略实验室：Rust 直取 Hithink、DuckDB、九工具、记忆联动；见 [`packages/strategy/README.md`](packages/strategy/README.md)。 |
| [`crates/`](crates/) | 四个 Rust crate：contracts、memory-core（napi-rs）、media-worker（独立二进制）、strategy-worker（独立二进制 + DuckDB）。 |
| [`src/`](src/) | 根 bundle 的薄 facade 入口（不承载领域实现）。 |
| [`test/`](test/) | 架构边界与最终清理审计测试。 |
| [`scripts/acceptance/`](scripts/acceptance/) | 可重复的性能基线与打包内容校验脚本。 |
| [`docs/architecture/`](docs/architecture/) | 迁移后的接口、协议与宿主切换说明。 |
| [`docs/acceptance/`](docs/acceptance/) | #79 最终验收报告与性能基线 JSON。 |
| [`docs/implementation/`](docs/implementation/)、[`docs/design/`](docs/design/)、[`docs/research/`](docs/research/) | **历史资料（迁移前）**：记录旧 TS 架构下的工单、评审与设计输入，文件/命令/测试数量已不代表当前实现。 |
| [`cordis.patch.yml`](cordis.patch.yml) | Cordis bundle patch：注册根 `dsh-copilot` 以及子插件 `dsh-copilot-memory`、`dsh-copilot-media`、`dsh-copilot-strategy`。 |
| [`locale/`](locale/)、[`icon.svg`](icon.svg) | 插件管理器元数据与图标。 |

## 环境与工具链

- 声明支持 Node `>=22.18.0`，DSH `^0.3.0-rc.4`；本机验收使用 Node `26.14.0` 与 DSH Electron `44.11.5` 内置 Node `24.22.3`（`ELECTRON_RUN_AS_NODE=1`）。DSH `0.3.0-rc.5` clean profile 实测见验收报告。
- 工具链：pnpm 12、Rust stable（cargo/rustc）、Windows 上需要 MSVC；媒体 sidecar 需要 PATH 中的 `ffmpeg`/`ffprobe`（或通过 `DSH_MEDIA_FFMPEG`/`DSH_MEDIA_FFPROBE` 指定）。
- 本机未单独运行 Node 22.18.0，也未在 Linux/macOS 运行；CI 已配置 `windows-latest` 全量、三平台构建冒烟与 Node 22.18/24/26 加载矩阵（尚未实际执行，见验收报告）。

## 开发与验证

```sh
pnpm install --frozen-lockfile
pnpm build          # 根/子包 tsc + Rust release addon + sqlite-vec + release media/strategy worker
pnpm typecheck
pnpm test           # contracts + architecture + memory + media + strategy（真实 addon/worker）
pnpm test:cargo     # contracts + memory-core + media-worker + strategy-worker
node packages/memory/scripts/smoke-native.mjs        # Node 加载真实 addon：open/ingest/remember/recall
node packages/media/scripts/smoke-media-worker.mjs    # 真实 worker：握手/status/ping
node --test packages/strategy/test/host.test.mjs     # 模拟 Hithink HTTP → 真 worker/DuckDB/记忆 napi 全链路
pnpm verify:package  # 实际打包并断言 addon、sqlite-vec、worker 二进制在 tarball 内
pnpm bench:acceptance # 迁移后 recall/ingest/media open/read 性能基线
```

DSH Electron Node 24 下运行同一脚本（路径按本机安装调整）：

```sh
ELECTRON_RUN_AS_NODE=1 '/d/DeepSeek Harness/DeepSeek Harness.exe' packages/memory/scripts/smoke-native.mjs
ELECTRON_RUN_AS_NODE=1 '/d/DeepSeek Harness/DeepSeek Harness.exe' packages/media/scripts/smoke-media-worker.mjs
```

- 构建时若内存紧张：`CARGO_BUILD_JOBS=2`；napi release 构建栈不够时：`RUST_MIN_STACK=33554432`。Strategy Lab worker 的 DuckDB C++ release 构建默认使用单任务，勿与多个并发构建争用内存。
- 性能基线结果：[`docs/acceptance/perf-baseline-win32-x64-node26.json`](docs/acceptance/perf-baseline-win32-x64-node26.json)、[`docs/acceptance/perf-baseline-win32-x64-electron-node24.json`](docs/acceptance/perf-baseline-win32-x64-electron-node24.json)。迁移前没有保存同机基线数据，因此不做前后比值承诺。

## 插件安装（DSH）

根 [`package.json`](package.json) 是 Cordis bundle 清单，`dsh.bundle.patch` 指向 [`cordis.patch.yml`](cordis.patch.yml)。根 bundle 通过 patch 暴露独立的 `dsh-copilot-memory`、`dsh-copilot-media` 与 `dsh-copilot-strategy` 插件行（依赖声明于根 `package.json` 与子包清单）。`pnpm build` 后，在 DSH **Plugins** 页面用 **Add plugin** 选择本目录安装；或在隔离 profile 中安装五个 `pnpm pack` 产物（tarball 内 `workspace:` 已被改写为 `0.0.0`）。

发布包内容：

- `dsh-copilot-memory`：`native/dsh_copilot_memory_core.node` + `native/sqlite-vec/vec0.{dll,so,dylib}` + `dist/`。
- `dsh-copilot-media`：`bin/<platform>-<arch>/dsh-copilot-media-worker[.exe]` + `dist/`。
- `dsh-copilot-strategy`：`bin/<platform>-<arch>/dsh-copilot-strategy-worker[.exe]` + `dist/`。
- 当前**没有代码签名配置**（无证书/无签名流水线），详见验收报告。

## Strategy Lab（策略实验室）

`dsh-copilot-strategy` 是一次完整的原生策略研究产品：Rust 直接请求同花顺 A 股日线并写入 **DuckDB**，用因果指标与声明式 DSL 定义策略，在次日开盘执行并计入成本，产出可复现报告、诊断和版本对比，再通过现有记忆 public API 把假设/证据/回测观察写入世界模型并在后续设计召回。它不依赖 Python、官方 CLI/MCP 或 `Self-Evolving_Trader`，不提供交易下单。

- 使用方式：在 DSH **设置 → 策略实验室** 中直接填写并保存同花顺 API Key（DSH 用户级凭据；也支持启动 DSH 前用环境变量作为回退）。Key 不写入插件 Config、仓库或对话；每次 `strategy_data_sync` 前由宿主重新解析，只随该次内部 worker 请求发送，不落库、不打印。
- 九个工具：`strategy_data_sync`、`strategy_data_status`、`strategy_design`、`strategy_run`、`strategy_report`、`strategy_list`、`strategy_analyze`、`strategy_iterate`、`strategy_context`。
- 完整文档、策略 DSL、成本/时序约定、验证命令和诚实边界见 **[packages/strategy/README.md](packages/strategy/README.md)**，实现架构见 [docs/architecture/strategy-lab.md](docs/architecture/strategy-lab.md)。
- 规格与 tickets 在 GitHub：spec [#95](https://github.com/ElliottZhao/dsh-copilot/issues/95)，实现 tickets #96–#102。

## 当前诚实边界

[#79 最终验收报告](docs/acceptance/spec-67-final-acceptance.md) 是迁移时点的历史快照；其后世界模型、任务经验、验证/推广、媒体分析器等分批补齐记录见 `docs/acceptance/spec-67-followup-*`。当前边界以最新验收记录为准，不能再用 #79 的旧“未迁移”清单描述整个仓库：

- 记忆的 world model、任务经验、验证/推广等已有 Rust 实现，但并非每条旧 TS 行为/管理面都逐项等价；剩余缺口见最新 followup 文档。
- 媒体：用户偏好（最终默认 true）与宿主发布门（当前构建默认 false）同时通过时，`media_open`/`media_overview` 才自动执行有界侦察（≤3 窗/30 秒音频、≤4 帧）；显式 `recon:true` 仍可用，整片/高成本分析保留确认门。本地 Whisper 转写只在配置本地 whisper.cpp CLI 与模型（或已安装运行时）时可用；标签/匿名说话人/embedding 需要宿主 host-infer 端口。具体可用性以最新媒体验收为准。
- 本机验证主要在 win32-x64 / Node 26.14.0；跨平台、Node 22.18、Electron clean-profile 与真实设置页 UI 的最终复验仍以对应验收记录为准。
- Strategy Lab 只做 A 股日线、单标的、long-only 的确定性研究，不连接交易账户，不构成投资建议；详细边界见 [packages/strategy/README.md](packages/strategy/README.md)。

## 事项跟踪与领域文档

Issue 与 spec 统一记录在 GitHub Issues，约定见 [`docs/agents/issue-tracker.md`](docs/agents/issue-tracker.md)。Triage 角色见 [`docs/agents/triage-labels.md`](docs/agents/triage-labels.md)。领域术语在 [`GLOSSARY.md`](GLOSSARY.md)，架构决策在 [`docs/adr/`](docs/adr/)（[ADR-0015](docs/adr/0015-host-agnostic-domain-seams-and-rust-core.md) 为迁移后的架构基线）。
