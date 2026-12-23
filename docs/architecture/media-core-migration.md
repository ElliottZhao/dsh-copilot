# 媒体领域核心迁入 Rust worker（Issue #75 切片）

- 状态：实现切片已落地（expand–contract）；旧 `MediaService` 与旧测试保留，等 #78 切换删除。
- 位置：`crates/dsh-copilot-media-worker/src/media/`、`packages/media/src/adapters/rust-media-module.ts`。
- 依据：ADR-0015、Issue #75、`docs/architecture/media-worker-protocol.md`。

## 已落地能力

| 领域 | Rust 位置与行为 |
|---|---|
| 存储/迁移 | `media/migrations.rs` + `media/sql/v1.sql`…`v6.sql` 保留旧 v6 schema（含 FTS5、证据不可变触发器与级联）；`v7.sql` 为 additive `sampling_plans` 策略列与预留 `media_recon_jobs`/`media_recon_snapshots` 表。单事务迁移，`PRAGMA user_version` 权威；失败回滚并保持旧版本（`MEDIA_MIGRATION_FAILED`）。 |
| 资产 | `MediaCore::open_media`：校验当前 turn 的 `MediaInputGrant`，哈希文件、按 content hash 去重、登记/失效来源引用；返回不含原始路径的 DTO。 |
| 结构证据/覆盖 | worker 内 `sidecar.rs` 直接以 argv 调用 ffprobe 归一化时间基/VFR 元数据，并调用 ffmpeg silencedetect 生成 `audio_activity` 证据与覆盖行；覆盖汇总从覆盖行/证据派生，不持久化冗余摘要。 |
| 读 | `MediaCore::read`：canonical `(start,end,evidenceId)` 排序，range/modality 过滤，`limit`/`maxChars` 与不透明 cursor 分页；`media_requests` 分开存 requested/delivered，重复请求标记 reused。 |
| 采样/对齐/inspect | `MediaCore::inspect`：校验 range/fps/分辨率/crop 与硬预算；生成 `sampling_plans`，真实 ffmpeg 抽帧，落 `media_inspect_frames`/evidence/覆盖；帧以 `ArtifactRef` 暴露并支持校验拉取；相同参数且缓存完整时复用，不重复追加证据；失败/超时/取消写 failed request 且不删除已提交证据。 |
| 证据生命周期 | `media_evidence_no_update` / 存活资产生效期内的 `media_evidence_no_delete` 触发器；Rust 无更新/删除证据 API；源文件缺失或大小/mtime 变更会标记来源 stale/missing 并保留历史证据，后续观察返回 `MEDIA_SOURCE_NOT_FILE`；`delete_media` 原子写 tombstone/cleanup audit 并依靠 FK cascade 清理派生状态。 |
| RPC | `media.open/overview/read/inspect` 接收 `{input,ctx}`；`req.deadlineMs` 与 `cancel` 通过 `CancelSignal` 传入领域/sidecar；`inspect` 的 artifact 注册到 host job，供既有 `credit`/`pull` 分块拉取。共享黄金 `tests/media-methods-v1.json` 由 Rust 与 TS 两端校验。 |
| TS 适配器 | `RustMediaModule` 仅经 `MediaWorker` 端口序列化 ctx、传 signal/deadline/idempotencyKey/jobId 并映射错误码；额外 `pullInspectArtifact` 让宿主附件层拉取/校验后回写。无 SQL、无 spawn、无 fetch。 |

## 真实测试（当前分支实际运行）

```bash
cargo test --manifest-path crates/dsh-copilot-media-worker/Cargo.toml --offline
pnpm --filter dsh-copilot-contracts build
pnpm --filter dsh-copilot-media build
pnpm --filter dsh-copilot-media build:worker
pnpm --filter dsh-copilot-media exec node --test test/rust-media-module.test.mjs
node --test test/architecture-boundaries.test.mjs
pnpm --filter dsh-copilot-contracts test
```

Rust 覆盖：真实 WAV/MKV 语料经 ffprobe/ffmpeg；open 哈希/去重/授权/错误码；overview/read 覆盖派生、排序与 cursor 无重复；证据 UPDATE/DELETE 拒绝与删除级联；v6 老库原地升级 v7 保留旧证据；v7 迁移失败原子回滚；inspect 真实抽帧、SHA-256 校验、缓存复用、预算失败记录、取消/截止与证据不丢失；真实 worker 子进程 RPC 的 open→overview→read→inspect→pull 全链路、幂等键、未授权、超时与连接健康。

TS 覆盖：同一真实 worker 二进制经 `MediaWorkerSupervisor` + `RustMediaModule` 的五个用例接口（search 明确未实现）、artifact 拉取哈希、错误映射、取消/超时；架构边界测试；共享方法策略黄金。

## 尚未完成的 #75/#76/#55 面

- `MediaModule.search` 尚未迁移（适配器明确抛 `MEDIA_NOT_IMPLEMENTED`，没有假结果）；检索索引/embedding/retrieval 属 #76。
- inspect 仅交付 frames；audio 模态明确记录 `audio_not_configured`，speech/tags/speaker/embedding 领域未迁入。结构分析已覆盖音频活动与镜头切换。
- `Reconnaissance` 仅预留 schema 表与采样策略列，未实现 `ensure/snapshot/cancel`（Spec #55）。
- 已有冻结黄金：`packages/media/test/golden/media-core-v1.json` 固定旧 TS 在 `large-2s.mkv` 上的 open/overview/read/inspect 归一化结果，`media-core-golden.test.mjs` 同时运行旧 `MediaService` 与真实 Rust worker 并对齐 coverage/排序/文本/帧时间，权限错误码也对照；另有旧 v6 schema/证据行原地升级测试。尚未冻结完整旧 TS 写路径生成的数据库语料集与所有分析器（speech/tags/speaker/embedding/search）的逐字段 diff；inspect 时间目前使用 range+fps 的规范目标时间，未复刻旧 TS 的真实 PTS 选择与 VFR 映射，切换前需补冻结数据库和 PTS 对照。
- 取消测试覆盖领域层预取消/截止、worker RPC 超时、真实 worker 中长视频 (`large-2s.mkv`) inspect 在 ffmpeg 抽帧期间被 cancel 终止（已重复运行 3 次），并验证已提交证据仍可读；`media_requests` 对幂等键重放的业务去重仅靠内容/请求哈希与缓存复用，未做跨重启的完整幂等账本。
- 源文件完整性仅在访问时比较 size/mtime；未实现旧 TS 的全部维护/一致性修复、清理缓存与 frame 目录回收。
- 旧 TS 实现本票不删除；#78 切换时删除旧领域实现并让工具层改接 `RustMediaModule`（含附件 `saveImages` 与渲染）。

## #77 关联（媒体运行时与模型管理）

媒体运行时与模型管理的 worker 切片（manifest/硬件探测/下载/档位/运行时监督/维护/清理）见 [media-runtime-migration.md](media-runtime-migration.md)。仍未迁：speech/tags/speaker/embedding 推理适配器与 `MediaAdministration.index/analyze/music/inspectDelivery`。
