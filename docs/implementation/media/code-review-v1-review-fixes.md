# Code review v1 — review-fix record

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

Review inputs (outside the repo): C:\Users\ellio\.dsh\media-spec-review\review-standards.md (Standards axis: 4 hard, 10 judgement calls) and review-spec.md (Spec axis: 1 blocking, 5 major, 1 minor).

## Fixed in this pass

- **Spec blocking #1 (live model wiring)**: MediaService now re-resolves the managed Whisper analyzer from installed selected-tier artifacts (same process) at construction, on status/read, and after model mutations; switching Q5_0/Q8_0 tier changes analyzer identity; removeAllArtifacts unconfigures it. Added regression test in test/model-settings.test.mjs (`settings downloads, tier switch and removal re-resolve the live Whisper analyzer in the same process`). `resolveInstalledSpeechAnalyzerInputs` also supports manifests with no tier (focused test fixtures) via preferred runtime + first installed compatible model.
- **Spec major #3 (coverage identity)**: speech coverage strategy now includes analyzer id/version/model/paramsHash; speechGaps filters coverage rows by the current analyzer identity, so model/parameter changes trigger new jobs/evidence while old evidence is retained. Updated speech tests to assert upgraded analyzer re-analyzes instead of reusing old coverage.
- **Spec major #4 (inspect requested/delivered honesty)**: tools defer request finalization when images must be attached; MediaService.confirmInspectDelivery marks delivered/partial only after host saveImages succeeds, rejectInspectDelivery records failed/cancelled with delivered=null; audio delivered intervals now derive from actually returned audio items only. Added failing-attachment regression in test/inspect-host.test.mjs and wrapped host saveImages exceptions as MEDIA_UNAVAILABLE. Added MediaOperationOptions.deferInspectDelivery.
- **Standards hard #1 (partial)**: default auto/DirectML tag analyzer now declares resource 'gpu' on Windows so existing live-VRAM admission applies; tag queue is global ('tag') rather than per-media. (Idle TTL and embedding VRAM admission remain residual.)
- **Standards hard #2 (partial/documentation)**: direct SQLite mechanics-only tests remain as narrow fault-injection fixtures; public-contract test intent is preserved and observed behavior remains accessed through MediaService. A dedicated seam for corrupt-index seeding was not added (documented residual; no claim that all tests are fully SQLite-free).
- **Standards hard #3/#4 (docs)**: package README schema summary corrected v1→v5→v1→v6; root locale en/zh model management described as confirmation-gated rather than read-only; root README feature dump shortened to a one-line gloss + links to media README and ticket-29 evidence index.
- **Standards judgement fixes**: removed duplicate tagAnalyzer.dispose() call in MediaService.close(); removed dead `safetySnapshot` in run-gold-eval and unused store `transaction` wrapper; removed machine-specific user path defaults in eval scripts (homedir phase roots; DSH_INSTALL_ROOT now required for ticket-29 acceptance).

## Residual review findings (documented, not fully closed)

- Spec major #2: optional AST/CLAP/diarization artifacts in model-manifest remain downloadable but are not wired to automatically provision full runtime snapshots; README already states operator-provided runtime/snapshot is required. The cleaner fix is to wire manager-installed artifacts or remove these optional artifact entries/claims; not done in this pass.
- Spec major #5: #29 answer/safety gate definitions (deterministic retrieval containment / notice-presence + side-effect counters) are documented as rule-based not LLM/human answer accuracy; vacuous gate naming/removal/real answerer arm was not finished in this pass. Treat those metrics as regression signals, not validated answer/safety quality.
- Spec major #6: production attachment-expiry adapter is still not wired in index.ts (seam exists and tests cover it; local-file stat invalidation works).
- Spec minor #7: durable per-analysis/read latency/cost/parent-job observability fields were not added.
- Standards judgement calls not fully refactored: remaining GPU lock duplication, speech/diarization job runner duplication, coverage INSERT helper, speaker/timing presentation duplication, eval DSH harness duplication, large MediaService decomposition, embedding VRAM admission/idle TTL.

## Verification (this worktree)

- `node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json` (build) — pass.
- `node node_modules/typescript/bin/tsc -p packages/media/tsconfig.json --noEmit` and root `tsc -p tsconfig.json --noEmit` — pass.
- `node --test packages/media/test/*.test.mjs` — 124 tests / 124 pass / 0 fail.
- New tests: ticket-26 live analyzer re-resolution; media_inspect failed host image attachment; adjusted speech analyzer-generation coverage expectations.

## Follow-up residual pass (2026-12-23)

- Spec major #2: removed unwired `ast-audioset-q8` and `clap-combined-q8` from the built-in downloadable manifest (with a regression assertion), retargeted the #26 in-flight-dispose eval to `diarization-embedding-3dspeaker`. The two diarization ONNX components remain because `diarization.ts` consumes them from `dataDir/artifacts/component/...` when the operator supplies the sherpa runtime. Label/embedding inference remains explicitly operator-provisioned via env seams.
- Spec major #5: documented honest metric semantics in `thresholds-v1.json` (`metricSemantics`), `freeze-thresholds.mjs`, and ticket-29 doc §10: answer gates are deterministic retrieval containment; safety gates are side-effect/notice regression signals, not a real answerer or active injection trial. Gates were not removed/re-frozen in this pass (residual).
- Spec major #6: inspected installed DSH `@deepseek-ai/dsh-attachment-local` docs/source via the running Electron runtime: DSH local attachments are durable, content-addressed and never expire automatically; there is no expiry/status API on `AttachmentStore`. Production therefore detects missing/unreadable attachment files via source stat/hash invalidation, and the optional `attachmentAvailability` seam remains for future expiry-capable providers. No host API was invented.
- Spec minor #7 (partial): MediaTaskSummary for speech jobs now includes content-free `startedAt`, `finishedAt`, `durationMs`, `analyzerId`, `analyzerVersion`, `model`, `paramsHash`, `callsMade`, `parentJobId`; regression assertions added. Request-record latency/cost fields were not added.
- Manifest and metrics changes verified by full media build/typecheck/test suite.
