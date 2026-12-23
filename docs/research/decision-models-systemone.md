# 决策模型（Decision Models）：Hindsight 与 SiliconFlow SystemOne 核实与设计含义

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 日期：2026-12-22
- 来源：Hindsight blog《Introducing Hindsight Models》（2026-11-03）、Hindsight README `Decision Models`、SiliconFlow 官方 API 文档《创建快速决策请求（TypeSafe）》。

## 1. 核实到的事实

### Hindsight

- Hindsight 把大量“写作之外”的小判断交给 `hs-decide-1-flash`：是否新事实（is this new）、哪些点名相关、证据是否足够、这个新记忆会不会改变知识页面。来源：[Hindsight Models blog](https://hindsight.ai/oss/blog/2026/11/03/hindsight-models)、README。
- `hs-decide-1-flash` 是 0.8B 参数的开源权重模型，使用与 TypeSafe System One 相同的请求风格（“same System One requests”）；Hindsight 博客说应用可通过改模型名在两者间切换。同系列还有 `hs-rerank-1`、`hs-embed-1`。
- 博客列出的四个决策点：
  1. **Recall**：`prune`（丢掉对 query 无帮助的记忆）、`dedup`（丢掉与更好排名记忆重复的项）——两者默认关闭，可按请求或 bank 开启。
  2. **Reflect**：决定本轮证据是否已经足够回答问题（足够则进入写作，不够则让 LLM 写下一轮查询）。
  3. **Consolidation**：判断一个新事实是否只是重述、是 chatter、是否改变/新增/不确定；只有真正需要写作的再交给 LLM。
  4. **Knowledge pages**：判断新记忆是否可能改变页面；不会改变就不调用 LLM 重写。
- 失败时 Hindsight 回退到原有路径（reflect 回退 agent turns 等）。延迟/质量数字是 Hindsight 自评（例如 167ms 中位 decision 请求；6/7 LLM 质量提升等），不是独立复现结论。

### SiliconFlow SystemOne（官方文档，2026-12-22 抓取）

- 官方 API 文档标题：**创建快速决策请求（TypeSafe）**，页面标注 Alpha；当前 API 处于测试阶段，可能调整或停用；目前免费，若收费将另行通知。
- `POST https://api.siliconflow.cn/v1/systemone`（文档的 curl 示例）；Bearer API Key（可用现有 `SILICONFLOW_API_KEY` 凭据）。
- 支持的模型：**`Kev-4b`、`SemIf`**（文档原文大小写）。
- 请求体字段：`model`，`state`（所有问题共同参照：string / object / array，可结构化），`questions`（key 由调用方定义，仅用于回填，不发给模型；1+ 个）。
- 问题类型：
  - `noul`：是/否判断；文档示例返回 `{ type: 'noul', noul: 0.92 }`。
  - `choice`：单选；带 `instructions` 与 `criteria`（选项→描述）。
  - `score`：打分；带 `instructions` 与 `criteria` 有序等级数组。
- 返回：`model`、`answers`（与请求 questions 键一一对应）、`usage`（input_tokens/output_tokens）。示例只展示 noul 的数值返回；choice/score 的具体字段以官方文档为准。
- 官方示例：`state` 可为结构化对象、questions 可混用三种类型，最多一次批量问多个问题。
- 来源：[SiliconFlow 官方 API 文档](https://api.siliconflow.cn/docs/api/systemone-post)（也见 docs.siliconflow.cn 同路径）。

## 2. 对本插件的设计含义（设计建议）

### 2.1 定位：只做“已经定义好答案空间”的小判断，不生成内容

- **LLM 写作；决策模型判卷**。生成候选/摘要/解释仍用宿主 LLM；对 is-new、是否重复、相关/无关、证据足够、是否更新页面、步骤方向初判等闭环问题，走决策模型。
- 决策模型只返回 `noul`（概率）、`choice`（类别）、`score`（等级），不能自由写一段话；这消灭了“从自由文本里解析出是/否”的脆弱性。
- **必须保留 `unknown` / 选项**；“模型没有把握”应该被表达，而不是被迫选边。

### 2.2 建议接入的判定点（按阶段）

| 判定 | 类型 | 用途 | 初期处理 |
|---|---|---|---|
| `durable_signal`：这是否是可复用记忆 vs 临时状态/闲聊 | noul | 噪声过滤（替代“≥4 字都算候选”） | 先只影响候选/学习日志，低置信丢弃为 task state |
| `is_new`：新事实是否已在已有 observation 中 | choice: new / restates / extends / contradicts / unrelated | 巩固去重、冲突 | 只产生候选/证据；不直接 active |
| `relevance` / `prune`：当前召回候选对 query 是否相关 | noul per candidate | 召回裁剪（Hindsight 同样做法） | 默认保守：只剪低概率、保留 top；高门槛 |
| `dedup`：是否与更高排名项重复 | noul | 上下文去重 | 只在 embedding 相似候选里问；不同时间/类型不能标重复 |
| `sufficiency`：证据是否足够回答/进入下一轮 reflect | noul | reflect 循环 | 保守阈值；模型不确定则继续搜 |
| `page_change`：新证据是否可能改变某 page | noul | 是否重写常驻页 | 只在 page 刷新；不然不调用 LLM |
| `step_direction`：相对目标更近/没动/更远/不确定 | choice（或 noul/score 组合） | 无硬判据时的步骤初判 | **只能作弱证据**，须与硬验证器/后续校准；不能单独驱动晋升 |
| `attribution_hint`：召回后有使用/效果的可能类别 | choice: supported / misled / wasted / neutral / unknown | 召回辅助归因 | 只能作 `judge` 级弱证据；因果须反事实或硬证据 |

### 2.3 适配器接口（设计，不是代码）

```text
MemoryDecisionModel.judge({
  kind: 'noul' | 'choice' | 'score',
  state: object | string | array,       // 有界、脱敏；不送整本账本
  questions: { [key]: { instructions, criteria? } },
  model?: string,                        // Kev-4b | SemIf | ...
  budgetMs, signal?, scopeKeys?         // 尊重 externalInference / offScopes
}) -> { answers: {key: probability | choice | score}, usage, model, traceId }
```

- 复用现有 `ctx.credentials.resolve('SILICONFLOW_API_KEY')` 与外部推理门控（`externalInference`、`externalInferenceOffScopes`、secret 过滤、最大并发、超时）；不要把原文/完整账本发出，只发有界 `state` 与问题。
- 配置模型/端点/超时/开关；默认 `Kev-4b` 或 `SemIf` 需要评测后选择（不写死）；记录 `model`、`prompt/rubric version`、usage 以备复现。
- 失败/超时/限流：**fail-open 回退**到确定性规则或宿主 LLM + JSON schema；不能让记忆主流程依赖它。
- 缓存：同 `inputHash + model + questions` 结果缓存，防重复费用。
- API 是 Alpha：封装在独立适配器中，可替换为 Hindsight `hs-decide-1-flash`/自托管/其他决策模型；配置不兼容时禁用此层并回退。

### 2.4 校准与治理（必须）

- 决策模型输出是 **judge 证据**，不是事实或因果。用于影响晋升/降级/触发验证的判定，必须按问题/模型/版本记录结果与后续结果，维护校准（Brier/ECE/accuracy）；未校准前只能离线分析/在界面显示为建议，**不得实际裁剪召回、过滤候选或改晋升**（否则是隐藏门控）；也不得作为自动 active 或因果归因依据。校准后也只用于排序/裁剪类弱决策，不替代硬验证/因果。
- 每个判定保留 `stateHash、questionVersion、model、probability、threshold、strategyVersion`，以便复审与重放；敏感内容不落日志。
- 概率阈值是策略参数；模型升级/换模型要重测，旧结果不能跨模型混用。
- 评测：用硬验证器标注的样本对比 Kev-4b vs SemIf vs 宿主 LLM vs 确定性规则；报告准确率、校准、延迟、费用、不一致率；在真实任务中做三臂学习评测。
- 只把 `state` 字段里必要的内容给决策模型；不发送整个系统提示、完整会话原文、凭据、跨 scope 数据。

## 3. 结论

使用 decision model 是必要且合适的：它把日常大量小判断从“自由文本生成”变成“可校准的结构化预测”，成本和延迟更低，也更容易审核。但它**不能替代可执行验证/反事实证据**，只能作为证据层级中的 `decision`/`judge` 一类。我们应支持 SiliconFlow SystemOne 的 `Kev-4b` / `SemIf` 适配器，并保留 Hindsight 式（hs-decide）兼容或其他模型的可插拔。