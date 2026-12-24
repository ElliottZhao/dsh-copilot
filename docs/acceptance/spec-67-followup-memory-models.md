# Spec #67 follow-up — MemoryModels 编排与任务经验归位（H-03 / M-01）

- 日期：2026-12-24
- 分支：`g-memory-models`（从 `integration/spec-67-rust-core` `47b2461` 切出；实现提交 `a103d9b`，去重细化 `b4c684a`）
- 范围：H-03（默认 `MemoryModels` 抽取/embedding/rerank 编排、后台生产入队、napi `extract_candidates`）与 M-01（stopReason→outcome 分类、任务经验 lineage）。
- 结论：**H-03 的编排/入队主链与 M-01 已落地并有 Rust/真实 addon 测试；未把巩固/反思业务内容或内置外部模型供应商冒充为完成。**

## 1. 落地结构

| 层 | 改动 | 职责 |
| --- | --- | --- |
| Rust contracts `memory.rs` | `MemoryCaptureRequest/Result`、`MemoryGovernRequest::RecordTaskRun`、`TaskRunInput` | 领域原生 DTO；宿主只提交已观察到的事实。 |
| Rust `model_orchestration.rs` | envelope 投影、来源文本有界构造、候选严格校验/去重、生产任务入队 | 何时调用模型、发给模型什么、哪些模型输出可成为候选均由 Rust 决定。 |
| Rust `engine.rs` | `extract_candidates_with_models`、`capture_with_models` | 取消/截止时间与 15s 模型预算；先读取 envelope/现有候选，模型结果仅经正常治理写入 candidate；确定性派生 ID 使后台重试不重复。 |
| Rust `napi_bridge.rs` | `NapiModels::extract_candidates` 调用宿主回调；napi `extract_candidates` / `capture` | `extract_candidates` 不再返回 Unsupported；回调只承载模型结果，不持久化。 |
| Rust `ingest.rs` + `model_orchestration.rs` | `session_log` envelope 与 capture / consolidate / reflect 三个 pending job 同事务入队 | 捕获可立即被处理；巩固/反思 job 是真实持久意图，未被假标完成。 |
| Rust `governance/task_runs.rs` | 精确成功词表（trim + ASCII lowercase：complete/completed/success/succeeded/end_turn/end-turn）→ outcome；rootSessionId/rootTurn 等 lineage 在 Rust 推导 | 空摘要 fallback、sourceKind/trust、负向候选的 failure_modes 均由领域决定。 |
| TS contracts `memory.ts` | 新 DTO 与 `MemoryModelOrchestration` 接口、`record-task-run` 联合项 | 薄 DTO 对齐，共享 schema 仍只含本地类型导入。 |
| TS `napi-memory-module.ts` | `extractCandidates`/`capture`、模型操作 `extract` 路由 | 仅翻译 DTO、CallCtx、AbortSignal、取消 token；无领域规则。 |
| TS `memory-lifecycle.ts` | 子代理结束只发送 `TaskRunInput` raw facts 到 `record-task-run` | 删除 TS 的 SUCCESS_STOP_REASONS/outcome 分类与 lineage/rootTurn 构造。 |
| TS `model-background.ts` + `index.ts` | 有宿主 `MemoryModels` 时，默认插件定时执行有界 capture-only pass；只 claim `capture` | 调度在宿主，重试/租约/幂等/抽取校验/治理在 Rust。 |

## 2. H-03 当前语义

- 默认插件注入 `MemoryModels` 时：ingest 完成 session turn 后，Rust 队列中的 capture job 由宿主调度器 claim；Rust 读 envelope、构造提取请求、调用模型、校验输出并以候选写入，之后由既有治理确认。自动 recall 绝不自动确认。
- 默认插件在仅提供 `models` port 时也启用默认 embedding space（`BAAI/bge-m3`, 1024）与默认 deep rerank 边界，仍由既有 Rust `recall_with_models` 驱动 embedding/显式 deep rerank；host 可显式传 `embedding`/`rerank` 覆盖。
- `consolidate` 与 `reflect` 已在生产 ingest 中持久入队（payload 指向 envelopeId），但默认调度器只 claim `capture`，这两类保持 `pending`。完整的巩固/反思领域行为属于 C-01，本轮未实现，不声称达成。
- 模型失败/超时/取消作为明确 DomainError 上报队列；不写入半个候选。候选校验拒绝空内容、超长、secret-like、非法置信度、已有候选重复、输出内重复和超出上限；`rejected` 计数可观测。
- 不内置外部模型供应商或凭据获取/HTTP 传输：按 ADR-0015，`MemoryModels` 是宿主端口。无该端口时默认保持本地 FTS/图检索和仅 envelope 捕获，不伪造候选，也不把 pending job 标为完成。

## 3. M-01 当前语义

- 默认子代理生命周期路径：TS 观察 `runId/childSessionId/parentSessionId/taskId/provider/local/stopReason/结果文本/时间`，提交 `record-task-run`；Rust 推导精确分类、root session/turn、depth/activationIndex/ancestors、sourceKind 与空摘要 fallback。
- 精确成功 token 之外的 `incomplete`、`unsuccessful`、`not_complete`、`not completed`、空/未知 reason 一律 `negative_candidate`；`not completed` 含空格不会误匹配。
- 既有低层 `record-task-experience` 仍保留给管理/测试等显式声明 outcome 的调用者；默认 host 生命周期不再使用它，也没有 TS 双分类实现/回退开关。

## 4. 实际验证（本分支提交前）

| 命令 | 结果 |
| --- | --- |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 cargo test --manifest-path crates/dsh-copilot-memory-core/Cargo.toml --offline --test model_orchestration` | exit 0；3 passed：精确分类/lineage 推导、生产 capture 幂等/仅 candidate/失败码、extract proxy 不持久化。 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo:memory` | exit 0；memory-core 全部集成测试通过（含新增 3 条；输出 42 passed，0 failed）。 |
| `pnpm typecheck` | exit 0（contracts/root/memory/media）。 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm --filter dsh-copilot-memory test` | exit 0；真实 rebuilt addon；JS 22 passed / 0 failed；新增 Cordis host-switch 覆盖真实 capture job→模型回调→candidate、仅候选不激活、默认 embedding/deep rerank、napi extract 直调。 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo`（最终 merge 后） | exit 0；合计 **113 passed / 0 failed**（memory-core 42，其中新增 `model_orchestration` 3；media-worker 含集成分支新加入的推理测试）。 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test`（最终 merge 后） | exit 0；Node 报告 **84 条目全部 pass / 0 failed**：contracts 11（含 3 个类型探针）、architecture 11、memory 22、media 40。 |
| `git merge integration/spec-67-rust-core` | 首次为 `Already up to date.`；集成随后推进到 `d1c297b`（media inference），再次合并成功、无冲突并复跑三项检查。最终提交为 merge commit `7c7a743`（继承实现 `a103d9b`/`b4c684a` 与验收记录 `3279a6c`）。 |

## 5. 剩余/风险

- H-03 的“后台任务有生产入队”已达成，但 consolidate/reflect 的领域执行未达成（C-01）。默认无 MemoryModels 时 pending 队列会随 turn 累积（本票不做静默丢弃或清理策略）；需后续队列保留/降级策略或 C-01 消费者。
- 模型 provider/凭据与真实网络调用仍由宿主 port 提供；没有默认厂商/凭据实现，也没有跑真实 DSH 模型链路（本轮无外部模型调用）。
- `record-task-run` 当前只覆盖默认 local subagent 生命周期；main-agent/外部任务经验、更复杂祖先图仍需后续接口。
- 本轮完成前已合入集成 tip `d1c297b` 并重跑通过；若并行工作树随后继续推进集成，集成方仍需再合入本分支并复跑验证。
