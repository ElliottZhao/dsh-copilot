# Spec #67 follow-up：MediaAdministration 剩余动作与维护一致性（H-02 + B9 剩余）

- 分支：`g-media-admin`（从 `integration/spec-67-rust-core` tip `47b2461` 切出；完成后合并当时最新集成 tip）。
- 范围：`MediaAdministration.index/analyze/music/inspectDelivery`、Rust worker 维护一致性检查/修复，以及媒体工具的两阶段 inspect 交付。
- 结论：**四个管理动作都已不再是适配器桩；`ConsistencyRepair` 不再是 `MEDIA_NOT_IMPLEMENTED`。但 H-02 的完整目标仍受 H-01（真实推理适配器）约束：`analyze` 仅 light 结构分析可执行，speech/speakers/tags/diarization 仍显式拒绝；embedding rebuild 在无宿主 adapter 时返回 `ok:false` 且不改数据。**

## 1. 已落地能力

| 动作 | 领域实现 | 行为与证据 |
| --- | --- | --- |
| `MediaAdministration.index` | `media/admin/index.rs` | `search` status/rebuild/drop 走真实 FTS 派生索引（可重建已有证据）；`embedding` status 从 `media_embedding_index_meta`/`media_embedding_vectors` 报告 `missing/ready/stale`；无 embedding adapter 的 rebuild 返回 `ok:false` + message（不是假成功）；`drop` 删除派生向量。`media.search.index` 与 `media.admin.index` 共用同一实现。 |
| `MediaAdministration.analyze` | `media/admin/analyze.rs` | `rerun light` 重新探测并运行 ffprobe/ffmpeg 轻量结构分析（audio silencedetect / video scene cuts），追加新的不可变证据、coverage 与 `media_analysis_runs`，创建 `media_tasks(kind=light_analysis)`；`cancel` 把 queued/running 任务置 `cancelled` + `MEDIA_CANCELLED`（终态幂等）；`resume` 对 light 任务用同一 task id 重新执行，complete 幂等。其它 target 的 rerun/resume 显式 `MEDIA_NOT_IMPLEMENTED`（无真实执行器，不伪排队）。 |
| `MediaAdministration.music` | `media/admin/music.rs` | `register-work` / `register-recording` / `link-recording` / `export-domain` 语义按旧 TS 领域测试契约迁入 Rust：仅接受 `user_declared`/`trusted_catalog`/`catalog_import` 来源；不存在的 work/recording/media 返回 `MEDIA_NOT_FOUND`；id 前缀 `mwk_/rec_/rln_`；导出含 works/recordings/assets/links/fragments/labelObservations（`frag_` 由 media/stream/interval 的 SHA-256 前 24 位确定生成），窗口级标签只附着在片段/显式链接的 recording 上，不成为 work 属性；数据持久化在同一个 v7 SQLite。 |
| `MediaAdministration.inspectDelivery` | `media/admin/delivery.rs` + `MediaInspectRequest.deferDelivery` | `confirm` 按 `delivered.coverageUnknown` + `delivered.modalities` 写 `delivered/partial/gap` 并保存 delivered JSON；`reject` 清空 delivered、置 `coverage_unknown=1` 并按稳定 error code 映射 `cancelled/timeout/budget_exceeded/failed`。worker 的 `media_inspect` 现在以宿主 `CallCtx.requestId` 记录 `media_requests.request_id`；`deferDelivery=true` 且有帧时先记 `gap`/无 delivered，等宿主确认/拒绝。工具层在真实附件 `saveImages` 成功（或策略降级仍保有本地证据）后 confirm；拉取/上传失败时 reject 并返回原错误。 |
| 维护一致性 | `media/consistency.rs` | `consistency-check` 报告 SQLite quick_check/foreign key、派生 search 索引状态、embedding 派生行、来源 availability、帧缓存缺失/孤儿文件及孤儿 FTS/meta 行；`consistency-repair` 重建过期/缺失 search 索引、清除孤儿 FTS/meta 与 embedding 派生行、删除未引用帧缓存文件、刷新来源状态；`dryRun:true` 只报告不写。修复不动权威证据（测试断言 evidence 计数不变）；未知 mediaId 返回 `MEDIA_NOT_FOUND`。 |
| RPC / 薄适配器 | `media-worker/src/{protocol.rs,server.rs}`、`packages/media/src/adapters/rust-media-administration.ts`、`supervisor.ts` | 新增 `media.admin.index/analyze/music/inspectDelivery`；`MEDIA_ADMIN_METHODS` 与 `tests/media-admin-methods-v1.json` 同步为 6 个方法（均非幂等、必须带 idempotencyKey）；TS `methodPolicy` 同步；`RustMediaAdministration` 四个方法只做序列化/错误映射，不再返回 `MEDIA_NOT_IMPLEMENTED`。 |

## 2. 新增/更新的测试（实际运行）

- Rust 领域：`crates/dsh-copilot-media-worker/tests/media_admin_domain.rs` 新增 5 条：
  - music：注册/链接/导出/label observation 片段语义、错误码、重开持久化、确定性导出；
  - inspectDelivery：宿主 requestId、deferred 初始 `gap`/null delivered、confirm/partial/gap、reject 四类 status、幂等与未知请求；
  - index：search status/rebuild/drop、embedding 真实状态、无 adapter rebuild 不假成功、未知 mediaId；
  - analyze：light 重跑追加证据与 runs、任务 lifecycle（cancel/resume/terminal 幂等）、非 light target 显式拒绝；
  - consistency：check 发现问题 → dryRun 不改 → repair 重建 FTS/清理孤儿 FTS 行和孤儿帧文件 → check healthy、证据数不变。
- Rust 既有回归：`tests/media_maintenance.rs` 的 B9 断言从“repair 抛 MEDIA_NOT_IMPLEMENTED”改为真实修复成功；`tests/media_domain.rs` 的 inspect 默认交付仍通过；`runtime_rpc.rs`/TS golden 测试覆盖 6 个 admin 方法与 `methodPolicy` 一致。
- TS 真实 worker：`packages/media/test/rust-media-administration.test.mjs` 增加 1 条端到端用例（真实 worker 二进制）：open 后调用 index search/embedding、music 四个动作、deferred inspect + inspectDelivery confirm/reject、analyze light rerun 与 speech 显式拒绝；原测试的 index 断言改为真实 `MEDIA_NOT_FOUND`。
- 宿主接线：`packages/media/src/tools.ts` 的 `MediaToolHost.inspectDelivery` 由 `index.ts` 注入；`host-switch.test.mjs` 原有 inspect/OutboundPolicy 路径继续通过（策略允许 → confirm；本地 text_degraded 也确认已交付证据）。
- 本文件写就时实际运行（win32-x64、Niubash、Node v26.14、cargo 1.100.1）：`pnpm typecheck` exit 0；`pnpm --filter dsh-copilot-media test` 40/40 pass；media-worker cargo 总计 67 passed / 0 failed（比基线 62 增加 5 条 domain 测试）。合并集成分支后的最终全量复跑结果见 §4（由最终提交时填写/以本文件末尾为准）。

## 3. 契约与行为变化

- `MediaInspectRequest` 新增可选 `deferDelivery?: boolean`（TS/Rust/golden 同步）；缺省行为不变（立即记录 delivered/gap）。真正走工具路径且宿主支持图像回写/能力为 supported 时，工具自动带 `deferDelivery:true`，随后向 worker 调用 `inspectDelivery confirm|reject`。
- 新增 worker 方法均要求 idempotencyKey，且 idempotent=false；`media-admin-methods-v1.json` 与 TS `methodPolicy` 不再只有 2 个方法。
- `consistency-check` 的 `ok` 仍表示 SQLite integrity 是否 ok；新增 `healthy` 表示是否无任何 issue。`consistency-repair` 返回 `repaired`/`rebuiltSearchIndexes`/`removedOrphanCacheFiles`/`removedOrphanIndexRows`/`remainingIssues`/`report`。
- `analyze` 目前只真正执行 `target:'light'`；speech/speakers/tags/diarization 的 rerun/resume 返回 `MEDIA_NOT_IMPLEMENTED`（message 说明没有配置执行器）。这是诚实的剩余缺口，不是假成功。
- embedding index rebuild 在 worker 侧没有本地 embedding adapter 时返回 `ok:false` 与 `message`；status 反映已存储向量的真实 meta/计数。

## 4. 合并集成 tip 后的最终验证

补齐轮验收（`g-acceptance`，基线 `integration/spec-67-rust-core` tip `157b043` 已含本分支）在隔离 worktree 实际复跑：`pnpm install --frozen-lockfile --offline --store-dir C:\Users\ellio\.dsh\pnpm-store\v11` exit 0（lockfile 未改）；`pnpm typecheck` exit 0；`CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` exit 0（contracts Node 条目 11 = 8 条具名 + 3 类型探针、architecture 11、memory 29、media 41，全部 pass/0 fail）；`CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` exit 0（30 个 test-result 块合计 130 passed / 0 failed：contracts 6、memory-core 54、media-worker 70）。其中 media-worker 的 `media_admin_domain` 5 条与 TS 真实 worker admin/audio/supervision 等回归在本轮全量运行通过；完整命令/遗留见 [spec-67-followup-summary.md](./spec-67-followup-summary.md) §3–§4。

## 5. 诚实未达成 / 遗留风险

- **H-01 仍不在本票范围**：whisper.cpp/sherpa-onnx/ONNX 真实推理适配器与 audio inspect 未迁入；因此 `analyze` 的 speech/speakers/tags/diarization 不能真正执行，embedding rebuild 依赖宿主 embedding adapter（本 worker 不内建）。这些 target 显式返回 `MEDIA_NOT_IMPLEMENTED` 或 `ok:false`，不会伪造成功。
- `analyze` 的 light 重跑是同步 RPC；没有后台队列/进度事件。`cancel` 对已入队/运行中的 `media_tasks` 行生效，但同步 light 重跑在单次 RPC 内完成，跨请求取消正在运行中的 ffmpeg 依赖原请求的 cancel signal，而不是 admin `cancel` 动作。
- 一致性修复的 search rebuild 目前是全库派生索引修复（不按 mediaId 限定）；孤儿帧缓存清理按 worker artifact 目录的未引用文件处理；旧 TS 的 TTL/retention 策略、帧缓存目录分层（按 media hash）与完整清理调度仍未等价迁入。
- 维护一致性不修复 `inspect_frame_file_missing`（存在 metadata 但文件丢失，无法从证据重建）；报告保留该 issue，`repaired` 为 false。
- 旧 TS 富输出形状/工具兼容缺口（H-05/L-01）未因本票据改变；跨平台、签名、真实 DSH 设置页/热重载/崩溃故障注入仍需宿主级验证。
- 并发说明：本轮其他工作树同时改动 memory-core/media-worker/contracts/adapters；合并集成分支时只保留本票据所需的最小共享入口追加，未恢复任何旧 TS 领域实现或双实现/回退开关。
