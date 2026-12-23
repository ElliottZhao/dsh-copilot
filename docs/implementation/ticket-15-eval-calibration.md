# 工单 #15 实现说明：评测与预算标定（证明真实任务净收益）

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：离线评测/基准、真实 DSH 两臂任务评测与真实 SiliconFlow 多轮合成探针均已完成（2026-12-22 复核）；真实任务样本的净收益结论与预算保留决定见 §5.3/§4.4，限制见 §7。**2026-12-22 follow-up（`followup-eval-expansion`，工作树 `.agents/worktrees/followup-eval-expansion`）把真实 DSH 证据扩展为 4 个任务 × 3 trial × 2 臂，加入内容无关的 recall 注入观测、两个带资源约束的新任务与参考解自校验，并扩大真实 SiliconFlow 样本；§10 是最新口径与诚实限制。§5.3/§4.4 的早期单次/9 样本结论仅作历史记录，不再作为通用净收益表述依据。** **随后集成 tip `fe3c324` 合入 recall/get 修复并完成 post-fix 重跑（24-run 真实 DSH、120 样本/操作真实网络基准），再依次合并 `04af78b`（consolidation hardening）、`ce3bf3a`（host hardening）、`aa6f1fb`（宿主补遗：`83aef2a fix(memory): reject sparse import arrays and verify package-copy identity`）与 `b94bdb9`（storage hardening：`6b80404 fix(memory): harden storage erasure and SQLite lifecycle` 及后续证据文档）；再之后最终集成 tip `1bb0435`（`followup-final-fixes`：`58aa4a0 fix(memory): fence hard deletes against in-flight derivations`）上已重跑完整 24-run 真实 DSH 与 120 样本/操作真实网络基准，并完成最终构建 typecheck/build/test（176/176）、fixture 校验、offline eval、真实 smoke 与真实宿主 memory_get probe（§11.11）；canonical reports/build-map 全部映射到 `1bb0435`。§11 是最终口径，§10/§11.2–§11.10 及更早数字保留为对应构建的历史证据。**
- 对应工单：GitHub #15；父规格 #1；依赖 #14（已合并 `8c8f56c`）。
- 分支/工作树：`ticket/15-eval-calibration` / `D:/workspace/项目/dsh-copilot-worktrees/ticket-15`。开始前确认工作树 HEAD = 集成分支 tip `8c8f56c`（是 ticket 分支祖先）。
- 主要新增/修改：
  - `packages/memory/eval/fixtures/offline-eval.json`（固定夹具 + 字面期望 + 真值来源 + 隐私 denylist）
  - `packages/memory/eval/fixtures/real-tasks.json`（真实 DSH 编码任务、记忆种子与隐藏测试）
  - `packages/memory/eval/lib/doubles.mjs`（确定性时钟/ID/embedding/rerank/LLM/技能发布器替身与离线 fetch 守卫）
  - `packages/memory/eval/scenarios/*.mjs`（冲突、过期、跨作用域、删除级联、中英检索、任务经验、编码任务 7 个驱动）
  - `packages/memory/eval/lib/eval.mjs`、`eval/run.mjs`（离线评测库与可重复 CLI 入口）
  - `packages/memory/eval/lib/benchmark.mjs`、`eval/benchmark.mjs`（多轮基准、预算超时 fail-open 检查与标定报告）
  - `packages/memory/eval/real-dsh.mjs`（真实 DSH 两臂对比 harness：preflight / probe / run / report）
  - `packages/memory/test/eval-suite.test.mjs`（7 项离线自动测试）
  - `packages/memory/src/{index,service,contracts,lifecycle,retrieval,vector-index,graph-index,skill-review,deletion,external-inference}.ts`（仅新增可选 deterministic runtime 注入与预算注释；生产默认行为不变）
  - `package.json`、`packages/memory/package.json`、`packages/memory/README.md`、根 `README.md`、`docs/adr/0004`/`0005`、本文件。

## 1. 可重复入口

```sh
# 离线固定夹具评测（构建后运行；不访问网络/真实模型）
pnpm --filter dsh-copilot-memory eval:run -- --json
# 或根入口
pnpm eval:memory -- --json
# 多轮离线基准（默认 5 轮 × 16 查询、160 条记忆、1024 维合成向量）
pnpm --filter dsh-copilot-memory benchmark:run -- --json
pnpm bench:memory -- --json
# 真实 DSH 对比 harness：preflight 不联网；--probe/--run 需要显式真实凭据环境
pnpm --filter dsh-copilot-memory eval:real -- --json
pnpm --filter dsh-copilot-memory eval:real -- --probe --json
pnpm --filter dsh-copilot-memory eval:real -- --run --report <path-to-json>
```

- `eval/run.mjs` 支持 `--scenario <name>`（可重复）与 `--report <path>`；仅在全部固定夹具通过时退出码 0。
- `eval/benchmark.mjs` 支持 `--rounds/--queries/--dataset/--warmup/--dimension/--recall-budget-ms/--deep-budget-ms/--report`；供以后用真实硬件/数据重新标定，不改变代码默认值。
- `eval/real-dsh.mjs` 默认 preflight（offline）；`--probe` 在隔离临时 `DSH_HOME` 做一次真实 headless 凭据探测；`--run` 才执行真实任务对比并写报告；`--home` 必须是新的空目录（或省略使用临时目录并默认清理），绝不接触用户 profile 或主 checkout。

## 2. 固定夹具与独立真值

`packages/memory/eval/fixtures/offline-eval.json` 每个场景的 `expected` 都是字面值（状态、错误/决策码、数量、别名顺序、布尔观察），由规格/`GLOSSARY.md`/ADR/手工核对样例与既有实现说明给出；场景驱动只经公开契约（`MemoryService`/`ctx.copilotMemory`、`agent/pre-step`、`session/event`、`subagent/*`、注册的 memory 工具、技能发布器接口、真实临时 SQLite）收集观察值，**不调用生产辅助函数重算期望**。每条夹具带 `provenance`（规格、术语、ADR 与实现说明）。测试还篡改一条期望验证 runner 会报错而非信任场景输出。

| 场景 | 覆盖内容 | 独立真值来源 |
| --- | --- | --- |
| `conflict` | 受控谓词用户直述自动 `active`；权威工具观察关闭旧 `validTo` 并新增 `active`（旧记录不写成 false、不 supersede）；模型推断冲突 `disputed`；同优先级用户直述冲突 `disputed` + 澄清请求；历史/默认查询差异与裁决策略/理由 | 规格自动状态规则、ADR-0003、GLOSSARY 证据/承诺、`ticket-5-conflict-temporality.md` |
| `expiry` | 未确认候选 14 天过期（状态仍 `candidate`、`retentionStatus=expired`、`candidate_expired` 修订、默认不可见/历史可见）；30 天证据摘录清空但元数据/hash 保留；`active` 400 天仍有效、无固定 TTL；14/30 天与自定义 2/5 天可配置；重复清扫幂等 | 规格保留期（Q15）、ADR-0005、GLOSSARY 派生视图、`ticket-11-retention-deletion-export.md` |
| `cross-scope` | 真实临时 git repo + linked worktree + 子目录共享项目身份，不同 repo 不共享；user/project/task/session 写入、检索、按 id 读取、审阅、确认隔离矩阵；跨作用域冲突 `MEMORY_SCOPE_CONFLICT` + `disputed` + 原记录不覆盖 + 状态/历史可查 + 确认仍阻断；其它项目不泄露；迟到确认冲突；伪造/缺失 scope 稳定错误码不泄内容 | 规格作用域矩阵、GLOSSARY 用户/项目/任务/会话作用域、ADR-0003、`ticket-3-scope-identity.md` |
| `retrieval` | 真实 FTS5 中文短词/长词/中英混合、拉丁标识符与多词、无关查询 0 命中；固定 4 维合成向量的真实 `vec0` KNN 排序/作用域/kind 硬过滤；真实 active 向量空间与 9 条新鲜向量；显式 `deep:true` 经固定重排替身反序，非深查/自动路径 0 次 rerank、融合顺序未被改写 | 规格中英检索/向量/融合、ADR-0004、`ticket-7-local-retrieval.md`、`ticket-8-hybrid-retrieval.md`、`ticket-10-rerank-llm-budget.md` |
| `deletion` | 合成向量 + 真实 vec0 下：FTS/向量/图/关系/向量元数据均命中后 `forgetForOwnerConsole` 单事务级联；证据/修订/关系/向量行/图边/导出与本地备份副本重写移除目标并保留 keeper；最小删除审计不含原文/证据 id；重复删除幂等；应用表扫描无残留；一致性校验通过；secret 写入 `MEMORY_CONTENT_BLOCKED` 且计数不变 | 规格彻底删除级联、ADR-0005、GLOSSARY 证据/承诺、`ticket-11-retention-deletion-export.md`、`ticket-14-ops-recovery.md` |
| `task-experience` | `session/event` 父 turn 谱系 + 配对本地 `subagent/start/end`：结构化任务经验只异步写入、`(childSessionId,runId)` 幂等、fork/失败取消负例最小化且不含诱饵秘密/成功文本、证据引用仅子会话；任务谱系内可见、下一任务不可见、项目范围可见；默认不可晋升，用户确认后生成独立 active 项目承诺；技能草稿不复制外部文本、确认后写插件自有目录、发布器 `invalidate()` 计数与模型可调用策略（默认仅 `/name`，明确批准后模型加载）、编辑/撤回/卸载清理 | 规格任务经验/技能、GLOSSARY 任务经验/记忆技能、ADR-0006、`ticket-12-subagent-experience.md`、`ticket-13-memory-skills.md` |
| `coding-task` | 真实生命周期完成 turn + 固定 `ctx.llm` 录制响应抽取候选（排除 system/skill/secret 材料，宿主 turn 路由、prompt 最小化）；用户确认后经注册的 `memory_search` 工具按预算/作用域召回 active 证据卡（不可信声明）；固定脚本化“编码求解器”由召回结果决定写入补丁并运行临时目录内可执行测试 `test.mjs`：无记忆基线退出非 0，记忆引导退出 0 | 规格真实任务与编码任务验收、ADR-0004/0005、GLOSSARY 证据/承诺；**离线编码任务为确定性脚本化求解器，不是真实模型结果** |

### 2.1 确定性替身与离线约束

- **时钟**：`createManualClock(start)` 注入 `apply(ctx, config, { clock })` → `MemoryService`/检索/保留/审计时间全固定；过期场景显式推进到边界。
- **ID**：`createDeterministicIds()` 按前缀独立计数（UUID 形状），经 `apply` 第三参数 → `MemoryService` → `RetrievalIndex`/图/向量生成批次/技能草稿/删除审计/生命周期 recall message id 全部确定性；两次完整评测报告逐字节相同。默认生产路径仍为 `crypto.randomUUID()`/系统时钟。
- **embedding/rerank**：`createFixedEmbeddingProvider` 使用夹具中固定合成向量表；`createFixedRerankProvider` 记录调用并仅对显式 deep 返回逆序结果；不存在真实 SiliconFlow/fetch。
- **LLM**：`createFakeHostLlm` 以异步流返回固定录制响应并记录 provider/model/maxTokens/purpose/prompt 长度与调用次数；编码场景验证默认宿主 turn 路由与 prompt 不含 system/secret 材料。
- **技能发布器**：`createSkillPublisherDouble` 存储 provider、统计 `invalidate()` 与注册/卸载计数，按 provider 接口列出/读取；文件由插件写入隔离临时 `DSH_HOME/data/dsh-copilot-memory/skills`，不碰用户/项目技能目录。
- **数据库**：所有场景挂载真实插件/服务并使用新的临时目录 SQLite 文件；真实 FTS5 虚表与 `sqlite-vec@0.1.9` 的 `vec0` 虚表被实际写入/查询（retrieval/embeddingStatus 断言 `vectorsAvailable`、`ftsAvailable`、`freshCount`，deletion 断言向量元数据与级联计数）。
- **完全离线**：`withOfflineNetworkGuard` 在评测/基准运行期间把 `globalThis.fetch` 替换为抛错并计数，报告 `networkAttempts: 0`；挂载时临时移除 `SILICONFLOW_API_KEY` 与 `DSH_HOME` 指向隔离目录；测试不调用真实网络/真实模型。

## 3. 离线评测结果

在当前工作树（合并集成 tip `8c8f56c` 后重新构建运行）：

```sh
pnpm --filter dsh-copilot-memory eval:run -- --json
```

- 7/7 场景通过，378/378 条字面检查通过，`networkAttempts: 0`；报告 `privacy.contentFree: true`（对夹具 30 个内容/诱饵标记扫描无泄露）。
- 场景检查数：conflict 72、expiry 44、cross-scope 60、retrieval 33、deletion 43、task-experience 102、coding-task 24。
- `test/eval-suite.test.mjs` 的 7 项测试覆盖：runtime 注入确定性时钟/ID；离线夹具全部通过且重复运行报告一致；篡改期望会被判失败；评测 CLI 退出码；基准库；基准 CLI；真实主机 harness preflight 在无凭据时拒绝编造结果。
- 报告中只包含场景名、检查路径、布尔/数值/稳定码与夹具别名，不包含记忆原文、查询、秘密、密钥或文件路径；异常也只记录稳定 code/name（不输出敏感错误文本）。

## 4. 多轮基准与预算标定

### 4.1 命令与口径

```sh
pnpm --filter dsh-copilot-memory benchmark:run -- --json
# 默认参数：rounds=5, warmup=1, queriesPerRound=16, datasetSize=160, embeddingDimension=1024
```

口径：真实临时 SQLite + FTS5 + `vec0`(1024 维)；160 条用户作用域 active 承诺；自动召回经真实 `agent/pre-step` waterfall（每次唯一 turn/直接用户消息，包含检索 + 证据卡渲染/注入），深查经 `service.search({deep:true})`（唯一允许 rerank 的显式路径）。embedding/rerank 为确定性本地替身，计时包含 SST/JS 检索与固定向量/重排逻辑，**不包含真实 SiliconFlow 网络 RTT、真实 BGE 推理或真实 LLM 抽取**。warming 轮不计入统计；每轮 16 次。

### 4.2 实测结果（2026-12-22，Windows x64，Node v26.14.0，DSH 0.3.0-rc.4 环境）

| 工作负载 | 样本 | p50 | p95 | p99 | max | 预算 | 预算内/超时 | rerank 调用 | 注入 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 自动召回（纯本地 FTS/图，无 embedding） | 80 | 16.614ms | 22.671ms | 24.857ms | 24.857ms | 800ms | 100% / 0 | 0 | 96/96 |
| 自动召回（本地检索 + 1024 维查询向量/vec0） | 80 | 50.332ms | 65.489ms | 72.967ms | 72.967ms | 800ms | 100% / 0 | 0 | 96/96 |
| 主动深查（本地检索 + 固定重排） | 80 | 51.375ms | 60.033ms | 67.789ms | 67.789ms | 3000ms | 100% / 0 | 96（96 次重排成功，0 降级） | — |

- 预算超时/降级实测（小型隔离场景，确定性挂起 provider）：自动召回预算 120ms → 实际 124.628ms 返回且不注入卡片（fail-open，保留原 decision）；主动深查预算 150ms → 实际 165.763ms 返回原始融合结果、`reranked:false`、降级原因 `rerank-timeout`、返回 3 条融合候选（不抛给调用方）。
- 隐私：报告 `contentFree:true`（检查 9 个查询/内容标记），`networkAttempts:0`。

### 4.3 标定结论与默认值

- 离线多轮结果显示本地处理 p95 约为自动召回 23–65ms、深查 60ms；相对暂定预算保留约 735–777ms（自动召回）和 2940ms（深查）的本地余量。
- **决定：保留暂定默认值 `recallBudgetMs: 800`、`deepSearchBudgetMs: 3000`（均可在非敏感 volatile Config 覆盖）**。离线数据不足以证明应降低上限；在真实 SiliconFlow 网络/推理延迟与真实模型抽取可用前，贸然降低会让真实网络抖动触发更多 fail-open 降级。两者是“可配置的 fail-open 截止时间”，不是硬延迟保证，也不写死为代码不变量。
- 已更新：`contracts.ts`/`external-inference.ts` 注释与 `packages/memory/README.md`、ADR-0004/0005、本文件记录标定证据与保留决定；`benchmark.mjs --recall-budget-ms/--deep-budget-ms` 可在不改代码的情况下做后续实验并报告 `defaultsUnchanged:false`/`custom-budget-experiment`。

### 4.4 真实 SiliconFlow 多轮合成探针（复核补充；早期 9 样本，已被 §10.4/§11.3 的 120 样本复核取代）

- 新增可重复入口 `packages/memory/eval/benchmark-real.mjs`（`pnpm --filter dsh-copilot-memory benchmark:real`），仅在**子进程环境**注入 `SILICONFLOW_API_KEY`；探针为脚本内固定的非敏感合成文本，报告不保存探针正文或密钥。
- 命令（等价；key 不写入仓库/profile/报告）：`SILICONFLOW_API_KEY=<from credentials refs> node packages/memory/eval/benchmark-real.mjs --rounds 3 --queries 3 --warmup 1 --json --report docs/implementation/ticket-15-real-network-benchmark.json`。
- 实测：Node v26.14.0 / win32-x64，`BAAI/bge-m3`（1024 维）9 个计时样本：min 130.12ms / p50 144.60ms / p95 318.96ms / max 318.96ms；`BAAI/bge-reranker-v2-m3` 9 个计时样本：min 138.10ms / p50 143.69ms / p95 185.69ms / max 185.69ms；12 次预热+计时请求各全部成功，错误码为空。估计深查外部路径 p95 ≈ 318.96 + 185.69 = 504.65ms。
- 结论：在该网络/时段样本下 query embedding p95 < 800ms、deep 外部 p95 < 3000ms，**保留默认 800/3000ms 与 fail-open 行为**（不是硬保证）；样本小、只测延迟不测质量，详见 `ticket-15-real-network-benchmark.json`（`privacy.contentFree:true`、`keyLeaked:false`）。该 9 样本报告已归档为 `docs/implementation/ticket-15-real-network-benchmark-9-sample-v1.json`；最新 120 样本结果见 §10.5。

## 5. 真实 DSH 真实任务对比：harness、复跑证据与结论

### 5.1 先前阻塞与复核解决

- 初次实现时隔离环境没有 `DEEPSEEK_API_KEY`，preflight 只报告 `blocked/missing-credential`，未伪造结果。复核时本地 Magpie 模型网关经真实 DSH probe 验证可用，使用隔离 `DSH_HOME` 与 `--profile-patch` 覆盖模型配置完成真实两臂运行。
- harness 复核修复：移除了 `dsh --profile <arm> headless --json -` 的多余 `headless` 位置参数；probe 先初始化 `eval-probe` profile 再执行；新增通用 `--profile-patch <yaml>`、`--credential-env <ENV_NAME>`、`--model-provider`、`--model-id`（只通过子进程环境取凭据，报告只记录环境变量名/模型名，不记录密钥、patch 内容或 transcript）。

### 5.2 可执行真实主机对比 harness

`packages/memory/eval/real-dsh.mjs` + `eval/fixtures/real-tasks.json`：

- 固定两个可执行编码任务：`real-task-pagination`（实现 `paginate(items,page,size)`）与 `real-task-duration`（实现 `parseDuration(input)`），每个任务有可见文件/测试与隐藏测试；隐藏测试只检查精确错误类型/消息、大小写/空白/小数等约定，这些约定放在记忆臂的已审核项目记忆种子里。
- 两臂（均使用 `headless` 模板的独立隔离 profile；同一临时 `DSH_HOME` 下）：`baseline` = 仅初始化 `eval-baseline` 模板（无记忆插件）；`memory` = 初始化 `eval-memory` 并 `dsh plugin --profile eval-memory add <repo-root>`（构建后的根 bundle 暴露独立记忆行）。每个任务在各自新的临时 git 仓库副本中运行；`memory` 臂在任务前用公开 `MemoryService.rememberCandidate + confirm` 将固定项目约定作为 active 项目承诺写入隔离账本（`resolveProjectId` 规范化项目身份），`baseline` 臂不写入。
- 通过 `dsh --profile <arm> --json -`（可加 `--profile-patch`）以 stdin 传入真实任务 prompt（不在命令行/报告记录 prompt 或 transcript），记录墙钟耗时、退出码与安全失败分类（`completed`/`timeout`/`missing-credential`/`auth-failed`/`rate-limited`/`agent-failed`）；随后运行隐藏测试得到 `hiddenTestPassed` 布尔值；按任务比较两臂通过数与耗时差，输出 `summary.conclusion`（`net-benefit-positive`/`net-benefit-negative`/`possible-efficiency-benefit`/`no-clear-net-benefit`/`not-established`）。
- 报告只保留任务 id、臂标签、分类、退出码、通过布尔值与数值耗时/差值；不包含 prompt、模型回复、文件内容、transcript、密钥或路径，并用夹具 marker 做内容无关扫描。harness 在真实凭据缺失/探测失败时只报告 blocked 且不生成 `summary`，离线测试已断言这一点。

在具备隔离真实凭据的环境执行：

```sh
pnpm build
# 在运行 shell 中设置真实模型凭据（或仅注入子进程环境）；不要写入仓库、profile 配置或报告
export DEEPSEEK_API_KEY=...
node packages/memory/eval/real-dsh.mjs --probe --json
node packages/memory/eval/real-dsh.mjs --run --report ./real-eval-report.json
# 使用非默认模型/profile patch 时（报告只记录安全标签）：
node packages/memory/eval/real-dsh.mjs --run \
  --profile-patch /path/to/model-profile.patch.yml \
  --credential-env MAGPIE_GATEWAY_KEY --model-provider magpie --model-id auto/deepseek-v4.1-flash \
  --json --report ./real-eval-report.json
```

### 5.3 复核真实运行结果（2026-12-22；早期单次 2 任务，已被 §10.3 的多 trial 证据取代）

- 环境：DSH 0.3.0-rc.4，Node v26.14.0，win32；隔离临时 `DSH_HOME`，模型经本地 Magpie provider（`magpie` / `auto/deepseek-v4.1-flash`），凭据只进入子进程环境；profile patch 来自隔离探针（不提交密钥）。
- 真实 probe：`exitCode 0 / category completed / durationMs 7986 / privacy.contentFree true`。
- 两臂真实结果（完整内容无关报告 `docs/implementation/ticket-15-real-dsh-report.json`）：

| 任务 | baseline 隐藏测试 | memory 隐藏测试 | baseline 耗时 | memory 耗时 |
| --- | --- | --- | ---: | ---: |
| real-task-pagination | false | true | 26271ms | 23499ms |
| real-task-duration | false | false | 31800ms | 20762ms |

- 汇总：memoryPassed 1 / baselinePassed 0，passDelta +1；memory 总耗时 44261ms，baseline 58071ms，durationDelta -13810ms；harness 结论 `net-benefit-positive`。
- 诚实边界：这是 2 个固定编码任务的单次小样本，真实模型回复有随机性；memory 臂仍有一个任务隐藏测试失败，耗时差只供参考，不能当作通用净收益或延迟保证，也不证明冲突/过期/删除等所有场景在真实模型下均受益（这些由离线固定夹具覆盖）。报告 `privacy.contentFree:true`，含 10 个标记检查。
- **历史记录说明**：该单次报告已归档为 `docs/implementation/ticket-15-real-dsh-report-single-trial-v1.json`；其中的 `net-benefit-positive` 仅是该单次样本的旧 harness 标签，已被 §10.3 的多 trial、带不确定性的口径取代（新 harness 永不声称 `generalNetBenefitEstablished`）。

注意：`--run` 会真实调用模型/产生费用；`--home` 需指向全新空目录（否则拒绝）；默认临时 home 会在结束后清理。建议保留运行日志时由操作者自行保护，不将 transcript 提交到仓库。

## 6. 验收映射

| 工单 #15 验收点 | 实现/证据 |
| --- | --- |
| 可执行评测与固定夹具覆盖冲突、过期、跨作用域、删除级联、中英检索、任务经验、编码任务 | `eval/run.mjs` + `fixtures/offline-eval.json` 7 场景 378 检查全过；`test/eval-suite.test.mjs` 验证；每个场景真值来源见 §2 |
| 自动测试完全离线，确定性替身替换时钟、ID、embedding/rerank/LLM 与技能发布器；真实临时 SQLite（FTS5 + sqlite-vec） | `eval/lib/doubles.mjs` + `apply(..., {clock,idGenerator})`/`MemoryServiceOptions`；固定 provider/LLM/skill publisher；临时 SQLite 真加载 FTS5/vec0；`networkAttempts:0`，两次评测报告 `deepEqual` |
| 期望来自独立真值（规格/GLOSSARY/ADR/手工样例/录制响应），不用生产辅助函数重算 | `fixtures/offline-eval.json` `provenance` + 字面 `expected`；驱动仅经公共契约观测；篡改期望负测试验证比较器有效 |
| 真实 DSH 真实任务对比无记忆基线，记录净收益结论与证据 | §5.3 真实两臂复跑：passDelta +1（memory 1/2，baseline 0/2），耗时差 -13810ms，harness `net-benefit-positive`；报告 `ticket-15-real-dsh-report.json` 内容无关且隐私扫描通过；明确小样本/随机性限制 |
| 多轮基准标定约 800ms/约 3s 暂定预算，更新默认值与文档；预算非硬编码保证 | 离线 5 轮×16 查询×3 负载 + 真实 SiliconFlow 3 轮×3 查询（embedding p95 318.96ms、rerank p95 185.69ms、deep 外部 p95 ≈504.65ms）；保留可配置默认 800/3000 并记录理由；预算超时实测 fail-open；Source 注释、README、ADR、本文件同步 |
| 记录未验证事项与剩余限制（更大数据量、并发写、WAL checkpoint、DLL 升级锁等；后备结论见 `followup-storage-hardening`） | §7 明确逐项记录；`followup-storage-hardening` 补测规模/多进程/WAL 擦除/DLL 锁并实测恢复可选 `better-sqlite3` 后备（ADR-0002 已更新）；文档/README/ADR 同步 |
| 评测可重复运行；报告不含秘密或敏感记忆原文 | 三个入口脚本 + package scripts；评测/基准/真实 harness 报告最小字段并经 denylist 扫描 `contentFree:true`；`networkAttempts:0`；测试断言序列化报告不含夹具全部 30 个标记 |

## 7. 未验证事项与剩余限制

1. **真实模型净收益证据有限**：§5.3 已完成 2 个固定编码任务的真实两臂单次对比并得到样本内正收益，但样本量小、任务窄且模型有随机性；不能外推为通用质量保证，真实 LLM 抽取质量、提示词外发费用/限流与更多任务类型仍需后续扩大评测。
2. **真实外部推理延迟样本有限**：§4.4 的多轮合成探针测出真实 SiliconFlow BGE/rerank 的 RTT（本机/当前网络单次会话），但未测真实限流、模型输出质量或长期波动，也未用真实 embedding 建大账本；800ms/3s 仍是可配置 fail-open 暂定值，不是硬上限。
3. **规模限制（follow-up 补测部分）**：原预算基准仅 160 条记录（每负载 80 样本 + 16 预热）；`followup-storage-hardening` 新增 `eval/benchmark-storage.mjs` 实测 2000 承诺/2000×1024 维真实 `vec0` 向量/2000 证据/4000 修订/6000 显式关系（10000 派生边）/4 预热+24 查询：全量重建 3366.925 ms，导出 50.646 ms（7,934,962 B），导入 380.221 ms，冷重开 mount 9.765 ms、首次混合搜索 36.281 ms，搜索 p95 本地词法 49.034 ms/混合 49.535 ms，显式维护 190.723 ms，maxRSS 362,172 KB（win32-x64，Node v26.14.0；合成负载单次运行，报告 `storage-scale-benchmark-report.json`）。仍**未覆盖**数万级承诺、超大备份副本、超长时间 soak、低内存/并发查询、线性 `asOf` 最坏路径；计时不是 CI 阈值。大账本真实模型/网络首轮重算仍未用真实凭据测。
4. **并发写限制（follow-up 补测部分）**：架构仍为单 Host/单写者短事务，不允许把多 Host 同时写同一文件当作受支持部署；新增真实子进程测试：3 进程各写 25 条、10s busy_timeout 全部落盘，`integrity_check=ok`，显式重建后一致并可冷重开；pinning reader 下删除成功且 WAL checkpoint 在 250 ms 上限内报 `wal-checkpoint-busy`；0 超时写者返回干净 `MEMORY_LEDGER_WRITE_FAILED`、无部分行、释放后可重试。跨进程派生图仍是惰性同步，多 Host 后台任务/迁移/崩溃写队列压力与长期并发未验证。
5. **WAL checkpoint 与物理擦除（follow-up 已加固并明确边界）**：每条连接 `secure_delete=ON`、`wal_autocheckpoint=512`；硬删除提交后和 `runRetention()` 后做有界 `wal_checkpoint(TRUNCATE)`（250 ms 等待上限），`runStorageMaintenance({compact:true})` 提供显式 VACUUM。测试扫描插件自有 DB/WAL/SHM：删除/过期摘录的 marker 清除、WAL=0、空页释放、重开与一致性通过；300 小写入 WAL 高水位约 2.2 MB，大重建后 9.59 MB 显式维护降为 0。**不由插件保证**：OS 快照/备份/卷影/文件系统日志/介质层磨损均衡、swap/内存转储、外部旧副本、被读者 pin 住期间的 WAL 临时残留、提交后 checkpoint 前崩溃窗口，以及未显式调用的自动周期 VACUUM（成本 O(DB)）。
6. **sqlite-vec Windows DLL 升级锁与 `better-sqlite3` 后备（follow-up 已实测）**：`eval/verify-dll-lifecycle.mjs` 实测真实 ledger 加载 `vec0.dll`（0.1.9，289,280 B）后 close 卸载；进程加载期间原地覆盖 `EBUSY`、删除 `EPERM`，重命名不改旧映像；关闭后可覆盖并重开。结论是升级前必须停止所有使用该账本/原生扩展的 Host 进程，不能在打开 DB 时热替换 ABI；不同版本间升级与旧维度表回收策略仍未验证。`better-sqlite3@13.2.0` 已重新实际安装/加载（Node 26.14.0 win32-x64 SQLite 3.54.1），以 `optionalDependencies` + 窄适配器实现自动后备并通过 FTS5/vec0/删除/维护/跨 `node:sqlite` 重开测试；两者都缺失时仍 `ledger-unavailable` 降级。Node >=22.18 主约束仍在，其它平台原生安装矩阵/旧 Node 主版本不承诺。详见 `docs/implementation/followup-storage-hardening.md`。
7. **离线编码任务为脚本化确定性求解器**：`coding-task` 演示了真实生命周期/工具/可执行测试与“召回决定补丁”的闭环，但不是模型能力评测，不能替代 §5 的真实模型任务证据。
8. **报告/隐私边界**：报告已最小化字段、不记录记忆原文/查询/秘密并在测试中扫描夹具标记；但真实任务的原始 Session/模型输出仍由宿主/操作者环境保存，harness 只在内存处理 stdout/stderr；如手动保留 `--home`/日志需由操作者按敏感数据处理。报告扫描是固定夹具 denylist 回归，不是通用 DLP 审计。
9. **真实 DSH UI/交互**：本工单未重新走真实 DSH 页面按钮；复用 #2/#14/#13 已有真实页面证据及真实 CLI headless/web RPC。真实 headless 任务已由 §5.3 的 Magpie 隔离运行完成；预设/子代理可见性另有 `ticket-2-real-visibility-evidence.json`。


## 8. 验证命令与结果

在本工作树（基于集成分支 tip `8c8f56c`）执行：

- `pnpm typecheck` → pass（根 + memory 子包严格 TypeScript）。
- `pnpm build` → pass（根 facade + memory 子包）。
- `pnpm test` → **127 tests / 127 pass / 0 fail**（复核 follow-up 新增 consolidation artifact 生命周期测试，及既有非阻塞 embedding/离线可选探针守卫等；含真实临时 SQLite FTS5/sqlite-vec 既有测试）。
- `node --test packages/memory/test/eval-suite.test.mjs` → 7/7 pass。
- `pnpm --filter dsh-copilot-memory eval -- --json`（等价根 `pnpm eval:memory -- --json`；脚本先构建）→ exit 0，7/7 场景、378/378 检查通过，`networkAttempts: 0`，`privacy.contentFree: true`。
- `node packages/memory/eval/benchmark.mjs --json` → exit 0，默认 5 轮 × 16 查询、160 条记录、1024 维；follow-up 后最终复跑 p95：auto_recall_lexical 21.641ms、auto_recall_hybrid 65.881ms、deep_search_hybrid 61.161ms；`networkAttempts: 0`，`privacy.contentFree: true`；报告 `docs/implementation/offline-benchmark-report.json`（单次计时受机器负载影响，非硬阈值）。小型复跑 `pnpm bench:memory -- --rounds 1 --queries 1 --dataset 4 --warmup 0 --dimension 4 --json` → exit 0。
- `node packages/memory/eval/real-dsh.mjs --run --profile-patch <isolated-model-patch> --credential-env MAGPIE_GATEWAY_KEY --model-provider magpie --model-id auto/deepseek-v4.1-flash --json --report docs/implementation/ticket-15-real-dsh-report.json`（凭据仅在子进程环境，由本地 `.credentials.yaml` refs 加载）→ exit 0，`status: completed`，真实两臂结果见 §5.3；`privacy.contentFree: true`。
- `node packages/memory/eval/benchmark-real.mjs --rounds 3 --queries 3 --warmup 1 --json --report docs/implementation/ticket-15-real-network-benchmark.json`（同样只向子进程环境注入 `SILICONFLOW_API_KEY`）→ exit 0，真实网络样本见 §4.4。
- 隔离 profile 冒烟（不接触用户 profile）：`DSH_HOME=<fresh temp> dsh --profile eval-baseline --from-default-profile headless --dump-config` 退出 0；`dsh plugin --profile eval-memory add <本工作树>` 在隔离临时 home 退出 0；真实两臂运行已按 §5.3 完成。
- 固定真实任务隐藏测试已用隔离参考实现验证可见测试与隐藏测试均可退出 0（验证夹具可解，不作为真实模型结果）。
- follow-up `followup-storage-hardening`（最终合并最新 tip `aa6f1fb` 后）：`pnpm typecheck`/`pnpm build` exit 0，`pnpm test` **163/163** 通过；`node --test packages/memory/test/storage-hardening.test.mjs` 9/9；`node packages/memory/eval/verify-dll-lifecycle.mjs --json` exit 0/ok=true；`node packages/memory/eval/benchmark-storage.mjs --json --report docs/implementation/storage-scale-benchmark-report.json` exit 0/correctness.ok=true（默认 2000/1024/6000；报告采集于其前置 `c0b456b`，后续 `aa6f1fb` 仅 portability 稀疏校验/证据/测试）；`pnpm --filter dsh-copilot-memory eval -- --json` 既有 7 场景保持通过。

## 9. 实现决定与风险

- 模块隔离：评测/基准代码仅在 `packages/memory/eval/`，测试仅在 `test/eval-suite.test.mjs`；生产类型/服务仅新增可选 `MemoryRuntimeOptions`/`MemoryServiceOptions.idGenerator` 与生命周期/检索/技能/删除内部可选传递，默认值保持系统时钟与 `randomUUID`，不改变宿主行为。
- 报告内容安全：评测通过白名单字段（名称/码/计数/布尔/别名）构造报告，benchmark 仅数值/固定标签，真实 harness 不落 transcript；三者均扫描标记；异常不携带原文。
- 基准稳定性：计时受机器负载影响，报告给多轮统计而非单次数字；离线测试只断言结构/字段/通过关系，不把本机毫秒当硬阈值；真实预算遵守以预算超时 fail-open 观察验证，不以硬时间断言卡 CI。
- 真实 harness 的 profile/插件安装依赖本机 `dsh` 与正常 pnpm profile 安装能力（需已 build）；在缺少模型凭据、`dsh` 或 build 产物时给出稳定 blocked/error 分类，不编造 summary；`--home` 防误用非空目录，默认临时目录清理。
- 合并提示：本工单改动 `contracts.ts`/`service.ts`/`retrieval.ts`/`vector-index.ts`/`graph-index.ts`/`skill-review.ts`/`deletion.ts`/`lifecycle.ts`/`index.ts` 的可选参数与注释；后续合并保留 `idGenerator` 传递与 `MemoryRuntimeOptions` 第三参数，避免重置为无注入路径。

## 10. follow-up 复核：多 trial 真实 DSH 扩展、recall 注入证据与更大真实网络样本（2026-12-22，`followup-eval-expansion`）

> **历史口径说明**：本节 §10.2–§10.7 的真实运行是 **pre-recall/get-fix（`b1f564b` 构建）** 的结果；其报告已归档为 `ticket-15-real-dsh-report-pre-recall-fix-v2.json`、`ticket-15-real-dsh-diagnostics-pre-recall-fix.json`、`ticket-15-real-network-benchmark-pre-recall-fix-v2.json`。修复后的最新结果与最终构建验证见 §11。

- 分支/工作树：`followup-eval-expansion` / `D:/workspace/项目/dsh-copilot/.agents/worktrees/followup-eval-expansion`；起点为当时集成 tip `b1f564b`。本 follow-up **只修改** `packages/memory/eval/**`、`packages/memory/test/eval-suite.test.mjs` 与文档（含本文件、README/ADR 的评测口径段落），**未改生产代码**；发现的两个产品缺陷已单独报告给 lead（见 §10.3）。收尾时按协议合并最新集成分支 tip 并重跑离线回归（见 §10.6）。
- 本节所有真实运行的数字都是**固定任务、单一模型/provider、小样本、单时段**的观测；新 harness 永不声称“通用净收益”（`summary.generalNetBenefitEstablished === false`、`claimScope` 明确 sample-only），旧的 `net-benefit-positive` 标签只保留在归档的早期单次报告里作历史记录。

### 10.1 harness 与夹具改动

- **多 trial 与聚合**（`eval/real-dsh.mjs` 调用 `eval/lib/real-dsh.mjs` 的纯函数 `aggregateRealEval`）：新增 `--trials 1..20`（默认 1）。每个 `(task, trial, arm)` 使用独立的 `runs/trial-<n>/<task>/<arm>` git 仓库副本、独立隐藏测试运行和独立 session 日志；`results` 保留**逐 trial 记录**（`taskId/arm/trial/category/exitCode/durationMs/hiddenTestPassed/recall`），新增 `armAggregates`（每 task×arm：`trials/evaluated/passed/failed/passRate/passRateWilson95/categoryCounts/durationMs{min,p50,mean,max,total}/recallInjectedRuns/recallMessageCount`）与每 task 的 `comparisons`。`summary` 含总通过数/通过率、`sampleSize`（计划与实际记录数）、`taskOutcomes`、`uncertainty`（每臂 Wilson 95% 区间及解释）、耗时总量/均值差与 `generalNetBenefitEstablished:false`；结论标签为 sample-scoped 的 `observed-pass-advantage-in-sample` / `observed-pass-disadvantage-in-sample` / `observed-no-pass-difference` 等，另有 `not-established`（blocked/无评估）。报告 `schemaVersion:2`；preflight 也输出 `parameters` 与每个任务的资源约束/计划运行数，但不调用模型。
- **内容无关的 recall 注入观测**：每次真实运行后 `observeRecallInjection({home, taskDir})` 只读隔离 `DSH_HOME/sessions/**/session*.jsonl[.zstd]`，按 session header 的 `cwd` 精确匹配本次 trial 仓库，统计 `user/message` 事件数及 `data.source.kind === 'copilot-memory' && data.source.form === 'recall'` 的消息数，返回 `{sessionLogsScanned, matchedSessionLogs, userMessages, recallInjected, recallMessageCount, sessionLogErrors}`——**只有计数与布尔**，不返回/记录消息文本、id 或路径。它证明 recall 卡是否被注入并持久化到 session 日志，**不证明模型实际阅读或使用了记忆**；baseline 臂未安装记忆插件，因此为零对照。
- **夹具 v2（4 个任务）**：原有 `real-task-pagination`、`real-task-duration` 保留；新增两个带资源约束的编码任务 `real-task-sliding-max`（`src/slidingMax.mjs`）与 `real-task-merge-intervals`（`src/intervals.mjs`）。每个任务含可见文件/测试、只检查精确约定（`RangeError('invalid window')` / `RangeError('invalid interval')`、首尾相接合并/滑动窗口语义、不改输入等）的隐藏可执行测试、`seedMemories`，以及仅离线校验用的 `referenceSolutions`。资源约束通过隐藏测试的 Node 参数强制 V8 堆上限（sliding-max：`--max-old-space-size=96`，200000 个值/窗口 50000；merge-intervals：`--max-old-space-size=128`，100000 个区间），并分别在隐藏测试内断言函数耗时 <2000ms（两任务 `resourceConstraints.timeLimitMs=2000`）；真实 harness 的隐藏测试也使用同样的 `hiddenTestNodeArgs`。
- **夹具自校验**：新增 `eval/validate-real-fixtures.mjs`（及 `eval/lib/real-tasks.mjs`）。对每个任务：stub 必须使可见与隐藏测试均失败；内嵌参考解覆盖后必须在相同堆参数/超时下使可见与隐藏测试均通过。本次输出 `4/4 validated ok=true`（合并后最终校验观测的隐藏测试耗时 pagination 117ms、duration 120ms、sliding-max 289ms、merge-intervals 258ms；本机单次观测，非性能阈值）；报告只有任务 id/布尔/耗时/安全 errorCode。缺参考解的任务会被判 `ok:false` 并报告 `missing-reference-solution`。
- **离线自动测试**：`packages/memory/test/eval-suite.test.mjs` 扩展为 14 个离线测试（多 trial 聚合与 Wilson 区间/unknown sample、recall session-source 解析与零文本输出、4 任务 stub/参考解校验、真实 harness preflight 多 trial 计划与资源参数、真实网络统计/bootstrap 确定性、无凭据 blocked 等）。所有自动测试仍完全离线（不调用真实模型/SiliconFlow）。
- **benchmark-real 扩展**：`eval/lib/real-network.mjs` 提供 12 条固定非敏感合成 query + 6 条候选文档、`summarizeLatencySamples`（n/min/p50/p95/p99/max/mean）、确定性非参数 percentile bootstrap 95% CI（2000 次重采样，固定种子）与 `latencyWithUncertainty`；`eval/benchmark-real.mjs` 支持 `--rounds`（上限 50）/`--queries`（上限 12）/`--warmup`，报告 `schemaVersion:2`，新增尝试/成功/失败计数、`confidenceIntervals`、`plannedMeasuredIterations` 与更诚实的限制说明；不存储探针文本/密钥。
- 可重复命令（密钥只进入子进程 env；示例中 `with-creds.cjs` 是一次性本地临时 runner，不在仓库内）：
  - `node packages/memory/eval/validate-real-fixtures.mjs --json`
  - `node packages/memory/eval/real-dsh.mjs --run --trials 3 --profile-patch <magpie-patch.yml> --credential-env MAGPIE_GATEWAY_KEY --model-provider magpie --model-id auto/deepseek-v4.1-flash --json --report <out.json> --home <fresh temp dir>`
  - `node packages/memory/eval/benchmark-real.mjs --rounds 10 --queries 12 --warmup 2 --json --report <out.json>`（子进程 env 注入 `SILICONFLOW_API_KEY`）

### 10.2 扩展真实 DSH 对比结果（隔离 profiles + 本地 Magpie gateway）

- 执行环境：DSH `0.3.0-rc.4`、Node `v26.14.0`、win32/x64；插件使用**本次运行开始前**的构建（起点 `b1f564b` 的 `dist`，即 recall/memory_get 缺陷修复进入集成分支之前）。隔离临时 `DSH_HOME` 下用 headless 模板初始化 `eval-baseline`（无记忆插件）与 `eval-memory`（`dsh plugin --profile eval-memory add <worktree>`）；模型走 `http://127.0.0.1:3425/v1` 的本地 Magpie gateway，provider `magpie` / model `auto/deepseek-v4.1-flash`（high reasoning）。`MAGPIE_GATEWAY_KEY` 与 `SILICONFLOW_API_KEY` 只在临时 runner 读取 `C:/Users/ellio/.dsh/.credentials.yaml` 的 `refs` 后写入子进程 env，未写入仓库、profile、报告或日志。
- 设计：4 任务 × 3 trial × 2 臂 = **计划并实际记录 24 次运行**（`sampleSize={tasks:4,arms:2,trialsPerTaskArm:3,plannedRecords:24,recordedResults:24}`；每臂 12 次）。24 次均 `category=completed`、`exitCode=0`、`evaluated=12/12`（未出现 timeout/missing-credential/auth-failed/rate-limited）。报告 `docs/implementation/ticket-15-real-dsh-report.json`（`schemaVersion:2`、`privacy.contentFree:true`、24 个 marker 检查）。
- **逐任务/臂通过数、耗时与 recall 注入**（每个 task×arm 3 次；耗时单位 ms）：

| 任务 | baseline 隐藏测试通过/评估 | baseline 耗时 mean / p50（range） | memory 隐藏测试通过/评估 | memory 耗时 mean / p50（range） | memory 臂 recall 注入 / trial |
| --- | --- | --- | --- | --- | --- |
| real-task-pagination | 0/3 | 29883.7 / 28559（27775–33317） | 3/3 | 26460 / 28428（21528–29424） | 3/3（共 3 条） |
| real-task-duration | 0/3 | 37442 / 36013（31741–44572） | 1/3 | 36869.7 / 26716（19885–64008） | 3/3（共 3 条） |
| real-task-sliding-max | 0/3 | 48567 / 51816（37664–56221） | 3/3 | 42251.3 / 40728（37059–48967） | 3/3（共 3 条） |
| real-task-merge-intervals | 0/3 | 23400 / 23807（21236–25157） | 3/3 | 29123.3 / 25717（24327–37326） | 3/3（共 3 条） |

- **汇总（样本内描述，不是通用结论）**：memory 10/12 通过（0.8333；Wilson 95% CI 0.552–0.953），baseline 0/12（0；Wilson 95% CI 0–0.2425）；`passDelta=+10`，`passRateDelta=+0.8333`；`taskOutcomes={memoryHigher:4,memoryLower:0,tied:0}`。耗时：memory 总 404113ms / 均值约 33676.1ms，baseline 总 417878ms / 均值约 34823.2ms，`durationDeltaMs=-13765`、`meanDurationDeltaMs=-1147.1`——单次墙钟耗时噪声大（如 memory duration trial 3 达 64008ms），**不构成延迟优势证据**。新 harness 的 `summary.conclusion = observed-pass-advantage-in-sample`，但 `generalNetBenefitEstablished=false` 且 `claimScope` 明示仅限这组固定任务/单一模型/3 trial 的样本；Wilson 区间宽且两臂区间在低通过率段有重叠，不能外推为通用净收益。`summary.recall={memoryInjectedRuns:12,memoryTrials:12,baselineInjectedRuns:0,baselineTrials:12}`。
- 逐 trial 原始记录（`results`）在报告 JSON 中保留；辅助的内容无关 session 诊断（tool 调用/错误码计数与 duration 任务错误消息字面量分类）见 `docs/implementation/ticket-15-real-dsh-diagnostics.json`（由保留的隔离 session 日志/文件静态扫描派生，只有计数与布尔，不含消息正文/transcript/密钥；不是 report schema 的替代）。

### 10.3 real-task-duration 记忆臂失败诊断（内容无关证据链）

结论：**不是“召回没注入”**；记忆卡已注入且 12/12 memory trial 均被 session 日志观测到。失败来自 (a) recall 卡摘录预算截断了决定性的精确错误消息字面量，(b) `memory_get` 读回完整记录的路径在真实 DSH 下被输出 schema 校验拒绝。这是产品侧问题，本分支只记录证据、未修产品代码。

1. **召回确实注入**：单独的诊断 trial（`b1f564b` 构建，memory 臂，`--home <temp>/diag-duration-memory`；completed exit 0、耗时 30675ms、隐藏测试 false）的 session 日志中，`user/message` 出现 `source.kind='copilot-memory', form='recall'`；卡文本 650 字符、`<memory_card notice="untrusted-historical-reference">` 结构正常。多 trial 运行中 12/12 个 memory trial 各观测到 1 条该来源的 `user/message`，baseline 0/12、无 session log 读错误。
2. **摘录在 120 字处截断**：`packages/memory/src/lifecycle.ts` 的 `renderRecallCard` 用 `boundedText(card.excerpt, 120)` 渲染每卡 excerpt；诊断 trial 的实际卡行以 `…抛出 RangeError(…` 结束，**不包含** seed 约定要求的完整精确消息字面量 `'invalid duration'`（该字面量位于 120 字截断点之后）。`memory_search` 工具结果中可含更长 excerpt，模型只有主动额外搜索/读回才能恢复。
3. **`memory_get` 在真实宿主失败**：诊断 trial 中模型接着调用了 `memory_get`（该次仅此一个记忆工具调用；`tool/call` 参数 id 来自 recall 卡）；DSH 0.3.0-rc.4 的 `tool/result` 为 `error.name=ToolOutputError`、`error.code=INVALID_TOOL_OUTPUT`，正文：`Error: tool "memory_get" returned invalid output: "value.card.evidenceId" is not a declared property (additionalProperties: false)`。源码对应：`packages/memory/src/tools.ts` 的 `memory_get` output schema 中 `card` 声明了 `additionalProperties:false` 的属性白名单（约 515–594 行，不含 `evidenceId`），而 `execute` 返回的 card 由 `cardValue(record)` 展开（约 680–725 行，含 `evidenceId`）；`memory_search` 的卡 schema 则声明了它。宿主的校验只报第一个属性；可能还有其它未声明字段，需修复方整体核对。多 trial 诊断中 12 个 memory trial 有 **2 个**（trial-2 pagination、trial-3 duration）各出现 1 次该 `ToolOutputError:INVALID_TOOL_OUTPUT`；baseline 0 次。
4. **模型实现与隐藏断言差异**：诊断 trial 的实现正确做了 trim、大小写不敏感、小数，但抛出 `RangeError('Invalid duration: "-1s"')` 风格的消息；隐藏测试要求 `error.message === 'invalid duration'`（精确小写）而失败。多 trial 中：memory duration **trial 1、trial 2 失败**，两 trial 的 session 均无 `memory_get`/`memory_search` 调用（模型只依赖被截断的 recall 卡），实现分别用 `Invalid duration: ...` / `Duration must be a string` 等不匹配字面量；memory duration **trial 3 通过**，该 trial 显式调用了 `memory_search`（以及随后失败的 `memory_get`，1 次 INVALID_TOOL_OUTPUT），最终实现含精确 `RangeError('invalid duration')`——说明恢复路径（memory_search）有效但 memory_get 坏了。baseline 三个 duration trial 也均因错误类型/消息不精确而未过隐藏测试。故该任务 memory 臂 1/3 失败并非随机无迹可寻，而是可定位的“召回摘录丢失关键约束 + 完整读回工具失败”组合。
5. **处置**：lead 已分别建 `recall-get-fix` 任务（`memory_get` output schema、recall 卡 120 字截断）。本分支不改产品代码；修复合入后应重新跑真实对比（尤其 duration 任务）再更新结论。

### 10.4 更大真实 SiliconFlow 合成探针（官网真实网络）

- 命令参数：`--rounds 10 --queries 12 --warmup 2`（10 轮计时 × 每轮 12 条 query，预热 2 轮不计；共 **120 个计时迭代/操作**，比对早期 3×3=9 样本大 13 倍）——`SILICONFLOW_API_KEY` 仅子进程 env；输入是 `eval/lib/real-network.mjs` 中固定非敏感合成探针（12 条 query，6 条候选文档），无用户数据。模型 `BAAI/bge-m3`（1024 维）与 `BAAI/bge-reranker-v2-m3`。报告 `docs/implementation/ticket-15-real-network-benchmark.json`（`schemaVersion:2`、`privacy.contentFree:true`、`keyLeaked:false`、`syntheticProbeTextsStored:false`）；旧 9 样本报告归档为 `ticket-15-real-network-benchmark-9-sample-v1.json`。
- 尝试/成功/失败：embedding **120/120/0**，rerank **120/120/0**，`errorCodes={}`。没有失败样本可供超时/错误率估计。

| 操作 | n | min (ms) | p50 (ms) [95% bootstrap CI] | p95 (ms) [95% bootstrap CI] | p99 (ms) | max (ms) | mean (ms) |
| --- | ---: | ---: | --- | --- | ---: | ---: | ---: |
| query embedding (`BAAI/bge-m3`) | 120 | 129.31 | 152.34 [147.88, 161.18] | 236.70 [221.81, 451.74] | 461.24 | 675.25 | 172.17 |
| rerank (`BAAI/bge-reranker-v2-m3`) | 120 | 132.26 | 143.28 [141.84, 145.11] | 195.49 [173.59, 233.98] | 249.86 | 261.29 | 150.88 |

- 预算口径：仍保留暂定默认 `recallBudgetMs=800`、`deepSearchBudgetMs=3000`（可配置 fail-open 截止时间，不是硬延迟保证）；`deepExternalP95Ms=432.19` 只是两操作样本 p95 之和的粗略估计（`embedding p95 + rerank p95`，**不是**联合分布分位数，报告已标注 `deepExternalP95Computation`）。该样本中 embedding 最大 675.25ms、p95 CI 上界 451.74ms 都低于 800ms（仅本样本内成立，`recallBudgetAdequate=true`）。
- 不确定性与限制：bootstrap CI 只反映本次观测成功样本的抽样波动（2000 次重采样、确定性种子，p95 的 CI 较宽 221.81–451.74ms 反映尾部样本少）；10 轮重复使用同一组固定合成 query，可能受 provider 缓存/热路径影响；单地区、单时段、单次会话，未测并发、限流、故障、真实检索质量或模型输出质量。结论仅是“该合成延迟样本与预算一致”，不是通用服务保证。

### 10.5 测试、验证与合并状态

- 离线自动测试：`eval-suite.test.mjs` 新增/共 **14 pass / 0 fail**（包含新增的多 trial 聚合、recall session-source 观测、stub/参考解资源校验、preflight 计划、网络统计 bootstrap 测试；自动测试零真实网络/模型），并作为 `pnpm test` 子集在合并后的代码上通过。
- 夹具自校验：`node packages/memory/eval/validate-real-fixtures.mjs` → exit 0，4/4 任务 `stubVisibleFailed=true, stubHiddenFailed=true, referenceVisiblePassed=true, referenceHiddenPassed=true`（含两个资源约束任务在 96/128MB 堆上限 + 2000ms 隐藏时限内参考解一次通过；本机观测 hidden ms 见 §10.1）。
- 离线基准/评测入口仍通过：合并后 `node packages/memory/eval/run.mjs --json` → exit 0，`{total:7,passed:7,failed:0,checksPassed:378,checksFailed:0,networkAttempts:0}`、`privacy.contentFree:true`（30 标记）；`node packages/memory/eval/benchmark.mjs --json` → exit 0，默认 5 轮×16 查询/160 条/1024 维、`networkAttempts:0`、p95（一次本机观测）：lexical 9.11ms / hybrid 69.648ms / deep 47.37ms（离线确定性替身，不是真实网络/SiliconFlow，不作阈值）。
- 真实运行证据完整性：`ticket-15-real-dsh-report.json`（24 条运行、`schemaVersion:2`）与 `ticket-15-real-dsh-diagnostics.json`（内容无关派生计数）、`ticket-15-real-network-benchmark.json`（120 样本/操作、`schemaVersion:2`）均为白名单字段并通过报告隐私扫描；临时 `DSH_HOME`/参考 key 不进入仓库。

### 10.7 收尾合并与回归记录（2026-12-22）

- 合并集成分支最新 tip `289bf51`（含 J1/J3/J4/J6/J8 等重构；J1/J6 在 `289bf51` 前已入）到本分支，merge commit `a3e33dd`（干净自动合并；本分支只改 eval/tests/docs，无产品代码冲突；此后文档收尾另有 docs-only 提交）。
- 在合并后的代码上（Node v26.14.0 / win32 x64；`packages/memory/dist` 已重建）：
  - `pnpm build` → exit 0；`pnpm typecheck` → exit 0。
  - `pnpm test` → exit 0，**144 tests / 144 pass / 0 fail**（含 eval-suite 14 项与全部离线真实临时 SQLite/FTS5/sqlite-vec 测试）。
  - `node packages/memory/eval/validate-real-fixtures.mjs` → exit 0，4/4（见上）；`node packages/memory/eval/run.mjs --json` → 7/7 场景、378/378 检查、0 网络；`node packages/memory/eval/benchmark.mjs --json` → exit 0、0 网络。
- 时序诚实说明：§10.2 的 24 次真实 DSH 运行与 §10.4 的 120 样本真实网络运行是在合并 `289bf51` **之前**的 `b1f564b` 构建上采集并写入本报告的；合并后仅回归离线测试/构建，**未在合并后的新代码上重跑真实模型**（真实 DSH 结果反映 pre-refactor、pre-recall/get-fix 的产品行为，应视为该代码修订的历史证据，而不是最终修复后的效果估计；lead 计划在 recall/get 修复合入后复跑）。`pnpm typecheck`/`pnpm build`/`pnpm test` 的通过只说明合并后的代码通过离线回归与 eval harness 兼容性（preflight 模块导入等），不等于真实模型指标未变。
- 合并后真实 host 冒烟（非正式报告，仅验证 harness/隔离 profile/Magpie 路径在合并后的构建上可运行）：fresh 临时 home、`--trials 1 --task real-task-pagination --arm baseline --arm memory` → completed；baseline completed exit 0 / hidden false / 23424ms / recall=false（matched=1, recall=0）；memory completed exit 0 / hidden true / 28330ms / recall=true（matched=1, recall=1, userMessages=4, baseline 3）；`privacy.contentFree:true`（24 标记）。该 2 次冒烟不写入正式 `ticket-15-real-dsh-report.json`（仍为 24 条 multi-trial 记录），也不用于结论；它只说明合并后真实运行未因重构失效。

### 10.6 剩余限制与诚实结论

- **样本量**：真实 DSH 为 4 个固定任务 × 3 trial × 2 臂 = 24 次运行（每臂 12 次），单模型/单 gateway/单构建；它比旧单次 2 任务证据更广，但仍小且有模型随机性/重复试验相关性。Wilson 区间只是描述，不能当总体置信保证；**不声称通用净收益/延迟收益**。真实 DSH 结果是在 `b1f564b` 构建上采集的（早于 memory_get/recall 截断修复）；最终合并集成分支 tip 后的代码可能包含这些产品修复，需要在修复后重新运行真实任务再更新数字与结论（本分支只合并并回归离线测试）。
- **产品缺陷边界**：§10.3 的 `memory_get` INVALID_TOOL_OUTPUT（tools.ts output schema 缺 `evidenceId` 等）和 recall 卡 120 字摘录截断丢失 `'invalid duration'` 是已报告给 lead、在独立修复任务中处理的产品问题；本分支不改生产代码。它们在当前真实运行中压低了 memory 臂表现（duration 任务仅 1/3 通过）；修复后重复评测可能改变结果，因此当前“样本内 pass 优势”不可当作修复后的效果估计。
- **观测边界**：recall 注入证据来自 session 日志 source 元数据，只说明卡片被注入/持久化，不证明模型使用；没有记录/保存模型文本或 transcript 到仓库；duration 诊断中的错误消息字面量只做了 `hasExactInvalidDurationMessage` 布尔分类与去敏摘要。
- **网络/预算**：SiliconFlow 120 样本/操作是单时段真实网络样本；固定合成探针、重复轮次、单会话，不能代表其它地区/负载/模型版本，也不能测检索质量；bootstrap CI 仅覆盖观测样本抽样不确定性，不覆盖网络状态变化或 provider 缓存影响。800ms/3000ms 仍为可配置 fail-open 暂定值，未改为硬保证。
- **未做**：更多模型/provider/更多独立任务集/更大规模账本与并发压测/真实 UI 复核；这些仍是后续工作。

## 11. post-fix 复核：召回/get 修复后的 24-run 重跑、最终构建 smoke 与更新后的诚实结论（2026-12-22）

- **构建对应关系（重要）**：先把集成 tip `fe3c324`（合并 `followup-recall-get-fix`；产品修复提交 `6a3ed70 fix(memory): preserve recall literals and align tool output schema`）并入原 `followup-eval-expansion` 分支（merge `aae31fd`），重建后在其上采集 §11.2 的 post-fix 24-run 真实 DSH 与 §11.3 的 120 样本/操作真实网络基准（现为 fe3c324 历史样本，报告归档为 `*-fe3c324.json`）。随后依次把 `04af78b`（consolidation hardening；merge `784adfe`）、`ce3bf3a`（host hardening；merge `ebf728e`）、`aa6f1fb`（宿主补遗；merge `3239689`）与 `b94bdb9`（storage hardening；merge `d118858`）并入并分别在其构建上做离线回归/smoke/probe（§11.4–§11.10，均为历史记录）。**最终集成 tip `1bb0435`（`followup-final-fixes`：`58aa4a0 fix(memory): fence hard deletes against in-flight derivations`，`3dc48cb` 证据文档）是本轮新 worktree `followup-final-eval` 的起点；在该最终构建上重跑了完整 24-run 真实 DSH（4 任务 × 3 trial × 2 臂）与 120 样本/操作真实网络基准，并完成依赖恢复、typecheck/build/test（176/176）、fixture 校验、offline eval、最终构建真实 smoke 与真实 memory_get probe（§11.11，最新）。Canonical reports/build-map 全部映射到 `1bb0435`；历史样本的构建 SHA 严格区分、不混为同一修订。报告-修订映射见 `docs/implementation/ticket-15-eval-build-map.json`（已指向 `1bb0435`）。**

### 11.1 产品修复要点与本分支测试适配

- 本分支产品代码零改动；合并进来的修复（`fe3c324`）要点：`renderRecallCard`（`packages/memory/src/recall.ts`）不再逐卡把 excerpt 截到 120 字，而是让完整 bounded excerpt 参与 2400 字总预算、超出时头尾均衡保留，因此决定性字面量可见；`memory_get` 的 output schema 增加 `evidenceId`（并在 required 中）以对齐 `cardValue` 实际输出（`packages/memory/src/tools.ts`）。集成侧新增 `recall-card-budget.test.mjs` 与 `tool-output-schema.test.mjs`（后者用 `@deepseek-ai/dsh-tools` 的真实 `validateJsonSchemaValue` 校验 memory_search/memory_get/memory_remember 输出）。
- **本分支仅测试适配**：合并进来的 `recall-card-budget.test.mjs` 原把 `real-tasks.json` 硬编码为 2 个 seed、长度 `[137,159]`，而本分支夹具已扩到 4 个任务，导致该测试在合并后失败；已改为对全部 4 个真实任务 seed 分别映射决定性字面量（`invalid pagination` / `invalid duration` / `invalid window` / `invalid interval`），并逐 seed 断言自动召回渲染包含完整 seed 内容、决定性字面量与 ≤2400 字预算。未改产品实现，未删弱该测试覆盖的召回内容/literal 断言；同时更新了两个测试名称的措辞（both→every real seed 等）。

### 11.2 post-fix 真实 DSH 多 trial 对比（4 任务 × 3 trial × 2 臂 = 24 次；构建 `fe3c324`）

- 环境与口径同 §10.2：DSH `0.3.0-rc.4`、Node `v26.14.0`、win32/x64；隔离 fresh `DSH_HOME`；headless `eval-baseline` vs `eval-memory`；本地 Magpie gateway `magpie` / `auto/deepseek-v4.1-flash`；`MAGPIE_GATEWAY_KEY` 只经临时 runner 从本地 credentials refs 读入子进程 env，不写仓库/profile/报告。构建为合并 `fe3c324` 后重新 `pnpm build` 的 `dist`。
- 执行完整性：计划 24、记录 24；**24/24 均 `completed`、exit 0、每臂 evaluated=12/12**；无 timeout/missing-credential/auth-failed/rate-limited。该（fe3c324）post-fix 报告已归档为 `docs/implementation/ticket-15-real-dsh-report-fe3c324.json`（`schemaVersion:2`、`privacy.contentFree:true`、检查 24 个 marker）；pre-fix 版本见 §10 注明的归档文件；最终构建 `1bb0435` 的最新 canonical 结果见 §11.11。
- 逐任务/臂结果（每格 3 次 trial；耗时 ms）：

| 任务 | baseline 隐藏测试通过/评估 | baseline 耗时 mean / p50（range） | memory 隐藏测试通过/评估 | memory 耗时 mean / p50（range） | memory 臂 recall 注入/trial |
| --- | --- | --- | --- | --- | --- |
| real-task-pagination | 0/3 | 20122.3 / 18796（18477–23094） | 3/3 | 19683 / 19127（17805–22117） | 3/3（3 条） |
| real-task-duration | 0/3 | 34433 / 41490（16470–45339） | 3/3 | 22868.7 / 21895（21236–25475） | 3/3（3 条） |
| real-task-sliding-max | 0/3 | 34887 / 34558（25006–45097） | 3/3 | 40815.7 / 42928（29602–49917） | 3/3（3 条） |
| real-task-merge-intervals | 0/3 | 24713.7 / 24038（21619–28484） | 3/3 | 39440.3 / 33810（22816–61695） | 3/3（3 条） |

- **汇总（样本内描述）**：memory **12/12 = 1.0**（Wilson 95% CI **0.7575–1**），baseline **0/12 = 0**（Wilson 95% CI **0–0.2425**）；`passDelta=+12`、`passRateDelta=+1.0`；`taskOutcomes={memoryHigher:4,memoryLower:0,tied:0}`；`summary.conclusion` 标签为 `observed-pass-advantage-in-sample`，但 **`generalNetBenefitEstablished=false`**、`claimScope` 明示仅限这组固定任务/单一模型/3 trial 样本。与 pre-fix（§10.2，memory 10/12、duration 1/3）相比，修复后 memory 通过数由 10/12 提升至 12/12，duration 任务由 1/3 提升至 3/3，baseline 仍为 0/12；这与 recall/get 修复方向一致，但仍是小样本观测，不能外推总体或作因果保证。
- **召回注入证据**：`summary.recall={memoryInjectedRuns:12, memoryTrials:12, baselineInjectedRuns:0, baselineTrials:12}`；每个 memory trial 的 session header `cwd` 匹配日志均含 1 条 `user/message`，`source.kind=copilot-memory` 且 `form=recall`；baseline 均 0；全部 trial 的 `matchedSessionLogs=1`、`sessionLogErrors=0`。证据是 session 日志 source 元数据（计数/布尔），不存储正文。
- **耗时不是收益证据**：post-fix memory 总耗时 **368423ms**（均值约 30701.9ms）vs baseline **342468ms**（均值约 28539.0ms）；`durationDeltaMs=+25955`、`meanDurationDeltaMs=+2162.9`——在此样本中 memory 臂反而**更慢**约 2.16s/run，且逐任务方向不一致（duration 任务 memory 均值更快约 -11.56s，pagination 约 -0.44s；sliding-max 约 +5.93s、merge-intervals 约 +14.73s）。pre-fix 样本的均值差是 -1147.1ms、post-fix 翻转为 +2162.9ms，说明单次墙钟耗时噪声足以改变符号与方向；**不声称延迟收益、也不声称延迟回归**。
- **post-fix 内容无关诊断**（`docs/implementation/ticket-15-real-dsh-diagnostics-fe3c324.json`，fe3c324 阶段归档；最新 canonical 诊断见 §11.11；来自保留的隔离 session 日志静态扫描，只有计数/布尔）：24 trials；`recallMessageTotal=12`；`memoryGetCalls=0`、`memorySearchCalls=0`、`trialsWithToolError=[]`；duration 任务的 memory 三个 trial 的 `src/duration.mjs` 均含精确 `RangeError('invalid duration')`（`durationSolutionHasExactRequiredMessage=true` 3/3，基线的为 false），pre-fix 时仅 trial 3 为 true。模型在这 24 次中无需额外调用 `memory_get`/`memory_search`：修复后的 recall 卡已携带完整决定性约束。

### 11.3 post-fix 真实 SiliconFlow 120 样本/操作基准（构建 `fe3c324`）

- 参数与合成探针同 §10.4：`--rounds 10 --queries 12 --warmup 2`（120 个计时样本/操作）；模型 `BAAI/bge-m3` 与 `BAAI/bge-reranker-v2-m3`；`SILICONFLOW_API_KEY` 仅子进程 env；固定非敏感探针。该（fe3c324）报告已归档为 `docs/implementation/ticket-15-real-network-benchmark-fe3c324.json`（`schemaVersion:2`、`privacy.contentFree:true`、`keyLeaked:false`、`syntheticProbeTextsStored:false`）；pre-fix 120 样本报告归档为 `ticket-15-real-network-benchmark-pre-recall-fix-v2.json`；最终构建 `1bb0435` 的最新 canonical 基准见 §11.11。
- 尝试/成功/失败：embedding **120/120/0**、rerank **120/120/0**，`errorCodes={}`。

| 操作 | n | min (ms) | p50 (ms) [95% bootstrap CI] | p95 (ms) [95% bootstrap CI] | p99 (ms) | max (ms) | mean (ms) |
| --- | ---: | ---: | --- | --- | ---: | ---: | ---: |
| query embedding (`BAAI/bge-m3`) | 120 | 124.86 | 152.86 [142.11, 164.50] | 232.10 [217.02, 244.82] | 263.78 | 293.08 | 163.31 |
| rerank (`BAAI/bge-reranker-v2-m3`) | 120 | 130.70 | 142.50 [140.96, 143.29] | 166.38 [160.02, 181.48] | 232.38 | 238.01 | 146.68 |

- 预算口径：`deepExternalP95Ms=398.48` 为 embedding p95 + rerank p95 的**粗略估计**（报告明确它不是联合分布分位数）；`recallBudgetAdequate=true`、`deepBudgetAdequate=true`、`recommendation=retain-default-budgets`，仍只是本样本内与暂定 800ms/3000ms fail-open 上限一致，默认值保留为可配置截止时间而**不是**鲁棒延迟保证。与 pre-fix 120 样本（embedding p95 236.70ms CI 221.81–451.74；rerank p95 195.49ms CI 173.59–233.98）相比本次 p95 略低、CI 更窄，但两次都在同一量级、样本并非独立长期观测，不能据此宣称改进了延迟或网络更稳定。

### 11.4 构建 `04af78b` 阶段离线回归（历史记录；最新最终构建 `1bb0435` 复核见 §11.11）

- 合并最新集成 tip `04af78b` 并重建 `dist` 后在最终构建上执行：
  - `pnpm build` → exit 0；`pnpm typecheck` → exit 0。
  - `pnpm test` → exit 0，**155 tests / 155 pass / 0 fail**（含修复侧 recall/get 与 consolidation-hardening 测试，及本分支 eval-suite 14 项/夹具校验等全部离线测试）。
  - `node packages/memory/eval/validate-real-fixtures.mjs` → exit 0，**4/4**（本机一次观测的隐藏测试耗时：pagination 93ms、duration 87ms、sliding-max 102ms、merge-intervals 155ms；非性能阈值）。
  - `node packages/memory/eval/run.mjs --json` → exit 0：7/7 场景、378/378 检查、`networkAttempts=0`、`privacy.contentFree=true`（30 标记）；`node packages/memory/eval/benchmark.mjs --json` → exit 0、`networkAttempts=0`、`privacy.contentFree=true`；一次 p95 观测：auto_recall_lexical 6.425ms、auto_recall_hybrid 19.772ms、deep_search_hybrid 14.232ms（离线确定性替身，非真实网络，不作阈值）。

### 11.5 构建 `04af78b` 阶段真实宿主 smoke（pagination，1 trial 两臂；历史记录）

- 在全新隔离临时 `DSH_HOME` 上用同一 Magpie/profile 流程执行 `real-dsh.mjs --run --trials 1 --task real-task-pagination --arm baseline --arm memory`：status `completed`；baseline completed exit 0、duration 15792ms、hiddenTestPassed=false、recall=false（matched=1，userMessages=3）；memory completed exit 0、duration 21450ms、hiddenTestPassed=true、recall=true（1 条，matched=1，userMessages=4）；`privacy.contentFree:true`（24 标记）。证据 JSON：`docs/implementation/ticket-15-real-dsh-final-smoke-04af78b.json`（harness 原始输出，不含 SHA 字段；运行记录绑定到构建 `04af78b`；已归档；最新 ce3bf3a 证据见 §11.8）。
- 该 2-run smoke 只验证最终合并后的构建/隔离 profile/Magpie/recall/hidden-test 路径仍可运行，**不并入** §11.2 的 24-run 正式报告，也不用于样本结论。

### 11.6 构建 `04af78b` 阶段真实宿主 `memory_get` probe（历史记录）

- 方法：复用上述最终构建的隔离 home（已安装 `eval-memory` profile，项目作用域已有 seed active memory），从其账本按 marker 取 seed id，用 `dsh --profile eval-memory --patch <magpie patch> --json -` 在 seed 对应仓库 cwd 下运行一条合成探针 prompt，要求模型只调用 `memory_get`（`id=<seed id>`，`includeHistory=true`）读取该已确认项目记忆后回复 DONE；随后只扫描新建 session 日志中 `tool/call`/`tool/result` 的 name/toolCallId/errorCode 与 seed marker 出现布尔，不存储/输出消息正文或 id。
- 结果（`docs/implementation/ticket-15-real-dsh-memory-get-probe-04af78b.json`，`productRevision:"04af78b"`；原记录已归档）：status `completed`、exitCode 0、durationMs 6388、newSessionLogs 1；**`memoryGetCalls=1`、`memoryGetResults=1`、`memoryGetSuccesses=1`、`memoryGetErrors=0`、`errorCodes={}`、`resultContainedSeedMarker=true`**、`recallMessagesInSession=1`、`assistantMessagePresent=true`、`privacy.contentFree:true`。这证明先前真实的 `ToolOutputError / INVALID_TOOL_OUTPUT`（`value.card.evidenceId`）在修复后的真实 DSH host 管线已通过校验并返回记忆内容；与合并的 `tool-output-schema.test.mjs` 单元校验互补。注意 24-run post-fix 运行本身 0 次调用 memory_get（模型靠完整 recall 卡即可），所以该真实 get 验证来自最终构建的独立 probe，不混入 24-run 报告字段。

### 11.7 诚实结论与剩余限制（post-fix）

- **通过结果仅限样本**：post-fix 在 `fe3c324` 上 memory 12/12 vs baseline 0/12（4 个固定任务、每臂 12 次 trial、单模型/provider、单会话时段），`generalNetBenefitEstablished=false`；Wilson 区间仍宽（memory 0.7575–1 覆盖不确定上端，baseline 0–0.2425）。相对 pre-fix 的 10/12→12/12 与 duration 1/3→3/3 是值得记录的改进方向，但样本小、trial 相关、任务与模型固定，**不能声称通用净收益、质量保证或生产效果**。
- **延迟不能声称收益**：post-fix memory 平均墙钟耗时反而高于 baseline（+2162.9ms/run），与 pre-fix 方向相反且逐任务混合；这只是 noisy wall-clock，不是效率结论。800ms/3000ms 仍为暂定可配置 fail-open 预算；真实网络 120 样本/操作的 p95 232.10/166.38ms 与 CI 仅描述本次合成探针，不覆盖其它地区/负载/模型版本/缓存/并发或检索质量。
- **修订边界诚实说明**：最终 canonical 的 24-run 真实 DSH 与 120 样本/操作真实网络基准现均在最终集成 tip `1bb0435` 上重新采集（§11.11）；此前 `fe3c324` 的 post-fix 结果已归档为 `ticket-15-real-dsh-report-fe3c324.json` / `ticket-15-real-dsh-diagnostics-fe3c324.json` / `ticket-15-real-network-benchmark-fe3c324.json`，不得与 1bb0435 混淆。最终构建 `1bb0435` 还完成了依赖恢复、typecheck/build/test（176/176）、fixture 校验、offline eval、真实 smoke 与真实 memory_get probe。样本仍只是固定 4 任务 × 3 trial、单模型/单 gateway、单时段真实网络，Wilson 区间描述性，`generalNetBenefitEstablished=false`；不声称通用净收益或延迟保证。
- **观测边界**：recall 注入证据仍只是 session source 存在性计数，不证明模型语义使用；duration 的精确字面量分类来自保留隔离目录中 `src/duration.mjs` 的静态布尔检查；未存储模型 transcript/正文/密钥。product `memory_get` probe 只覆盖一次成功调用路径，不覆盖所有参数组合/task experience 分支（这些由合并的 schema 单测覆盖）。
- **归档与可追溯**：当前 canonical 主报告 = 最终构建 `1bb0435` 的 `ticket-15-real-dsh-report.json` / `ticket-15-real-dsh-diagnostics.json` / `ticket-15-real-network-benchmark.json`；最终构建 smoke/probe 为 `ticket-15-real-dsh-final-smoke.json`、`ticket-15-real-dsh-memory-get-probe.json`（均 `1bb0435`）。fe3c324 阶段正式报告归档为 `ticket-15-real-dsh-report-fe3c324.json` / `ticket-15-real-dsh-diagnostics-fe3c324.json` / `ticket-15-real-network-benchmark-fe3c324.json`；b94bdb9 阶段 smoke/probe 归档为 `ticket-15-real-dsh-final-smoke-b94bdb9.json`、`ticket-15-real-dsh-memory-get-probe-b94bdb9.json`；aa6f1fb 阶段归档为 `ticket-15-real-dsh-final-smoke-aa6f1fb.json`、`ticket-15-real-dsh-memory-get-probe-aa6f1fb.json`；ce3bf3a 阶段归档为 `ticket-15-real-dsh-final-smoke-ce3bf3a.json`、`ticket-15-real-dsh-final-duration-delta.json`（ce3bf3a 阶段，未在后续 tip 重跑）、`ticket-15-real-dsh-memory-get-probe-ce3bf3a.json`；更早 04af78b 阶段归档为 `ticket-15-real-dsh-final-smoke-04af78b.json` 与 `ticket-15-real-dsh-memory-get-probe-04af78b.json`；pre-fix 24-run 归档后缀 `-pre-recall-fix-v2.json` 与 `ticket-15-real-dsh-diagnostics-pre-recall-fix.json`；更早单次/9 样本归档为 `-single-trial-v1.json` / `-9-sample-v1.json`；报告-修订映射见 `ticket-15-eval-build-map.json`（已指向 `1bb0435`）。未 push、未合入集成分支、未关闭 issue。

### 11.11 最终集成 tip `1bb0435` 完整复核：24-run 真实 DSH、120 样本真实网络基准、最终构建检查与映射（2026-12-22，`followup-final-eval`）

- **构建映射**：最终集成 tip `1bb0435`（`followup-final-fixes`：产品修复 `58aa4a0 fix(memory): fence hard deletes against in-flight derivations`，`3dc48cb` 证据/限制文档；此前已含 recall/get 修复与 host/storage 加固）上新建 worktree `followup-final-eval`（分支同名）。本分支**只改 docs/evidence 映射，不改产品代码**；`docs/implementation/ticket-15-eval-build-map.json` 已改为 schemaVersion 2，`integrationTipMerged:"1bb0435"`，canonical reports 全部映射到 `1bb0435`。
- **最终构建离线检查（`1bb0435`）**：`pnpm install --frozen-lockfile` exit 0；`pnpm typecheck` exit 0；`pnpm build` exit 0；`pnpm test` exit 0，**176 tests / 176 pass / 0 fail**。`validate-real-fixtures.mjs` exit 0，4/4（隐藏测试耗时 pagination 68ms、duration 66ms、sliding-max 74ms、merge-intervals 129ms，本机单次观测）；`eval/run.mjs --json` exit 0：7/7 场景、378/378 检查、`networkAttempts=0`、`privacy.contentFree:true`（30 标记）。
- **最终 24-run 真实 DSH（`1bb0435`，4 任务 × 3 trial × 2 臂 = 24 次；隔离 fresh `DSH_HOME`，本地 Magpie `magpie` / `auto/deepseek-v4.1-flash`，`MAGPIE_GATEWAY_KEY` 仅子进程 env）**：24/24 计划=记录、全部 `completed`/exit 0、每臂 evaluated=12/12；报告 `docs/implementation/ticket-15-real-dsh-report.json`（schemaVersion 2、privacy.contentFree true，24 标记）。逐任务/臂（每格 3 次；耗时 ms）：

| 任务 | baseline 通过/评估 | baseline mean / p50（range） | memory 通过/评估 | memory mean / p50（range） | memory recall 注入/trial |
| --- | --- | --- | --- | --- | --- |
| real-task-pagination | 0/3 | 19432.7 / 19704（17233–21361） | 3/3 | 21838.7 / 20125（17391–28000） | 3/3（3 条） |
| real-task-duration | 0/3 | 29015 / 30317（21636–35092） | 3/3 | 18156.3 / 17871（17798–18800） | 3/3（3 条） |
| real-task-sliding-max | 0/3 | 25549.7 / 21564（21228–33857） | 3/3 | 36772.3 / 36118（25039–49160） | 3/3（3 条） |
| real-task-merge-intervals | 0/3 | 27925.3 / 27885（26270–29621） | 3/3 | 24129.3 / 21667（20430–30291） | 3/3（3 条） |

- **最终 24-run 汇总（样本内）**：memory **12/12 = 1.0**（Wilson 95% CI **0.7575–1**），baseline **0/12 = 0**（Wilson 95% CI **0–0.2425**）；`passDelta=+12`、`passRateDelta=+1.0`；`taskOutcomes={memoryHigher:4,memoryLower:0,tied:0}`；`conclusion=observed-pass-advantage-in-sample`，但 `generalNetBenefitEstablished=false`、`claimScope` 明示仅限固定任务/单模型/3 trial 样本。`summary.recall={memoryInjectedRuns:12,memoryTrials:12,baselineInjectedRuns:0,baselineTrials:12}`。最终 canonical 诊断 `docs/implementation/ticket-15-real-dsh-diagnostics.json`：24 trials、`recallMessageTotal=12`、`memoryGetCalls=0`、`memorySearchCalls=0`、`trialsWithToolError=[]`；duration 任务 memory 3/3 的 `src/duration.mjs` 均含精确 `RangeError('invalid duration')`（baseline 3/3 为 false）。
- **最终 24-run 耗时（非收益证据）**：memory 总 302690ms（均值约 25224.2ms）vs baseline 总 305768ms（均值约 25480.7ms）；`durationDeltaMs=-3078`、`meanDurationDeltaMs=-256.5`（本样本 memory 平均略快约 0.26s/run，逐任务方向混合：pagination/sliding-max memory 更慢，duration/merge-intervals 更快）。此前两个 post-fix 样本的均值差分别为 -1147.1ms 与 +2162.9ms，符号翻转且幅度小，说明墙钟耗时噪声主导；**不声称延迟收益或回归**。
- **最终 120 样本/操作真实 SiliconFlow 基准（`1bb0435`）**：`--rounds 10 --queries 12 --warmup 2`（120 个计时样本/操作，合成非敏感探针，key 仅子进程 env）；报告 `docs/implementation/ticket-15-real-network-benchmark.json`（schemaVersion 2、privacy.contentFree true、keyLeaked false、syntheticProbeTextsStored false）。尝试/成功/失败：embedding **120/120/0**、rerank **120/120/0**，`errorCodes={}`。

| 操作 | n | min (ms) | p50 (ms) [95% bootstrap CI] | p95 (ms) [95% bootstrap CI] | p99 (ms) | max (ms) | mean (ms) |
| --- | ---: | ---: | --- | --- | ---: | ---: | ---: |
| query embedding (`BAAI/bge-m3`) | 120 | 122.71 | 138.30 [135.26, 140.32] | 186.89 [172.03, 198.30] | 215.12 | 225.10 | 144.90 |
| rerank (`BAAI/bge-reranker-v2-m3`) | 120 | 126.31 | 141.42 [140.28, 142.80] | 211.53 [176.40, 257.47] | 297.58 | 341.06 | 152.00 |

- 预算口径：`deepExternalP95Ms=398.42` 只是 embedding p95 + rerank p95 的粗略估计（不是联合分位数）；`recallBudgetAdequate=true`、`deepBudgetAdequate=true`、`recommendation=retain-default-budgets`，仍只是本样本内与暂定 800ms/3000ms fail-open 截止时间一致，**不是**长期/跨地区/跨负载延迟保证。与前两次 120 样本（fe3c324：embedding p95 232.10 / rerank 166.38；aa6f1fb 阶段未重跑网络）相比本次 embedding p95 更低、rerank p95 更高，方向不一致，说明单时段样本波动，不作趋势结论。
- **最终构建真实 smoke（`1bb0435`，pagination 1 trial 两臂，fresh 隔离 home）**：status `completed`；baseline completed exit 0、duration 21684ms、hiddenTestPassed=false、recall=false（0 条，matched=1）；memory completed exit 0、duration 24254ms、hiddenTestPassed=true、recall=true（1 条，matched=1）；`privacy.contentFree:true`（24 标记）。canonical 证据 `docs/implementation/ticket-15-real-dsh-final-smoke.json`。
- **最终构建真实宿主 `memory_get` probe（`1bb0435`）**：在 `1bb0435` smoke 的隔离 home 上按 §11.6 同法执行；`docs/implementation/ticket-15-real-dsh-memory-get-probe.json`：`productRevision:"1bb0435"`、status `completed`、exit 0、durationMs 6704、newSessionLogs 1；**`memoryGetCalls=1`、`memoryGetResults=1`、`memoryGetSuccesses=1`、`memoryGetErrors=0`、`errorCodes={}`、`resultContainedSeedMarker=true`**、`recallMessagesInSession=1`、`assistantMessagePresent=true`、`privacy.contentFree:true`。
- **归档/映射与局限**：canonical reports 现为 `1bb0435`（`ticket-15-real-dsh-report.json`、`ticket-15-real-dsh-diagnostics.json`、`ticket-15-real-network-benchmark.json`、`ticket-15-real-dsh-final-smoke.json`、`ticket-15-real-dsh-memory-get-probe.json`）；fe3c324 阶段正式报告归档为 `ticket-15-real-dsh-report-fe3c324.json`、`ticket-15-real-dsh-diagnostics-fe3c324.json`、`ticket-15-real-network-benchmark-fe3c324.json`；b94bdb9 阶段 smoke/probe 归档为 `ticket-15-real-dsh-final-smoke-b94bdb9.json`、`ticket-15-real-dsh-memory-get-probe-b94bdb9.json`；更早 aa6f1fb/ce3bf3a/04af78b 归档与前缀/单次归档保留。全部结果仍是固定 4 任务 × 3 trial、单模型/单 gateway、单时段合成网络，小样本且 trial 相关；`generalNetBenefitEstablished=false`，不声称通用净收益或延迟保证。本分支未发现新的产品 bug，未改产品代码，未 push、未合入集成分支。


### 11.10 构建 `b94bdb9`（storage hardening）阶段回归、smoke 与文档合并核对（历史记录；最新 `1bb0435` 见 §11.11）

- **构建映射与文档合并**：最新集成 tip `b94bdb9`（`followup-storage-hardening`：产品提交 `6b80404 fix(memory): harden storage erasure and SQLite lifecycle`，随后 `e07694b`/`edee3ed` 记录存储加固证据与限制）并入本分支（merge `d118858`）。`ticket-15-eval-calibration.md`、`packages/memory/README.md` 等文档自动合并后无冲突标记；已核对**存储加固与评测映射双方内容均保留**：本文件 §7/§8 的 `followup-storage-hardening` 增补（规模/并发/WAL 擦除/DLL/`better-sqlite3` 后备结论）与 §10/§11 评测映射并存，`packages/memory/README.md` 同时保留存储加固/`better-sqlite3` 后备说明与评测段落，根 `README.md` 新增 `bench:memory:storage` 与存储加固记录链接（`docs/implementation/followup-storage-hardening.md`、`docs/implementation/storage-scale-benchmark-report.json` 保持完整）。
- **最终构建检查（`b94bdb9`）**：`pnpm install --frozen-lockfile` exit 0（新增可选 `better-sqlite3@13.2.0` 依赖已安装）；`pnpm typecheck` exit 0；`pnpm build` exit 0；`pnpm test` exit 0，**169 tests / 169 pass / 0 fail**（含存储加固/host-hardening/recall-get 修复与 eval-suite 全部离线测试）。`validate-real-fixtures.mjs` exit 0，4/4（隐藏测试耗时 pagination 64ms、duration 69ms、sliding-max 76ms、merge-intervals 134ms，本机单次观测）；`eval/run.mjs --json` exit 0：7/7 场景、378/378 检查、`networkAttempts=0`、`privacy.contentFree:true`（30 标记）。
- **真实宿主基本 smoke（`b94bdb9`，pagination 1 trial 两臂，fresh 隔离 `DSH_HOME`，本地 Magpie）**：status `completed`；baseline completed exit 0、duration 19808ms、hiddenTestPassed=false、recall=false（0 条，matched=1）；memory completed exit 0、duration 21299ms、hiddenTestPassed=true、recall=true（1 条，matched=1）；`privacy.contentFree:true`（24 标记）。规范证据 `docs/implementation/ticket-15-real-dsh-final-smoke.json`；aa6f1fb 旧件归档为 `ticket-15-real-dsh-final-smoke-aa6f1fb.json`。
- **真实宿主 `memory_get` probe（`b94bdb9`）**：在 `b94bdb9` smoke 隔离 home 上按 §11.6 同法执行；`docs/implementation/ticket-15-real-dsh-memory-get-probe.json`：`productRevision:"b94bdb9"`、status `completed`、exit 0、durationMs 6032、newSessionLogs 1；**`memoryGetCalls=1`、`memoryGetResults=1`、`memoryGetSuccesses=1`、`memoryGetErrors=0`、`errorCodes={}`、`resultContainedSeedMarker=true`**、`recallMessagesInSession=1`、`assistantMessagePresent=true`、`privacy.contentFree:true`。aa6f1fb 旧 probe 归档为 `ticket-15-real-dsh-memory-get-probe-aa6f1fb.json`。
- **映射与边界（诚实）**：`docs/implementation/ticket-15-eval-build-map.json` 的 `integrationTipMerged` 已更新为 `b94bdb9`，最终 smoke/probe 条目指向 `productRevision:"b94bdb9"`；aa6f1fb/ce3bf3a/04af78b 阶段证据分别以 `-aa6f1fb.json`/`-ce3bf3a.json`/`-04af78b.json` 归档，ce3bf3a 阶段 duration delta 保持其阶段映射。正式 24-run 真实 DSH（`ticket-15-real-dsh-report.json`、`ticket-15-real-dsh-diagnostics.json`）与 120 样本/操作真实网络基准（`ticket-15-real-network-benchmark.json`）仍只对应 `fe3c324`，**本轮未重跑 24-run、duration delta 或 120 样本网络基准**，也未声称 `b94bdb9` 的同修订样本指标；历史映射准确保留。所有结果仍受小样本/单模型/单网络/`generalNetBenefitEstablished=false` 限制，不声称通用净收益或延迟收益。


### 11.9 构建 `aa6f1fb`（宿主补遗）阶段回归与基本 smoke（历史记录；最新 `1bb0435` 见 §11.11）

- **构建映射**：最新集成 tip `aa6f1fb`（`followup-host-hardening` 补遗：`83aef2a fix(memory): reject sparse import arrays and verify package-copy identity`）并入本分支（merge `3239689`）。worktree 的 `node_modules`/`dist` 之前因 D: 盘满已清理；本轮先 `pnpm install --offline --frozen-lockfile`（缺本地 store tarball，失败）再普通 `pnpm install --frozen-lockfile` 成功恢复依赖，随后 `pnpm build` 重建 `dist` 并在 **`aa6f1fb`** 上复核。`docs/implementation/ticket-15-eval-build-map.json` 的 `integrationTipMerged` 已更新为 `aa6f1fb`，最新 final-smoke/memory_get-probe 条目指向 `aa6f1fb`；24-run/120 样本网络正式报告仍只对应 `fe3c324`。
- **最终 typecheck/build/test（`aa6f1fb`）**：`pnpm build` exit 0；`pnpm typecheck` exit 0；`pnpm test` exit 0，**160 tests / 160 pass / 0 fail**。`validate-real-fixtures.mjs` exit 0，4/4（隐藏测试耗时 pagination 63ms、duration 68ms、sliding-max 80ms、merge-intervals 132ms，本机单次观测）；`eval/run.mjs --json` exit 0：7/7 场景、378/378 检查、`networkAttempts=0`、`privacy.contentFree:true`（30 标记）；`eval/benchmark.mjs --json` exit 0、`networkAttempts=0`、`privacy.contentFree:true`，一次 p95：lexical 4.286ms / hybrid 15.358ms / deep 18.006ms（离线确定性替身，非真实网络，不作阈值）。
- **真实宿主基本 smoke（`aa6f1fb`，pagination 1 trial 两臂，fresh 隔离 `DSH_HOME`，本地 Magpie）**：status `completed`；baseline completed exit 0、duration 21154ms、hiddenTestPassed=false、recall=false（0 条，matched=1）；memory completed exit 0、duration 21148ms、hiddenTestPassed=true、recall=true（1 条，matched=1）；`privacy.contentFree:true`（24 标记）。规范证据文件 `docs/implementation/ticket-15-real-dsh-final-smoke.json`（ce3bf3a 旧件归档为 `ticket-15-real-dsh-final-smoke-ce3bf3a.json`）。
- **真实宿主 `memory_get` probe（`aa6f1fb`）**：在同轮 `aa6f1fb` smoke 的隔离 home 上按 §11.6 同法执行；`docs/implementation/ticket-15-real-dsh-memory-get-probe.json`：`productRevision:"aa6f1fb"`、status `completed`、exit 0、durationMs 7619、newSessionLogs 1；**`memoryGetCalls=1`、`memoryGetResults=1`、`memoryGetSuccesses=1`、`memoryGetErrors=0`、`errorCodes={}`、`resultContainedSeedMarker=true`**、`recallMessagesInSession=1`、`assistantMessagePresent=true`、`privacy.contentFree:true`。ce3bf3a 旧 probe 归档为 `ticket-15-real-dsh-memory-get-probe-ce3bf3a.json`。
- **本轮边界（诚实）**：`aa6f1fb` 上只完成最终 typecheck/build/test、离线验证/评测/基准、1 个 2-run 真实 smoke 与 1 次真实 memory_get probe；**未重跑完整 24-run DSH、未重跑 duration delta、未重跑 120 样本真实网络基准**。§11.2 的 24-run（memory 12/12 vs baseline 0/12，fe3c324）与 §11.3 的网络 p95 仍是各自构建的历史样本，不能声称是 `aa6f1fb` 的同修订指标；所有结论仍受小样本/单模型/单网络/无通用净收益保证的限制（`generalNetBenefitEstablished=false`）。


### 11.8 构建 `ce3bf3a`（host hardening）阶段回归、smoke 与 delta（历史记录；最新 `1bb0435` 见 §11.11）

- **构建映射**：最新集成 tip `ce3bf3a`（合并 `followup-host-hardening`；产品提交 `5c3778e fix(memory): harden host error identity and crash recovery`）并入本分支（merge `ebf728e`），重建 `dist` 后在最终构建 `ce3bf3a` 上复核。正式 24-run 报告仍对应 `fe3c324`，未在此构建上重跑完整 24-run；本节只提供最终构建的离线回归、真实 smoke、duration delta 与真实 memory_get probe。机器可读映射见 `docs/implementation/ticket-15-eval-build-map.json`。
- **离线回归（最终构建 `ce3bf3a`）**：`pnpm build` exit 0；`pnpm typecheck` exit 0；`pnpm test` exit 0，**159 tests / 159 pass / 0 fail**（含 host-compatibility/recovery-process、修复侧 recall/get 与本分支 eval-suite 测试）。`validate-real-fixtures.mjs` exit 0，4/4（隐藏测试耗时 pagination 104ms、duration 95ms、sliding-max 104ms、merge-intervals 200ms，本机单次观测）。`eval/run.mjs --json` exit 0：7/7 场景、378/378 检查、`networkAttempts=0`、`privacy.contentFree:true`（30 标记）；`eval/benchmark.mjs --json` exit 0、`networkAttempts=0`、`privacy.contentFree:true`，一次 p95：lexical 4.472ms / hybrid 11.641ms / deep 11.679ms（离线替身，非真实网络/不作阈值）。
- **真实宿主 smoke（`ce3bf3a`，pagination 1 trial 两臂，fresh 隔离 home）**：status `completed`；baseline completed exit 0、duration 21875ms、hiddenTestPassed=false、recall=false（0 条，matched=1）；memory completed exit 0、duration 20339ms、hiddenTestPassed=true、recall=true（1 条，matched=1）；`privacy.contentFree:true`（24 标记）。当前规范文件：`docs/implementation/ticket-15-real-dsh-final-smoke.json`。
- **真实宿主 duration delta（`ce3bf3a`，1 trial 两臂，fresh 隔离 home；不是正式 24-run 的一部分）**：baseline completed exit 0、duration 25356ms、hiddenTestPassed=false、recall=false（0 条，matched=1）；memory completed exit 0、duration 22498ms、hiddenTestPassed=true、recall=true（1 条，matched=1）；`privacy.contentFree:true`（24 标记）。证据 `docs/implementation/ticket-15-real-dsh-final-duration-delta.json`。该 2-run delta 支持修复后 duration 任务在该单次复测中仍通过，但样本仅 1 trial，不能替代 24-run 或外推总体。
- **真实宿主 `memory_get` probe（`ce3bf3a`）**：在 `ce3bf3a` 的隔离 smoke home 上按 §11.6 同法执行；结果 `docs/implementation/ticket-15-real-dsh-memory-get-probe.json`：`productRevision:"ce3bf3a"`、status `completed`、exit 0、durationMs 10370、newSessionLogs 1；**`memoryGetCalls=1`、`memoryGetResults=1`、`memoryGetSuccesses=1`、`memoryGetErrors=0`、`errorCodes={}`、`resultContainedSeedMarker=true`**、`recallMessagesInSession=0`（本次 probe 未注入 recall，不影响对 get 的验证）、`assistantMessagePresent=true`、`privacy.contentFree:true`。host-hardening 之后的真实 DSH host 管线仍接受 `memory_get` 输出并返回 seed 内容。旧 04af78b probe/smoke 归档为 `ticket-15-real-dsh-memory-get-probe-04af78b.json`、`ticket-15-real-dsh-final-smoke-04af78b.json`。
- **诚实边界（不变并收紧）**：§11.2 的 24-run post-fix 结果仍只对应 `fe3c324`；`ce3bf3a` 上只完成离线回归、2 个 2-run 真实 smoke/delta 以及 1 次 real memory_get probe，未重跑正式 24-run/120 样本真实网络基准。所有结果仍是小样本/单模型/单网络样本，`generalNetBenefitEstablished=false`；不声称通用净收益或延迟收益。
