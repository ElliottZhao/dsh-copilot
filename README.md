# DeepSeek Harness 副驾驶（dsh-copilot）

**DeepSeek Harness 副驾驶** 是一个 DeepSeek Harness 插件集合。Spec #67 架构迁移完成后，仓库只有 **Rust 领域内核 + 薄 TypeScript 宿主适配器**：记忆领域是进程内 napi-rs 原生模块，媒体领域是插件拥有的本地 stdio RPC worker。旧 TypeScript 领域实现、旧测试与 SQLite 运行时依赖已在 #73/#78 切换时删除；没有双实现、双写或生产回退开关。

> 最终验收报告（逐条验收项、实测证据与未完成项）：[docs/acceptance/spec-67-final-acceptance.md](docs/acceptance/spec-67-final-acceptance.md)。当前架构基线：[ADR-0015](docs/adr/0015-host-agnostic-domain-seams-and-rust-core.md)。

## 当前架构

| 上下文 | 唯一领域实现 | 宿主适配器（薄） | 存储 |
| --- | --- | --- | --- |
| 记忆 | [`crates/dsh-copilot-memory-core`](crates/dsh-copilot-memory-core/)：napi-rs `MemoryCore`，独占 SQLite/FTS5/vec0/图 CTE | [`packages/memory/src/`](packages/memory/src/)：Cordis 生命周期、工具 schema/render、身份/Scope 派生、设置 remote、`MemoryModels` 端口 | `$DSH_HOME/data/dsh-copilot-memory/memory.sqlite`（schema v10） |
| 媒体 | [`crates/dsh-copilot-media-worker`](crates/dsh-copilot-media-worker/)：本地 CBOR RPC worker，独占媒体 SQLite/Schema v7、ffprobe/ffmpeg、检索/维护/运行时 | [`packages/media/src/`](packages/media/src/)：五工具 schema/render、当前 turn 授权、图像能力/附件回写、设置 remote、进程监督 | `$DSH_HOME/data/dsh-copilot-media/media.sqlite`（schema v7） |
| 共享契约 | [`crates/dsh-copilot-contracts`](crates/dsh-copilot-contracts/)：与 TS 对齐的 DTO/错误码/端口 | [`packages/contracts/`](packages/contracts/)：纯类型、常量、端口；无运行时依赖 | 无 |

宿主适配器禁止写业务 SQL、spawn 领域进程、fetch 业务数据或实现领域状态机；唯一的基础设施例外是 [`packages/media/src/infrastructure/media-worker/`](packages/media/src/infrastructure/media-worker/) 的 worker 监督/协议代码。边界由 [`test/architecture-boundaries.test.mjs`](test/architecture-boundaries.test.mjs) 与 CI 强制。

## 仓库结构

| 路径 | 用途 |
| --- | --- |
| [`packages/contracts/`](packages/contracts/) | 宿主无关、版本化的领域契约（TS），与 Rust contract crate 共用黄金样本。 |
| [`packages/memory/`](packages/memory/) | `dsh-copilot-memory` 子插件、napi-rs addon 暂存与冒烟脚本；见 [`packages/memory/README.md`](packages/memory/README.md)。 |
| [`packages/media/`](packages/media/) | `dsh-copilot-media` 子插件、Rust worker 二进制暂存与冒烟脚本；见 [`packages/media/README.md`](packages/media/README.md)。 |
| [`crates/`](crates/) | 三个 Rust crate：contracts、memory-core（napi-rs）、media-worker（独立二进制）。 |
| [`src/`](src/) | 根 bundle 的薄 facade 入口（不承载领域实现）。 |
| [`test/`](test/) | 架构边界与最终清理审计测试。 |
| [`scripts/acceptance/`](scripts/acceptance/) | 可重复的性能基线与打包内容校验脚本。 |
| [`docs/architecture/`](docs/architecture/) | 迁移后的接口、协议与宿主切换说明。 |
| [`docs/acceptance/`](docs/acceptance/) | #79 最终验收报告与性能基线 JSON。 |
| [`docs/implementation/`](docs/implementation/)、[`docs/design/`](docs/design/)、[`docs/research/`](docs/research/) | **历史资料（迁移前）**：记录旧 TS 架构下的工单、评审与设计输入，文件/命令/测试数量已不代表当前实现。 |
| [`cordis.patch.yml`](cordis.patch.yml) | Cordis bundle patch：注册根 `dsh-copilot` 以及子插件 `dsh-copilot-memory`、`dsh-copilot-media`。 |
| [`locale/`](locale/)、[`icon.svg`](icon.svg) | 插件管理器元数据与图标。 |

## 环境与工具链

- 声明支持 Node `>=22.18.0`，DSH `^0.3.0-rc.4`；本机验收使用 Node `26.14.0` 与 DSH Electron `44.11.5` 内置 Node `24.22.3`（`ELECTRON_RUN_AS_NODE=1`）。DSH `0.3.0-rc.5` clean profile 实测见验收报告。
- 工具链：pnpm 12、Rust stable（cargo/rustc）、Windows 上需要 MSVC；媒体 sidecar 需要 PATH 中的 `ffmpeg`/`ffprobe`（或通过 `DSH_MEDIA_FFMPEG`/`DSH_MEDIA_FFPROBE` 指定）。
- 本机未单独运行 Node 22.18.0，也未在 Linux/macOS 运行；CI 已配置 `windows-latest` 全量、三平台构建冒烟与 Node 22.18/24/26 加载矩阵（尚未实际执行，见验收报告）。

## 开发与验证

```sh
pnpm install --frozen-lockfile
pnpm build          # 根/子包 tsc + Rust release addon + 固定 sqlite-vec + release media worker
pnpm typecheck
pnpm test           # contracts + architecture + memory + media（真实 addon/worker）
pnpm test:cargo     # contracts + memory-core + media-worker
node packages/memory/scripts/smoke-native.mjs        # Node 加载真实 addon：open/ingest/remember/recall
node packages/media/scripts/smoke-media-worker.mjs    # 真实 worker：握手/status/ping
pnpm verify:package  # 实际打包并断言 addon、sqlite-vec、worker 二进制在 tarball 内
pnpm bench:acceptance # 迁移后 recall/ingest/media open/read 性能基线
```

DSH Electron Node 24 下运行同一脚本（路径按本机安装调整）：

```sh
ELECTRON_RUN_AS_NODE=1 '/d/DeepSeek Harness/DeepSeek Harness.exe' packages/memory/scripts/smoke-native.mjs
ELECTRON_RUN_AS_NODE=1 '/d/DeepSeek Harness/DeepSeek Harness.exe' packages/media/scripts/smoke-media-worker.mjs
```

- 构建时若内存紧张：`CARGO_BUILD_JOBS=2`；napi release 构建栈不够时：`RUST_MIN_STACK=33554432`。
- 性能基线结果：[`docs/acceptance/perf-baseline-win32-x64-node26.json`](docs/acceptance/perf-baseline-win32-x64-node26.json)、[`docs/acceptance/perf-baseline-win32-x64-electron-node24.json`](docs/acceptance/perf-baseline-win32-x64-electron-node24.json)。迁移前没有保存同机基线数据，因此不做前后比值承诺。

## 插件安装（DSH）

根 [`package.json`](package.json) 是 Cordis bundle 清单，`dsh.bundle.patch` 指向 [`cordis.patch.yml`](cordis.patch.yml)。根 bundle 通过 patch 暴露独立的 `dsh-copilot-memory` 与 `dsh-copilot-media` 插件行（依赖声明于根 `package.json` 与子包清单）。`pnpm build` 后，在 DSH **Plugins** 页面用 **Add plugin** 选择本目录安装；或在隔离 profile 中安装四个 `pnpm pack` 产物（tarball 内 `workspace:` 已被改写为 `0.0.0`）。

发布包内容：

- `dsh-copilot-memory`：`native/dsh_copilot_memory_core.node` + `native/sqlite-vec/vec0.{dll,so,dylib}` + `dist/`。
- `dsh-copilot-media`：`bin/<platform>-<arch>/dsh-copilot-media-worker[.exe]` + `dist/`。
- 当前**没有代码签名配置**（无证书/无签名流水线），详见验收报告。

## 当前诚实边界

完整清单与证据见 [验收报告](docs/acceptance/spec-67-final-acceptance.md) 及 [`docs/architecture/memory-host-switch.md`](docs/architecture/memory-host-switch.md)、[`docs/architecture/media-host-switch.md`](docs/architecture/media-host-switch.md)：

- 旧记忆能力（反思、世界模型、observations/pages、实体冲突、评测决策、推广政策、团队 ACL、MediaRef、ops/控制面等）已删除但未迁入 Rust；相关工具显式 `MEMORY_UNSUPPORTED`。默认 `MemoryModels` 抽取/embedding/rerank 编排未接宿主。
- 媒体 whisper.cpp/sherpa-onnx/ONNX 推理适配器缺失：`media_inspect` audio 返回 `audio_not_configured`，speech/tags/speakers/embedding 不可用；`MediaAdministration.index/analyze/music/inspectDelivery` 为 `MEDIA_NOT_IMPLEMENTED`。
- 测试数量远低于旧 TS 实现（旧 memory 218 / media 124 条未逐条等价迁移）；冻结旧账本黄金对照保留，但大部分旧行为没有等价接缝测试。
- 真实 DSH clean profile 的最小链路已实测通过（见报告），但真实设置页 UI、热重载/崩溃恢复/取消的真实宿主级故障注入与旧黄金输出逐字段对比仍未做。

## 事项跟踪与领域文档

Issue 与 spec 统一记录在 GitHub Issues，约定见 [`docs/agents/issue-tracker.md`](docs/agents/issue-tracker.md)。Triage 角色见 [`docs/agents/triage-labels.md`](docs/agents/triage-labels.md)。领域术语在 [`GLOSSARY.md`](GLOSSARY.md)，架构决策在 [`docs/adr/`](docs/adr/)（[ADR-0015](docs/adr/0015-host-agnostic-domain-seams-and-rust-core.md) 为迁移后的架构基线）。
