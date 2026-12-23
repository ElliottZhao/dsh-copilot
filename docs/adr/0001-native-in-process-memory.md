# ADR-0001：记忆子插件是宿主进程内的受治理记忆层

> **2026-12-23 架构迁移修订（[ADR-0015](0015-host-agnostic-domain-seams-and-rust-core.md)）**：本 ADR 的实现形态条款以 ADR-0015 为准。领域规则已决定归 Rust 领域内核（记忆 = 宿主进程内 napi-rs 原生模块；媒体 = 插件拥有的本地 RPC worker）；文中出现的 Cordis 插件、`MemoryService`/`MediaService`、TS 编排、`node:sqlite`/`better-sqlite3`、工具接线、技能/凭据/存储接入等，均指 TypeScript 宿主适配器及其背后的宿主无关领域接口，旧 TS 领域实现整体退役。业务语义与安全护栏未改动，冲突处以 ADR-0015 为准。

- 状态：已接受（待实现）
- 日期：2026-12-22
- 关联：设计访谈 Q1–Q5、Q12–Q14、Q16、Q28、Q33；背景见 [记忆子插件前沿研究](../research/memory-subplugin-frontier.md) 与 [设计共识](../design/memory-subplugin-consensus.md)。

## 上下文

`dsh-copilot-memory` 需要成为长期记忆子插件，但宿主 DeepSeek Harness 已经提供会话日志、Agent 生命周期、工具/提示词管线、压缩、技能注册表与凭据等接缝。另建外部记忆服务或旁路适配器会增加部署、同步、权限与生命周期不一致；只做纯派生缓存又无法可靠承载跨会话承诺、证据链和物理删除。

## 决定

1. 记忆是**宿主进程内的 Cordis 插件**（独立 workspace 包 `dsh-copilot-memory`），不启动独立 daemon，不默认开放 HTTP 端口或独立 Viewer。
2. 只依赖 `0.3.x` 的公开/文档化 Cordis 接缝与安装包接口，不 monkeypatch 私有内部、不修改宿主源码；兼容基线先钉 `0.3.0-rc.4`，升级时需兼容性验证。
3. 宿主会话日志是“发生过什么、模型实际看过什么”的权威；长期记忆账本是插件自有、可审计的权威。任何进入模型视野的记忆必须经正式日志通道（带 source 的工具结果、受控 `agent/pre-step` 消息或宿主已记录的其他消息）；不新增第三方 Session 事件类型，不调用 `appendPluginRecord`。
4. 记忆的长期状态由插件在宿主数据目录内自行持有的嵌入式存储承载（见 ADR-0002），而非 `ctx.storageDomain` 的 JSON KV；会话级投影/缓存只作可重建辅助视图。
5. 捕获、召回、巩固与技能晋升均由宿主生命周期驱动：`session/event` 观察、`turn/end` 后台抽取、`subagent/end` 子代理经验、`agent/pre-step` 有界召回、compaction 信号、Cordis effect 清理、`ctx.skills.registerProvider` 技能发布。
6. 管理与设置复用 DSH 原生 Settings/Plugins 页面（Client 半 + slots），不复制独立应用。

## 后果

- 正向：单一进程、单一数据域、复用宿主鉴权/工具/技能/设置与生命周期；部署路径短，交互体验原生。
- 代价：对 DSH `0.3.x` 的接缝有真实耦合，宿主升级必须跑契约/兼容测试；单写者是默认边界，多 Host 同时写同一数据文件不在支持范围。
- 记忆事实的持久性、迁移、备份、删除由记忆插件负责；宿主只负责其自身日志与数据生命周期。
- 不采用：外部记忆服务/本地 HTTP 服务、独立 Viewer、只存向量库、只靠会话日志重放的纯缓存方案。

## 验证/未决

- ✅ 2026-12-22（ticket #2）：干净 DSH 0.3.0-rc.4 profile 实测通过：根 bundle 依赖/patch 暴露独立 `dsh-copilot-memory` 行、无 daemon/无自有 HTTP、真实 native tool registry 可见三个工具、真实 AgentLoop pre-step memory card 与后台捕获闭环、唯一技能 provider 注册/失效、原生 Settings/Plugins 页面与 `remote.credentials` 凭据状态/替换/清除（不回显明文）、卸载释放。宿主约束与细节见 `docs/implementation/ticket-2-host-integration.md`。
- 仍未验证：DSH 0.3.x 后续版本接缝变化、真实 1024 维外部向量与规模延迟（后续工单）。
- 宿主升级到 `0.3.x` 新 rc/正式版时，应检查 `agent/pre-step`、session/subagent 事件、技能/凭据 API 与 `ctx.workingDirectory` 语义是否变化。