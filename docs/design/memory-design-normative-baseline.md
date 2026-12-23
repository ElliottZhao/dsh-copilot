# 记忆设计规范基线（2026-12-22 第 2 轮红队修订）

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

这个文件结束多份文档之间的口径冲突。**本基线是设计评审基线，不表示已经批准或完成实现。****从本文件生效起，下列优先级是唯一规范顺序；任何旧文字与高优先级冲突，不得作为实现或验收依据。**

## 优先级（高 → 低）

1. [ADR-0013](../adr/0013-process-evaluation-zero-question.md) —— 过程评价、召回信用、零提问、决策模型、权威/权限、增长与结构默认的决策。
2. [过程评价设计（修订）](agent-process-evaluation-design.md) —— 公式、估计量、记录、统计/校准、可行性。
3. [完整能力设计（修订）](memory-complete-capability-design.md) —— 对象模型、能力合同（CAP-01..17）、五视图、权限、开工/验收。
4. [ADR-0012](../adr/0012-self-recursive-memory-loop.md) 与 [V2 设计](memory-self-recursive-improvement.md) 中未被 1–3 修订的部分（反思/信用/证据阶梯/学习曲线等）。
5. [ADR-0011](../adr/0011-explicit-world-and-value-models.md) 与原[目标设计](memory-world-value-model-target.md) 中未被以上修订的其余原则（scope、证据、时间、审计、删除、fail-open）。
6. 其余研究/审阅文档（历史证据，不是规范）。

## 已明确被取代（Superseded by ADR-0013）

| 旧出处/条款 | 旧说法 | 取代 |
|---|---|---|
| ADR-0011 D3/D7/D8；目标设计 D8/D9 | 偏好/约束仍需用户确认；一次验证/单命令通过即可自动 active；成功+验证即默认 modelInvocable | 单次验证只 provisional、逐规则验证契约、多独立验证/复用→established；user-scope 敏感不推断也不逐条追问；零提问；技能 trustTier |
| 目标设计 D8–D12、D14、D15、P4/P6/P7 的对应段 | 候选审阅/确认；user-scope 同意门；低分不删 active；主代理成功=direct turn+验证 | 零提问/无审批队列/学习日志；证据阶梯+可逆自动降级；受信发起者+outcome 记账；见 ADR-0013 |
| V2 中仍含的 user-scope consent gate / 用户确认门 / “候选审阅”假设 | 同上 | 零提问政策；候选内部状态，无待审队列 |
| V2 “低分不删 active / active 永不退” | 无自动淘汰路径 | 负证据/失效可自动降级/归档（可逆、保留审计）；低分只影响排序；normative pinned 不在此列 |
| V2 的“三臂=无记忆/冻结/自递归” | 少 matched_irrelevant/ablate/full_context/raw_evidence | 评价设计 §8 的统一臂与 Go 条件 |
| V2 §9 的“成功率上升 **或** 成本下降” | OR 可放行退化 | 拆成非劣门+预注册改善/Brier/retention/安全，不能只看成本 |
| 评价设计旧 §1–§2（本文件写作之前的版本） | 标量 P、回归默认判 farther、with/without=do(use)、U 重复计分、wasted=无使用证据、Beta 只含 S/M、在线反事实 | 本目录的修订版评价设计（区间 P、独立 regression、inclusion 估计量、规范 return、use/effect/contentTruth 拆分、独立 trial、仅离线反事实） |
| 评价设计旧 “evidenceLevel: exposed/used/causal” | 混装使用与证据等级 | 拆 useEvidence + effectEvidence + contentTruth；evidenceLevel deprecated |
| 能力设计旧 MemoryUnit.type 包含 state/prediction/reflection/page | 混类、无版本、派生可 active | MemoryRecord（版本化权威） + MemoryUnitView + DerivedView/TaskState/ReflectionEpisode 分离；所有引用带 versionId |
| 能力设计旧“§4 P0 全部已有入口+测试”、§9 自认未设计 | 自相矛盾 | 改为 Capability Contract；未验收不作“持平/完成”声明（§4/§8） |
| GLOSSARY 旧“候选须经既有审阅或显式验证门控”“记忆技能经用户确认”“用户画像仅已确认” | 旧审批口径 | 零提问；自动证据阶梯/provisional；用户明确陈述或确认；用户画像不推断敏感人格 |
| ADR-0011 §4/目标设计 §5.2 “插件主动运行验证命令（沿用宿主）” | 插件无此 Host 服务，自 spawn 绕过沙箱 | 需要 HostVerificationService 合同；没有则验证路径未启用、不得自起子进程；无 verified_success |
| 旧“已有 verification_runs/world_rules/…/reflection”假设 | 当前 schema 没有这些表（v9） | 全部视为新建；迁移/导出/删除/保留同步；不得写“沿用已有” |

**读法**：本表之外的旧段落在不冲突时继续有效；有疑义就按高优先级文件。不要再用旧版评价设计（整篇已被修订版替换）；本文与修订版评价设计是当前评审基线。

## 不可把人类注意力当安全边界

- 当生成/执行速度超过人的阅读速度时，逐条“同意”必然退化成盲签；人类注意力不是可扩展的控制面。设计禁止把逐条人工审批作为安全机制，也不把责任转移给点击的人。
- 安全由自动验证/证据/反事实/校准/provisional/自动降级/回滚/预算负责；`neverAsk` 默认开启（完全零提问）。`ClarificationGate` 仅为默认关闭的可选规范澄清 UX，**不是安全控制，更不是晋升审批**。
- 人只保留目标/规范偏好表达（输入权威）、数据删除、控制面配置；这些不构成逐条审批。

## 规范中的关键不可舍弃项（防回退）

- 零提问：无候选审批队列；唯一允许问题是断言卡 + “这是真的吗？”（每 taskTree≤1，超时不 irreversible，**neverAsk 默认开启=完全零提问**）。
- 无人类审批门：记忆晋升、SKILL 发布、召回启用都不需要用户批准；安全靠自动验证/证据/反事实/校准/provisional/自动降级/回滚。人类只保留：明确的规范偏好表达（输入权威，不是审批）、用户/宿主发起的 hard-delete、控制面配置（pause/neverAsk/export/rollback）。
- 评价：区间进度/coverage、独立 regression、useEvidence+effectEvidence+contentTruth 分离、因果仅来自可识别干预、独立 trial、proper score+分数据分离、离线反事实、resolved unknown。
- 权威：user 明确规范偏好是权威；模型/工具无指令权；模型不能 hard forget；policy engine 唯一改状态/信用。
- 对象：版本化 MemoryRecord vs 派生视图/任务状态/反思；派生计数只展示不晋升。
- 能力：Capability Contract 与验收先行；不做假持平；结构默认在 R0 之前有效（unknown/不 gate/不 causal）。
- 代码可行性：无 HostVerificationService 不验证；无 token 不编成本；无反事实 API 不在线重放；新表/新 job/新工具全部是新建。

## 变更记录

- 2026-12-22：第 1 轮红队（完整性/数学/可行性）后建立；取代旧 ADR/目标/V2/评价设计中的冲突条款。
