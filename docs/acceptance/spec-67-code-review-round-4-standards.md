# Spec #67 Round 4 — Standards 独立审查报告

- 审查范围：`e501f89..755bc90`，排除 `packages/strategy/**`、`crates/dsh-copilot-strategy-worker/**`、`docs/adr/0016-strategy-lab-rust-duckdb.md`、`docs/architecture/strategy-lab.md`。
- 基线/终态：main=integration=`755bc90`，baseline `e501f89`；只读审查，未修改仓库、未运行构建/测试。
- 结论：**不可接受（as-is）**。发现 **High 3 / Medium 9 / Low 3（共 15）**。High 必须在验收前修复；Medium 应修复或由 lead 在最终验收中逐项写明接受理由。

## 覆盖范围与未读声明

已读：`AGENTS.md`、`docs/architecture/domain-contracts.md`、`docs/acceptance/spec-67-final-closure-plan.md`、`docs/acceptance/spec-67-code-review-round-3.md`、round4 W1/W4/W8 文档全文，round4 W2/W3 文档主要部分（输出截断），以及 TypeScript memory/media adapter、supervisor/protocol、Rust promotion/credit/verification/evaluation/tasks/task_runs/world conflicts/predictions/recall/engine/maintenance/policy ops/governance transitions/store/skills 等生产代码的主要 diff 与关键上下文。

未逐字/未完整读：`README.md`、`GLOSSARY.md`、`docs/agents/*`、ADR-0015 原文（仅依据 domain-contracts 摘要）、`docs/architecture/*` 除 domain-contracts、round4 W6/W7 文档全文，以及 `golden/v1.json`、`round4_golden.rs`、绝大多数测试文件、perf JSON、workflow 文件、equivalence 矩阵（仅查了 row 174）、release 脚本只读了 signing 四个文件。未跑 `pnpm test` / `cargo test` / typecheck，故测试是否当前全绿不在本报告盖章范围；golden/边界的“是否有测试”只做了静态存在性核对。

## 发现（按严重度）

### High

#### S-R4-01 [High] `media.admin.maintain` 的删除路径可用 `mediaId` 做目录穿越，任意递归删除宿主目录
- 证据：`crates/dsh-copilot-media-worker/src/media/maintenance.rs:42-46` 把请求中的任意 `mediaId` 直接传给 `delete_media`；`crates/dsh-copilot-media-worker/src/media/mod.rs:873-882` 在资产不存在时仍执行 `media_cache_dir(media_id)` + `remove_media_cache_dir`；`mod.rs:166` 为 `artifact_dir.join(media_id)`（`mediaId="../.."` 或绝对路径会逃逸），`mod.rs:911-915` `fs::remove_dir_all` 递归删除。资产存在分支（`:887-889`）同样用未校验的 id 计算路径。`MediaMaintenanceAdminAction::Delete/Purge` 的 `media_id` 只是 `Option<String>`（contracts/media.rs:758-761），无字符/长度校验。
- 依据：仓库标准“核心只删除自己拥有的派生状态/原件绝不删除”；Round 4 W3 声明“delete 级联删除真实 per-asset 帧目录”，但未把目录限制在 artifact_dir 内。原实现无 fs 删除，此路径是 Round4 新引入。
- 建议：只允许受控 id 格式（如 `^med_[A-Za-z0-9]+$` 或资产表中已存在行的 id），拒绝路径分隔符/绝对路径/`..`；对最终路径做 canonicalize + `starts_with(artifact_root)`（含符号链接/Windows 前缀处理）；不存在资产时的孤儿清理只按数据库/扫描得到的 id，不接受请求 id。补一个 `mediaId="../.."`/绝对路径的负向测试。

#### S-R4-02 [High] `forget target=task-data` 只删 12 张表且吞掉所有 DELETE 错误，隐私数据大量残留却报成功
- 证据：`crates/dsh-copilot-memory-core/src/governance/transitions.rs:936-954` 只遍历 `task_run_lineage, task_experiences, memory_task_states, memory_forget_requests, observations, eval_jobs, progress_states, step_assessments, trajectory_assessments, task_outcomes, strategy_assessments, evaluation_runs`；`if let Ok(removed) = tx.execute(...)` 对所有 SQL 错误静默忽略，最后固定返回 `deleted: Some(true)`。
- 依据：旧实现契约（`e67fd9c` `correct-forget-cascade.ts` 的 `TASK_AND_SESSION_TABLES`/`TASK_ONLY_TABLES`，以及 `docs/acceptance/spec-67-legacy-test-equivalence.md:350` row 174 “deleteTaskData clears task progress/step/trajectory/reflection/counterfactual/recall/decision records…”）还要求清理 `inference_costs, recall_events, memory_use, recall_attributions, reflection_episodes, decision_runs, goal_specs, memory_credit, counterfactual_runs, promotion_evidence, world_experiments, world_rules, world_predictions, verification_runs` 及 `task_experience_provenance`/`memory_skill_sources`/`conflict_cases`/`memory_correction_proposals`/`clarification_gates` 等。上述均为当前 v10 有 `task_id`（或关联 id）的真实表，Round4 全部未删；一次 `eval_jobs`/`task_outcomes` 删除失败也不会回滚报告。
- 建议：按旧账本清单逐表迁移，或以 task 关联 id 统一收集全部派生表并显式处理不存在的可选表；任何真实 DELETE 错误必须返回 `MEMORY_CASCADE_DELETE_FAILED` 并整事务回滚；补覆盖每类保留表的 `forget task-data` 集成/等价测试，更新 W1 验收中“清零”的表述。

#### S-R4-03 [High] `prepare_verification` 绕过 owner-console-only 的模板注册，自动落库调用方 argv，可跨 scope 劫持后续同名命令
- 证据：`crates/dsh-copilot-memory-core/src/verification/mod.rs:147-151` 只有显式 `RegisterVerificationCommands` 要求 `admin(ctx)`（owner-console）；但 `prepare_verification` 在 `:513-519` 对任何没有已注册模板的调用直接 `save_template(conn, &input.command, now)`，随后 `:592` 使用该持久化模板的 `argv`，而 `cwd` 可取当前调用方/合同的值（`:540`/`:561-564`）。一个在自己 scope 有写权限的 actor（非 owner-console）先以 commandId 如 `test` 注册恶意 argv，之后另一个 scope/actor 用同一 commandId 运行验证时会在对方 cwd 执行前者 argv。世界实验执行器也经同一 `prepare_verification`（`world/conflicts.rs:1038-1042`），共享此问题。
- 依据：模板注册表被设计成 `verification command templates are owner-console only`（`:148`）；“request 注入 argv 被忽略/防 argv 注入”的测试只覆盖了 admin 先注册的路径，未覆盖此自动注册旁路。
- 建议：`prepare_verification` 不得隐式创建全局模板；只有 owner-console 的 `RegisterVerificationCommands` 能保存/覆盖模板。若要支持调用方内联模板，须限定为一次性、按 scope/actor 命名空间、不得覆盖或影响其他调用；一旦已注册模板存在则只读使用并校验 cwd/scope 绑定。补非 admin 无法注册/无法影响其他 scope 同名 commandId 的安全测试。

### Medium

#### S-R4-04 [Medium] 验证并发 lease 在记录失败/回滚时永久残留，默认 maxConcurrency=1 会把同命令阻塞到 15 分钟回收
- 证据：`crates/dsh-copilot-memory-core/src/verification/mod.rs:580-590` 在 prepare 事务中插入 `verification_run_leases`；`record_verification_outcome_in_tx` 的 `:700-701` 在同一个后续事务里先 `release_lease`；`record_verification_outcome_inner` 若返回错（例如执行期间 binding 变 stale，`:627-629` 的 `MemoryInvalidTransition`，或任何 DB 错误），`execute_verification_record` 的事务回滚会把 DELETE 一起回滚；`engine.rs:1477-1485` 在此错误上直接返回，没有补偿释放。默认 `template.max_concurrency.unwrap_or(1)`（`:520`），于是同 command 的后续验证会 `Conflict` 直到 `:582-584` 的 900s 过期回收。
- 建议：失败/回滚路径也释放 lease（例如在事务外以非回滚方式删除，或用独立短事务/lease 状态机）；对 record 失败、host 端口异常、取消三类路径加 lease 可重运行的回归测试。

#### S-R4-05 [Medium] 读工具新增 receipt 时使用只允许写权限的范围，只读团队 viewer 会从“可读”变成整个工具失败
- 证据：`packages/memory/src/adapters/memory-tools.ts:329-334`（`memory_get`，`scope: record.scope`）、`:736-742`（`memory_reflect`）、`:798-804`（`memory_list_observations`）、`:843-846`（`memory_get_observation`）、`:905-911`（`memory_page`）在成功读到内容后 `await module.credit({action:'record-receipt', input:{scope: ...}})`；Rust `crates/dsh-copilot-memory-core/src/credit/mod.rs:72-86` 的 `resolve_receipt_scope` 要求 `actor_can_write(conn, &ctx.actor, &scope)`。团队 `reader` 只读成员（`scopes.rs:47-63`：read=Reader、write=Writer）可读这些内容，却会在 receipt 写入时得到 FORBIDDEN；TS catch 将整个工具返回为 MEMORY_* 错误，用户拿不到已读内容。
- 依据：读工具/查询的授权是读权限，Round4 W1 新增的审计副作用不应反向收紧读能力；也违背“adapter 不决定业务授权”“ACL 由 Rust 实时判定”的设计目标。
- 建议：receipt 的授权按“读该 scope + 写自己的 recall/session 记录”判定（例如 receipt scope 落 session/user，`actor_can_read` 仅校验暴露对象），或让 `record-free` 对读取 receipt 使用单独的非写授权；至少不得让 receipt 写入失败导致读结果丢失（可降级 `recallEventId:null` 并记录）。加只读 team viewer 经真实 napi 调这 5 个工具仍成功的测试。

#### S-R4-06 [Medium] `ops-export` 仅 viewer 做了 ACL；metrics/webhooks/webhook-deliveries/pages 返回全局数据，且没有 owner-console 门
- 证据：`crates/dsh-copilot-memory-core/src/policy/ops.rs:287-338` 的文档声称 “ACL-filtered per actor”，但只有 `viewer` 在 `:300-310` 调用 `actor_can_read`；`metrics`（`:294-299`）返回全账本计数；`webhooks`（`:312-318`）返回所有 `url, createdBy`（webhook URL 常带 token/凭据）；`webhook-deliveries`（`:320-327`）返回所有投递；`pages`（`:328-334`）返回所有 scope 的 `name/question`。`policy/mod.rs:44` 直接派发，无角色检查。
- 依据：Actor/scope 的实时 ACL 是领域责任（ADR-0015/domain-contracts §2.3/§5），`ops-export` 是 `MemoryPolicyModule` 的 host-only 入口，但 host-only 不等于可跨租户；文档明说 ACL-filtered。
- 建议：对非 owner-console 调用者，metrics/webhooks/deliveries 一律拒绝（或按 actor 可见 scope 聚合/过滤）；pages 每行按 scope 过滤后再投影；补 foreign actor 看不到其他 scope 的 pages/webhooks 的测试。

#### S-R4-07 [Medium] `rollback` 的 `versionId=<其他记录>@rN` 不校验 lineage/源 scope 读权限，可把其他 scope 的内容复制进当前记录
- 证据：`crates/dsh-copilot-memory-core/src/governance/transitions.rs:791-798`：遇到 `prefix@rN` 时只按 `commitment_revisions(commitment_id, revision)` 查询快照并取 `content`，未验证 `prefix` 属于当前 `supersedes` 链（裸 id 分支 `:800` 才检查链），也未检查 `actor_can_read(prefix 的 scope)`；当前记录只要求 `load_writable_record`（`:765`）。于是知道另一条记录 id 与 revision 号（或 `@r1` 很常见）的写入者，可将对方内容滚入自己的记录。
- 建议：`@rN` 同样要求 `prefix` 是当前记录的 lineage/当前记录本身，并校验源记录可见性；若语义允许跨记录引用，必须显式要求 `actor_can_read` 并在 details 记录已验证的源 scope。补跨 scope `@rN` 被拒（FORBIDDEN/NOT_FOUND）的测试。

#### S-R4-08 [Medium] 批准 forget request 不是原子的：先提交硬删除，再单独 UPDATE 请求；失败/崩溃后数据已删但请求永远 pending
- 证据：`crates/dsh-copilot-memory-core/src/governance/transitions.rs:927-931` 先调用 `forget_commitment`，而 `forget_commitment` 在 `:571-572` 自己开 `Immediate` 事务并在 `:704` `tx.commit()`（硬删已持久化）；返回后 `:930-931` 才用 `conn.execute` 在自动提交模式更新 `memory_forget_requests`。UPDATE 失败或进程在这两步间终止时，commitment 已删除、请求仍 pending；此后重试 `forget_commitment` 会 `MemoryNotFound`，请求无法推进（旧实现有 `already_deleted` 分支，见 `e67fd9c` correct-forget-service.ts:624-627）。此外请求的 `targetVersionId` 从未被使用，批准会删整条 commitment。
- 建议：把硬删与请求状态更新放进同一个外层 `Immediate` 事务（让 `forget_commitment` 接受已有事务/拆出事务内 helper）；记录时用 `status='released'` 与 counts 同一 commit；处理记录已不存在时 `already_deleted`；对请求 targetVersionId 明确语义（仅该版本还是整记录）并测试。

#### S-R4-09 [Medium] 任意拥有记录 scope 写权限的 actor 都可以自行批准 forget request，破坏“硬遗忘只由用户/宿主”边界
- 证据：`crates/dsh-copilot-memory-core/src/governance/transitions.rs:910-915` 的 `resolve_forget_request` 只检查 `actor_can_write(conn, actor, request.scope)`；这与 `request_forget` 的 `:863-871` 是同一授权。能创建 pending request 的 writer 可以马上 `approve=true` 执行硬删除。旧 TS `releaseMemoryForgetRequest` 只接受 `owner|host|user`（`e67fd9c` correct-forget-service.ts:601-607，且 `docs/acceptance/spec-67-legacy-test-equivalence.md:347` row 171 说该限制仍在，映射行却标 NA“由 Rust ACL 覆盖”）；ADR-0013 第 9 条：“`memory_forget` 只允许用户/宿主；模型只有 `memory_forget_request`”。
- 建议：`resolve-forget-request` 单独要求 owner-console/owner/host 角色（与 request 的写权限分开）；模型工具 actor 不可批准；补“同 scope writer 创建后自行 approve 被 FORBIDDEN”的测试；row 171 的矩阵处置应改为真实覆盖而非 NA。

#### S-R4-10 [Medium] `record_step_assessment` 先按 idempotencyKey 返回既有行，未校验该行属于请求的 task；可跨 task 读泄漏/错误回放
- 证据：`crates/dsh-copilot-memory-core/src/evaluation/mod.rs:760-780`：`authorize_task_write` 只验证输入 `task_id`；随后 `step_by_key(conn, &idempotency_key)?` 若命中就直接 `return Ok(existing)`，不检查 `existing.task_id == task_id`、batch 或内容一致性。调用者可用自己 task 作为 `taskId`、填入另一个 task 已知/猜测的 `idempotencyKey`，取回对方的 step_assessment（含 regression/evidenceRefs/cost）。
- 建议：按 `(task_id, idempotency_key)` 查询，或在返回前校验 existing.task_id 与输入一致并对不一致返回 `MemoryInvalidInput`/`Conflict`；同时校验 batch/step 的一致性；加跨 task 幂等键被拒测试。

#### S-R4-11 [Medium] supervisor 的 `hostCtx` 缺失（FORBIDDEN）分支留下 pendingInfers 条目和定时器：重复失败响应 + 最多 16 条伪造请求可阻塞真实 host-infer
- 证据：`packages/media/src/infrastructure/media-worker/supervisor.ts:536-543` 在查找 parent snapshot **之前**就把 `entry` 放进 `pendingInfers` 并启动定时器；`:547-551` 找不到 `hostCtx` 时只 `writeInferFail(...FORBIDDEN)` 然后 `return`，没有 `pendingInfers.delete(id)`/`clearTimeout`/`controller.abort()`。之后定时器到点会 `finishInferFailure` 再发一个 `DEADLINE_EXCEEDED` inferFail；在 timeout 到达前这些条目的 `pendingInfers.size` 仍占用，达到 `MAX_PENDING_HOST_INFERS=16`（`:531-534`）后所有合法推理都直接返回 BUSY。
- 建议：先解析并校验 `parentRequestId`/snapshot/hostCtx，再创建 entry+timer；或在所有失败提前返回处统一 cleanup（删除 entry、清 timer、abort controller）。补 worker 发送 16 个未知 parentRequestId 后合法请求仍成功、且只收到一次 inferFail 的测试。

#### S-R4-12 [Medium] recall receipt 与 `world_prediction_injections` 去重标记宣称同事务，实际是两个自动提交语句，失败会丢标记并重复注入
- 证据：`crates/dsh-copilot-memory-core/src/engine.rs:634-640` 的 `WriteCommand::RecallReceipt` 直接在 `&conn` 上先调 `credit::record_recall_receipt_from_items`（`credit/mod.rs:186-253`，内部 `conn.execute` INSERT recall_events，无 BEGIN/事务），再调 `crate::world::mark_predictions_injected`（`world/mod.rs:99-109`，每条 `conn.execute` INSERT OR IGNORE）；`world/mod.rs` 注释称 “Called from the writer transaction that records the recall receipt, so the injection mark and the receipt commit atomically”，但 writer job 并未开事务。第二条语句失败时 receipt 已持久化但去重标记丢失，下一轮同 session 会再次注入同一 prediction。无 receipt 路径在 `engine.rs:1759-1770` 还是另一个独立 `WorldInjectionMark` 写 job，亦非同一事务。
- 建议：在该写 job 上显式 `BEGIN IMMEDIATE`（把两个 INSERT 包在同一事务）；无 receipt 路径若需原子性也合并到一个事务，或对失败做可重放修复；补故障注入（第二条 INSERT 失败）断言 receipt 不落库/重放标记不丢的测试。

### Low

#### S-R4-13 [Low] host-infer 的 supervisor 超时 timer 取自 worker 帧的 `timeoutMs/deadlineMs`，而不是宿主快照 `hostCtx.deadline`
- 证据：`packages/media/src/infrastructure/media-worker/supervisor.ts:536,579-585` `inferBudgetMs` 只用 `message.timeoutMs/deadlineMs`（封顶 600,000ms）；`hostCtx.deadline` 仅透传给端口（`:553-559`），未用于 supervisor 自己的 AbortController timer。被攻破的 worker 可设大 timeout，让调用持续到端口亲自遵守 deadline 为止；不遵守 deadline 的端口会被 supervisor 放行远超宿主截止时间。
- 建议：把 hostCtx.deadline 剩余时间与 worker timeout 取 min 作为 timer 预算；保留 worker deadline 仅作进一步收紧。补伪造大 `timeoutMs` 时仍按 hostCtx.deadline 中止的测试。

#### S-R4-14 [Low] `MediaWorkerHostInferConfig.operations` 文档说缺省仅 classify+embed，代码缺省同时声明并允许 complete
- 证据：`packages/media/src/infrastructure/media-worker/supervisor.ts:43-48` 注释 “omitted means classify + embed”；`advertisesCapability`（从 `hello` 过滤能力处调用，约 `:508-518`）对 `operations === undefined` 的 `host-infer.complete` 返回 true；`handleInferRequest` 的 `:527` 在 undefined 时也不限制 operation。实际 `packages/media/test/host-infer.test.mjs:115` 依赖缺省支持 complete（diarization）。
- 建议：统一契约：要么改注释为“缺省允许三个操作”，要么让缺省只声明 classify+embed 并让测试显式声明 complete（后者更符合显式最小授权）。

#### S-R4-15 [Low] macOS 签名脚本 `redact` 漏掉 `security set-key-partition-list -k <password>`，失败日志会泄漏临时 keychain 密码
- 证据：`scripts/release/sign-macos.mjs:45-58` 的 `redact` 只在参数前一个是 `-p`/`-P`/`--password` 时脱敏；`:81` 调用 `set-key-partition-list ... -k keychainPassword keychain`，若该命令非零，`run()` 的异常会把 `redact(args)` 拼进错误（`:45-52`），keychainPassword 明文进入 CI 日志。其它调用是临时 keychain 密码（非证书密码），故列为 Low。
- 建议：把 `-k` 加入敏感前导参数列表（或按位置脱敏），并加单测；更稳妥的是命令失败时只输出命令名与 exit code，不输出 args。

## Smell baseline（judgement call）

- `promotion/mod.rs`（约 2000 行）与其中重复的 `NewDecision` 构造仍是 J01/J03 已知 smell；W8 已以“热点重构风险”接受，本轮无新增证据，维持非阻断判断。
- `forget_task_data` 的静态 table 列表 / `ops_export` 的手写 JSON 投影与旧能力清单容易出现 Divergent Change：当 schema 新增 task 关联表时必须记得改这里（S-R4-02 正是该 smell 的具体后果）；建议以 schema/公共 helper 或集中常量维护（与 S-R4-02 同修）。
- `record_step_assessment`、`record_evidence_in_tx`、`record_receipt` 等长参数/长构造属 Data Clump 倾向，但本仓库既有写法且工具/测试已覆盖，非阻断。

## 正面核对（未发现问题的方面）

- 在本次读到的 `packages/{memory,media,contracts}/src` 与 `src` 中未发现新增业务 SQL、`child_process` spawn/exec（除既有的 `packages/media/src/infrastructure/media-worker` 进程监督基础设施）、`fetch`/HTTP 调用；未发现恢复旧 TS `MemoryService`/`MediaService` 领域实现、双写或生产 legacy/fallback 开关。
- `host-infer` 的父请求绑定改为 `InferReq.parentRequestId` 后，`handleInferRequest` 不再用 worker 帧的 `ctx.requestId/actor` 做身份（只从 host pending snapshot 取 hostCtx），`packages/media/src/infrastructure/media-worker/protocol.ts:275` 对必填 parentRequestId/操作名做了运行时校验；这是正确方向（遗留的 timer budget 问题见 S-R4-13，FORBIDDEN 清理见 S-R4-11）。
- 新增 promotion evidence / credit / evaluation 写入大多通过 `record_evidence_in_tx` 并位于源领域事务内；`credit`/`evaluation`/`verification` 的关键路径在 Immediate 事务中。仅发现 S-R4-04、S-R4-08、S-R4-12 的事务边界例外。
- 契约 golden 方面，`round4_golden.rs` 和 `schema.test.mjs` 的 zero-uncovered 注册存在且 W4 报告统计完整；本轮未重跑，不能替其盖章。

## 统计

| 严重度 | 数量 | ID |
|---|---|---|
| High | 3 | S-R4-01, S-R4-02, S-R4-03 |
| Medium | 9 | S-R4-04 ~ S-R4-12 |
| Low | 3 | S-R4-13, S-R4-14, S-R4-15 |
| 合计 | 15 | |

**总体结论：Standards 不通过（不可接受 as-is）。** S-R4-01/02/03 是安全/隐私/授权真实缺陷，必须先修；S-R4-04~12 的 Medium 至少需要修复或在最终验收报告逐项写明理由并给出证据。修复后建议至少重跑 `pnpm typecheck`、受影响 package 的 `node --test`（memory/media/contracts）与 `cargo test` 相关 integration 测试。