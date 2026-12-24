# Spec #67 补齐轮 3 — golden/双端等价补齐与测试私有表断言清理（#91，H-1 / F-10）

- 日期：2026-12-24（Asia/Shanghai）
- 分支：`g3-golden-hygiene`；worktree：`.agents/worktrees/g3-golden-hygiene`；从 `integration/spec-67-rust-core` @ `e501f89` 切出。
- 对应 issue：#91（验收契约，Part of #87）。
- 范围：H-1 中列出的 decision/credit/evaluation/verification 新契约面，以及 F-10 点名的三个测试文件。没有恢复旧 TS 领域实现、没有生产回退开关、没有双写、没有改 schema 版本、没有关闭 issue / 改标签 / push / 合并。
- 结论：**#91 列出的 four `Memory*Request` 每个 action、four `Memory*Result` 聚合、四域嵌套 DTO/枚举与点名的 richer variant 均已有 golden + 双端断言；过程中发现并修复了 3 类真实 wire 契约漂移；F-10 点名的三个测试文件已无直接 SQLite SQL 断言，全部改走公共投影或公共行为。** 整个 contracts 仓库仍有本票未列出的域没有 golden 覆盖，见 §5，不宣称全仓库 0 缺。

## 1. 已交付的真实能力

### 1.1 Golden 覆盖（`packages/contracts/golden/v1.json`）

- 基线 `samples` 125 条 → 当前 **302 条**（新增 **177 条**；原有 125 条内容由测试保护，未被改写）。
- 新增 **`enumValues`**：**48 个 unit enum 类型、195 个变体值**（并非只取一个代表值；每个变体的 Rust serde 输出与 TS 字面量/常量数组逐项比对）。
- 四个新域的 Rust contract 类型全量纳入：
  - decision：全部结构体/DTO；request union **9 个 action** 各一条。
  - credit：全部结构体/DTO；request union **13 个 action** 各一条。
  - evaluation：全部结构体/DTO；request union **22 个 action** 各一条。
  - verification：全部结构体/DTO；request union **12 个 action** 各一条。
  - 合计：四个域 `pub struct/enum` **172 个类型**（118 struct、54 enum）全部被覆盖；其中已有代表样本 7 个保持原样，新增 171 条（111 个 struct 样本 + 56 个 action 变体 + 4 个 untagged 枚举变体）。
- 4 个 untagged 枚举的每个 JSON 分支都有样本：`RecallCredibleIntervalInput.pair`/`.object`、`CriterionReplicate.number`/`.detail`。
- 点名的 richer variant / 新增补充样本（6 条）：
  - `MemoryReflectResult`：`mode=background`、`trigger=background`、`status=completed`、降级 `llm-runtime-unavailable`。
  - `MemoryMaintainResult.background-retention`：action=`background-retention`，带完整 `background` 摘要（TTL/上限/清理计数）。
  - `MemoryPolicyRequest.media-ref-record`：action=`media-ref-record`，带 `recordId`/`recordVersion`/`kind`/`limit`。
  - `MediaAnalysisAdminRequest.speech`：`action=rerun`、`target=speech`、更丰富的 `input`（`confirm/language/progress`）。
  - `MediaAnalysisProgress`：TS 宿主回调 payload（`taskId/kind/status/progress/stage`）；**Rust contracts 没有同名结构体，仅 TS 侧 schema 断言**，见 §5。
  - `MemoryMediaRef`：新增的公共 `sensitivity` 投影样本（见 §1.3）。

### 1.2 双端断言（`packages/contracts/test/schema.test.mjs` + `crates/dsh-copilot-contracts/tests/equivalence.rs`）

TS `schema.test.mjs` 从原来的单文件简单字段正则改为：

- 解析 `export interface` / `export type`，支持 `extends`、`Omit<Base, 'k'>`、单行接口、union request 变体、字面量/常量数组枚举。
- 每个非点号 sample 必须与对应 TS interface 的**全部字段**完全相等（保留 `runtimeOnlyFields` 例外与旧有严格度）；点号 request 样本必须匹配 union 中同 action 的精确字段集合；untagged 分支按 JSON 形状校验。
- 新测试保证：四个新域的每个导出 DTO 都有 golden（0 uncovered）；每个 request union 的 action 集合与 golden 样本 action 集合完全一致；`enumValues` 与 TS 枚举字面量/常量数组完全一致；richer variant 的语义键值正确。
- Rust `equivalence.rs` 新增 3 个测试：`rust_round3_domain_dto_samples_match_golden`（172 类型 / 178 条样本逐条 `assert_sample`：反序列化 + 再序列化严格等于 golden）、`rust_round3_unit_enum_variants_match_golden`（48 枚举全变体）、`rust_round3_richer_variants_match_golden_samples`（6 条 richer/补充样本及语义断言）。
- 没有放宽严格度：Rust 仍要求反序列化后再序列化与 golden 完全 `==`；TS 仍要求样本键集等于 interface 字段全集（含可选字段）。对 `skip_serializing_if` 的可选字段，样本显式给出 `Some` 值以走全键路径；聚合结果样本是“全部可选分支都 populated”的形状超集，不是某一次真实调用的输出。

### 1.3 发现并修复的真实契约漂移（不是放宽测试）

| 漂移 | 处置 | 证据 |
| --- | --- | --- |
| `DecisionRunFilter` / `CalibrationStateFilter`：Rust camelCase 输出 `questionType`，TS 与旧 host 传的是 `type`。Rust 对未知字段 `deny_unknown_fields`，TS 的 `list-runs`/`list-calibration` filter 会反序列化失败。 | Rust 字段保留 `question_type` 名称，serde 显式 `rename = "type"`；其他 `type` 字段早已同样 rename。 | `crates/dsh-copilot-contracts/src/memory_decision.rs`；golden `DecisionRunFilter`/`CalibrationStateFilter`；`schema.test.mjs`。 |
| `replayOK`/`resetOK`：TS 用大写 OK，Rust 默认 camelCase 为 `replayOk`/`resetOk`；影响 `RecallEffectInput`、`RecallEffectEvidence`、`CounterfactualRunInput`、`CounterfactualRun` 的输入/输出 wire 键。 | Rust 对这 8 个字段显式 serde rename 为 `replayOK`/`resetOK`；TS 不改。 | `crates/dsh-copilot-contracts/src/memory_credit.rs`；golden credit 样本键集；Rust 等价测试。 |
| TS `RecallCredibleInterval` 带 `level?: number \| null`，但它只作为输入联合的成员被使用；规范化输出 `RecallEffectEvidence.ci` 与 Rust 输出 `RecallCredibleInterval` 都没有 level，且 Rust 拒绝未知 level。 | TS `RecallCredibleInterval` 收窄为 `{low,high}`（对齐 Rust 输出）；输入联合改为 `[low,high] \| {low; high; level?: number\|null}`，输入仍接受 level（行为不变）。 | `packages/contracts/src/memory-credit.ts`；golden `RecallCredibleInterval`/`RecallEffectEvidence` 与 untagged 分支样本。 |
| TS 用内联形状而 Rust 有具名类型：`RecallUseEvidence`、`CounterfactualEffectEvidence`、`CounterfactualCi`、`MemoryValuePosteriorThresholds`。 | TS 新增导出别名/接口并让现有字段引用它们；纯类型重构，无运行时改动。 | `packages/contracts/src/memory-credit.ts`；`enumValues` 与对应 golden 样本。 |

`DecisionInput`/`DecisionRun` 的 `state`、`predicted`/`observed` 以及 `MemoryCreditResult` 等聚合的全部可选字段均被样本实际覆盖；没有发现其他新四域键名漂移。

### 1.4 F-10：私有表 SELECT 断言 → 公共投影

```
packages/memory/test/memory-background-jobs.test.mjs   (原 SELECT reflection_episodes/consolidation_artifacts 计数与 mode/trigger)
crates/dsh-copilot-memory-core/tests/acl_hooks.rs       (原 SELECT media_refs.sensitivity)
crates/dsh-copilot-memory-core/tests/background_jobs.rs (原 db_count / reflection_episodes / consolidation_artifacts / memory_envelopes SELECT)
```

- **acl_hooks.rs**：`media_refs.sensitivity` 改为断言公共 `MemoryPolicyResult.media_refs[*].sensitivity`。为让该内部不变量可经公共读接口验证，Rust `MemoryMediaRef` 与 TS `MemoryMediaRef` 新增可选 `sensitivity` 字段，`StoredRef` / `SELECT_COLUMNS` / `ref_from_row` 从现有列读取并投影（只读新增字段，不写库、不改写入路径）。golden `MemoryMediaRef` 覆盖。
- **background_jobs.rs**：
  - 删除 `db_count` 辅助与 `rusqlite::Connection` import；`_path` 仅保留 `open` 返回值绑定，不再打开独立连接。
  - `consolidation_artifacts`：用公共 leased pass 重放验证 `created=false`、同一 `artifactId`、存储的 summary/model/`llmCalls`；模型失败后重试 `recovered.created=true`、非法逐字输出被拒后同 lease 有效重试 `after_invalid.created=true` 且新摘要生效 → 证明失败/拒绝未留下可重放半成品；lease 过期回收后再次执行 `created=false` 同 artifactId。
  - `reflection_episodes`：保留公共 `reflect_background_local` 重放同一 episodeId；再通过 `engine.derived(MemoryDerivedRequest::Reflect { triggerRef: "background:<jobId>" })` 读取已持久 episode，断言同一 episodeId、`mode/trigger=background`、`status=completed`。`background_jobs` 内部表 `job_id` 列没有公共输出字段，未再直接断言该列（联动通过 triggerRef 取值读回间接验证，风险见 §5）。
  - `memory_envelopes`：保留期扫描后用 `MemoryGovernRequest::GetEnvelope { id: "env_ret" }` 公共 governance 视图断言 envelope 仍存在且 id 正确，不再数表。
- **memory-background-jobs.test.mjs**：删除 `node:sqlite`/`DatabaseSync` import 和只读直连；用 `module.reflect({ query, scope: taskScope, triggerRef: 'background:' + reflect.id })` 经公共 derived 投影读回持久 background episode（同 episodeId、mode/trigger=background、completed、derived=true/evidence=false/active=false）；artifact 持久性通过完成的公共 background job 的 `result.artifactId`/`created=true` 断言。JS 公共接口没有列 consolidation artifact 的读方法，因此该文件以 queue 公共投影替代表计数（见 §5 残余）。
- 点名的三个文件内 **没有保留任何私有表 SELECT / 存储层故障注入例外**：能走公共行为的全部改走公共接口。仓库其他测试仍有直接 SQLite（例如 `memory-derived.test.mjs`、`memory-core-retention/retrieval.test.mjs`、`memory-core-world.test.mjs`、media worker 的存储测试；`review_round2_runtime.rs` 的 rollback SQLite trigger 故障注入）——不属于 #91 点名的 F-10 三文件，未在本轮清理；rollback trigger 是真正的存储层故障注入例外。

## 2. 改动文件

- `packages/contracts/golden/v1.json`：+177 samples、新增 `enumValues`（48 枚举 / 195 变体）。
- `packages/contracts/test/schema.test.mjs`：TS schema helper 扩展与 5 个严格测试。
- `crates/dsh-copilot-contracts/tests/equivalence.rs`：3 个 round-3 双端/枚举/richer 测试（10 tests 总计）。
- `crates/dsh-copilot-contracts/src/memory_decision.rs`：filter 的 `type` wire rename。
- `crates/dsh-copilot-contracts/src/memory_credit.rs`：`replayOK/resetOK` wire rename。
- `crates/dsh-copilot-contracts/src/memory.rs`：`MemoryMediaRef.sensitivity` 公共只读投影。
- `packages/contracts/src/memory-credit.ts`：具名别名/接口、CI 输入联合修正。
- `packages/contracts/src/memory.ts`：`MemoryMediaRef.sensitivity` TS 字段。
- `crates/dsh-copilot-memory-core/src/policy/media_refs.rs`：投影列增加 sensitivity。
- `crates/dsh-copilot-memory-core/tests/acl_hooks.rs`、`crates/dsh-copilot-memory-core/tests/background_jobs.rs`、`packages/memory/test/memory-background-jobs.test.mjs`：F-10 断言改公共接口。
- `docs/acceptance/spec-67-followup-g3-golden-hygiene.md`（本文件）；`docs/acceptance/spec-67-code-review-round-2.md` 顶部加本轮指针（历史原文保留）。

## 3. 实跑验证（本 worktree、最终树）

环境：Windows win32-x64；Node v26.14.0；cargo/rustc 1.100.1；`CARGO_BUILD_JOBS=2`、`RUST_MIN_STACK=33554432`。以下命令均为实际运行、非转抄：

| 命令 | 结果 |
| --- | --- |
| `pnpm typecheck` | **exit 0**（contracts build + contracts typecheck + root tsc + memory/media typecheck） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` | **exit 0**；Node 条目 **113 pass / 0 fail / 0 cancelled / 0 skipped**（contracts 15、architecture-boundaries 11、memory 36、media 51），并成功完成 memory native addon release 与 media worker release 构建 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` | **exit 0**；**38 个 test-result 块，173 passed / 0 failed / 0 ignored**（contracts equivalence 10；memory-core 与 media-worker 全量通过）。注：首次全量 cargo 运行在编译 `skills` 测试时因系统内存压力 mmap rlib 报 `os error 1455`（E0786），非测试断言失败；未改代码，随后原样重跑完整 `pnpm test:cargo` 成功，以上计数来自成功的那次。 |
| `cargo test --manifest-path crates/dsh-copilot-contracts/Cargo.toml --offline --test equivalence` | **10 passed / 0 failed / 0 ignored**（含新增 3 个 round-3 测试） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 cargo test --manifest-path crates/dsh-copilot-memory-core/Cargo.toml --offline --test acl_hooks --test background_jobs` | **exit 0**：acl_hooks 4 passed、background_jobs 6 passed，0 failed |
| `node --test packages/contracts/test/schema.test.mjs`（red → green 阶段） | 先红：新 coverage/action 测试失败于旧 golden；最终 **5 passed / 0 failed** |

红-绿记录：先只改测试（`schema.test.mjs` 新 coverage/enum/action 测试 + `equivalence.rs` round3 断言）——TS 2 失败（0 uncovered/action coverage），Rust 2 失败（`golden sample DecisionTokenUsage is missing`、`golden enumValues is missing DecisionQuestionType`）；补样本/实现后转绿。过程中 TS 测试真实抓到上述 wire 键漂移后才修 DTO。

### 3.1 合并最新 integration 后复验（最终分支树）

- 合并 `integration/spec-67-rust-core` 当时最新 tip `d6434b6`（带入了 `g3-host-auth-repro` 的 media host 路径规范化修复、其验收文档与新的 host-auth-repro 测试）；**无冲突**，merge commit `f4d1774`。
- 在合并后的树上原样重跑：
  - `pnpm typecheck` → **exit 0**。
  - `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` → **exit 0**；Node 条目 **118 pass / 0 fail / 0 cancelled / 0 skipped**（contracts 15、architecture-boundaries 11、memory 36、media 56 —— media 较合并前 +5 来自合入的 host-auth-repro 测试）。
  - `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` → **exit 0**；**38 个 test-result 块，173 passed / 0 failed / 0 ignored**。
- 本轮只改 contracts/memory/docs 与三个 F-10 测试文件；合入的 media host 修复与测试按 integration 原样保留并通过。

## 4. 残余风险 / 未达成（明确不做夸大）

1. **不是全 contracts 面 0 缺**：本轮保证的是 #91 列出的 decision/credit/evaluation/verification 四域 + 点名 richer variants。全仓库仍缺：memory-derived（含所有 Observation/Page/Reflection 类型，除本轮补的 `MemoryReflectResult` 一条）、memory-world/conflict（数十类型）、background/outbox、memory policy/spaces/quality、media 剩余请求/枚举/admin 细节、core/ports/portability/worker 与 MemoryModule 的旧面样本。审计脚本（未入库的一次性扫描）报告仍有约 140 个导出 interface + 56 个导出 type alias 没有 golden（其中部分是 TS-only host port/函数接口，本不应做 JSON sample）。不能把 H-1 读成整个仓库已 fully covered。
2. **`analyze` 第三参**：`MediaAdministration.analyze(input, ctx, options?: MediaAnalysisAdminOptions)` 的第三参含 `onProgress: (progress) => void` 函数，无法 JSON golden；Rust contracts 也没有 `MediaAnalysisAdminOptions`/`MediaAnalysisProgress` 类型。已补：更丰富的 `MediaAnalysisAdminRequest.speech` 样本（含 input），以及 TS-only `MediaAnalysisProgress` 样本；Rust worker 在 `server.rs` 里以 `json!({taskId,kind,status,progress,stage})` 发出同形状事件但没有共享契约类型，因此该进度 payload **没有双端等价断言**；函数参数本身不覆盖。
3. **`MediaAnalysisProgress` 为 TS-only 样本**：只受 TS schema 测试保护，Rust `equivalence.rs` 没有同名类型；已在 §1.1/上条标注，不计入 172 个 Rust 类型。
4. **聚合样本是形状超集**：`MemoryDecisionResult`/`MemoryCreditResult`/`MemoryEvaluationResult`/`MemoryVerificationResult` 等按全键规则把所有 optional 分支都 populated；它们验证字段存在/类型/嵌套 wire 形状，不代表某次真实调用的可同时达到的组合。运行时对 skip/omit 的省略行为仍由既有领域测试与此次新增的公共行为测试覆盖。
5. **F-10 残余**：(a) 公共 API 没有 listing consolidation artifacts 的读接口，JS 测试的 artifact 持久性以公共 completed job 的 result 投影断言；Rust 测试以公共重放 created/id/summary 行为断言，已不再直接计数私有表；(b) `reflection_episodes.job_id` 列没有公共投影，原列值断言删除，只能经 `triggerRef="background:<jobId>"` 读回 episode 间接验证联动；(c) 三个点名文件外的旧测试仍有私有表读取（见 §1.4），未宣称全部清理。
6. **生产行为变化边界**：除修复 DTO wire 键（实际 bug）与新增 `MemoryMediaRef.sensitivity` 可选公共投影字段外，没有改变领域决策/存储写入/策略。新增的 sensitivity 字段会出现在 media ref 的 Rust 序列化输出中（TS 声明为可选），属于 additive public projection，不是回退开关或旧 TS 实现。
7. **未做**：未 push、未合并到 integration、未关闭 issue/改标签；跨平台（Linux/macOS/其它 Node）与真实 DSH UI 验收不在本轮范围；未重新跑真实模型/whisper smoke；Phase/性能基准未重跑。
