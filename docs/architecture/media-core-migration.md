# 媒体领域核心迁入 Rust worker（Issue #75，已由 #78 切换）

> **#79 最终验收修订（2026-12-24）**：本文件是分票实现记录；其中“未完成/未验收/旧实现仍保留”等表述以 [Spec #67 最终验收报告](../acceptance/spec-67-final-acceptance.md) 为准。win32-x64 的 Node 26.14 与 DSH Electron Node 24.22 加载、真实 DSH 0.3.0-rc.5 clean profile 最小全链路、打包内容校验与迁移后性能基线已实测；跨平台/代码签名、未迁入 Rust 的能力与旧 342 条测试的逐条等价迁移仍未完成。

- 状态：已切换。旧 TypeScript 领域实现与旧测试已删除；五工具、生命周期、设置远程方法、来源授权与图像/附件端口全部经 `RustMediaModule`/`RustMediaAdministration` 和 worker RPC。没有双实现、双写或生产回退开关。
- 位置：`crates/dsh-copilot-media-worker/src/media/`、`packages/media/src/adapters/rust-media-module.ts`、`packages/media/src/tools.ts`、`packages/media/src/index.ts`。
- 依据：ADR-0015、Issue #75、#78、`docs/architecture/media-worker-protocol.md`。

## 已落地能力

| 领域 | Rust 位置与行为 |
|---|---|
| 存储/迁移 | `media/migrations.rs` + `media/sql/v1.sql`…`v9.sql`：旧 schema 原地升级到 v9；v7 增加 `sampling_plans` 策略列与预留 recon 表，v8 增加 analyzer identify，**v9（#56）新增 `media_access_grants` 持久授权表**（principal + 会话 lineage/instance + 来源 source_id + mediaId/contentHash + 允许操作 + 签发/续期/过期/撤销时间 + job_id/parent_grant_id）。单事务迁移，`PRAGMA user_version` 权威；失败回滚并保持旧版本（`MEDIA_MIGRATION_FAILED`）。 |
| 资产/授权 | `MediaCore::open_media`：校验当前 turn 的 `MediaInputGrant` provenance 与 host-resolved lineage，哈希文件、按 content hash 去重、登记/失效来源引用，并在同一事务中为「principal + 当前 live session lineage + 具体 source_id + mediaId」创建或续期 grant（#56）。 |
| 授权校验（#56） | `media/grants.rs`：`overview/read/search/inspect` 在 `MediaCore` 数据层强制校验 live grant（主体、session_id、instance_id、lineage origin、mediaId、content_hash、允许 op、未过期未撤销）；`mediaId` 不再是能力；过期/撤销/foreign/无 grant 返回 `MEDIA_SOURCE_UNAUTHORIZED`。`MediaAdministration.access`（worker `media.admin.access`，host-only，非模型工具）支持 `list/grant/revoke`：显式 opt-in 重新签发、撤销与无路径的 grant 投影；`MediaCoreConfig.clock` 可注入确定性时钟。job-scoped attenuated capability 由 `MediaCore::issue_job_capability` 从 live interactive grant 衰减出（绑定 job_id/owner/ops/过期），`authorize_job_capability`/`authorize_job_operation` 在数据层校验，供 #57+ 后台 recon 使用。 |
| 结构证据/覆盖 | `sidecar.rs` 以 argv 调用 ffprobe 归一化时间基，并调用 ffmpeg silencedetect/scene-detect 生成 `audio_activity`/`shot_cut` 证据与覆盖。 |
| 读 | `MediaCore::read`：canonical `(start,end,evidenceId)` 排序、range/modality 过滤、`limit`/`maxChars` 与不透明 cursor 分页；`media_requests` 分存 requested/delivered 并标记 reused。 |
| 采样/对齐/inspect | `MediaCore::inspect`：校验 range/fps/分辨率/crop 与硬预算；生成 sampling plan、真实 ffmpeg 抽帧、写入证据/覆盖与 frame 缓存，以可校验的 `ArtifactRef` 暴露帧，支持缓存复用。 |
| 证据生命周期 | 证据 UPDATE/DELETE 触发器拒绝；来源缺失/大小或 mtime 变更标记 stale/missing 且保留历史证据；`delete_media` 原子 tombstone/audit + FK cascade。 |
| 宿主端口 | `src/host.ts` 只从当前 turn 用户消息/附件构造 `MediaCallCtx`（Actor/inputs/turnId）；工具层只用管线校验参数、映射错误与渲染；`attachments.saveImages` 是图像唯一写者。 |

## 当前测试

- `cargo test --manifest-path crates/dsh-copilot-media-worker/Cargo.toml --offline`：领域、真实 sidecar、真实 worker RPC、迁移/证据/取消/覆盖。
- `pnpm --filter dsh-copilot-media test`：真实 worker 二进制的适配器/协议/监督测试，以及 `host-switch.test.mjs` 的 apply 注册五工具、跨 turn 授权、图像同意/附件回写、设置远程方法与卸载清理。
- `node --test test/architecture-boundaries.test.mjs`：Cordis 入口/适配器不含业务 SQL/spawn/fetch；旧 MemoryService 映射与新的薄 MediaService facade 映射完整。

## 仍存在的边界（不伪造）

- 工具输出现在以领域 DTO 为基础，并保留固定工具信封、错误码、`coverageUnknown` 与 evidence/artifact id；旧 TS 的富展示字段尚未全部在 Rust 投影恢复（open 的 streams/container/probe/analysis、overview 的 structural items/semantic 列表、read 的完整 provenance/speaker annotation、inspect 的 requested/delivered/planIds/audio 详情）。
- inspect 的 frames 走 ffmpeg；显式请求 audio 时由 worker 的 `WhisperCppTranscriber` 在本机运行已安装/配置的 whisper.cpp，返回不可信转写证据并复用已提交分析。未配置时仍明确返回 `audio_not_configured`。ONNX tags/embedding、sherpa-onnx speaker/diarization 的真实适配器仍未迁入。
- 完整旧 maintenance（深度一致性修复、帧缓存回收、全部 retention 细节）仍是子集；source integrity 仅按文件存在/size/mtime。
- 旧的 TS 黄金对照与手动 eval 脚本已随旧实现删除；不再声称其通过。没有执行真实 DSH clean-profile 验收。
