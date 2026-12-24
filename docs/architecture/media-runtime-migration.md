# 媒体运行时与模型管理迁入 worker（Issue #77，已由 #78 切换）

> **#79 最终验收修订（2026-12-24）**：本文件是分票实现记录；其中“未完成/未验收/旧实现仍保留”等表述以 [Spec #67 最终验收报告](../acceptance/spec-67-final-acceptance.md) 为准。win32-x64 的 Node 26.14 与 DSH Electron Node 24.22 加载、真实 DSH 0.3.0-rc.5 clean profile 最小全链路、打包内容校验与迁移后性能基线已实测；跨平台/代码签名、未迁入 Rust 的能力与旧 342 条测试的逐条等价迁移仍未完成。

- 状态：已切换。旧 TS `models.ts`/`runtime.ts`/`manifest.ts`/`hardware.ts`/`downloader.ts` 与旧测试已删除；Settings remote-methods 在 `packages/media/src/service.ts` 的薄 facade 中只做参数校验/翻译，领域动作全部经 `RustMediaAdministration.runtime/maintain`。
- 位置：`crates/dsh-copilot-media-worker/src/runtime/`、`src/media/maintenance.rs`、`packages/media/src/adapters/rust-media-administration.ts`。

## 已落地能力

| 领域 | 行为 |
|---|---|
| 清单 | 校验 host 拥有的 pinned `model-manifest.json`（schemaVersion 1、64 位 lowercase SHA-256、仅 https 无凭据 sourceUrl、file/zip、三档、字节数一致）；路径只经 worker 环境变量 `DSH_MEDIA_MODEL_MANIFEST`，不来自请求。 |
| 硬件/档位 | RAM/磁盘/nvidia-smi 只读探测；tier_fit 计算 fits/low_vram/low_disk/insufficient_vram_and_disk/unknown 与推荐档位。 |
| 下载/校验/解压 | 仅取 manifest 固定 https URL，流式 .part，大小/SHA-256 校验，取消/失败清理；安全 ZIP 解压（拒绝绝对路径/反斜杠/../设备名/符号链接/重复 entry/超限）且只接受 pinned entry。 |
| 运行时监督 | 单槽 GPU 准入、VRAM margin、timeout/cancel 双时钟、进程树终止（Windows taskkill /T /F、Unix killpg）、idle TTL、unload/dispose；smoke 运行安装后的 `--version`。 |
| 模型动作 | `media.admin.runtime`：status/download/retry-download/cancel-download/select-tier/select-runtime/remove-artifact/remove-all-artifacts/smoke-test；下载/重试要求 confirmed:true，只认 pinned id。 |
| 维护/清理 | `media.admin.maintain`：run-maintenance/status/delete/purge/source-state/refresh-source(s)/consistency-check/repair/migration-status/list-tasks/list-cleanup-audit。 |

## Settings 状态投影

- 领域 DTO `MediaRuntimeStatus`（`packages/contracts/src/media.ts` 与 Rust 同步）新增可选 `detail`。Rust `RuntimeService::status` 从 pinned manifest/worker state/hardware 生成只读展示投影（hardware/models/artifacts/tiers/downloads/runtimes/runtime/recommendation/policy/manifest/capabilities/analyzer statuses）；薄 facade 合并后供既有原生 `client.js` 使用，不暴露路径/凭据，不产生额外授权。
- 该投影不再硬编码 analyzer configured=false：只有 worker 自己的 Whisper 适配器可由宿主环境或已选、已安装且校验过的 pinned runtime/model 解析时才报告 speech configured/available；补齐轮 3 后，只有当宿主显式提供 `hostInfer` 端口、握手协商 `host-infer` 能力时才报告 `tagAvailable/semanticSearchAvailable=true`（worker 内没有内置 provider/模型）。speaker/diarization 仍明确不可用。安装资产本身不等同于推理可用。

## 测试与诚实边界

- Rust `runtime_domain.rs`/`runtime_rpc.rs` 与 TS `rust-media-administration.test.mjs` 覆盖 manifest/硬件/下载/zip/监督/档位/runtime RPC/维护。
- 宿主 `host-switch.test.mjs` 覆盖九个 remote-methods 描述符、参数校验、固定 ID、确认门禁、status 投影与卸载清理。
- **部分完成**：worker 内的 whisper.cpp speech 适配器已真实运行（`media.inspect` audio 与 `MediaAdministration.analyze target:speech`，见 [g-media-infer follow-up](../acceptance/spec-67-followup-g-media-infer.md)、[g2-media-speech-admin](../acceptance/spec-67-followup-g2-media-speech-admin.md)）；sherpa-onnx/ONNX 本地推理适配器仍未迁入。补齐轮 3（#92）新增显式反向 `host.infer` 与 TS `HostInfer` 端口：配置端口后 `analyze target:tags` 真实执行并写不可变标签证据/覆盖/run/task（无端口 `MEDIA_NOT_INSTALLED`），embedding rebuild 与 hybrid/semantic 查询向量经该端口 `embed` 生成（无端口 rebuild `ok:false`、搜索诚实降级）；speakers/diarization 仍显式 `MEDIA_NOT_IMPLEMENTED`。`MediaAdministration` 的 `index`/`music`/`inspectDelivery` 已不再是桩；`analyze` 的 `light` 与已配置 `speech` 真实执行，`admin cancel` 可跨请求中断运行中的结构/Whisper/标签推理，带宿主 `jobId` 时按信用发送真实阶段进度事件；推理期间不持 SQLite 连接锁。consistency-check/repair 已实现派生 FTS 重建、孤儿索引行/孤儿帧文件清理与来源刷新；完整旧 retention/TTL 调度与少量帧缓存细节仍未全迁。下载仍是同步 RPC、无进度事件；未做真实网络下载 E2E 与真实 DSH clean-profile 验收。
- 旧的 TS `model-settings/runtime-lifecycle/downloader` 等测试随旧实现删除；不再声称其通过。
