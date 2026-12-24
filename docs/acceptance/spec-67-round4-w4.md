# Spec #67 最终清零轮 Round 4 — W4 旧测试等价、golden 全覆盖与契约残留

- 日期：2026-12-25（Asia/Shanghai）。Tree tree-6883bd5484f59a94，task w4。
- 分支：r4-w4-tests-golden；worktree：.agents/worktrees/r4-w4-tests-golden；起点 adf8ce9。
- 合并 integration/spec-67-rust-core（合并时 tip 366f7d9，含 W1/W6/W7/W8）；合并提交 00395c1，之后修正提交 ceaed6f。没有 push、没有合 main、没有改 issue/label。
- 结论：**Issue #107 的 W4 全部条目完成；外部阻塞 = 0。** 矩阵 546/546 有处置（461 MIGRATED / 85 NA 明确理由 / 0 GAP）；contract golden 覆盖 617 samples + 96 enumValues，schema.test.mjs 全文件 zero-uncovered + 显式 runtime-only 豁免；round4_golden.rs 对全部 sample/enum 做 Rust 解码+逐字段严格回写断言；R3-S08/S09/S10 已修复并附新测试；旧媒体 golden/富输出逐字段差异已归档。

## 1. Issue #107 逐项结果

| Issue 条目 | 结果 | 证据 |
| --- | --- | --- |
| 从 e67fd9c 导出旧测试目录/标题清单，逐条 map 或 N/A+理由 | **完成** | docs/acceptance/spec-67-legacy-test-equivalence.md：546 行逐条矩阵；每行旧 file::title → MIGRATED 具名新测试或 NA — 理由。 |
| 计数（memory 218 / media 124）核对 | **完成（实测更正为 546）** | e67fd9c 实际导出：memory **422**（63 文件，422 个唯一标题）+ media **124**（23 文件）= **546**。旧 342/218 来自更早树；docs/architecture/memory-core-skeleton.md 曾写 memory 428（含新 6）= 旧 422，交叉吻合。矩阵/报告使用实测 546，不引用 218/342。 |
| 补缺失等价测试 | **完成本 W4 面** | R3-S08/09/10 新集成测试（§4）；contract golden 全覆盖新增 round4_golden.rs（617 samples/95 enums）；旧媒体 golden 字段/富输出报告（§3）。 |
| 旧媒体 golden/富输出 旧 vs 新逐字段对照并留 golden | **完成** | docs/acceptance/spec-67-media-legacy-golden.json：12 个旧 gold 资产 sha256 与 e67fd9c 全部一致；14 个共享 DTO 的 old/new added/removed/changed 字段全量列出；5 个工具旧/新 renderer 在同一 golden payload 上输出差异已冻结（§3）。 |
| 全量 contract golden：所有导出 DTO/request union/结果/enumValues | **完成** | golden/v1.json samples 307→**597**、enumValues 48→**96**；schema.test.mjs zero-uncovered 门覆盖全部 contracts 源文件；round4_golden.rs 对全部 617 samples + 95 个 Rust enum（TS-only 枚举 1 个）逐条断言。 |
| memory-promotion.ts / Task* 纳入 zero-uncovered | **完成** | schema zero-uncovered 遍历 packages/contracts/src/*.ts 全文件（含 memory-promotion.ts / memory.ts Task*），仅显式 RUNTIME_ONLY 豁免表跳过；promotion/Task* 所有 type/request action/enum 有 golden。 |
| 明确 runtime-only 豁免（函数字段仅 onProgress 等） | **完成** | schema.test.mjs 显式分类集合（§5.2），每类有理由，测试断言豁免名仍存在。 |
| R3-S08 analyze options/progress 双端 | **完成** | §4.1：共享 MediaAnalysisProgress Rust/TS、worker 用该类型发射、golden+equivalence+worker 事件往返；onProgress 函数字段文档化 runtime-only。 |
| R3-S09 versionId <id>@rN 回灌 | **完成** | §4.2：record-evidence/get-policy-state/list filters 接受并校验 revision；新测试 version_refs_from_policy_decisions_round_trip_into_promotion_inputs。 |
| R3-S10 recall 预算恰好占满 degraded | **完成** | §4.3：世界预测选择无条件执行；chars=64 与 tokens=17 恰满时 truncated + world-injection-budget-exhausted；测试已扩。 |
| F-10 剩余测试私有表直查（如涉及）顺手清 | **完成本 W4 相关** | W4 新增/修改的 Rust/TS 测试只读 golden JSON、走公共 Rust API/真实 napi/worker，不直查私有表；仓库其它既有直连测试归 W8（W8 已合入 e7cb888 的公共投影清理）。 |
| 全量验证与验收文档 | **完成** | 见 §6 实跑计数与本文件。 |

## 2. 旧测试等价矩阵（H-05 / B1）

### 2.1 导出与更正

- 旧实现固定点 e67fd9c：读取 packages/memory/test/*.test.mjs 与 packages/media/test/*.test.mjs 全部 86 个测试文件，抽取每个顶层 test(...) / it(...) 标题（含 describe 内）。
- 实测 **memory 422 + media 124 = 546**（memory 唯一标题 422 无重复；media 124）。ADR-0015 写的 342（memory 218/media 124）是过时数字；lead 已确认“546 以实测为准”。
- 矩阵 546 行编号连续；MIGRATED 行内列出全部命中的新测试 文件::测试名（Rust tests/...rs::fn，TS packages/.../test/...mjs::title），生成后已用 new-ts-tests.json / rust-tests.json 目录全量校验，无 MISSING 引用。
- 汇总：**MIGRATED 461（memory 352 + media 109）；NA 85（memory 70 + media 15）；GAP 0。**

### 2.2 处置口径（NA 不是“以后做”）

NA 的主要类别（每行矩阵有具体理由）：

- 旧 TS UI/client（memory views/feed/client 等）：随旧 TS 域删除；对应 Rust 管理端口 + 宿主适配器接缝测试（memory-host-switch / memory-policy-switch）覆盖；client.test.mjs 的 7 条旧浏览器测试仍保留在新 packages/media/test/client.test.mjs。
- 旧离线 eval/benchmark/growth-gate/gold 评估 harness（eval-suite、learning-loop-eval、media eval-gold 等）：非产品运行时；冻结账本 golden/reliability 由 Rust engine/retrieval/promotion 测试、当前性能由 perf 脚本覆盖；旧媒体 gold-set 文件原样保留并在 §3 校验。
- 旧 HTTP provider/凭据适配器（SiliconFlow embeddings/rerank、SystemOne HTTP、BackgroundLlmRuntime、provider runtime）：架构迁移后由显式 MemoryModels/HostInfer/MemoryDecisionModel 端口或 host 侧负责；Rust 侧行为由对应域 + napi 测试覆盖。
- 旧 TS 内部实现细节（service-decomposition 结构断言、旧 host 事件 hook、旧 session 文件恢复路径）：由 test/architecture-boundaries.test.mjs 与 Rust 域边界测试替代。
- 旧 speakers/diarization 服务测试（6 条）：旧 TS diarization 已删除，且 adf8ce9 契约树中 speakers/diarization 仍为 MEDIA_NOT_IMPLEMENTED。该能力及新 seam 测试由 **W3 r4-w3-media** 实现（W3 分支在合并前尚未进入 integration）；这是 W4 之外明确归属，不能用 fake/旧实现冒充等价。合并 W3 后请把这 6 条 NA 行更新为 W3 的具名新测试。

### 2.3 其它证据

- 旧/新媒体 golden 字段对照：见 §3。
- 旧冻结记忆账本（v9/v10）与 retrieval golden 仍由 Rust engine.rs / retrieval.rs 通过；本 W4 未改冻结数据。

## 3. 旧媒体 golden / 富输出逐字段对照（H-05 / B1）

文件：docs/acceptance/spec-67-media-legacy-golden.json（机器可读，22.7KB）。

- **旧 gold 资产**：docs/implementation/media/gold/ 下 12 个文件（gold-set-v1.json、gold-media.json、9 个 wav/mkv/srt 夹具等）逐个与 e67fd9c git blob sha256 比较：**12/12 identical**。
- **DTO 字段逐项 diff**：对旧 packages/media/src/contracts.ts 与新 packages/contracts/src/media.ts 中 14 个共享公共结果/嵌套 DTO（MediaOpenResult, MediaOverviewResult, MediaReadResult, MediaSearchResult, MediaInspectResult, MediaReadItem, MediaSearchHit, MediaSearchCoverage, MediaTaskSummary, MediaSearchLimits, MediaReadLimits, MediaOverviewLimits, MediaSearchWeights, MediaSearchRetrieval）分别列 addedFields / removedFields / changedFields(oldType→newType) 与 oldFields/newFields 数。示例：MediaOpenResult old 20 → new 10 字段，新增 sourceKind,coverageUnknown，删除 contractVersion,ok,tool,container,streams,probe,source,analysis,coverage,sourceState,tasks,next（12），indexing 类型收窄为 MediaIndexingState。完整列表见 JSON（不隐藏差异）。
- **富输出 renderer 对照**：用真正的旧实现输出（e67fd9c built packages/media/dist/tools.js）与新 packages/media/src/tools.ts 在同一份 5 个 golden payload（MediaOpen/Overview/Read/Search/InspectResult + ok:true）上分别执行 output.render({}, payload)；old/new blocks 原样冻结在 JSON。结果：5/5 均不同，属已接受的 L-01 输出形状变化（旧 payload 更富，含 streams/coverage catalog/analysis 等；新 v1 契约精简为 coverage summary 等）。明确记录差异，不宣称旧富输出逐字等价。

## 4. R3-S08 / R3-S09 / R3-S10

### 4.1 R3-S08 — analyze 第三参 / progress 双端

- 新增 Rust 共享 DTO dsh_copilot_contracts::media::MediaAnalysisProgress { taskId, kind, status, progress: f64, stage }（crates/dsh-copilot-contracts/src/media.rs，camelCase + deny_unknown_fields），与 TS MediaAnalysisProgress 同形。
- crates/dsh-copilot-media-worker/src/server.rs 的 emit_analysis_progress 改为构造该契约类型并 serde_json::to_value 后发事件（不再 hand-rolled json!）。
- crates/dsh-copilot-media-worker/tests/media_rpc.rs 的 media_admin_analyze_emits_credited_progress_events_when_the_host_supplies_a_job_id 对每个 event 做 MediaAnalysisProgress 反序列化+再序列化逐字段相等断言。
- 合同 golden：MediaAnalysisProgress sample 进入 golden/v1.json，round4_golden.rs 断言；TS schema test 校验键集。
- MediaAnalysisAdminOptions 唯一字段 onProgress: (progress)=>void 是函数，列入 schema.test.mjs 的 RUNTIME_ONLY_CALLBACK_OPTIONS；可序列化 progress payload 已是双端共享契约（不再 TS-only）。
- 既有 TS rust-media-administration.test.mjs 的 progress 回调测试继续覆盖 host 通道（kind=light_analysis、taskId 前缀、最终 status=complete/progress=1）。

### 4.2 R3-S09 — <id>@rN versionId 回灌

实现（crates/dsh-copilot-memory-core/src/promotion/mod.rs）：

- resolve_version_ref 接受裸 commitment id 或 @r<revision>：@rN 必须指向真实存在的 revision；写路径（record-evidence）要求 N 是最新 revision，否则 MEMORY_INVALID_TRANSITION；未知 record/revision → MEMORY_NOT_FOUND。
- 读路径（get-policy-state）接受任一存在的 revision（现行状态 + canonical id）；不存在返回 None。
- list-evidence / list-decisions 的 memoryVersionId filter 对 @rN 归一到 canonical 裸 id 后查询。
- 存储/审计仍写 canonical 裸 commitment id；幂等重复证据用旧 @rN 重放时先按 dedupe key 命中 duplicate（不因旧 revision 报 stale），新证据必须指向最新 revision。
- 新测试 crates/dsh-copilot-memory-core/tests/promotion.rs::version_refs_from_policy_decisions_round_trip_into_promotion_inputs：首条证据的 toVersionId=mem_version-ref@r2 回灌第二条 record-evidence 并成功 promoted_to_established；fromVersionId=@r1 作为 stale 写被拒；@r999/unknown id → MemoryNotFound；@rN get-policy-state 成功；list filters 成功；duplicate 使用旧 @rN 仍幂等。

### 4.3 R3-S10 — recall 预算恰好占满仍报告世界预测 degraded

- crates/dsh-copilot-memory-core/src/recall.rs::execute_recall：移除 if used_chars < max_chars && used_tokens < max_tokens 的短路；世界预测选择总是执行，放不下的 selected predictions 一律置 world_budget_truncated → truncated=true + degraded 含 world-injection-budget-exhausted（不再静默丢弃）。
- world_governance_round3.rs::recall_budget_is_shared_between_memory_items_and_world_predictions 扩展两种“恰好占满”：字符预算（max_chars=item_chars-1=64，trim 后 used_chars==64）与 token 预算（max_chars=item_chars+3=68，used_tokens==17 而 used_chars<max）。断言 items=1、world_predictions=None、used 恰满、truncated、degraded 含 world-injection-budget-exhausted。
- 测试红→绿：未修时红（line 553 断言失败），修后两用例均绿（§6）。

## 5. Contract golden 全覆盖（H-1 / R3-S05）

### 5.1 覆盖

- packages/contracts/golden/v1.json：samples **307 → 597**（+290；合并后含 W1/W8 的 tombstone/step-assessment/autonomy-feed 新 DTO）；enumValues **48 → 96**；versions.memory=2 不变。新增样本全部经过 TS schema + Rust 严格往返校验。
- packages/contracts/test/schema.test.mjs 重写 zero-uncovered 门：遍历 src/*.ts 所有导出 interface/type；每个非 runtime-only 声明必须有直接 sample / request action <Base>.<action> sample / enumValues。6 个测试全绿。新增测试还断言：每个 string enum alias 都在 enumValues；每个导出 host request union 的每个 action 都有 <Base>.<action> sample（含 grouped action confirm|reject 等展开）；all action sample 的 action 字段与后缀一致。
- crates/dsh-copilot-contracts/tests/round4_golden.rs（新）：rust_round4_every_golden_sample_round_trips_through_its_contract_type 对全部 617 samples 做 serde_json::from_value::<RustDto> → to_value 严格相等（仅 JSON 数字表示做 1==1.0 语义，见下）；rust_round4_every_golden_enum_variant_matches_the_rust_contract 对 95 个有 Rust 类型的 enum 全变体逐项序列化比对（第 96 个 MemoryControlPauseKind 是 TS-only alias，Rust 存 String）。registry 断言保证 golden 和断言集合双向相等（不漏/不多）。
- MemoryBackgroundJobTombstone / MemoryBackgroundTombstoneReport / MemoryMaintainResult.background-tombstones（W1/W8 合入）也补进了 round4 registry；MemoryMaintainAction Rust 枚举新增 BackgroundTombstones，golden enumValues 7 值；解决合并后重复 JSON key。

### 5.2 Runtime-only 豁免（schema.test.mjs 显式集合，测试断言所有豁免名仍存在）

- service/module 方法接口：MemoryModule、MemoryAdministration、MemoryModelOrchestration、MemoryBackgroundQueue、MemoryDecisionModule、MemoryCreditModule、MemoryEvaluationModule、MemoryVerificationModule、MemoryPromotionModule、MemoryDerivedModule、MemoryPolicyModule、MemoryWorldModule、MemoryDecisionModel、MediaModule、MediaAdministration、Reconnaissance、MemoryTransferStream。
- host port 接口（函数实现，不序列化）：Clock、Ids、StoreFactory、SessionEvents、MediaInputs、HostInfer、MemoryModels、OutboundPolicy、PublicationGate、AttachmentSink、MediaAnalyzers、VerificationCommands。
- worker runtime 类型（内部 handle/event/state；帧有单独 CBOR golden）：MediaWorker、MediaWorkerState、MediaWorkerBuildInfo、MediaWorkerReady、MediaWorkerJobEvent、MediaWorkerRequestOptions、MediaWorkerCancelTarget、MediaWorkerCredit、MediaWorkerPullOptions、MediaWorkerExitInfo、MediaWorkerSnapshot。
- callback options：MediaAnalysisAdminOptions（仅 onProgress 函数字段；progress payload 本身是共享 DTO 已覆盖）。
- TS-only utility alias：JsonValue、RetryableDomainErrorCode、DecisionState、DecisionClosedValue、DecisionObservedValue。
- manifest metadata：ContractManifest、ContractVersions（由 manifest.test + Rust manifest test 覆盖，非逐调用 DTO）。
- TS-only adapter shapes：MemoryRecallRequestWithReceipt（receipt context 在 native call 前剥离，两个 half 各自有 golden）、MemoryMediaRefSearchResult（host convenience wrapper over MemoryPolicyResult {hits,total,truncated}）。

### 5.3 Golden 生成时抓到的真实漂移（不是放宽测试）

| 漂移 | 处置 |
| --- | --- |
| Rust ConflictOutcome 用 rename_all=lowercase 输出 noconflict，而 TS/hand-written storage code 用 no_conflict（deserialize 必失败）。 | Rust 改 rename_all=snake_case；golden/enum 测试通过。 |
| Rust IdPrefix 缺 TS 新前缀 15 个（space/member/mref/control/reflect/obs/page/pagerev/wrule/wpred/ent/eal/emg/wexp/wconf）。 | Rust 枚举补全；enumValues 96 中 IdPrefix 全变体通过。 |
| TS WorldPredictionSelectionOptions / WorldStateCardOptions 残留 now?: string，Rust deny_unknown_fields 拒绝（TS 无任何调用者传 now）。 | 删除 TS now；时间只能由注入时钟提供（Rust 已用 runtime.clock），调用者无法伪造时间。golden samples 同步更新。 |
| Rust MemoryMediaRefSearchHit.recordRefs 有 skip_serializing_if = Vec::is_empty；golden 的 [] 回写时键被省略。 | sample 改用非空 recordRefs: ["record-1"]。 |
| 生成的新 f64 字段值是整数字面量 1，Rust f64 回写为 1.0。 | 保留原 golden 数字 lexeme（splice 而非全量 JSON.stringify，防旧 1.0 被塌缩）；仅对 159 个 float 字段的 37 个样本把值改成非整数字面量（如 1.5），其它原样保留；strict assert_eq 继续。 |
| 新 MediaAnalysisProgress 旧为 TS-only 手写 json!，无 Rust 类型。 | 见 §4.1：shared Rust type + worker 使用。 |

## 6. 验证（本 worktree、合并后的最终树）

环境：Windows win32-x64 / Niubash，Node v26.14.0，pnpm 12.25.1，cargo/rustc 1.100.1，CARGO_BUILD_JOBS=2、RUST_MIN_STACK=33554432。

| 命令 | 结果 |
| --- | --- |
| pnpm typecheck | exit 0（contracts build+typecheck、root tsc、memory/media typecheck） |
| CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test | exit 0；Node 4 个汇总 16+16+46+62 = **140 pass / 0 fail / 0 cancelled / 0 skipped**（contracts 16、其余为 architecture/release/memory/media 套件；含 native addon 与 media worker release 构建） |
| CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo | exit 0；**44 个 test-result 块，212 passed / 0 failed / 0 ignored**（contracts（含 round4_golden 2 条） + memory-core + media-worker 全量） |
| cargo test --manifest-path crates/dsh-copilot-contracts/Cargo.toml --offline --test round4_golden（合并后） | exit 0；2 passed（617 samples + 95 enums registry 双向相等） |
| node --test packages/contracts/test/schema.test.mjs | 6 passed / 0 failed |
| 专项：cargo test ... --test promotion version_refs_from_policy_decisions_round_trip_into_promotion_inputs | exit 0；1 passed（实现后绿） |
| 专项：cargo test ... --test world_governance_round3 recall_budget_is_shared_between_memory_items_and_world_predictions | 红（未修时 chars 恰满断言失败）→ 绿 1 passed |
| 旧矩阵引用完整性 | 生成时验证 546 行所有 refs 存在于本树新测试目录；无 MISSING |

注：合并后为释放磁盘空间清理了本 worktree 的 cargo target/，随后全套重编。D 盘一度 100%，清理后恢复；未动其它 worktree/用户文件。

## 7. 变更文件（主要）

- Contracts：packages/contracts/golden/v1.json、packages/contracts/test/schema.test.mjs、packages/contracts/src/memory-world.ts、crates/dsh-copilot-contracts/src/{media.rs,memory_world.rs,ports.rs}、crates/dsh-copilot-contracts/tests/round4_golden.rs（新）。
- Memory core：crates/dsh-copilot-memory-core/src/{promotion/mod.rs,recall.rs}、crates/dsh-copilot-memory-core/tests/{promotion.rs,world_governance_round3.rs}。
- Media worker：crates/dsh-copilot-media-worker/src/server.rs、crates/dsh-copilot-media-worker/tests/media_rpc.rs。
- Docs：docs/acceptance/spec-67-legacy-test-equivalence.md、docs/acceptance/spec-67-media-legacy-golden.json、本文件。
- 未触碰：.local/、用户未跟踪文件、其它 worktree（含 spec-37）、issue/labels/main。

## 8. 外部阻塞 / 需要 lead 的事项

- **外部阻塞 = 0**（W4 范围不需要证书、用户裁定或未提供凭据）。
- 需 lead：把本分支合入 integration/main；若 W3 随后合入，请把矩阵中 6 条 speakers/diarization NA 行更新为 W3 新 seam 测试名（理由已写明 W3 归属）；若其它分支再改 contracts DTO/枚举，schema.test.mjs 会直接报 uncovered（需同步 golden + round4_golden.rs）。
- 已知接受项（非 W4 引入，按 L-01/最终验收记录）：旧媒体富输出/工具 DTO 形状较旧实现精简（字段 diff 已冻结在 legacy golden JSON）；旧 TS UI/eval harness/HTTP provider 适配器删除（矩阵 NA 逐条理由）。

