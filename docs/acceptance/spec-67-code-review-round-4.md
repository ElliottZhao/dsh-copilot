# Spec #67 Round 4 — 最终双轴代码审查与处置

- 日期：2026-12-25（Asia+Shanghai）。
- 审查基线：`e501f89`（Round 3 终态前）→ 审查快照 `af10bc7`；最终代码 `c291b2e`，最终 docs main `8357590` + 本文档提交。
- 独立报告（原样归档）：[Standards](./spec-67-code-review-round-4-standards.md)（High 3 / Medium 9 / Low 3，15 条；结论 as-is 不可接受）与 [Spec](./spec-67-code-review-round-4-spec.md)（High 7 / Medium 8 / Low 2，17 条）。
- 处置：除 **H02（GitHub 账户 Billing/Spending limit 阻断最终 head CI 重跑）** 是外部账号条件外，其余代码/文档 findings 均已在后续提交 `a46a797`、`15a61e3`、`809ab04`、`c291b2e` 与 lead docs 中修复或按范围接受。最终本地全量树在 `c291b2e` 上全绿（见 §3）。

## 1. Standards findings（S-R4，15 条）

| ID | 严重度 | 摘要 | 处置 |
| --- | --- | --- | --- |
| S-R4-01 | High | `media.admin.maintain` Delete/Purge 的 mediaId 路径穿越/任意递归删除 | **fixed** — W3 `a46a797` 校验单 segment + canonical artifact 根校验 + symlink/junction 防逃逸；新增 2 条安全测试（`../..`、绝对路径、尾部点等全部 MEDIA_INVALID_INPUT，外部 sentinel 保留）。 |
| S-R4-02 | High | `forget task-data` 只删 12 表吞错、隐私残留 | **fixed** — W1 `15a61e3` 完整级联（task/session/eval/decision/credit/promotion/world/verification/clarification 等 30 类）、SQL 错误传播、memory_cascade_audits；任务 fixture 逐表 0 残留测试。 |
| S-R4-03 | High | `prepare_verification` 隐式持久化全局模板绕过 owner-console 注册门 | **fixed** — W1 `15a61e3` 移除隐式持久化；ad hoc 仅当次，owner-console 注册才全局；测试决定 argv 不被请求覆盖。 |
| S-R4-04 | Medium | verification lease 随 record 错误/回滚一起回滚，留下 15 分钟阻塞 | **fixed** — W7 `aa7229a` / W5 `52a7e61` 在 record 失败/回滚后补偿 release；`review_round2_runtime` 5/5。 |
| S-R4-05 | Medium | read receipts 用 write ACL，只读 team viewer 读工具被拒 | **fixed** — W1 `15a61e3` receipt 改 read ACL；review_round2 断言更新。 |
| S-R4-06 | Medium | ops_export metrics/webhooks 等全局返回无 owner-console 门 | **fixed** — W1 `15a61e3` 所有 section 需 owner-console；含 Forbidden 测试。 |
| S-R4-07 | Medium | rollback `<otherId>@rN` 不校验 lineage/源 scope 读权 | **fixed** — W1 `15a61e3` 要求自身 supersedes lineage + 源 scope 可读；越界 NotFound 且内容不变测试。 |
| S-R4-08 | Medium | approve forget 两步 autocommit，删后请求 pending；targetVersionId 忽略 | **fixed** — W1 `15a61e3` 硬删与 released 同 Immediate tx；失败全回滚；targetVersionId 校验；注入失败测试。 |
| S-R4-09 | Medium | 任意 scope writer 可 approve forget request | **fixed** — W1 `15a61e3` 仅 owner-console/Owner/User/Host principal；scope-writer agent Forbidden 测试。 |
| S-R4-10 | Medium | record_step_assessment idempotencyKey 未校验 task 归属 | **fixed** — W1 `15a61e3` 校验 task；跨 task 重放 InvalidInput 测试。 |
| S-R4-11 | Medium | hostCtx 缺失 FORBIDDEN 路径残留 pendingInfers/timer，可占满 16 槽 | **fixed** — W3 `a46a797` 先校验后入表；16 个伪造帧全 Forbidden 不占槽，第 17 个合法推理成功测试。 |
| S-R4-12 | Medium | recall receipt 与 world_prediction_injections 非同一事务 | **fixed** — W1 `15a61e3` 合入同一 Immediate 事务（失败一起回滚）；未单独做失败注入测试（留在接受说明）。 |
| S-R4-13 | Medium | supervisor timer 用 worker 帧 deadline 而非 hostCtx.deadline | **fixed** — W3 `a46a797` 优先 host deadline（clamp 有界）；slow-claim 测试 <1.5s DEADLINE_EXCEEDED。 |
| S-R4-14 | Low | hostInfer operations 缺省语义文档 vs 代码不一致 | **fixed** — W3 `a46a797` 统一：省略=classify+embed；complete(diarization) 必须显式声明；协议文档+测试。 |
| S-R4-15 | Low | sign-macos redact 漏 `-k <keychainPassword>` | **fixed** — W7 `96537c4` redact + regression test。 |

## 2. Spec findings（H/M/L）

| ID | 严重度 | 摘要 | 处置 |
| --- | --- | --- | --- |
| H01 | High | W5 修复/证据未合入 main；memory 工具 schema 被 DSH 拒收 | **fixed** — W5 `809ab04` 整分支合入 `6524607`（含 memory-tools schema oneOf、search output recallEventId/worldPredictions 等）。 |
| H02 | High | 最终 main CI 红（GitHub 账户 billing 0-step） | **external-blocked（非代码）** — 7/7 jobs 0 steps；check-run annotation 明确 `recent account payments have failed or your spending limit needs to be increased`；重跑同。需账号所有者处理 Billing & plans 后 `gh run rerun 51665170077`（或 workflow_dispatch），见 W7 §7/§8。 |
| H03 | High | 最终验收表/报告/issue 未做 | **fixed** — 本文档、`spec-67-round4-final-acceptance.md`、`spec-67-final-acceptance.md` §1、#67/#79 comments、issues 更新。 |
| H04 | High | TaskData forget 假成功 | **fixed** — 同 S-R4-02（W1 `15a61e3`）。 |
| H05 | High | autonomy window feeder 无生产调用者 | **fixed** — W1 `15a61e3` credit settle 同事务 auto_feed_autonomy_window；settle 后未显式 Feed 即 GetAutonomyState consecutive=1。 |
| H06 | High | W3 D4 真实 HostInfer provider 验收缺失 | **fixed** — W5 `809ab04` `r4-w5-media-host-infer.mjs` 真实 Magpie HTTP provider（classify/embed/complete），tags/embedding/diarization 真实端口结果+status+hybrid；W3 仅口径改为 host.infer 生产端口。 |
| H07 | High | 无最终树全绿证据 | **fixed（本地）** — W7 在最终代码 `c291b2e` 全量复验：typecheck/build/test/test:cargo/verify:package 全 exit 0，159 JS / 257 cargo；最终 main CI 重跑仍受 H02 外部阻塞。 |
| M01 | Medium | decision 预算统计包含 Skipped | **fixed** — W1 `15a61e3` outcome 过滤 + skipped 不耗预算测试。 |
| M02 | Medium | eval-job 自动调度不用 evaluateCriteria | **fixed** — W1 `15a61e3` run-eval-jobs 走 MemoryModels.evaluateCriteria + per-job observations override，自动调度测试。 |
| M03 | Medium | ops-export ACL 不全 | **fixed** — 同 S-R4-06。 |
| M04 | Medium | 等价矩阵 6 diarization 行仍 NA | **fixed** — lead 在 `spec-67-legacy-test-equivalence.md` 将 96–101 行改 MIGRATED 并指向 W3 `diarization_executes…`/`speaker_label…`/`host_infer_complete…` 等真实测试；统计 461 MIGRATED / 85 NA。 |
| M05 | Medium | W6 after 基线非最终树 | **fixed** — lead `8357590` 在最终树 `c291b2e` 重采 Node26/Electron24 after + compare：allAfterBudgetsMet=true、unexplainedRegressionCount=0（Node26 auto p50 2.734ms / deep 3.359ms；Electron auto 2.725 / deep 3.225）。 |
| M06 | Medium | W5 文档无最终 rerun | **fixed** — W5 `809ab04` 加入 final rerun + 真实 host.infer provider + 最终全量计数。 |
| M07 | Medium | decision runtime policy 无 config/启动 wiring 且 SetRuntimePolicy 无 admin 检查 | **fixed** — W1 `15a61e3` owner-console 检查 + MemoryConfig decisionDisabled/cache/model budget/externalInference 字段 + apply() bootstrap wiring + 测试。 |
| M08 | Medium | 残留 worktree、integration 未同步 main/origin | **fixed（收尾）** — W1/W5/W3 worktree 与 branches 已删；最终 main/integration 同步；W7 worktree 在全部 docs 交付后删除。 |
| L01 | Low | prepare 时隐式持久化模板绕过 admin-only | **fixed** — 同 S-R4-03。 |
| L02 | Low | W7 §8 混入 Strategy Lab 并行工作 | **accepted（范围外）** — Strategy Lab 属另一并行工作，不作为 Spec #67 实质 finding。 |

## 3. 最终验证证据（快照 `c291b2e`，Windows win32-x64 Node 26.14.0）

- W7 在 `c291b2e` 全量：`pnpm typecheck` 0；`pnpm build` 0；`pnpm test` 0 = 159 passed（contracts 16 / root 21 / memory 52 / media 66 / strategy 4）；`pnpm test:cargo` 0 = 51 blocks，257 passed / 0 failed / 0 ignored；`pnpm verify:package` ok:true（entries 63/43/49/20/9）。
- W5 最终树真实 DSH clean-profile、真实 MemoryModels/Magpie、真实 host.infer provider（tags/embedding/speaker diarization）、真实 Whisper smoke、hot reload/faults/uninstall 全通过；见 `spec-67-round4-w5*.md` / `spec-67-round4-dsh-acceptance.md`。
- 最终性能复测见 `spec-67-perf-before-after.md` 顶部 addendum 与 `perf-comparison-round4.json`（afterSourceCommit=c291b2e）。
- 唯一未满足的 gate 是 GitHub Actions 最终 head 的 CI 重跑：外部 billing 阻断，需账号所有者处理。
