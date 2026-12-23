# 媒体运行时与模型管理迁入 worker（Issue #77 切片）

- 状态：核心切片已落地（expand–contract）；旧 `MediaService`/`ModelManager` 与旧测试保留，等 #78 切换删除。
- 位置：`crates/dsh-copilot-media-worker/src/runtime/`（`manifest.rs`/`hardware.rs`/`download.rs`/`supervisor.rs`/`service.rs`）、`src/media/maintenance.rs`、`packages/media/src/adapters/rust-media-administration.ts`。
- 依据：ADR-0015、Issue #77、`docs/architecture/media-worker-protocol.md`。

## 已落地能力（worker 独占）

| 领域 | Rust 位置与行为 |
|---|---|
| 清单 | `runtime/manifest.rs`：解析并校验 host 拥有的 `packages/media/model-manifest.json`（schemaVersion 1、id 形状、64 位小写 SHA-256、仅 https 无凭据 sourceUrl、install file/zip 字段、artifact/runtime/tier 引用、tier 字节合计等于 pinned 资产、恰好三档）。host 经 `DSH_MEDIA_MODEL_MANIFEST` 指定路径；环境缺失/非法只产生 degraded 状态，不抛路径。 |
| 硬件探测 | `runtime/hardware.rs`：RAM（Windows GlobalMemoryStatusEx / Linux /proc/meminfo）、插件数据盘（GetDiskFreeSpaceExW / statvfs）、nvidia-smi CSV GPU 事实（`--query-gpu=...`，无 GPU 时 `gpu-probe-unavailable`）；`max_free_vram` 为 VRAM 准入输入。`tier_fit` 计算 fits/low_vram/low_disk/insufficient_vram_and_disk/unknown，`degraded` 暴露 `low-vram` / `low-disk` / `hardware-probe-unavailable`，`recommended_tier` 随之在 balanced/light 间回落。 |
| 下载/校验/解压 | `runtime/download.rs`：仅取 manifest 固定 https `sourceUrl`，流式写 `.part`、字节数上界、SHA-256 校验、失败/取消清理；安全 ZIP 解压（拒绝绝对路径/反斜杠/`..`/设备名/符号链接/重复 entry/超限）并只接受 pinned `entryFileName`+大小+`entrySha256` 的唯一条目；`assert_owned_path`/`remove_owned_path` 拒绝超出 `artifacts/` 或符号链接 junction。真实 HTTP 客户端为 reqwest blocking（唯一出站网络依赖，仅本模块）；测试用确定性 `Fetcher`。 |
| 模型档位与运行时切换 | `runtime/service.rs`：`RuntimeService` 独占 `<dataDir>/model-state.json`（与旧 `PersistedModelState` schemaVersion 1 同形：`selectedTier`/`selectedRuntimeId`/`installed`）与 `artifacts/`、`downloads/`。9 个 runtime admin 动作：`status`、`download`、`retry-download`、`cancel-download`、`select-tier`、`select-runtime`、`remove-artifact`、`remove-all-artifacts`、`smoke-test`。`download`/`retry-download` 必须 `confirmed:true`（否则 `MEDIA_CONFIRMATION_REQUIRED`），只接受 manifest 内 id（否则 `MEDIA_INVALID_INPUT`），其它操作同样只认 pinned id。 |
| GPU 串行准入/监督 | `runtime/supervisor.rs`：`RuntimeSupervisor` 单槽串行（Condvar gate），每次 launch 前重读硬件、`freeVram < estimate + safetyMargin` 则 `MEDIA_INSUFFICIENT_VRAM` 且不 spawn；`run` 有 timeout/cancel 双时钟 + 进程树终止（Windows taskkill /T /F、Unix killpg）并保留 stdout/stderr tail；`acquire/release/tick_idle/unload/dispose` 实现 idle TTL 卸载（请求循环每次 `tick_idle()`，无后台 timer 常驻）。smoke 用安装后的 runtime 入口执行 `runtimeArgs + --version`，解析 `version:` 摘要记录 lastSmoke；失败/低 VRAM 记录 diagnostic code。 |
| 清理/TTL/维护 | `src/media/maintenance.rs` 扩展 `MediaCore::maintenance`：`run-maintenance`（清 orphan `media_recon_jobs`/`media_recon_snapshots`/`media_requests`，写 `media_cleanup_audit` 与 `schema_meta.maintenance_last`）、`maintenance-status`、`delete`/`purge`（复用原子 tombstone + audit + FK cascade；`delete_media` 的 removed 计数新增 `reconJobs`/`reconSnapshots`）、`list-tasks`、`list-cleanup-audit`、`migration-status`（user_version 权威）、`consistency-check`（PRAGMA quick_check）、`consistency-repair`、`source-state`、`refresh-source(s)`。v7 预留 recon 表被清理并随资产删除级联。 |

## RPC 与 TS 适配器

- 新方法 `media.admin.runtime` 与 `media.admin.maintain`：参数 `{ input, ctx }`（`input` 为 `MediaRuntimeAdminRequest` / `MediaMaintenanceAdminRequest`，`ctx` 为 `CallCtx` wire 形态）。两者有副作用，**强制 `idempotencyKey`**；policy 同时写在共享黄金 `crates/dsh-copilot-media-worker/tests/media-admin-methods-v1.json`（Rust `MEDIA_ADMIN_METHODS` 与 TS `methodPolicy` 各校验一次）。
- `crates/dsh-copilot-media-worker/src/server.rs`：`media.admin.*` 分派进 `run_media_admin_req`（设置 ctx.signal 的 CancelSignal 与 deadline、错误码原样 `MEDIA_*`、返回 DTO 序列化）；`run_stdio` 构造 `RuntimeService::from_env(media_db)`，退出 `dispose()`；每个请求开头 `tick_idle()`。`protocol.rs` 只有新增常量 `MEDIA_ADMIN_METHODS`。原 `media.open/overview/read/inspect` 不变。
- `packages/media/src/adapters/rust-media-administration.ts`：`RustMediaAdministration implements MediaAdministration`。`runtime`→`media.admin.runtime`、`maintain`→`media.admin.maintain`；`index`/`analyze`/`music`/`inspectDelivery` 明确抛 `MEDIA_NOT_IMPLEMENTED`（没有假实现）；只翻译 CallCtx、deadline、AbortSignal、idempotencyKey 与错误码，不写 SQL、不 spawn、不 fetch。
- 契约对齐修正：Rust `MediaRuntimeAdminAction` 的 serde rename 从 `lowercase` 改为 `kebab-case`（与 TS `MEDIA_RUNTIME_ADMIN_ACTIONS` 的 `select-tier`/`smoke-test` 等一致）；黄金样本与等价测试不变通过。

## 实际运行验证（本 worktree）

```bash
cargo test --manifest-path crates/dsh-copilot-media-worker/Cargo.toml --offline
cargo test --manifest-path crates/dsh-copilot-contracts/Cargo.toml --offline
pnpm --filter dsh-copilot-contracts build && pnpm --filter dsh-copilot-media build
node packages/media/scripts/build-media-worker.mjs
cd packages/media && node --test test/rust-media-administration.test.mjs
node --test test/architecture-boundaries.test.mjs
```

Rust 新增：`tests/runtime_domain.rs`（14：manifest/hardware/download/zip/supervisor/store/smoke 的真实行为，含 cmd.exe 拷贝作 runtime 的 smoke 版本解析、低 VRAM 不 spawn、timeout/cancel 杀进程、idle TTL 卸载、SHA 不匹配清理、zip 安全）、`tests/runtime_rpc.rs`（3：真实 worker 进程上的 media.admin.runtime 状态/分档/确认/非法 id/缺幂等键/迁移状态/run-maintenance/审计/未知方法 + golden）、`tests/media_maintenance.rs`（2：run-maintenance 与 recon 表级联/审计/一致性）。TS 新增 `packages/media/test/rust-media-administration.test.mjs`（2：真实 worker 的 admin 适配、deadline/错误码、golden policy）。

## 尚未完成 / 后续票扩展点（诚实边界）

- **whisper.cpp / sherpa-onnx / ONNX 标签/embedding 适配器尚未迁入**：本切片只做到 runtime 可执行文件的安装、VRAM 准入与 smoke 运行；speech/tags/embedding 的真实转写/标签/向量推理仍只在旧 TS 实现里（#78 前保留）。`speechAvailable` 仅按已装必需资产派生，`tagAvailable`/`semanticSearchAvailable` 恒 false。
- **admin 其余角色**：`MediaAdministration.index/analyze/music/inspectDelivery` 在 adapter 里明确 `MEDIA_NOT_IMPLEMENTED`；对应 worker 方法未注册。原 #75 的 `media.search` 属 #76。
- **精简 DTO**：`MediaRuntimeStatus` 只有 #68 约定的汇总字段；旧 TS 的 tier catalogue/artifact/download 进度/hardware 明细未逐字段暴露（settings 页完全对齐需要扩展 contracts，双端 golden 同步）。下载是同步 RPC（在 worker 线程内完成后再返回）；无 progress event；`cancel-download` 通过共享 CancelSignal 实现但尚无确定性并发测试。
- **maintenance 是子集**：consistency-check 只做 PRAGMA quick_check；consistency-repair 返回 repaired 0；source refresh 只按文件是否存在更新 availability；未迁旧 TS 的完整 retention/一致性修复与 frame 缓存目录回收规则。`tick_idle` 只有收到请求时才检查，没有独立后台定时器；idle TTL 默认沿用旧值但未从 TS config 注入（`DSH_MEDIA_*` env 未提供调参）。
- **测试覆盖边界**：下载用确定性 `Fetcher`（未做真实网络下载 E2E），`HttpFetcher` 仅编译；未迁旧 TS 的 `runtime-lifecycle`/`model-settings`/`downloader` 全部断言的每一项（如 junction 祖先拒绝、并发下载 busy、retry 状态机细节）。旧 TS 实现/旧测试仍全绿（expand–contract），工具层尚未改接 `RustMediaAdministration`（#78）。
