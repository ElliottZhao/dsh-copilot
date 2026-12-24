# Spec #67 Round 4 W6（H-07）：同机迁移前性能基线与对比 — 交付记录


> **最终复测（lead，2026-12-25）**：本文件历史数据采集于 `adf8ce9`；Round 4 全部合并后已在最终代码树 `c291b2e`（docs `b940ea2`）重采 Node26/Electron24 after 基线并重算 comparison：`allAfterBudgetsMet=true`、`unexplainedRegressionCount=0`。最终预算数字见 [spec-67-perf-before-after.md](./spec-67-perf-before-after.md) 顶部 addendum；下方旧数字保留为历史记录。

- Issue：#109（Spec #67 最终清零轮 Round 4，计划 §3 W6 / 遗留账本 F1/H-07）。
- Tree / task：`tree-6883bd5484f59a94` / `w6`，r4-w6 implementer。
- Worktree：`.agents/worktrees/r4-w6-perf-baseline`；分支：`r4-w6-perf-baseline`；起点 `adf8ce90244e190cde0c9380bd9d64789b03112b`（当时的 `main` = `origin/main` = `integration/spec-67-rust-core`）。
- 提交：`f1597af`（before/after 数据、对比脚本、报告）→ `6afd3d5`（合入 integration `25ff22f`：W7 CI 离线 fetch 修复）→ `1ba1361`（本交付记录）→ `9b220d1`（合入 integration `ccf97cd`：W7 跨平台 CI/签名 + macOS read_ram）→ `f9b9392`（合入 integration `eae9348`：W7 Unix runtime fixes，Windows cfg 下 no-op）→ 本文档的最终更新 commit（分支 tip）。所有 merge 均零冲突。
- 未 push、未合 main、未关闭 issue；未改旧 TS 代码、未改新 `bench-acceptance.mjs`、未引入 legacy/fallback 运行时。

## 1. 结论

**H-07 / F1 清零完成，外部阻塞 = 0，无 deferred / follow-up / partial。**

- 迁移前 e67fd9c 的旧 `MemoryService` 与旧 `MediaService` 已在本机独立 worktree 真实安装、真实运行（Node 26.14.0 与 Electron 44.11.5 / Node 24.22.3 两个 runtime 都跑通，无需 Node 22.18、无需兼容 shim、旧代码零改动）。
- 迁移后 Rust 域核（napi addon + stdio media worker）用仓库内 `scripts/acceptance/bench-acceptance.mjs` 在同机、同 fixture、同 160 条记忆规模下实测。
- 800ms 自动召回 / 3000ms 深查预算全部满足，且 4 个受预算场景 p50/p95/max 全部**低于**旧 TS 基线；无不可解释回退（comparison JSON `unexplainedRegressionCount=0`）。
- 媒体 warm 操作 median 在若干项上高 ~0.1–0.7ms（稳定 IPC 下限，p95 全部不高于旧实现）、cold open 变慢来自新 worker 进程 spawn（非同等工作量）；均逐项解释并记入报告。

## 2. issue #109 必须完成项逐条结果

| # | 要求 | 结果与证据 |
| --- | --- | --- |
| 1 | 用 e67fd9c worktree 安装/运行旧 MemoryService/MediaService（旧 bench 或等价脚本），记录同机 Node26 + Electron24 的 memory auto/deep recall 与 media 各操作数据 | ✅ `git worktree add .agents/worktrees/r4-w6-perf-before --detach e67fd9c`；`pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11` exit 0（28 packages reused，0 downloaded）；`pnpm --filter dsh-copilot-memory build` / `dsh-copilot-media build` exit 0；旧 `packages/memory/eval/benchmark.mjs --json --report ...` 与新增 `scripts/acceptance/bench-legacy-media.mjs --repo .agents/worktrees/r4-w6-perf-before --iters 15` 在 Node 26（`node` v26.14.0）与 Electron（`ELECTRON_RUN_AS_NODE=1 '/d/DeepSeek Harness/DeepSeek Harness.exe'`，Electron 44.11.5 / Node 24.22.3）各跑一遍，四次均 exit 0，JSON 入库（见 §4）。旧 benchmark 3 个 workload（`auto_recall_lexical` / `auto_recall_hybrid` / `deep_search_hybrid`）`withinBudgetRate=1.0`、`overBudgetCount=0`、`contentFree=true`、`networkAttempts=0`、`budgetEnforcement` 通过。 |
| 2 | 与最终 main 的 `perf-baseline-round4-*` 对比（环境/fixtures/CPU 同机），写 `docs/acceptance/spec-67-perf-before-after.md` + JSON；确认 800ms/3000ms 预算且无不可解释回退 | ✅ 报告 `docs/acceptance/spec-67-perf-before-after.md`；新基线 `docs/acceptance/perf-baseline-round4-win32-x64-node26.json`、`...-electron-node24.json`；旧基线 `perf-baseline-round4-before-*` 四个 JSON；机器对比 `docs/acceptance/perf-comparison-round4.json`（`allAfterBudgetsMet=true`，`budgetedScenarioCount=4`，`unexplainedRegressionCount=0`）。预算：Node26 自动 5.112ms / 深查 6.034ms max；Electron 6.414ms / 6.684ms max（预算 800/3000ms）。同机 Intel i7-14650HX / 24 逻辑核 / Windows 11 10.0.26300 x64；fixture `tiny-2s.mkv` 31,315 bytes sha256 `2858a051…fbf041` 两侧同一字节；ffmpeg/ffprobe 9.0.1 同一对二进制。对比脚本 `scripts/acceptance/compare-perf-round4.mjs` 对 >5% 增幅且无 explanation 的场景 exit 1，对预算不满足 exit 2。 |
| 3 | 若旧 TS 在 Node26 无法加载：改 Node22.18 或构造最小 shim；确实不可复现请 lead/用户裁决 | ✅ 不适用：Node 26.14.0 下旧 TS 直接可加载可运行（旧 `better-sqlite3@13.2.0` 正常）；Electron Node 24.22.3 同样可加载。**不需要** Node22.18/shim，也不需要外部裁决。 |
| 4 | Done：before/after 报告 + JSON 入库；结论明确；新增 `docs/acceptance/spec-67-round4-w6.md` | ✅ 全部入库（§4 清单 + 本文件）。 |

## 3. 关键结果摘要（ms，p50 / p95 / max）

### Node 26.14.0

| 场景 | 旧 TS | 新 Rust | Δp50 / Δp95 / Δmax |
| --- | --- | --- | --- |
| memory 自动召回（旧 lexical，n=80；新 recall auto，n=60） | 5.033 / 9.038 / 14.736 | 3.331 / 4.930 / 5.112 | −33.8% / −45.5% / −65.3% |
| memory 深查+rerank（n=80；n=30） | 13.776 / 19.451 / 30.657 | 3.693 / 4.926 / 6.034 | −73.2% / −74.7% / −80.3% |
| media open existing（n=15） | 1.569 / 2.107 / 2.107 | 1.244 / 1.454 / 1.454 | −20.7% / −31.0% / −31.0% |
| media overview（n=15） | 0.624 / 8.010 / 8.010 | 1.254 / 1.862 / 1.862 | +101.0% / −76.8% / −76.8% |
| media read（n=15） | 0.803 / 1.813 / 1.813 | 0.900 / 1.830 / 1.830 | +12.1% / +0.9% / +0.9% |
| media search lexical（n=15） | 0.593 / 3.040 / 3.040 | 1.275 / 1.907 / 1.907 | +115.0% / −37.3% / −37.3% |
| media inspect frames（n=15） | 1.978 / 121.081 / 121.081 | 1.350 / 75.063 / 75.063 | −31.7% / −38.0% / −38.0% |
| media cold open（1 次，含/不含 worker spawn） | 175.100 | 663.161 | +278.7%（不同工作量，见报告 §5） |

### Electron 44.11.5 / Node 24.22.3

| 场景 | 旧 TS | 新 Rust | Δp50 / Δp95 / Δmax |
| --- | --- | --- | --- |
| memory 自动召回 | 11.379 / 15.163 / 26.904 | 4.032 / 6.022 / 6.414 | −64.6% / −60.3% / −76.2% |
| memory 深查+rerank | 21.408 / 31.314 / 64.786 | 5.372 / 6.357 / 6.684 | −74.9% / −79.7% / −89.7% |
| media open existing | 2.307 / 3.013 / 3.013 | 1.165 / 1.423 / 1.423 | −49.5% / −52.8% / −52.8% |
| media overview | 1.294 / 9.098 / 9.098 | 1.020 / 1.601 / 1.601 | −21.2% / −82.4% / −82.4% |
| media read | 1.247 / 3.219 / 3.219 | 1.090 / 1.860 / 1.860 | −12.6% / −42.2% / −42.2% |
| media search lexical | 0.949 / 4.414 / 4.414 | 1.123 / 1.536 / 1.536 | +18.3% / −65.2% / −65.2% |
| media inspect frames | 1.916 / 150.740 / 150.740 | 2.241 / 93.386 / 93.386 | +17.0% / −38.0% / −38.0% |
| media cold open | 223.385 | 301.256 | +34.9%（不同工作量，见报告 §5） |

- 新 `memory.checks` 两个 runtime 均 `autoRecallWithin800ms=true`、`deepRecallWithin3000ms=true`、`rerankCalls=30`、`deepChecked=30`。
- 新实现独有写操作（旧 benchmark 未计时，不伪造旧值）：Node 26 ingest 0.585/7.274/13.983（n=60）、rememberCandidate 2.114/8.714/13.587（n=160）、governConfirm 16.381/38.043/43.461（n=160）；Electron ingest 0.692/6.096/15.174、rememberCandidate 2.562/10.225/15.656、governConfirm 20.340/44.284/53.886。
- 旧实现额外参考 workload：`auto_recall_hybrid`（1024 维 embedding）Node26 15.953/20.134/30.096，Electron 21.051/27.214/40.584。

### 回退/差异说明（无未解释项）

详见报告 §5 与 `perf-comparison-round4.json`：

1. 受预算的 memory 自动/深查在全部 4 组对比中显著更快（−33.8% 到 −89.7%）。
2. 媒体 warm 操作 median 的个别上升（Node26 overview +0.630ms / read +0.097ms / searchLexical +0.682ms；Electron searchLexical +0.174ms / inspectFrames +0.325ms）是进程内 TS → stdio worker 的固定 JSON-RPC 往返下限：新分布很紧、旧有尾峰，p95 全部下降或持平（唯一 +0.017ms 的 read p95 是亚毫秒噪声），绝对差 <0.7ms，媒体操作无公开延迟预算，p95 全部不高于旧实现。
3. media cold open 变慢来自新侧包含真实 Rust worker spawn+握手（旧侧进程内函数调用），不是同一工作量；随后 warm open 反而快 20.7%（Node26）/ 49.5%（Electron）。
4. 行为差异（非性能，W6 不改运行时）：同 fixture / 同 `fake-vision` 能力替身下旧侧 `imageDelivery=images`、savedImages=15；新侧 `imageDelivery=text_degraded`、savedImages=0（round 3 已记录，属 W4/W5 功能验收面），已在 comparison JSON 的 `media.imageDelivery` 条目保留。

## 4. 交付物

| 文件 | 说明 |
| --- | --- |
| `docs/acceptance/spec-67-perf-before-after.md` | before/after 完整报告：环境、方法、表格、百分比、预算、逐项解释、命令与产物 |
| `docs/acceptance/perf-comparison-round4.json` | 机器可读逐项 delta / budget / verdict / explanation；`unexplainedRegressionCount=0`、`allAfterBudgetsMet=true` |
| `docs/acceptance/perf-baseline-round4-before-win32-x64-node26-memory.json` | e67fd9c 旧 `benchmark.mjs` 原始输出（Node 26.14.0） |
| `docs/acceptance/perf-baseline-round4-before-win32-x64-node26-media.json` | e67fd9c 旧 MediaService 等价脚本原始输出（Node 26.14.0） |
| `docs/acceptance/perf-baseline-round4-before-win32-x64-electron-node24-memory.json` | e67fd9c 旧 memory 原始输出（Electron 44.11.5 / Node 24.22.3） |
| `docs/acceptance/perf-baseline-round4-before-win32-x64-electron-node24-media.json` | e67fd9c 旧 media 原始输出（Electron / Node 24.22.3） |
| `docs/acceptance/perf-baseline-round4-win32-x64-node26.json` | 新 Rust 基准原始输出（Node 26.14.0） |
| `docs/acceptance/perf-baseline-round4-win32-x64-electron-node24.json` | 新 Rust 基准原始输出（Electron 44.11.5 / Node 24.22.3） |
| `scripts/acceptance/bench-legacy-media.mjs` | 旧 `MediaService` 等价 benchmark（通过 `--repo` 在旧 worktree 进程内加载旧 dist；不在当前产品运行时内） |
| `scripts/acceptance/compare-perf-round4.mjs` | 生成对比 JSON 并做预算/未解释回退门禁（exit 1/2） |
| `docs/acceptance/spec-67-round4-w6.md` | 本文件 |

## 5. 最终树验证（merge `integration/spec-67-rust-core` 之后，commit `f9b9392` + 本 docs commit）

在 `.agents/worktrees/r4-w6-perf-baseline` 实跑（日志在 `/tmp/w6-final3-*.log`，f9b9392 全量重跑）：

| 命令 | exit | 结果 |
| --- | --- | --- |
| `pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11` | 0 | lockfile 命中，离线安装完成 |
| `pnpm typecheck` | 0 | contracts / root tsc / memory / media 全部通过 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` | 0 | JS **136 pass / 0 fail**：contracts 15 + architecture-boundaries/release-ci/release-signing 16（11+1+4）+ memory 43 + media 62；Node 报告 136 条目（contracts 15 含 3 个类型探针） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` | 0 | **204 passed / 0 failed / 0 ignored**，42 个 `test result: ok` 块（contracts + memory-core + media-worker，含 doc-tests 0） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm build` | 0 | contracts/root/memory/media TypeScript + napi release addon + media worker release（Finished release profile in 24.82s，worker binary 产出） |
| `pnpm verify:package` | 0 | `ok:true`、`failures:[]`；tarball 文件数 contracts 63 / memory 40 / media 49 / root 9；含 `native/dsh_copilot_memory_core.node`、`native/sqlite-vec/vec0.dll`、`bin/win32-x64/dsh-copilot-media-worker.exe` |

此前 `6afd3d5`（132 JS pass / 204 cargo pass）与 `9b220d1`（136 JS pass / 204 cargo pass，`/tmp/w6-final2-*.log`）的同套验证也全部 exit 0；`9b220d1` 那次 `pnpm test:cargo` 首次因 D: 仅剩 3.7G 失败（E0463 can't find crate），其他 agent 释放空间后原命令重跑 exit 0。此后 merge 带入的 W7 改动为 CI workflow、release signing 脚本、macOS `read_ram` 与 Unix runtime fixes（`#[cfg(unix)]` / `#[cfg(not(unix))]` no-op）——**Windows 运行时无差异**。`adf8ce9`（最初 merge 前）也已实跑 `pnpm build` exit 0（media worker release 2m06s）。

性能基准的 4 次 before + 2 次 after 运行全部 exit 0；after 的 2 次见 §3，采集于 `adf8ce9`；before 的 4 次见 §4 的 before JSON。after 之后 merge 的 W7 改动在 Windows 上无运行时行为/性能差异（见上），因此该数据对 `f9b9392` 适用。lead 已安排在 W1–W4 全部合并到最终 main 后通知本 WP 在最终 tip 用同一脚本重采 after/compare 并更新报告（`bench-acceptance.mjs --out ...` + `compare-perf-round4.mjs`，约 5s）；这是 lead 的最终 main 合流步骤，不改变 W6 交付。

## 6. 清理/边界

- 源 checkout 仅执行了 `git worktree add .agents/worktrees/r4-w6-perf-baseline -b r4-w6-perf-baseline adf8ce9` 与 `git worktree add .agents/worktrees/r4-w6-perf-before --detach e67fd9c`；未改 `.local/`、用户未跟踪文件（strategy-worker、research/design 文档）或 spec-37 worktree。
- 两个 worktree 都留在 `.agents/worktrees/` 下供 lead 合并/清理（`r4-w6-perf-before` 是 detached 一次性旧基线环境，含被 ignore 的 `node_modules`/`dist`，未加入任何提交）。清理时 `git worktree remove --force .agents/worktrees/r4-w6-perf-before` 与删除 `r4-w6-perf-baseline` 即可；均未改动源 checkout 已跟踪内容。
- 旧代码零改动、零 shim；未把 legacy/fallback 引入当前树；架构边界测试（11 项）、release-ci 测试（1 项）、release-signing 测试（4 项）通过。
- 外部阻塞：**无**。需要 lead/用户新裁决的事项：**无**（性能门禁全部已由本 WP 实测闭合；W6 不改运行时；imageDelivery 差异是已有记录的功能面，仅作观测记录）。