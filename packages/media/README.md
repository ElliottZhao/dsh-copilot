# dsh-copilot-media

DeepSeek Harness 副驾驶的独立媒体证据子插件（workspace 包 `dsh-copilot-media`，插件行 `copilot-media`）。它登记用户明确给出的本地媒体、产生不可变结构证据与逐流覆盖，并提供原生 Settings 模型/运行时管理页（#26）。

> 当前进度：#19 的 `media_open` / `media_overview` 与 #26 的模型配置页/硬件自适应模型管理已实现；`media_search` / `media_read` / `media_inspect` 只注册并返回结构化 `MEDIA_NOT_IMPLEMENTED`，不检索、不读取、不抽帧、不产生语义覆盖。模型下载、校验与最小运行时 smoke test 已接通，但尚未把 Whisper 等模型推理接到媒体工具（留给 #20–#22）。

## 结构

| 文件 | 作用 |
| --- | --- |
| `model-manifest.json` | 固定清单：阶段 0A/0B 选定模型/运行时的精确来源 URL、版本、字节数、SHA-256、许可证、观测显存/磁盘估计、可选/未验证标记与 NO-GO 排除项。 |
| `src/contracts.ts` | 版本化公共契约：媒体资产/证据/覆盖 DTO、硬件与模型管理 DTO、稳定错误、可注入的 fetch/hardware/runtime/timer 接缝。 |
| `src/manifest.ts` | 清单严格校验：仅 https 官方 URL、64 位十六进制 SHA-256、ID 白名单、档位字节估计与固定制品一致。 |
| `src/downloader.ts` | 流式下载 + 同步 SHA-256 校验；路径安全 ZIP 解压（拒绝穿越、绝对/盘符路径、设备名、符号链接、超限展开与 CRC 错误）；带 junction/symlink 检查的插件自有目录清理。 |
| `src/models.ts` | `MediaModelManager`：确认门控、可观察进度、失败原因、重试、取消、固定档位/运行时切换、仅插件自有制品清理、最小 smoke test；后台状态只在插件目录持久化。 |
| `src/runtime.ts` | `MediaRuntimeSupervisor`：全局串行准入（并发 1）、每次准入实时读 VRAM、安全余量、绝对路径 + argv + `shell:false` + `windowsHide:true`、空闲 TTL 卸载、超时/取消/宿主释放时的进程树清理。 |
| `src/hardware.ts` | 只读硬件探测：RAM、DSH_HOME 所在卷磁盘、可选 `nvidia-smi` GPU/实时空闲显存/驱动；失败降级为 null/状态，不伪造。 |
| `src/service.ts` | `ctx.copilotMedia` / `MediaService`：媒体证据主契约 + 配置页 Remote 意图（只接受固定 ID/布尔确认/有限枚举）。 |
| `src/index.ts` / `src/host.ts` | `apply(ctx, config)` 接线：五个 `media_*` 工具、服务提供、生命周期释放、Settings 源模式 marker；当前 turn 授权与图像能力解析。 |
| `client.js` | 原生 `settings.section` 条目 `copilot-media`：宿主主题变量/locale；显示实时硬件、三档体积/显存估计/许可证/理由/状态、固定制品、进度/失败/重试/取消、显式确认下载与清理、档位/运行时选择、最小 smoke test；卸载时清理 Remote、监听与唯一轮询定时器。 |
| `test/` | 只经公共 `MediaService` / `apply` / 原生 Client 模块与导出运行时契约的确定性 `node:test`；无真实网络/GPU 下载。 |

## 模型与运行时清单（#26）

三档来自已提交的阶段 0 决策；数字是单次 RTX 4060 Laptop 观测或固定文件大小，不是性能承诺。

| 档位 | 内容 | 下载大小 | 安装后磁盘估计 | 显存规划估计 | 许可证 | 状态/理由 |
| --- | --- | ---: | ---: | ---: | --- | --- |
| 轻量 `light` | 内置探测/结构分析，无模型 | 0 | 0 | 0 | 无下载制品 | 阶段 0 未验证质量足够的小型 ASR（sherpa tiny 双语质量不足），因此不伪造“小模型回退”。 |
| 均衡 `balanced` | 官方 whisper.cpp CUDA 12.4 v1.9.2 + Whisper large-v3-turbo ggml Q5_0 | 1,244,652,644 B (1.16 GiB) | 2,426,795,620 B (2.26 GiB) | 966 MiB（+可配 512 MiB 安全余量） | MIT | 阶段 0A 默认：单个 29.86 s 合成中英样本转写正确、有时间戳、显存低于 Q8_0。 |
| 高质量 `high-quality` | 同一运行时 + Whisper large-v3-turbo ggml Q8_0 | 1,544,799,524 B (1.44 GiB) | 2,726,942,500 B (2.54 GiB) | 1,252 MiB（+安全余量） | MIT | 仅显式选择：该样本质量与 Q5_0 相同，但更耗显存/时间；不承诺质量提升。 |

运行时选项：`whisper-cpp-cuda12.4`（阶段 0 验证）与 `whisper-cpp-cpu-unverified`（同一固定二进制加 `--no-gpu`，阶段 0 未测 CPU 推理，标记未验证、只能显式选择、绝不自动回退）。

可选固定组件（不属于上述可选档位，本构建仅可下载/校验存储，未接通推理与运行时依赖）：AST AudioSet q8（90.6 MB，原模型 BSD-3-Clause，ONNX 转换仓许可未声明）、CLAP 组合 q8（204.9 MB，原模型 Apache-2.0，转换仓许可未声明）、pyannote segmentation 3.0（5,992,913 B，MIT）、3D-Speaker ERes2Net embedding（39.6 MB，上游 Apache-2.0，镜像仓许可未声明）。精确 URL/SHA-256/版本均在 [`model-manifest.json`](model-manifest.json)。

明确不下载、不启用：Qwen3-ASR / LFM3 等音频 LLM（阶段 0B v1 NO-GO）；`@fugood/whisper.node` CUDA/Vulkan（本机崩溃或太慢）；sherpa CUDA provider（实际静默回退 CPU）；ONNX timestamped Whisper q4（缺省强制英文、双语样本质量失败）。排除理由在清单 `excluded` 与决策文档中。

## 公开契约速览

- 媒体部分沿用 #19：`openMedia` 只接受当前 turn 授权来源；`getMediaOverview` 基于规范时间轴与逐流覆盖；`rerunLightAnalysis` 不可变追加；`searchMedia/readMedia/inspectMedia` 仍返回 `unimplemented`。
- `service.getRuntimeStatus()` / Remote `status()`：只读探测硬件并返回 `tiers`、`artifacts`、`downloads`、`runtimes`、`runtime`、`models`、`recommendation`、`policy`。按实时空闲 VRAM/磁盘给出 `fits/low_vram/low_disk/unknown` 与建议档位；不安装、不下载。
- 设置写意图都是独立 Remote 方法，参数只能是固定 ID/布尔值：`downloadArtifact(artifactId, confirmed)`、`retryDownload(artifactId, confirmed)`、`cancelDownload(artifactId)`、`selectTier(tierId)`、`selectRuntime(runtimeId)`、`removeArtifact(artifactId)`、`removeAllArtifacts()`、`runSmokeTest()`。
- Host 校验每项调用：未知/路径式/URL 式 ID → `MEDIA_INVALID_INPUT`；`confirmed !== true` → `MEDIA_CONFIRMATION_REQUIRED`；额外参数被网关 `gateway/arguments-invalid` 拒绝。客户端绝不传 URL、路径、命令、shell 文本或任意文件位置。
- 确认门控：Settings 中下载/重试/移除按钮只打开内联确认面板；只有确认按钮才发送 `confirmed:true`，且 Host 对每次调用独立校验。下载开始前检查磁盘（不足 → `MEDIA_INSUFFICIENT_DISK`，不发网络请求）；显存不足只清晰降级（`MEDIA_INSUFFICIENT_VRAM`），从不静默下载或启动。
- 下载校验：清单 URL 固定；流式写入插件 `downloads/*.part`，同步计算 SHA-256，长度/哈希不符、HTTP/流失败或超时都删除临时文件并保留可见失败状态；重试需再次确认。ZIP 仅在归档 SHA-256 通过后解压到同一插件目录，逐项拒绝路径穿越/设备名/链接/超限并验证固定可执行文件的大小与 SHA-256；归档 SHA-256 与入口文件 SHA-256 均在清单中。
- 模型/运行时存放：`<DSH_HOME>/data/dsh-copilot-media/artifacts/{model,runtime,component}/<artifactId>/`；临时文件在 `downloads/`；偏好与安装记录在 `model-state.json`。清理只删除清单中固定 ID 对应的插件自有目录/临时文件，并拒绝包含 junction/symlink 的父路径；原媒体、`media.sqlite`、memory、用户文件不受影响。
- 运行时生命周期：`MediaRuntimeSupervisor` 串行租约/排队（GPU 准入并发 1），每次准入都读实时硬件并检查 `vramEstimate + vramSafetyMarginBytes`；子进程绝对可执行路径、argv 数组、`shell:false`、`windowsHide:true`、受控环境；空闲 TTL 到期、取消、超时、宿主 dispose 均杀进程树（Windows `taskkill /PID … /T /F`，POSIX 进程组）；输出仅保留有界诊断尾，不写日志/凭据。无 loopback sidecar、无 daemon、无公网服务。
- 最小 smoke test：轻量档检查内置结构层可用；均衡/高质量在固定制品已安装并通过入口文件 SHA-256 复核后，用 GPU 准入 + 实时 VRAM 余量运行固定二进制的 `--version`（或未验证 CPU 选项的 `--no-gpu --version`），有超时/取消/进程树清理，并显示 idle/loading/error 与通过/失败状态。它是可执行就绪检查，不是完整模型加载、推理或质量验证。

## 配置项（起始值，不是 SLA）

`smokeTimeoutMs=30000`、`downloadTimeoutMs=1800000`、`idleTtlMs=300000`、`vramSafetyMarginBytes=536870912`、`minFreeDiskBytes=1073741824`。均可在宿主配置中覆盖；`vramEstimate` 来自阶段 0 单次整卡观测增量，含桌面噪声且可能漏尖峰。

## 测试与验收

本 worktree 的 `node_modules` 是 NTFS junction，使用直接编译器/测试入口避免 pnpm 的 unsafe-task-state 检查：

```sh
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
node --test packages/media/test/*.test.mjs
```

独立克隆中也可使用 `pnpm --filter dsh-copilot-media build|typecheck|test`。真实 DSH 验收是手动、干净隔离 profile、非 CI：

```sh
node packages/media/eval/ticket-26-dsh.mjs --report docs/implementation/media/ticket-26-model-settings-evidence.json
```

自动测试不访问真实网络、真实模型或 GPU 下载；真实 ffprobe/ffmpeg 仅用于生成 WAV 的离线探测/结构分析。模型测试用真实临时目录/SQLite、确定性假硬件、假 fetch 流、假 runtime spawn 与真实临时子进程（Node 脚本）验证进程树/空闲卸载。完整 #26 实现说明、真实验收记录与限制见 [`docs/implementation/media/ticket-26-model-settings.md`](../../docs/implementation/media/ticket-26-model-settings.md)；#19 基线见 [`ticket-19-host-tracer.md`](../../docs/implementation/media/ticket-19-host-tracer.md)。
