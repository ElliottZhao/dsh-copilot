# ADR-0008：采用无 Python 的混合本地音频推理与硬件自适应路线

> **2026-12-23 架构迁移修订（[ADR-0015](0015-host-agnostic-domain-seams-and-rust-core.md)）**：本 ADR 的实现形态条款以 ADR-0015 为准。领域规则已决定归 Rust 领域内核（记忆 = 宿主进程内 napi-rs 原生模块；媒体 = 插件拥有的本地 RPC worker）；文中出现的 Cordis 插件、`MemoryService`/`MediaService`、TS 编排、`node:sqlite`/`better-sqlite3`、工具接线、技能/凭据/存储接入等，均指 TypeScript 宿主适配器及其背后的宿主无关领域接口，旧 TS 领域实现整体退役。业务语义与安全护栏未改动，冲突处以 ADR-0015 为准。

- 状态：已接受（具体模型与量化档待阶段 0 spike 验证）
- 日期：2026-12-22
- 关联：Q6、Q8、Q9、Q11、Q13、Q16–Q19；环境事实与调研见 [设计共识](../design/media-subplugin-consensus.md) 与 `.agents/design-research/` 笔记。

## 上下文

用户要求不安装 Python 运行时，但允许插件托管 Node 原生扩展与预编译二进制；本机是 Windows x64、RTX 4060 Laptop 8GB（实测常驻桌面占用后仅约 3GB 可用）、约 32GB RAM、C 盘约 25GB 可用、无 CUDA Toolkit/nvcc。官方 `onnxruntime-node` Windows 预编译没有 CUDA，`sherpa-onnx-node` npm 是 CPU、其 Windows CUDA 归档需验证配套，`node-llama-cpp` 不提供音频 API；而官方 `llama.cpp`/`whisper.cpp` 有 Windows CUDA 预编译 sidecar 的路线。Python 生态更省事，但会额外引入运行时并违背已确认的分发约束，因此被排除。

## 决定

1. TypeScript 负责编排、预处理、证据、预算与生命周期；不安装 Python/conda。原生推理依赖随包或首次运行时由插件下载、校验、托管；v1 不自建 C++/Rust N-API 绑定，Koffi/自定义 N-API 仅作后备。
2. 运行时采用混合架构：官方 N-API 包（`onnxruntime-node`/`@huggingface/transformers`、`sherpa-onnx-node`）放受控 worker；GPU 音频模型优先把 `@fugood/llama.node` 的进程内音频路线与官方 `llama.cpp`/`whisper.cpp` CUDA sidecar 并列验证；若进程内路线通过可升级为默认，sidecar 始终是保底。
3. 不强制 CUDA API；按模型在本机实测选择 CPU、DirectML、WebGPU、Vulkan 或 CUDA（预编译/自编译）等最快且省的后端。GPU 模型串行准入，读取实时可用显存并留余量，空闲超时回收；不把全部 8GB 显存当作可用。
4. 首版默认语音路线为 Whisper large-v3-turbo（ggml Q5/Q8，99 语，有时间戳）：优先验证官方 whisper.cpp CUDA sidecar；`@fugood/whisper.node` 作为纯 N-API 备选，ONNX 时间戳 Whisper 作为 CPU/DirectML 回退。`Qwen3-ASR-0.6B` 作为可选多语/方言增强，不承诺其 Node 路线具备词级时间戳。
5. 音乐默认使用轻量栈（AST/CLAP ONNX、转写文本、可选的轻量音高/MIDI）；`MUQ-JEV`、`MT3` 等重模型与必需 Python 的组件后置为可选增强。具体模型、量化档与显存阈值由阶段 0 真机 A/B 后确定。
6. 模型管理采用客户端可配置页（仅模型/运行时管理，不做媒体工作台）：硬件探测、档位与许可展示、用户确认后下载并校验、切换/清理；模型、原生依赖与缓存放 `DSH_HOME` 下插件目录，不静默下载大模型。
