# 工单 #26：模型配置页与硬件自适应模型管理

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：已实现；离线契约/宿主/客户端测试通过；干净 DSH profile 真实下载/取消/清理验收 17/17 通过。
- 对应：GitHub #26（父规格 #16 dsh-copilot-media）
- 分支：`ticket-26-model-settings`；工作树：`.agents/worktrees/media-integration-v1/.agents/worktrees/ticket-26-model-settings`。
- 真实 Host 验收证据：[ticket-26-model-settings-evidence.json](./ticket-26-model-settings-evidence.json)（由 `packages/media/eval/ticket-26-dsh.mjs` 生成，内容不含隔离 profile 路径、token/cookie 或离线凭据）。

## 1. 交付结果

| 验收面 | 实现 |
| --- | --- |
| 原生 Settings 条目 + Remote 通道 | `client.js` 继续通过 `settings.section` 注册 id `copilot-media`（order 61，宿主主题 CSS 变量与 locale），`$mount` 挂载宿主既有 Typert Remote 方法。无 iframe、独立网页应用、daemon 或公网服务。Host 原型 marker 暴露 `status` 与八个模型管理意图。 |
| 只读硬件探测与档位 | `status()` 每次刷新实时 GPU 名称/总空闲显存/驱动、RAM、DSH_HOME 卷可用磁盘；返回三档下载/安装后磁盘/显存规划估计/许可证/推荐理由/当前状态/实时适配（fits/low_vram/low_disk/unknown）。观测估计来自阶段 0 证据；可选组件与未验证 CPU 选项明确标注。 |
| 确认门控与固定清单 | `model-manifest.json` 固定精确 https URL、版本、字节数、SHA-256、许可证与 NO-GO；Host 只接收固定 artifactId、tierId、runtimeId 与布尔确认。Settings 点击下载/重试/清理先打开内联确认面板，确认按钮才发 `confirmed:true`。未确认、未知/URL/路径式 ID、额外字段均拒绝；确认且磁盘足够前不发网络请求。 |
| 真实下载/校验/解包 | 流式下载到插件自有 `downloads/*.part`、同步 SHA-256、大小/哈希不符删除；可见字节进度、状态、失败码/原因、取消、重试。ZIP 校验归档 SHA-256 后安全解压（拒绝穿越、绝对/盘符、反斜杠、设备名、符号链接/特殊文件、重复路径、超限展开、CRC 错误），再校验固定入口文件大小/SHA-256。 |
| 切换、清理、降级 | 档位/运行时选择仅持久化偏好，绝不隐式下载。低显存/磁盘显示降级与理由，绝不静默下载/启动。清理只按清单 ID 删除 `<DSH_HOME>/data/dsh-copilot-media/artifacts/<kind>/<id>` 与对应临时文件，并拒绝 junction/symlink 父路径；原媒体、`media.sqlite`、memory、用户文件不触碰（真实验收与确定性测试均核对）。 |
| 运行时生命周期 | `MediaRuntimeSupervisor`：串行租约（并发 1）、每次准入重新探测实时可用显存并检查“估计 + 安全余量”；绝对路径、argv 数组、`shell:false`、`windowsHide:true`、受控环境；空闲 TTL 卸载、超时/取消/宿主 dispose 杀进程树（Windows `taskkill /PID … /T /F`；POSIX 进程组）；输出只留 4 KiB 尾，不记录完整命令行/凭据。无 loopback sidecar。 |
| Settings 状态与 smoke | 客户端显示首屏 loading、空闲/加载/运行/错误、动作错误码、失败原因、进度条与通过/失败 smoke 状态；不渲染媒体元素/内容/明文凭据。唯一轮询定时器只在有活动下载时存在，卸载/disconnect 清理；在途操作结果在卸载后不更新状态；Remote namespace 被释放。最小 smoke：轻量档验证内置结构层；Whisper 档在已安装且入口 SHA-256 复核后，经 GPU 准入运行固定二进制 `--version`（CPU 未验证选项为 `--no-gpu --version`）。 |
| 测试覆盖 | 真实临时 SQLite/目录、假硬件/fetch/runtime spawn 与真实 Node 子进程树的 `node:test` 套件覆盖确认门控、哈希失败、取消/重试、切换、清理、无权限参数、低资源降级、串行 GPU 准入、每次实时 VRAM/安全余量、空闲卸载、超时/取消进程树清理、宿主 dispose 与持久化状态、客户端确认/进度/定时器清理。 |

## 2. 关键文件

| 文件 | 说明 |
| --- | --- |
| `packages/media/model-manifest.json` | 7 个固定制品（1 个 runtime、2 个 tier models、4 个 optional components）、3 个 tier、2 个 runtime 选项、5 条排除理由。 |
| `packages/media/src/manifest.ts` | 清单严格解析/冻结、URL/哈希/ID/字节估计校验。 |
| `packages/media/src/downloader.ts` | 流式下载+哈希、安全 ZIP 解压、解压入口查找验证、清理路径守卫。 |
| `packages/media/src/models.ts` | `MediaModelManager`：下载状态机/取消/重试、插件目录存储、偏好、档位适配/推荐、smoke、dispose。 |
| `packages/media/src/runtime.ts` | `MediaRuntimeSupervisor` 与默认 `taskkill /T /F` 进程树清理器。 |
| `packages/media/src/contracts.ts` | 模型/运行时/下载/清单 DTO、配置阈值、错误码、`MediaError.isDSHRemoteError` 结构化 marker（让 Typert Gateway 保留稳定错误码）。 |
| `packages/media/src/service.ts` | 模型管理 Remote 方法、严格参数个数/类型校验与原型 marker；`close()` 返回清理 Promise。 |
| `packages/media/src/index.ts` | 导出公共运行时/清单/下载安全函数；`MediaRuntimeOptions.manifest` 为测试注入点（生产固定内置清单）。 |
| `packages/media/client.js` | 原生设置 UI 全量更新（约 600 行），严格 descriptor 只含固定 ID/boolean 参数。 |
| `packages/media/test/model-settings.test.mjs` | Host↔MediaService 模型设置/下载/取消/哈希/切换/清理/降级测试。 |
| `packages/media/test/runtime-lifecycle.test.mjs` | 运行时生命周期测试（串行/实时 VRAM/余量/空闲/树清理/apply smoke/dispose）。 |
| `packages/media/test/downloader.test.mjs` | 安全 ZIP 解压与 junction 清理拒绝测试。 |
| `packages/media/test/client.test.mjs` | 原生 Client 描述、渲染、显式确认、错误状态、轮询清理测试。 |
| `packages/media/eval/ticket-26-dsh.mjs`、`eval/support/t19-probe-plugin/index.mjs` | 真实干净 profile 验收入口；验证-only probe 新增 `closeMediaService`（不随产品打包）。 |

## 3. 固定清单与诚实降级

### 三档（均为 Phase 0 证据；不是 SLA）

| Tier | 固定制品 | 下载 / 安装后磁盘 | VRAM 规划估计 | 许可证 | 推荐/理由 |
| --- | --- | ---: | ---: | --- | --- |
| `light` | 无下载，内置探测/结构 | 0 / 0 | 0 | 无 | 阶段 0A 没有验证质量足够的小型 ASR（sherpa Whisper tiny 双语质量不足），因此是诚实的无模型轻量档，不给“小模型”假承诺。 |
| `balanced` | `whisper-cpp-cuda12.4-v1.9.2` + `whisper-turbo-q5_0` | 1,244,652,644 B / 2,426,795,620 B | 966 MiB | MIT（运行时与权重） | 阶段 0A 默认：29.86 s 固定合成中英样本转写正确、有时间戳，显存增量低于 Q8_0。实时可用显存不足时推荐回退到 `light` 并显示 low VRAM。 |
| `high-quality` | `whisper-cpp-cuda12.4-v1.9.2` + `whisper-turbo-q8_0` | 1,544,799,524 B / 2,726,942,500 B | 1,252 MiB | MIT（运行时与权重） | 仅显式选择：该样本质量与 Q5_0 相同但更耗显存/时间，不承诺更高质量。 |

清单精确 pin（节选）：

- whisper.cpp v1.9.2 CUDA 12.4 Windows x64 zip：670,611,449 B，SHA-256 `443110ddaad70d4290ab2e77179e31cf712035bbc4fad56bb4519a90c917b39c`；解压后 45 文件共 1,852,754,425 B；入口 `whisper-cli.exe` 489,984 B，SHA-256 `92205834c7e2dfa35fac242fb438c285f70bcf942474f80f7dcf5fdac0d7a6dc`。
- Whisper Q5_0：574,041,195 B，SHA-256 `394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2`。
- Whisper Q8_0：874,188,075 B，SHA-256 `317eb69c11673c9de1e1f0d459b253999804ec71ac4c23c17ecf5fbe24e259a1`。
- 可选 AST q8：90,592,065 B，pin revision `2fe67046c486b8b8bc90a7b469239b2dec822f72`，SHA-256 `65116d63d3a34eae4dbb9c403e0f2dd48ef5c576aa38eb4e298e15c5c3d5f741`；上游 BSD-3-Clause，ONNX 转换仓未声明许可（需分发前合规确认）。
- 可选 CLAP 组合 q8：204,941,195 B，pin revision `e9fd5ac1dbf3280936a7fc3ec8a020453ff184db`，SHA-256 `1118620d1f8c0585e8aff047f5ca464f6b4618dafa0422b4125a7f4beb05f191`；上游 Apache-2.0，转换仓未声明许可。
- 可选 pyannote segmentation 3.0：5,992,913 B，revision `9403a6902bb58e3d5ae8c7e77c3422de279db2e0`，SHA-256 `220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079`，MIT（真实验收使用的就是此最小制品）。
- 可选 3D-Speaker ERes2Net base zh-cn：39,593,762 B，SHA-256 `f1ee61be04000b50392a63442e5dd9feaea7e81dddd494d3647cf1c3d88a1498`；上游 Apache-2.0，HF 镜像许可未声明。

可选组件**不属于可选档位**：本工单只接通固定下载/校验/存储，未接通 ONNX 推理或原生包供给，UI 明确显示。`excluded` 保留阶段 0 的 NO-GO/失败路线，不列出可下载项。

### 运行时选择

- `whisper-cpp-cuda12.4`：阶段 0A 验证的 CUDA 路由，`requiresGpu:true`。
- `whisper-cpp-cpu-unverified`：同一固定二进制 + `--no-gpu`。Phase 0 **未测** CPU 速度/质量，UI 标注 “unverified, explicit opt-in”，不会被推荐或自动回退。
- 当前不存在未验证/未发布的 runtime 选项；未知 runtime 或与所选档位不兼容的选择被 Host 以 `MEDIA_INVALID_INPUT` 拒绝。

### 策略默认值（可配、非永久阈值）

`vramSafetyMarginBytes=512 MiB`、`minFreeDiskBytes=1 GiB`、`idleTtlMs=300000`、`downloadTimeoutMs=30 min`、`smokeTimeoutMs=30 s`。磁盘适配按缺失项下载 + ZIP 的解压峰值 + 保留空闲磁盘计算；显存适配按当前所选（或该档首选）运行时 + 安全余量计算。实时硬件未知时 `fit=unknown`，不会假称适配。

## 4. 安全与隐私边界

- **参数**：Remote 方法只接受固定 ID 与显式 `confirmed:boolean`；严格参数个数、类型、长度。Host 的固定清单 Map 查找拒绝任意 URL/路径/未知 ID；额外字段由网关 `gateway/arguments-invalid` 拒绝，校验发生在任何硬件/网络/文件系统副作用前。`MediaError` 带 `isDSHRemoteError` 结构化 marker，真实网关将稳定码（`MEDIA_CONFIRMATION_REQUIRED`/`MEDIA_INVALID_INPUT` 等）传给客户端而不是 `gateway/internal`。
- **存储所有权**：仅 `<DSH_HOME>/data/dsh-copilot-media/artifacts/<kind>/<id>/`、`downloads/<id>.part|.staging`、`model-state.json`。清理只遍历清单制品；父路径每个已存在组件都做 lstat，遇 symlink/junction 即 `MEDIA_CLEANUP_REFUSED`；不会碰 `media.sqlite`、原媒体或 memory。
- **下载**：`globalThis.fetch` 或测试注入 `MediaFetch`；清单加载器只允许 https 官方 URL（无 userinfo/fragment）、精确 64-hex SHA-256；不转发代理凭据。临时文件独占创建，流式哈希，长度/哈希失败/取消/超时/CANCEL/dispose 清理。
- **子进程**：supervisor 只接受由 Host 解析出的绝对可执行路径与 manifest 固定参数；`spawn(..., {shell:false, windowsHide:true})`；不使用 shell 字符串、不写完整命令行、只留最后 4 KiB stdout/stderr 用于 smoke 摘要（输出再正则提取版本号，不回显完整原文/路径）。超时/取消/空闲/宿主释放杀进程树；真实临时 Node 父子进程测试确认孙进程死亡无孤儿。
- **凭据/媒体内容**：状态/错误/事件不含原媒体内容、路径或明文凭据；客户端只显示宿主返回的状态、固定清单元数据与短错误码；不显示原始异常 message，媒体元素/iframe 均不存在。无本地 HTTP sidecar、无 daemon/公网服务；唯一 HTTP 是宿主既有 webServer 的 Remote。
- **资源释放**：service.close 先标 closed、关 SQLite、abort 下载/smoke、等下载临时清理并释放 supervisor；父进程退出/热卸载 effect 返回该 Promise（真实验收用验证-only probe 调 `closeMediaService` 验证在途下载被取消且 .part 清除）。

## 5. 验证命令与结果

本 worktree 因 `node_modules` 是 C: 上 NTFS junction，直接调用编译器与 node:test（pnpm filter 可能报 unsafe task state）：

```sh
node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
node node_modules/typescript/bin/tsc -p packages/memory/tsconfig.json --noEmit
node --test packages/media/test/*.test.mjs
node packages/media/eval/ticket-26-dsh.mjs --report docs/implementation/media/ticket-26-model-settings-evidence.json
```

最终本地运行：TypeScript 构建/类型检查通过；`node --test packages/media/test/*.test.mjs` 共 47 项全部通过（常规主线 25 项保持通过 + #26 新增/更新测试）。其中运行时生命周期测试实际启动临时 Node 父子进程，验证默认 Windows 进程树清理。

### 真实 DSH 干净 profile 验收（`ticket-26-model-settings-evidence.json`，17/17 通过）

环境：DSH 0.3.0-rc.4 已安装 Electron-as-Node，隔离 `DSH_HOME` = `~/.dsh/media-acceptance/ticket-26-model-settings`（脚本拒绝其他 home 模式），profile `clean` 从 `web` 默认模板创建，安装当前根 bundle 和验证-only probe。实际运行：

1. **真实 Host 启动 + 原生 Remote**：`POST /api/copilotMedia/status` 返回 contractVersion 1、真实硬件（NVIDIA GeForce RTX 4060 Laptop GPU、8,585,740,288 B 总量、约 3.20 GB 实时空闲、驱动 591.74；RAM 34,075,090,944 B；DSH_HOME 卷空闲约 7.50 GB），三档完整字段、7 个清单制品、policy、capabilities；初始全部未安装，`artifacts/` 未创建。boot HTML 包含 `dsh-copilot-media` 客户端模块与 `__DSH_BOOT__`。
2. **Host 拒绝未确认/任意 ID/额外字段**：`downloadArtifact(SMALL,false)` → `MEDIA_CONFIRMATION_REQUIRED`；URL 式、清单外 ID → `MEDIA_INVALID_INPUT`；额外 `url` 字段 → `gateway/arguments-invalid`；之后状态仍全部未安装且插件目录无 artifacts。
3. **真实网络取消**：对 670,611,449 B 的固定 whisper.cpp 运行时 zip 发确认下载，真实观察到 `state=downloading, receivedBytes=1378`（< total），随后 `cancelDownload`；轮询到 `state=cancelled,errorCode=MEDIA_CANCELLED`，`.part` 与运行时 artifacts 目录都不存在。没有完成/保留该大归档。
4. **真实最小制品下载 + SHA-256**：对最小固定制品 `diarization-segmentation-3.0`（5,992,913 B，可选组件）确认下载，17.7 s 完成；53 个进度采样从 0/30911/95541/... 到安装。真实文件仅位于 DSH_HOME 插件目录 `artifacts/component/diarization-segmentation-3.0/segmentation-3.0.onnx`，实测大小 5,992,913，实测 SHA-256 = `220ad67c…e1079`（与独立字面量及清单一致）；状态 installed、installedComponents 包含它、临时 `.part` 已清理。
5. **Host 校验的切换**：`selectTier('balanced')` 与 `selectRuntime('whisper-cpp-cpu-unverified')` 成功返回并保持唯一已安装可选组件，未隐式下载；状态显示 balanced 仅部分/未安装、CPU 选项 verified=false。非法 tier/runtime ID → `MEDIA_INVALID_INPUT`。
6. **smoke 与真实错误码**：balanced 未安装时 `runSmokeTest` → `MEDIA_NOT_INSTALLED`（不启动进程）；切到内置 light 后 `runSmokeTest` 真实 Remote 返回 `lastSmoke.status=passed, outputSummary=builtin-structure-tier, runtime.state=idle`。
7. **真实清理与不触碰边界**：`removeArtifact('diarization-segmentation-3.0')` 后状态 not_installed，插件自有 ONNX 文件/目录不存在；同一干净 home 内预置的原媒体哨兵与 memory 哨兵仍存在且内容哈希不变；`media.sqlite` 仍存在；清理前后真实 `copilotMemory/status` counts 均为 `{active:0,candidate:0,total:0}`。
8. **真实服务释放取消在途下载**：开始确认下载 90,592,065 B AST q8，观察到 `downloading, receivedBytes=16515`；通过验证-only probe 调 `service.close()`；确认在途中止、`.part` 与 artifacts 目录均不存在。Host 随后干净停止（activeHosts=0）。
9. **隐私**：证据 JSON 不含隔离 home/夹路径/token/cookie；无隔离 home 路径、fixture 路径或凭据字段。

## 6. 真实 vs 模拟与限制

- **真实**：干净 profile 安装与真实 Host 启动；web API Remote 读写；真实 nvidia-smi/硬件探测；真实 HTTPS 下载最小固定可选制品、真实 SHA-256、真实插件目录文件；真实流式进度；真实 670 MB 归档在途取消；真实宿主 release 取消在途下载；真实清理保持原媒体与 memory 哨兵。真实下载/取消/清理不依赖注入。
- **未在本次真实环境执行**：没有运行真实 Whisper 模型加载/推理、完整均衡/高质量档 2.4–2.7 GiB 下载或解压（C: 预算与时间；没有伪造成功）。运行时/MODEL ZIP 解压、入口哈希、文件布局与 smoke 路径由确定性测试（假 fetch 提供真实小 ZIP/文件、注入 runtime spawn）及真实临时子进程树测试覆盖；真实环境只对固定可选 ONNX 文件完成了下载/哈希/清理。
- **未在真实浏览器点击**：原生 Settings 页面行为由 `client.test.mjs` 的 React-mock 渲染/点击确认/进度/清理/定时器测试与真实 Host boot HTML 注入验证；本次真实验收通过实际 HTTP Remote 路径而非浏览器点击或视觉截图。由 Lead/独立浏览器验收可补视觉核验。
- **推理未接线**：模型/运行时管理已交付，但 `media_search/read/inspect` 仍未实现；安装 Whisper 档不等于已实现 ASR 或会加载模型。可选 AST/CLAP/说话人组件只可存储校验，ONNX/原生运行时包供给与推理留给后续工单。
- **运行时持久 loaded 状态**：supervisor 公共契约支持串行租约、复用已加载进程、空闲 TTL 卸载与强制树清理，并由真实子进程测试验证；本票 production service 唯一调用是 `--version` 一次性 smoke（进程退出后 idle），尚无长驻推理 worker。真正推理接入后应复用同一 supervisor；当前 UI 的 idle/loading/error 状态真实反映 smoke 生命周期。
- **进程树 vs Job Object**：Windows 使用系统 `taskkill.exe /T /F` 清理整棵进程树（POSIX 为进程组），没有另建独立 Job Object/kill-on-close 句柄；真实临时父子进程测试确认正常空闲/超时/取消/dispose 无孤儿。若未来需防父进程被强杀，可把默认 spawn/kill 适配器替换为 Job Object 实现。
- **取消窗口**：网络下载取消在真实验收中已验证；Host 的 ZIP 解压路径使用可中断的 `safeExtractZipAsync`，在每个条目前后和每次 inflate 后让出事件循环并检查 abort，因此取消/dispose 可在解压中生效并清理 staging（确定性预取消测试覆盖）。单个巨大条目 inflate 仍由 Node 同步 zlib 执行，极端情况下会有单条目的延迟；若需硬实时取消可改分块/worker 解压。
- **可选许可**：两个 ONNX 转换仓（AST/CLAP）与 3D-Speaker HF 镜像未声明独立许可；清单/UI 明确上游许可与“转换/镜像仓未验证”，默认分发前需合规确认。sherpa CUDA provider 与 @fugood 等失败/未验证路线不提供下载。
- **侧车凭据**：本票不启动 loopback sidecar，因此没有 sidecar 端口/凭据。若后续接入，必须继续满足只绑定 127.0.0.1 随机端口、进程级随机凭据且绝不记录日志的规格。
- **真实验收的小制品是可选组件**：不是可运行档位；因此真实下载/取消/清理证明的是产品下载器的真实固定 URL/哈希/进度/取消/清理路径，不证明真实 Whisper 推理质量或显存测量。所有档位估计来自已提交阶段 0 证据并且 UI/rationale 标记为估计，不作 SLA。

## 7. 与基线的集成

- 基于 `feat/dsh-copilot-media-v1` e43f7ae（#17/#18/#19）；未修改共享源 checkout、其他 worktree/branch 或 issues。保留五个媒体工具、原 SQLite schema v1、授权/图像能力与 #19 测试（仅更新模型状态/能力期望与新增的导出/错误 marker/管理接口）。
- 未推送、未评论/编辑/关闭 issue/label。合并当前集成 tip 时若 #20 已合入，按只保留双方改动解决；不触碰 #20 worktree。

## 8. 复跑

```sh
# 真实 DSH 干净 profile；会重建该隔离 home 并从网络下载最小可选固定制品，另短暂开始/取消两个大归档下载
node packages/media/eval/ticket-26-dsh.mjs
# 离线（无真实网络/GPU 下载）
node --test packages/media/test/*.test.mjs
```

真实验收会写 C: 下约几 MB 至十几 MB 的临时文件并在取消/清理时删除；不完成大型档位下载。
