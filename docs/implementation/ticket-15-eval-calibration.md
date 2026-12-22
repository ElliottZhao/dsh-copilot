# 工单 #15 实现说明：评测与预算标定（证明真实任务净收益）

- 状态：离线评测/基准、真实 DSH 两臂任务评测与真实 SiliconFlow 多轮合成探针均已完成（2026-12-22 复核）；真实任务样本的净收益结论与预算保留决定见 §5.3/§4.4，限制见 §7。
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

### 4.4 真实 SiliconFlow 多轮合成探针（复核补充）

- 新增可重复入口 `packages/memory/eval/benchmark-real.mjs`（`pnpm --filter dsh-copilot-memory benchmark:real`），仅在**子进程环境**注入 `SILICONFLOW_API_KEY`；探针为脚本内固定的非敏感合成文本，报告不保存探针正文或密钥。
- 命令（等价；key 不写入仓库/profile/报告）：`SILICONFLOW_API_KEY=<from credentials refs> node packages/memory/eval/benchmark-real.mjs --rounds 3 --queries 3 --warmup 1 --json --report docs/implementation/ticket-15-real-network-benchmark.json`。
- 实测：Node v26.14.0 / win32-x64，`BAAI/bge-m3`（1024 维）9 个计时样本：min 130.12ms / p50 144.60ms / p95 318.96ms / max 318.96ms；`BAAI/bge-reranker-v2-m3` 9 个计时样本：min 138.10ms / p50 143.69ms / p95 185.69ms / max 185.69ms；12 次预热+计时请求各全部成功，错误码为空。估计深查外部路径 p95 ≈ 318.96 + 185.69 = 504.65ms。
- 结论：在该网络/时段样本下 query embedding p95 < 800ms、deep 外部 p95 < 3000ms，**保留默认 800/3000ms 与 fail-open 行为**（不是硬保证）；样本小、只测延迟不测质量，详见 `ticket-15-real-network-benchmark.json`（`privacy.contentFree:true`、`keyLeaked:false`）。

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

### 5.3 复核真实运行结果（2026-12-22）

- 环境：DSH 0.3.0-rc.4，Node v26.14.0，win32；隔离临时 `DSH_HOME`，模型经本地 Magpie provider（`magpie` / `auto/deepseek-v4.1-flash`），凭据只进入子进程环境；profile patch 来自隔离探针（不提交密钥）。
- 真实 probe：`exitCode 0 / category completed / durationMs 7986 / privacy.contentFree true`。
- 两臂真实结果（完整内容无关报告 `docs/implementation/ticket-15-real-dsh-report.json`）：

| 任务 | baseline 隐藏测试 | memory 隐藏测试 | baseline 耗时 | memory 耗时 |
| --- | --- | --- | ---: | ---: |
| real-task-pagination | false | true | 26271ms | 23499ms |
| real-task-duration | false | false | 31800ms | 20762ms |

- 汇总：memoryPassed 1 / baselinePassed 0，passDelta +1；memory 总耗时 44261ms，baseline 58071ms，durationDelta -13810ms；harness 结论 `net-benefit-positive`。
- 诚实边界：这是 2 个固定编码任务的单次小样本，真实模型回复有随机性；memory 臂仍有一个任务隐藏测试失败，耗时差只供参考，不能当作通用净收益或延迟保证，也不证明冲突/过期/删除等所有场景在真实模型下均受益（这些由离线固定夹具覆盖）。报告 `privacy.contentFree:true`，含 10 个标记检查。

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
