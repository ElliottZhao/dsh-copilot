# Spec #67 宿主无关领域契约基线（Issue #68）

> **#79 最终验收修订（2026-12-24）**：本文件是分票实现记录；其中“未完成/未验收/旧实现仍保留”等表述以 [Spec #67 最终验收报告](../acceptance/spec-67-final-acceptance.md) 为准。win32-x64 的 Node 26.14 与 DSH Electron Node 24.22 加载、真实 DSH 0.3.0-rc.5 clean profile 最小全链路、打包内容校验与迁移后性能基线已实测；跨平台/代码签名、未迁入 Rust 的能力与旧 342 条测试的逐条等价迁移仍未完成。

- 状态：已实现（pre-factor；只建立公共契约与防线）
- 日期：2026-12-23
- 上位决策：[ADR-0015](../adr/0015-host-agnostic-domain-seams-and-rust-core.md)
- 范围：契约、DTO、端口、版本校验、架构边界测试、旧方法映射。**不包含** #69+ 的 Rust 内核实现，不替换或删除旧 TypeScript 领域实现。

## 1. 产物与归属

| 产物 | 位置 | 职责 |
|---|---|---|
| TS 共享契约包 | `packages/contracts`（workspace: `dsh-copilot-contracts`） | 纯类型、常量、错误值对象与运行时 manifest；无任何运行时依赖 |
| TS 公共核心 | [core.ts](../../packages/contracts/src/core.ts)、[error.ts](../../packages/contracts/src/error.ts)、[json.ts](../../packages/contracts/src/json.ts) | `Actor`/`CallCtx`/`ScopeRef`/`TimeRange`/`ArtifactRef`、`DomainError` 与稳定错误码 |
| TS 端口 | [ports.ts](../../packages/contracts/src/ports.ts) | 宿主只会通过显式端口向领域提供变化的能力 |
| TS 记忆契约 | [memory.ts](../../packages/contracts/src/memory.ts) | `MemoryModule`、`MemoryAdministration`、记忆 DTO |
| TS 媒体契约 | [media.ts](../../packages/contracts/src/media.ts) | `MediaModule`、`MediaAdministration`、内部 `Reconnaissance`、媒体 DTO |
| 共享期望 | [golden/v1.json](../../packages/contracts/golden/v1.json) | 版本、方法名、错误码/默认可重试性和规范化 DTO 样本的语言中立黄金文件 |
| Rust 契约 crate | `crates/dsh-copilot-contracts` | 与 TS 对应的 serde DTO、错误枚举、端口 trait、用例 trait 与版本 manifest；真实 `cargo test` |
| 契约测试骨架 | `packages/contracts/test/types/*.ts` | 对六个角色与全部端口做纯编译探针；后续票把真实实现接到同一接口 |
| 架构边界测试 | [test/architecture-boundaries.test.mjs](../../test/architecture-boundaries.test.mjs) | 宿主隔离、适配器 SQL/spawn/fetch 禁令、映射完整性 |
| 旧方法映射 | [service-method-mapping.json](service-method-mapping.json)（机器可读）、[service-method-mapping.md](service-method-mapping.md)（阅读版） | 旧 `MemoryService`/`MediaService` 每个公共方法恰好一个归属 |

包导出边界：`dsh-copilot-contracts` 根导出核心/端口/版本，`./memory` 只导出记忆，`./media` 只导出媒体，`./ports` 可单独引用。`memory.ts` 与 `media.ts` 互不导入；二者只依赖核心、错误、JSON 与版本模块。TS 侧没有 `execute(cmd)` 联合入口，也没有 Cordis、`HarnessError`、schemastery 或 remote-methods 导入。

Rust crate 模块对应 `core`、`error`、`ports`、`memory`、`media`、`version`、`manifest`。Rust trait 使用惯用 snake_case 方法名；运行时 manifest 固定并校验与 TS 一致的 camelCase 方法名。Rust trait 返回 `Result<T, DomainErrorInfo>`；TS 端口/用例返回 `Promise<T>`，拒绝值必须是 `DomainError`。

## 2. 角色与命名

### 2.1 记忆

`MemoryModule` 是模型/工具共同使用的用例级接口，不暴露 SQL、行游标或单一命令分发：

| 方法 | 职责 | 主要请求形状 |
|---|---|---|
| `ingest` | 接收记忆信封，产生证据/保留来源定位；会话 turn 先由宿主转成 `session_log` 信封（独立的 turn-ingest 命令已移除） | `action: 'envelope'` |
| `recall` | 作用域化召回与读取；请求 scope 只能收窄 `Actor.scopes` | query/scopes/kinds/limit/deep/asOf |
| `remember` | 候选或受控承诺提议；模型推断不能直接写生效承诺 | `action: 'candidate' \| 'proposal'` |
| `govern` | 审阅、确认、拒绝、撤回、归档、纠正、遗忘及治理状态机 | review/get/confirm/reject/retract/archive/correct/forget |
| `transfer` | 导出/导入、导出副本、本地备份；不得包含秘密 | export/import/create-export/create-backup/list-copies/get-copy/delete-copy |
| `maintain` | 保留清理、索引重建/校验、存储维护、状态 | retention/rebuild-index/verify-index/storage/status |

`MemoryAdministration` 只供设置页/管理适配器使用，模型工具 token 不持有此角色：`status`、`query`、`review`、`manageSkills`、`manageControl`、`inspectAudit`。旧 owner-console 的读写、技能治理、控制面与审计都落在这六类中。

### 2.2 媒体

`MediaModule` 只有五个模型工具用例：

| 方法 | 职责 |
|---|---|
| `open` | 对当前 turn 已授权来源打开/探测，返回媒体与覆盖目录 |
| `overview` | 返回范围摘要、结构/语义覆盖与下一步提示 |
| `search` | 在媒体证据上执行词法/混合/语义检索并报告降级 |
| `read` | 按范围读取证据引用内容并游标续读 |
| `inspect` | 采样帧/音频，返回 `ArtifactRef`；不自行写宿主附件 |

`MediaAdministration` 只供设置页/模型管理入口：`runtime`、`index`、`analyze`、`maintain`、`music`、`inspectDelivery`。模型面向的五个方法与设置管理能力在类型上分离，适配器不得把一个角色传给另一个入口。

`Reconnaissance` 是媒体核心内部的深模块，只有 `ensure`、`snapshot`、`cancel`；**不是第六个媒体工具**，不出现在 `MediaModule` 或模型工具注册中。默认侦察编排由 Rust 媒体核心在内部调用它；宿主只通过五个用例看到结果。

### 2.3 Actor / CallCtx 与授权

- `Actor`：`principal`、`scopes`、`isSubagent`、可选 `agentId`/`cwd`、`roles`。只能由 TS 宿主适配器从已认证的 Agent/Session/turn/附件状态派生；模型参数、`mediaId`、文件路径或 DTO 反序列化结果都不是身份凭据。
- `CallCtx`：`actor`、`purpose`、`requestId`、可选 ISO-8601 UTC `deadline` 与运行时 `signal`。`purpose` 取 `tool/capture/maintenance/admin/evaluation/system`。
- `signal` 是活体取消句柄：TS 为 `AbortSignal`，Rust 为 `CancelSignal`（`Arc<AtomicBool>` 语义），不序列化、不跨 wire；可序列化的截止时间只在 `deadline`。黄金校验显式记录 `CallCtx.signal` 为 runtime-only 字段。
- `MediaCallCtx` 在 `CallCtx` 上增加 `turnId`、当前 turn 的 `inputs: MediaInputGrant[]` 与 `imageCapability`。这些授权只来自当前 turn 的直接用户消息/附件，不能从模型参数扩大；`mediaId` 只标识资源，不是能力。
- TS 以 `DomainError` 的稳定 `code` 表达拒绝；Rust 使用同一错误码枚举的 `DomainErrorInfo`。错误消息必须是有界、无内容的诊断，不包含原始路径、转写、凭据或堆栈。

错误码分组：`CORE_DOMAIN_ERROR_CODES`、`MEMORY_DOMAIN_ERROR_CODES`（保留原 `MEMORY_*` 码）、`MEDIA_DOMAIN_ERROR_CODES`（保留原 `MEDIA_*` 码）。宿主适配器负责把领域错误映射回既有 `MemoryError`/`MediaError` 码，保留 `retryable` 语义，不把原始错误文本泄漏到工具结果。默认 `retryable` 码在两份 manifest/golden 中对齐；调用可显式覆盖，例如取消与崩溃重放不默认重试。

## 3. 端口（显式依赖，不导入宿主）

| 端口 | 方向/归属 | 约定 |
|---|---|---|
| `Clock` | 宿主 → 领域 | `now()` ISO UTC；`monotonicNowMs()` 单调毫秒，用于截止/预算 |
| `Ids` | 宿主 → 领域 | 按封闭 `IdPrefix` 生成稳定不透明 id；不能在模型输入中伪造 |
| `StoreFactory` | 宿主 → 领域 | 解析插件拥有的数据目录/数据库位置与 schema 版本；锁模式声明为 `exclusive`；**只有 Rust 核心打开并写 SQLite** |
| `SessionEvents` | 宿主 → 领域 | 按 session/seq 只读会话事件；事件来源是权威，不读助手推断作为用户授权 |
| `MediaInputs` | 宿主 → 媒体 | 仅沿当前 turn 用户 grants 解析媒体来源；不新增授权、不绕过 `MediaCallCtx.inputs` |
| `HostInfer` | 宿主 → 领域 | `complete/embed/rerank/classify`；`ModelTarget.credentialRef` 是逻辑引用，秘密仅由宿主按操作解析，永不进入 Rust/日志/DTO |
| `MemoryModels` | 宿主 → 记忆 | 抽取候选、embedding、rerank 的结果只是 `propose`/证据输入，不能直接写承诺 |
| `OutboundPolicy` | 宿主 → 媒体 | 图像展示/发布/持久化的许可与同意外部策略检查；领域不得自行假定已授权 |
| `PublicationGate` | 宿主 → 记忆 | 执行 Rust outbox 决定的技能发布/撤回（upsert/withdraw），不替领域决定何时晋升 |
| `AttachmentSink` | 宿主 → 媒体 | 核心只返回 `ArtifactRef` + 尺寸；宿主拉取/校验哈希/mediaType/大小，再调用 `attachments.saveImages`，是附件唯一写者 |
| `MediaAnalyzers` | 宿主/worker 运行时 → 媒体 | probe/extractFrames/transcribe/tag/diarize/embedAudio 的确定性可替换接缝；Rust worker 内部拥有实际工具进程与清理 |

TS 端口在 `packages/contracts/src/ports.ts`，Rust 对应在 `crates/dsh-copilot-contracts/src/ports.rs`；所有端口 DTO 字段纳入黄金样本等价校验。

`OutboundPolicy` 的 TS 生产接入：`packages/media/src/tools.ts` 的 `media_inspect` 在拉取帧字节或调用 `attachments.saveImages` 之前，先调用宿主注入的 `outboundPolicy.check({ kind: 'image', principalId, purpose: 'display_inline', sourceKind: 'derived_artifact', mediaId, mediaType }, ctx)`。未注入策略、策略抛错或 `allowed !== true` 时一律不 pull、不上传，`imageDelivery` 降级为 `text_degraded`。策略入口是 `MediaRuntimeOptions.outboundPolicy`（`packages/media/src/index.ts`）；显式注入优先。默认插件不自动启用任何策略，因此默认不会上传派生帧。宿主/operator 还可经插件 config 的 `outboundOperatorPolicy`（`Config` schema → `resolveMediaConfig` → `packages/media/src/outbound-policy.ts`）显式 opt-in 内置的 consent/license 策略：未配置/空对象仍是不注入策略的默认 fail-closed；`enabled:true` 后按 consent/license 记录标识、purpose/sourceKind/mediaType 白名单、可选 principal 限定与 `expiresAt` 判定，非法/过期/未覆盖一律拒绝并审计；`MediaRuntimeOptions.outboundPolicyAudit` 接收 allow/deny 审计事件。该策略是宿主许可职责，不是媒体领域规则，不持久化审计，也不替代真实 DSH clean-profile 复验。

## 4. 版本化与双端等价校验

三个版本独立演进：`CORE_CONTRACT_VERSION=1`、`MEMORY_CONTRACT_VERSION=1`、`MEDIA_CONTRACT_VERSION=1`（TS 记忆/媒体子路径还导出 `MEMORY_DOMAIN_CONTRACT_VERSION`/`MEDIA_DOMAIN_CONTRACT_VERSION` 别名，避免与旧媒体工具 envelope 的 `MEDIA_CONTRACT_VERSION` 同名混淆）；Rust 为 `CORE_CONTRACT_VERSION`/`MEMORY_CONTRACT_VERSION`/`MEDIA_CONTRACT_VERSION`。黄金 manifest 的 `schemaVersion` 描述清单本身的形状，和这三个接口版本独立。

校验链：

1. TS `manifest.test.mjs`：`contractManifest()`（版本、角色方法名、错误码分组、默认可重试性）与 `golden/v1.json` 深等；`core.test.mjs` 验证 `DomainError` 是普通独立 Error、码封闭、默认重试性。
2. TS `schema.test.mjs`：解析 TS 接口字段，与每个黄金样本的顶层键精确比较（仅扣除显式 runtime-only 字段 `CallCtx.signal`）。
3. Rust `tests/equivalence.rs`：读取同一黄金文件，比较 `contract_manifest()` 与逐码 `default_retryable`；用 serde 把每个黄金样本反序列化到具体 Rust DTO 再序列化，要求与原 JSON 完全相等。非空可选字段使用 `skip_serializing_if`，`deny_unknown_fields` 防止 Rust 悄悄多字段。
4. 编译骨架：`packages/contracts/test/types/{memory,media,ports}.ts` 实现全部角色/端口接口（方法抛占位错），证明后续票可在同一类型上编译；它们不是生产实现。

变更规则：任何破坏性字段/必填性/枚举值/错误码/方法变更，必须同一次变更更新 TS 与 Rust、对应域版本常量与 `golden/v1.json`（增补样本）；跨边界握手按各自版本 fail-closed。只加可选字段也必须更新双端类型与黄金样本；禁止只改一端或绕过黄金校验。版本不匹配不得静默重解释，客户端应拒绝不兼容范围。后续 worker RPC/协议帧版本另立文档，不能复用这三个接口版本冒充传输版本。

## 5. 架构边界与适配器禁区

`test/architecture-boundaries.test.mjs`（根 `pnpm test` 执行）强制：

- `packages/contracts/src/**/*.ts` 只能相对导入本地模块；包没有 `dependencies`/`peerDependencies`/`optionalDependencies`；不得出现 `HarnessError`。`memory.ts`/`media.ts` 互不导入，且没有 `execute(...)` 入口。
- Rust 契约 crate 的依赖仅 `serde`/`serde_json`，源码不引用 Cordis/napi/tauri/dsh-error/reqwest 等宿主或运行时依赖。
- 宿主适配器区：根 `src/**/*.ts` 与 `packages/{contracts,memory,media}/src/**/*.ts`（独立命名的 `packages/media/src/infrastructure/media-worker/**` 进程监督基础设施除外，它另有 SQL/网络/端口隔离断言）。这些文件不得出现业务 SQL（SELECT/INSERT/UPDATE/DELETE/CREATE TABLE/ALTER/PRAGMA 等）、`child_process` spawn/exec/fork、HTTP/fetch 调用或 sqlite/http 网络依赖。测试内含正负样本自检，确保扫描器真的能抓到违规。媒体下载的重定向必须走自定义 pinned-host 策略（禁止 `Policy::limited` 跟随任意主机，只允许 HTTPS 同主机）。
- 静态测试对仍在维护的旧 `MediaService`（59）公共方法/访问器验证其在 `service-method-mapping.json` 中恰好出现一次，目标属于新用例/管理角色或 `host-adapter:*`。旧 `MemoryService` 已在 #73 删除，映射中的 340 条只作为历史记录：测试只断言其源文件保持缺失，不再声称逐方法验证。

边界语义：宿主适配器只做翻译、身份/来源生成、schema/渲染、端口实现与错误映射；不得判断“是否该抽取/已授权/预算耗尽”，不得写业务 SQL 或实现领域状态机。媒体 worker 仍需被插件实例拥有和回收，但进程监督/传输属于**独立命名的基础设施运行时模块**，不应藏进业务 adapter 区以绕过本测试；该模块后续须有自己的故障注入与越界测试，且绝不能承载业务 SQL。ADR-0015 的目标仍是 Rust 核心独占 SQLite 与业务状态机。

记忆侧（#73）与媒体侧（#78）均已完成宿主切换：旧 TS 领域实现/旧测试已删除，秘密与媒体分别由 Rust napi 内核与 Rust worker 承担，各自新增 `memory-host-switch.md` / `media-host-switch.md` 记录薄适配层、真实测试、诚实能力缺口与无生产回退开关/双写的结论。

## 6. 契约测试与后续票如何接入

- 新实现必须在既有接口上提供真实行为（临时 SQLite/确定性 Clock/Ids/Models/Analyzers），不要新增第二个入口或 mock 私有表。
- 新票的契约测试放在相应包测试层，先声明遵守 `MemoryModule`/`MediaModule`/`Administration`/`Reconnaissance` 的一个角色，再由装配适配器注入端口；`test/types/*.ts` 的桩仅用于编译探针，不应被复制成生产空壳。
- 若需要新方法，先判断是否属于现有用例的 action 或应归管理/内部接缝；不得把 `execute(cmd)`  UNION 作为进程内接口，也不得把 `Reconnaissance` 暴露为第六个工具。
- 若某旧公共方法迁到宿主适配器，必须在映射 JSON 写明 `host-adapter:*` 目标与对应文档职责；若移到 Rust 内核，则目标必须是现有用例/管理角色。修改旧方法签名或新增公共方法会令映射测试失败，提示同步更新映射。
- 与 Spec #55 的边界：本基线只定义 `Reconnaissance` 接缝与默认策略/覆盖 DTO，不实现默认侦察业务行为；相关子票在 Rust 媒体核心实现时再填充 `ensure/snapshot/cancel` 的语义，不得改回 TS 编排。

## 7. 快速验证

在 worktree 根目录：

```bash
pnpm --filter dsh-copilot-contracts test
cargo test --manifest-path crates/dsh-copilot-contracts/Cargo.toml --offline
node --test test/architecture-boundaries.test.mjs
```

完整回归使用根 `pnpm typecheck`、`pnpm test`（含记忆/媒体已有测试）与 Rust 契约测试。
