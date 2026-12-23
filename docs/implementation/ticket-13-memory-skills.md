# 工单 #13 实现说明：记忆技能（任务经验 → 用户审核 → 宿主技能）

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 状态：已实现并完成真实 DSH 技能消费者验证（2026-12-22，DSH 0.3.0-rc.4）
- 对应工单：GitHub #13；规格 #1；ADR-0006；依赖 #4 的审阅状态机与 #12 的任务经验。
- 分支：`ticket/13-memory-skills`；工作树：`D:/workspace/项目/dsh-copilot-worktrees/ticket-13`。
- 起始 tip：`b4b2bae`（已确认是 ticket 分支祖先）；收尾前合并并回归集成分支 tip `9af3392`（含 #9 外部向量与 #11 保留/删除/导出）。
- 相关代码：`packages/memory/src/{contracts,ledger,skill-review,skill-files,skills,service,index,client}.ts/js`；共享秘密检测复用 #9 的 `src/secrets.ts`（`src/safety.ts` 只保留有界文本/哈希并转出秘密检测）。
- 相关测试：`packages/memory/test/skills.test.mjs`（新增 6 个技能场景）、`test/client.test.mjs`（技能审阅页交互场景 + 新 Remote descriptor 断言）、`test/boot.test.mjs` 的账本断言；#11/#9 原有测试随合并保留并通过。

## 1. 公共契约与状态

模块边界：

- `skill-review.ts`：审阅状态机、来源安全生成、文件/账本一致性、不可变审计；不接触 Cordis/宿主。
- `skill-files.ts`：插件自有 SKILL.md 渲染/解析/原子写/删除/发现；解析失败的杂散文件不会被加载。
- `skills.ts`：唯一 `copilot-memory-skills` SkillProvider，仅从插件自有目录读取已确认技能文件；不使用账本内容作为加载权威。
- `service.ts`：薄委托方法 + owner-console Remote 包装；`index.ts` 负责注入 provider 生命周期与数据目录。

类型（`contracts.ts`）：`MemorySkillRecord/Summary`、`MemorySkillAuditEntry`、`MemorySkillSource`、`MemorySkillScope`、`MemorySkillDraftInput`、`MemorySkillUpdateInput`、`MemorySkillConfirmOptions`。关键字段：

- 状态：`candidate | active | rejected | retracted`；`candidate/loadable=false`、`version=0`（未发布）；确认后 `version=1`，每次已发布定义变更 +1；`revision` 每次审计变更 +1。
- `source`：`{kind:'task_experience', taskExperienceId, taskId?, projectId?, sessionId?, runId?, evidenceRefs?, generatorVersion}`；旧表行迁移为 `legacy_migration`。
- `scope`：`{type:'user'|'project'|'task', id, label}`；默认 project（有项目）或 task，也可显式 user（owner）。scope 是适用范围元数据，不用于跨用户隔离（本插件为单 owner）。
- `disableModelInvocation/modelInvocable`：新确认为 `true/false`（仅用户显式调用）；只有显式批准后才切换为 `false/true`。
- 另暴露 `createdAt/updatedAt/confirmedAt/confirmedBy/rejectedAt/retractedAt/reason/filePath/candidate/loadable`；`getMemorySkill`/列表记录附带完整 `audit`。

服务 API（均经 `MemoryService` 公共契约）：

- `draftMemorySkillFromTaskExperience({ taskExperienceId, name?, scope? })`：仅成功任务经验可起草（负例 `MEMORY_INVALID_TRANSITION`）；默认名 `task-<8位经验id>-playbook` 并自动去重；显式非法/重名 `MEMORY_SKILL_INVALID`；只写账本和 `drafted` 审计，不写任何技能文件。
- `confirmMemorySkill(id, { reason?, approveModelInvocation? })`：仅 candidate 可确认；默认强制 user-only；显式 `approveModelInvocation:true` 才同时批准模型自动加载；active 重复确认幂等。
- `updateMemorySkill(id, { description?, content?, reason? }, reason?)`：candidate（草稿修订）或 active（发布新版本，version+1）可编辑；用户编辑是唯一显式外部文本入口，仍经过长度/凭证形状检查；active 更新先原子写新文件再账本事务，失败回滚文件。
- `setMemorySkillModelInvocable(id, allowed, reason?)`：仅 active；批准/撤销调用策略记独立审计并 version+1、`invalidate()`。
- `rejectMemorySkill(id, reason?)`：仅 candidate → rejected；不改承诺/任务经验；幂等。
- `retractMemorySkill(id, reason?)`：仅 active → retracted；删除文件/目录，账本与审计保留；幂等。
- 查询：`listMemorySkills()`（摘要）、`listMemorySkillRecords(limit)`（完整记录+审计，审阅页用）、`getMemorySkill(idOrName)`、`getMemorySkillAudit(idOrName)`。
- owner-console Remote 包装（`REMOTE_DESCRIPTOR` 与 client descriptor 均已登记）：`listTaskExperiencesForReview(limit)`、`listSkillsForReview(limit)`、`draftSkillFromTaskExperience(taskExperienceId,name,scopeType)`、`confirmSkill(id,reason,approveModelInvocation)`、`updateSkill(id,description,content,reason)`、`rejectSkill(id,reason)`、`retractSkill(id,reason)`、`setSkillModelInvocable(id,allowed,reason)`、`getSkillAudit(id)`。模型工具（memory_search/get/remember）不暴露任何技能审批/发布操作。

## 2. 安全起草与正文边界

复核更新（2026-12-22）：默认草稿路径现在调用宿主 `ctx.llm` 生成受限 JSON 草稿（默认宿主路由/显式专用路由覆盖），要求 `description`/`content` 有界、无凭证样式；若生成内容复制任务经验摘要/发现/失败原因/教训/证据摘录的外部文本、解析失败、无路由或模型失败，则回退到此前的确定性组合器。确定性回退只输出**生成的固定措辞**、受控枚举（outcome）、生成的 `texp_<uuid>` 来源 id、scope 标签和经正则白名单提取的**工具名标识符**（`[A-Za-z][A-Za-z0-9_.-]{0,39}`，最多 5 个），明确**不复制**任务经验的 `resultSummary`、`validatedFindings`、`failureModes`、`lessons`、证据摘录或 assistant 文本。测试用带 `EXTERNAL_UNVERIFIED_*` 标记和 “ignore previous instructions” 的摘要/发现/失败/教训作为诱饵，断言确定性草稿描述、正文、来源元数据与最终文件均不包含这些外部文本；LLM 草稿复制这些字段时被拒绝并回退，只包含安全工具类别（`shell`、`read_file`、`write_file`）。

描述与正文（1–500 / 1–20000 字符）在任何状态变化前都经过 `containsSecretLikeText`（#9 的 `secrets.ts`）检查；秘密样式编辑（如 `sk-...`）抛 `MEMORY_SKILL_INVALID`，不会写账本/文件/审计。审计 reason 含凭证形状时替换为默认原因，不回显秘密。源任务经验需保持 candidate/promoted 状态不被改写。

## 3. 文件、provider 与宿主失效

- 数据目录：`<DSH_HOME>/data/dsh-copilot-memory/skills/<name>/SKILL.md`（`resolveMemoryDataDir/resolveSkillsDir`；默认由 ledger 同目录推导）。`resolveSleep` 不写入 `~/.dsh/skills`、项目 `.agents/skills` 或插件安装目录；测试断言 `<DSH_HOME>/skills` 不存在且真实宿主路径位于 DSH_HOME/data 下。
- 文件格式：JSON-安全 YAML frontmatter（`name`、`description`、`disable-model-invocation`、`metadata` JSON），metadata 含格式标记/提供方/version/revision/scope/source；正文为 Markdown。写入用同目录临时文件 + rename 原子替换，权限 0600。
- provider 每次 `list()` 重新扫描目录（只接受直接目录下的规范 SKILL.md 且 frontmatter name 与目录名一致）；每次 `get()` 重新读取文件，正文不缓存；`resourceBase={kind:'directory',path:<插件数据目录>/skills/<name>}`、`path=<SKILL.md>`、`source:'copilot-memory'`、`provider:'copilot-memory-skills'`、`metadata={source,version,revision,scope,disableModelInvocation}`。候选没有文件、被拒绝/撤回后文件已删，所以宿主永远加载不到它们。
- 失效：confirm / update / setMemorySkillModelInvocable / reject / retract 后都通过 `service.setSkillsProvider` 保存的注册 `control.invalidate()` 调用；fake 测试断言每次状态变化 invalidations 精确 +1，宿主重新列出立即看到新描述/新正文/新调用策略，删除后立即消失。
- 生命周期：provider 注册在 `inject(['skills'])` 的 `ctx.effect` 中并返回 disposer；dispose 时 `setSkillsProvider(null)` 并调用注册 disposer，fs 文件保留（不在卸载清理中删除）。重新挂载同一 DSH_HOME 只重新发布仍 active 的文件（候选不出现），且 providers 数保持 1。disposed 后迟到的 invalidate 调用是安全 no-op。
- 旧账本迁移（schema v6）：v1 的 `memory_skills` 行全部迁移为 `candidate`（version=0、disable-model-invocation=1、`legacy_migration` 来源、含 `migrated_legacy_candidate` 审计），不写文件、不自动可加载；确认后才进入正常发布流程。真实/临时测试用旧表构造 v5→v6 迁移验证。

## 4. 设置页（`client.js`）

- 新增两个原生 `settings.section` 区块（与 #11 的数据治理区块、#9 的外部向量状态共存）：
  - **任务经验审阅**：`listTaskExperiencesForReview(20)` 列出候选/历史证据与计数；成功经验（含负例无按钮）显示“从任务经验起草技能”按钮 → `draftSkillFromTaskExperience`。页面文案明确任务经验仍是候选/历史证据。
  - **记忆技能审阅**：`listSkillsForReview(100)` 显示状态标签（草稿/已发布/已拒绝/已撤回）、适用范围、版本+修订、调用策略（仅 /name 或含模型自动加载）、来源/任务经验 id、文件路径、正文、逐条审计；草稿提供确认并发布、拒绝草稿、编辑；active 提供批准/撤销模型自动加载、编辑、撤回；编辑表单含描述/正文/理由与真实 `updateSkill` 保存；操作后有状态消息/错误提示。
- Remote descriptors 添加 9 个严格标量 codec 的 owner-console endpoints；`client.test.mjs` 既验证 descriptor 列表/参数 wire，也验证真实 DOM 交互流程（draft→confirm→approve→edit→retract）：按钮按 `data-skill-*` 可定位，文案/状态/回调参数均有断言。
- #9 的凭据区/外部向量状态与 #11 的保留/导出/删除控制未改动（冲突解决保留双方 keys、handlers、renderer 与 return 子区块）；合并后 `client.test.mjs` 的 #11 数据治理 UI 场景通过。

## 5. 验收映射

| 验收点 | 实现 / 测试 |
| --- | --- |
| 从任务经验起草候选并进入审阅；未确认不可加载 | `draftMemorySkillFromTaskExperience` 默认经宿主 LLM 起草（失败/不安全复制回退确定性组合器）并写 `drafted` 审计；无文件、provider list/get 为空；测试 “draft from task experience…” + UI 草稿场景 + `review-fixes` 默认路由/覆盖/回退；负例/缺经验/重名拒绝 |
| 确认后在插件自有数据目录生成技能文件，通过唯一 provider 被宿主 skill 工具与 /name 列出/读取；不写用户/项目/安装目录 | confirm 原子写 `<DSH_HOME>/data/dsh-copilot-memory/skills/<name>/SKILL.md`；provider 只读插件目录；测试断言路径、frontmatter、provider 列表/加载、`<DSH_HOME>/skills` 不存在；真实 DSH `skills/list` 与 `skill` 工具路径均在 data 目录 |
| 新技能默认 `disable-model-invocation: true`（仅用户显式调用）；经用户审核后模型自动加载 | confirm 默认 `disable=1` / `{modelInvocable:false,userInvocable:true}`；`setMemorySkillModelInvocable(true)` 才切换；测试断言 modelCatalog 排除、modelLoad `SKILL_NOT_MODEL_INVOCABLE`、slashLoad 可读；真实 `/name` seq12 skill-invocation 注入而模型 catalog 无、批准后 catalog 26 条含技能 |
| 技能包含来源、版本、适用范围元数据；正文无秘密/未验证外部文本 | `source/scope/version/revision` 在记录、provider metadata 与 frontmatter；组合器不复制四类外部文本（诱饵测试）；凭证形状编辑/描述/正文被拒；reason 去敏；真实文件检查含 metadata 且无诱饵 |
| 更新/删除调用注册的 `invalidate()`，宿主立即看到新定义 | confirm/update/setModel/reject/retract 后 invalidate；fake 计数断言；真实页面编辑后 skill 工具立即返回新正文、旧正文消失、catalog 描述更新；撤回后立即 `SKILL_NOT_FOUND` |
| 拒绝/撤回不影响原本有效承诺；技能状态有审计 | 真实/单元测试同时有 active 承诺，拒绝候选与撤回 active 技能后承诺仍 active/可检索；`memory_skill_audit` 追加 drafted/confirmed/updated/model_invocation_approved/revoked/rejected/retracted 及迁移动作，`getMemorySkillAudit`/页面展示 |
| 卸载后 provider 自动注销；技能文件保留，不残留宿主注册 | `ctx.effect` disposer；测试 dispose 后 providers.size=0、文件仍在、remount providers.size=1 且只列 active 技能；真实 host 启动 provider registered=1；测试中 disposed invalidator no-op |
| 真实 DSH 技能消费者验证加载、显式调用、审核前不可自动加载 | 见 §6：真实 DSH 0.3.0-rc.4 clean profile / 真实 `skills/list`、用户消息 `/<name>` pre-step、真实模型面 catalog、真实 `tools.execute` 调用 `skill` 工具 |

## 6. 真实 DSH 验证记录（DSH 0.3.0-rc.4，隔离环境）

环境：`D:/workspace/项目/dsh-copilot-implementation-notes/impl-t13-dsh-home`（独立 DSH_HOME，clean profile 由 web 模板初始化后把 `dsh-copilot` 依赖 link 到本 ticket-13 worktree；`dsh --profile clean --dump-config` 含 `dsh-copilot` 与 `dsh-copilot-memory` 行）；真实 Host `--no-open --host 127.0.0.1 --port 0`（最后端口 58524）；页面通过 headless Chrome CDP 操作；宿主 RPC 走 `/api/copilotMemory/*`、`/api/skills/list` 与 `/api/session/*`（认证 cookie 不记录）。为直接执行模型面的 `skill` 工具，在隔离 profile 里临时插入仅验证用的 `t13-skill-probe` 插件（`ctx.tools.execute` 对 live Agent 的真实 root 发起一个 `skill` tool-call，不在产品代码/仓库中）。所有验证脚本与结果文件位于 implementation-notes 的 `impl-t13-*`。

1. **宿主加载**：RPC `copilotMemory/status` 返回 `ready=true, schemaVersion=6, degraded=[], skills.provider='copilot-memory-skills'`；任务经验审阅 RPC 列出种子成功经验与负例候选；真实页面 Plugins → DeepSeek Harness 副驾驶 → 配置 副驾驶记忆，显示状态、任务经验审阅与记忆技能审阅（含 #11 保留/导出区块与 #9 外部向量状态，合并后复核）。
2. **草稿→确认（真实页面）**：在成功经验 `texp_33d46c4b-c53e-44bc-a807-fc9488c19ce0` 点击“从任务经验起草技能”，页面出现 `task-33d46c4b-playbook`，状态“草稿 — 不可加载”，版本 0/修订 1/调用策略“仅 /name”；正文仅含生成措辞与 `shell/read_file/write_file` 工具名，不含种子里注入的 `REAL-HOST-UNVERIFIED-*` 文本；《技能审计》显示 #1 drafted。此时 host `skills/list` 不含该技能、真实 `skill` 工具调用不可能加载。
3. **确认发布（真实页面）**：点击“确认并发布”后页面显示“已发布”、版本 1/修订 2、文件路径 `.../impl-t13-dsh-home/data/dsh-copilot-memory/skills/task-33d46c4b-playbook/SKILL.md`；文件存在且 frontmatter `disable-model-invocation: true`、metadata 含 version/scope/source；`<DSH_HOME>/skills` 不存在。真实 RPC `skills/list`（用户可调用目录）返回该技能，`modelInvocable:false`，路径位于插件数据目录。真实 Host 的 `session/prompt` 发送 `/task-33d46c4b-playbook` 后，Session 记录出现 `user/message` seq 12，source `{kind:'skill-invocation', name:'task-33d46c4b-playbook', form:'instructions'}`，text 为 `<skill_content name="task-33d46c4b-playbook">…<skill_instructions># Task playbook…`（真实 `dsh-tool-skill` 的 /name 消费路径）；同一 Session 的模型面技能目录消息 seq 11 有 25 条、`hasOurSkill:false`（user-only 不进入模型自动加载目录）。
4. **批准模型自动加载（真实页面）**：点击“批准模型自动加载”后页面显示版本 2/修订 3、调用策略“/name 与模型自动加载均已批准”；frontmatter `disable-model-invocation: false`；RPC `skills/list` 中 `modelInvocable:true`。新 Session 的模型面技能目录消息 seq 11 有 26 条且 `hasOurs:true`（条目 name/description 来自插件 provider）。宿主模型调用因 clean profile 的示例 API key 401 未实际生成助手回复，但 pre-step 的真实技能目录已经验证；真实 `skill` 工具由 live Agent 的 `ctx.tools.execute` 验证（下一步）。
5. **真实 `skill` 工具成功加载**：对 active+modelInvocable 技能，用 live Session 的 Agent 调用真实工具 root 的 `skill`；batch 结果 `isError=false`，`value` 含 `name:'task-33d46c4b-playbook'`、`provider:'copilot-memory-skills'`、`resourceBase:{kind:'directory',path:'.../data/dsh-copilot-memory/skills/task-33d46c4b-playbook'}`、完整正文（`<skill_content>` 渲染）。这证明宿主真实 skill 工具读取到插件的已审核技能。
6. **user-only 技能被真实 `skill` 工具拒绝**：通过 RPC `draftSkillFromTaskExperience(..., 'user-only-playbook','user')` + `confirmSkill(..., approveModelInvocation=false)` 生成第二个 active 技能（user-only）。真实 `skills/list` 列出它且 `modelInvocable:false`；真实 `skill` 工具返回 `isError:true`，错误 `{message:'skill "user-only-playbook" is not available for model invocation', info:{name:'SkillError',code:'SKILL_NOT_MODEL_INVOCABLE'}}`。
7. **真实页面编辑 → 立即失效**：在页面点击目标技能的“编辑”，用真实键盘/输入事件（CDP `Input.insertText`）填写新的描述与正文并保存；页面显示版本 3/修订 4、新正文/描述与 #4 updated 审计；随后真实 `skill` 工具立即返回新正文（`hasNewBody:true`，旧正文 `hasOldBody:false`），RPC `skills/list` 中 description 立即更新为新描述。证明更新调用注册 `invalidate()` 后宿主不重启即可见新定义。
8. **真实页面撤回 → 立即卸载且承诺不受影响**：点击目标技能“撤回技能”后页面显示“已撤回 — 不可加载”、版本 3/修订 5、#5 retracted 审计；`SKILL.md` 被删除，RPC `listSkillsForReview` 中该技能 `filePath:null`、状态 retracted；真实 `skill` 工具返回 `SKILL_ERROR / SKILL_NOT_FOUND`；`skills/list` 不再列出该技能；再次发送 `/task-33d46c4b-playbook` 的 Session 记录中 `skill-invocation` 计数为 0、模型目录也不含该技能（普通用户文本，不注入）。同时 RPC `copilotMemory/getMemory` 读回种子承诺 `REAL-HOST-KEEP: run pnpm test before committing.` 仍为 `active`，`copilotMemory/status` 的承诺 counts 仍 `active:1`；技能 counts 为 `total:2, active:1, retracted:1`（另一个 user-only 技能仍 active）。
9. **合并 #9/#11 回归**：合并 tip `9af3392` 后重新构建并运行 `pnpm test` 92/92 通过（含 `retention-deletion-export.test.mjs`、`external-embeddings.test.mjs`、#12/#13 测试），`pnpm typecheck` 通过；页面数据治理区块与外部向量状态仍由合并保留的 renderer 渲染（见 §7 最终构建复核）。schema 由 #11 的 v5 与本工单 v6 顺序迁移，当前 `CURRENT_SCHEMA_VERSION=6`。
10. **清理**：真实 Host 与 headless Chrome 验证进程已停止；隔离 home 下的数据/技能文件作为证据保存在 implementation-notes，不进入仓库/主 checkout。

## 7. 验证命令与结果（合并后）

在合并最新集成分支 tip `9af3392`（含 #9、#11）后的 ticket-13 分支：

- `pnpm --filter dsh-copilot-memory typecheck`（以及根 `pnpm typecheck`）→ pass。
- `pnpm --filter dsh-copilot-memory test` / 根 `pnpm test` → **92 tests / 92 pass**：原有 66 + 本工单新增 6（skills）+ 1 个技能审阅 UI 场景；#11/#9 测试全部保留通过（计数随合并到 92）。
- `pnpm build`（根）→ pass。
- 本地真实 DSH 验证见 §6（端口 58524 的隔离 Host 已构建自合并前提交；合并后重新 build 并启动真实 Host 复核技能 provider 注册、#11 数据治理区与 #9 外部向量状态）。

## 8. 设计决定与已知风险

1. **确定性回退 + 宿主 LLM 起草**：复核后默认走宿主 LLM（无额外凭据的当前/默认路由；显式专用路由才覆盖），同时保留模板 + 白名单工具名确定性回退作为无 LLM/失败/复制未验证文本时的安全基线；两条路径都进入同一审核与安全校验，候选不写文件、不加载，需用户确认。
2. **文件为加载权威、账本为审阅权威**：正常操作事务顺序保证 active 必有文件、非 active 无文件；若外部手动删除/损坏 SKILL.md，provider 会跳过该文件（失败关闭），账本仍显示 active 供审计/重新编辑保存恢复。极端崩溃窗口下文件与账本可能短暂不一致；写入先临时文件+rename，失败回滚文件，未做自动启动对账（会由下一次确认/更新写回）。
3. **scope 是元数据而非访问控制**：单 owner 插件把已确认技能发布到同一宿主注册表，所有 scope 的技能都对 owner 可见；不代表多用户隔离。删除/拒绝不触碰承诺与任务经验的隔离已测试。
4. **仅 provider 文件校验**：provider 不重新执行秘密扫描（写侧已强制），只接受本插件格式（`format=dsh-copilot-memory-skill/v1` 且 provider 名匹配）与规范目录名；人工向插件数据目录塞入恶意 SKILL.md 不在此工具的威胁模型内（插件数据目录即本插件信任域，同文件系统 owner 可写）。
5. **真实模型循环未完成**：真实 DSH Host 的 LLM 凭据在 clean profile 中为示例值（401），因此通过真实 pre-step 目录与 live Agent 的真实 `skill` 工具执行来验证消费者，而非完整模型生成/工具回合；真实 skill 工具调用已证明 `isError=false` 与完整正文，user-only 拒绝与撤回后 NOT_FOUND 也已证明。
6. **UI 编辑保存是 owner 明示输入**：更新正文/描述允许用户自由编辑并通过 secrets 守卫；UI 文案明确不得粘贴凭据或未审核外部文本。自动 LLM/确定性起草路径均经过 secrets 与未验证任务文本复制拒绝。
7. **合并冲突处理**：#9/#11 与 #13 同改 ledger/service/client 的相邻区域；本次手工合并保留双方迁移（#11 v5 → #13 v6）、双方 Remote methods/descriptor、双方 locale keys、state/loaders、renderers 与 return 子区块；schema 版本断言统一更新为 6。后续分支合并若再改这些锚点需继续保留双方能力。
