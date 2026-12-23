# ADR-0006：宿主技能作为程序性记忆，子代理自动积累任务经验

> **2026-12-23 架构迁移修订（[ADR-0015](0015-host-agnostic-domain-seams-and-rust-core.md)）**：本 ADR 的实现形态条款以 ADR-0015 为准。领域规则已决定归 Rust 领域内核（记忆 = 宿主进程内 napi-rs 原生模块；媒体 = 插件拥有的本地 RPC worker）；文中出现的 Cordis 插件、`MemoryService`/`MediaService`、TS 编排、`node:sqlite`/`better-sqlite3`、工具接线、技能/凭据/存储接入等，均指 TypeScript 宿主适配器及其背后的宿主无关领域接口，旧 TS 领域实现整体退役。业务语义与安全护栏未改动，冲突处以 ADR-0015 为准。

- 状态：已接受（任务经验与子代理接入已由 #12 实现；记忆技能由 #13 实现）
- 日期：2026-12-22
- 关联：设计访谈 Q8、Q17、Q26、Q29–Q31；查看主代理/子代理生命周期事实。

## 上下文

宿主已有 `ctx.skills` 注册表、filesystem provider、`skill` 工具与 `/name` 调用。插件包里的 `skills/` 不会被自动发现；但插件可在 `apply()` 中注册自己的 SkillProvider。另一方面，本地 `spawn`/`fork` 子代理是拥有独立 Session 的普通 Agent，可挂同一生命周期；外部 ACP/Codex/Claude Code 代理不在本进程生命周期内。用户要求子代理也获得记忆加持并在完成后产生新记忆，但自动推断不能直接变成已验证承诺。

## 决定

1. **记忆技能使用宿主 SkillProvider**：技能文件位于插件自有可写数据目录（不是插件安装目录，也不写入 `~/.dsh/skills` 或项目 `.agents/skills`）；插件以独立唯一 provider 名称（如 `copilot-memory-skills`）调用 `ctx.skills.registerProvider()`，由宿主负责目录、`skill` 工具、`/name` 调用和热更新消息；晋升/更新/删除后调用 `control.invalidate()`；provider 随 Cordis fiber 卸载自动注销。
2. **晋升治理**：新生成的记忆技能默认 `disable-model-invocation: true`（只允许用户显式 `/name`），经用户审核确认后才可允许模型自动加载；技能正文/描述来自受控账本，不放入秘密或未经验证的外部文本；保留来源、版本与适用范围元数据。
3. **子代理定义与范围**：本设计中的“子代理”仅指宿主进程内 `spawn`/`fork` 创建的本地 Agent；外部 ACP/Codex/Claude Code 等执行体不是子代理，不自动获得记忆，也不自动产生记忆。
4. **任务作用域**：`task` 是同一任务谱系的记忆作用域；每个本地子代理按新 activation/新任务在首个 step 通过 `agent/pre-step` 执行有界自动召回（使用自己的当前任务输入，不重复注入 fork 继承的父历史），可召回用户/项目作用域及当前任务谱系内**已提交**的祖先/兄弟经验；并行中的未提交输出不可见。
5. **完成捕获触发**：以配对 `subagent/start`–`subagent/end` 的 `runId` + 持久 child `sessionId` 为幂等键，在 `subagent/end` 后异步从 child 自己的 Session 日志生成任务经验；不从 fork 继承 seed 重复抽取，不以 `turn/end` 或裸 `agent/disposed` 当作一次子代理任务完成。父代理不重复抽取子代理 transcript；捕获不阻塞父完成通知，结果最终一致。
6. **两层经验模型**：
   - **任务经验记录（Task Experience）**：每次本地子代理 activation 结束自动写入结构化历史经验（结果、关键发现、失败模式、验证证据引用），属于候选/历史证据，可在任务谱系/项目检索中召回但不等于 active 承诺；失败/取消可留最小负例候选。
   - **可复用承诺/技能**：从经验中提炼的事实、偏好、规则按 ADR-0003 的状态机与上面的技能晋升门控；只有验证或用户确认后才升格为项目 active 或记忆技能。
7. **工具与子代理**：本地子代理可用 `memory_search/get` 及提交候选的 `memory_remember`；不得绕过门控直接把推断升为 active 或发布技能；宿主层 memory 工具默认对本地子代理可见，child-specific 注册在 `agent.ctx`；不因父子关系自动继承父 `agent.ctx` 的注册。

## 后果

- 正向：程序性记忆复用宿主技能目录、加载、缓存失效与生命周期；子代理团队能在任务内共享已提交经验，完成后自动转化为可搜索的历史经验；跨任务复用通过受控升格与技能审核完成。
- 代价/风险：技能是受信任本地文本，无内容审查，必须由记忆侧做用户审核与来源治理；自动经验捕获是最终一致且不能影响父当前步骤；子代理数量/并发受宿主容量/深度约束。
- 不采用：自建技能库/技能执行器/自动技能晋升；把每个子代理的原始 CoT 或全部工具输出直接写入长期记忆；为每个外部 provider 假装透明注入。
