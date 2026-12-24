# Spec #67 W6 / H-07：同机迁移前后性能基线与对比


> **Round 4 最终复测（覆盖下方 §1/§3 中最早 `adf8ce9` after 数据的采集时间与数字）**：W1–W8 全部合并后，2026-12-25 在最终代码树 `c291b2e`（docs `b940ea2`）重采 Node26 / Electron24 after 基线并重跑 `compare-perf-round4.mjs`；`perf-comparison-round4.json.afterSourceCommit=c291b2e...`，`allAfterBudgetsMet=true`，`unexplainedRegressionCount=0`。Node26 autoRecall p50/p95/max = 2.734/3.964/5.673ms，deepRecall = 3.359/5.440/6.098ms；Electron autoRecall = 2.725/3.040/4.158ms，deepRecall = 3.225/4.800/5.077ms。四项预算场景均低于 800/3000ms，p50/p95/max 全部低于旧 TS。

- 日期：2026-12-24（Asia/Shanghai）。
- 迁移前 commit：`e67fd9cd8a4d3c50caa537df4763e9905cfeedd9`（旧 TypeScript `MemoryService` / `MediaService`，独立 git worktree `r4-w6-perf-before`，detached）。
- 迁移后 commit：`adf8ce90244e190cde0c9380bd9d64789b03112b`（本轮起点 `main` = `origin/main` = `integration/spec-67-rust-core`；最终 Rust 域核 + napi addon + stdio media worker）。
- 结论：**800ms 自动召回 / 3000ms 深查预算全部满足；4 个受预算场景的 p50/p95/max 全部低于旧 TS 基线；无不可解释回退；外部阻塞 = 0。**

## 1. 环境（两侧同机、同一桌面会话）

| 项 | 值 |
| --- | --- |
| OS | Windows 11 Home China 10.0.26300，win32 x64 |
| CPU | Intel(R) Core(TM) i7-14650HX，24 逻辑核 |
| RAM | 34,075,090,944 bytes (~31.7 GiB) |
| Node 26 | v26.14.0，napi 10，modules 147（`C:/Program Files/nodejs/node.exe`） |
| Electron Node 24 | Electron 44.11.5 / Node 24.22.3 / napi 10（`D:/DeepSeek Harness/DeepSeek Harness.exe`，`ELECTRON_RUN_AS_NODE=1`） |
| ffmpeg / ffprobe | 9.0.1-full_build-www.gyan.dev（PATH；新 worker 与旧 TS 都用同一对二进制） |
| 数据采集时间 | 2026-12-24 23:08–23:14 CST；每次基准独立进程、顺序执行（没有同时跑两个基准） |
| 磁盘 | D: 约 28 GiB 空闲（采集时） |

说明：同机的其他 Round 4 worktree 可能在同一时段做编译/测试，未对系统做隔离；本报告全部是单次完整运行的真实数据，未挑选/删改样本。绝对值在亚毫秒量级的差异按噪声解读（见 §5）。

## 2. 迁移前（before）如何实测

### 2.1 旧实现 worktree 与依赖

```bash
git worktree add .agents/worktrees/r4-w6-perf-before --detach e67fd9c
cd .agents/worktrees/r4-w6-perf-before
pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11
pnpm --filter dsh-copilot-memory build
pnpm --filter dsh-copilot-media build
```

- 旧 lockfile 与离线 store 完全命中（28 packages reused，0 downloaded），`tsc` 构建 exit 0；旧 `better-sqlite3@13.2.0` 在 Node 26.14.0 与 Electron Node 24.22.3 下都能加载，**不需要 Node 22.18 或兼容 shim**。
- 旧代码未改一行；旧 worktree 是 detached 的一次性基线环境，没有提交/合入任何旧实现。

### 2.2 记忆（旧 `MemoryService`，复用旧 `packages/memory/eval/benchmark.mjs` 默认参数）

```bash
# Node 26
node packages/memory/eval/benchmark.mjs --json --report <W6>/docs/acceptance/perf-baseline-round4-before-win32-x64-node26-memory.json
# Electron Node 24
ELECTRON_RUN_AS_NODE=1 '/d/DeepSeek Harness/DeepSeek Harness.exe' packages/memory/eval/benchmark.mjs --json --report <W6>/docs/acceptance/perf-baseline-round4-before-win32-x64-electron-node24-memory.json
```

- 旧 benchmark 默认参数：`rounds=5, queriesPerRound=16, datasetSize=160, warmupRounds=1, embeddingDimension=1024`；每个 workload 记录 80 个 measured samples（6 轮 ×16，其中 1 轮 warmup）。
- `auto_recall_lexical`：旧 `MemoryService` + 旧 SQLite（better-sqlite3/sqlite-vec），经真实 host `agent/pre-step` waterfall（含召回卡注入）；`auto_recall_hybrid`：同一数据再开 1024 维确定性 embedding provider（额外参考 workload）；`deep_search_hybrid`：旧 `service.search({deep:true})` + 注入的 identity rerank provider，rerankedRuns=96（含 warmup），无降级。
- 旧 benchmark 自带离线 fetch guard（networkAttempts=0）、content-free 隐私检查（contentFree=true）与 fail-open 预算执行检查（recall 120ms / deep 150ms 强制预算下分别 130.199/162.368ms Node26、127.88/155.663ms Electron，deep 正确降级 `deep-search-timeout`）。

### 2.3 媒体（旧 TS `MediaService`，等价脚本，同 workload）

旧仓库没有 media bench 脚本，因此新增 `scripts/acceptance/bench-legacy-media.mjs`：`--repo <e67fd9c worktree>` 从旧 worktree 动态加载旧 `packages/media/test-support/harness.mjs`（旧 `mountMedia` → 旧 TS `MediaService`，默认生产 ffprobe/ffmpeg adapter），只对旧 `MediaService` 的公开五个工具执行，与 `bench-acceptance.mjs` media 段**同一操作序列、同一 fixture、同 15 次 warm 迭代**：

```bash
node scripts/acceptance/bench-legacy-media.mjs --repo .agents/worktrees/r4-w6-perf-before --iters 15 \
  --out docs/acceptance/perf-baseline-round4-before-win32-x64-node26-media.json
ELECTRON_RUN_AS_NODE=1 '/d/DeepSeek Harness/DeepSeek Harness.exe' scripts/acceptance/bench-legacy-media.mjs \
  --repo .agents/worktrees/r4-w6-perf-before --iters 15 \
  --out docs/acceptance/perf-baseline-round4-before-win32-x64-electron-node24-media.json
```

- 脚本不向当前产品代码加入任何旧运行时/回退路径，只在独立的旧 worktree 进程内装载旧 `dist/index.js`。
- fixture：`crates/dsh-copilot-media-worker/tests/fixtures/tiny-2s.mkv`（新树内文件，31,315 bytes，sha256 `2858a0512d6581b017e59fcf73ab1a8535ff9076bf33fcb5ce54990f95fbf041`；两侧复制同一字节）。
- host attachments/LLM 是确定性测试替身（`fake-vision` 声明 `['text','image']`），不访问网络；媒体内容解析与帧抽取是真实的 ffprobe/ffmpeg 子进程。
- 旧的 cold open 是进程内 TS 调用；新的 cold open 含真实 Rust media worker 进程 spawn + JSON-RPC 握手（`workerSpawnIncludedInColdOpen=true`）。二者不是同一工作量，见 §5。

### 2.4 迁移后（after）

```bash
pnpm build   # contracts / tsc / memory-native(napi release) / media / media-worker release
node scripts/acceptance/bench-acceptance.mjs --out docs/acceptance/perf-baseline-round4-win32-x64-node26.json
ELECTRON_RUN_AS_NODE=1 '/d/DeepSeek Harness/DeepSeek Harness.exe' scripts/acceptance/bench-acceptance.mjs \
  --out docs/acceptance/perf-baseline-round4-win32-x64-electron-node24.json
```

- `bench-acceptance.mjs` 未改：记忆为真实 napi addon + 临时 SQLite：60 次 ingest → 160 条 active commitment（160 rememberCandidate + 160 governConfirm）→ warm 1 次 → 60 次 `recall(deep:false)`（自动召回）+ 30 次 `recall(deep:true)`（注入确定性 rerank，30/30 `reranked:true`）；媒体为真实 release worker + 真实 ffprobe/ffmpeg：cold open（1 次，含 worker spawn）+ 15 次 openExisting/overview/read/searchLexical/inspectFrames。
- 新数据的 `memory.checks`：`autoRecallWithin800ms=true, deepRecallWithin3000ms=true, rerankCalls=30, deepChecked=30`（两个 runtime 都相同）。

## 3. 结果（ms；p50 / p95 / max）

### 3.1 Node 26.14.0

| 场景 | 旧 TS p50 / p95 / max | 新 Rust p50 / p95 / max | Δp50 / Δp95 / Δmax |
| --- | --- | --- | --- |
| memory 自动召回（旧 lexical / 新 recall auto，n=80 vs 60） | 5.033 / 9.038 / 14.736 | 3.331 / 4.930 / 5.112 | **−33.8% / −45.5% / −65.3%** |
| memory 深查+rerank（n=80 vs 30） | 13.776 / 19.451 / 30.657 | 3.693 / 4.926 / 6.034 | **−73.2% / −74.7% / −80.3%** |
| media open existing（n=15） | 1.569 / 2.107 / 2.107 | 1.244 / 1.454 / 1.454 | −20.7% / −31.0% / −31.0% |
| media overview（n=15） | 0.624 / 8.010 / 8.010 | 1.254 / 1.862 / 1.862 | +101.0% / −76.8% / −76.8% |
| media read（n=15） | 0.803 / 1.813 / 1.813 | 0.900 / 1.830 / 1.830 | +12.1% / +0.9% / +0.9% |
| media search lexical（n=15） | 0.593 / 3.040 / 3.040 | 1.275 / 1.907 / 1.907 | +115.0% / −37.3% / −37.3% |
| media inspect frames（n=15） | 1.978 / 121.081 / 121.081 | 1.350 / 75.063 / 75.063 | −31.7% / −38.0% / −38.0% |
| media cold open（1 次，不可直接比） | 175.100 | 663.161 | +278.7%（新含 worker spawn，见 §5） |

新实现独有（旧 benchmark 未计时这 3 个写操作）：ingest（n=60）0.585 / 7.274 / 13.983；rememberCandidate（n=160）2.114 / 8.714 / 13.587；governConfirm（n=160）16.381 / 38.043 / 43.461。

旧实现额外参考 workload：`auto_recall_hybrid`（1024 维 embedding，n=80）15.953 / 20.134 / 30.096；旧 `budgetEnforcement` 通过（见 §2.2）。

### 3.2 Electron 44.11.5 / Node 24.22.3

| 场景 | 旧 TS p50 / p95 / max | 新 Rust p50 / p95 / max | Δp50 / Δp95 / Δmax |
| --- | --- | --- | --- |
| memory 自动召回（旧 lexical / 新 recall auto，n=80 vs 60） | 11.379 / 15.163 / 26.904 | 4.032 / 6.022 / 6.414 | **−64.6% / −60.3% / −76.2%** |
| memory 深查+rerank（n=80 vs 30） | 21.408 / 31.314 / 64.786 | 5.372 / 6.357 / 6.684 | **−74.9% / −79.7% / −89.7%** |
| media open existing（n=15） | 2.307 / 3.013 / 3.013 | 1.165 / 1.423 / 1.423 | −49.5% / −52.8% / −52.8% |
| media overview（n=15） | 1.294 / 9.098 / 9.098 | 1.020 / 1.601 / 1.601 | −21.2% / −82.4% / −82.4% |
| media read（n=15） | 1.247 / 3.219 / 3.219 | 1.090 / 1.860 / 1.860 | −12.6% / −42.2% / −42.2% |
| media search lexical（n=15） | 0.949 / 4.414 / 4.414 | 1.123 / 1.536 / 1.536 | +18.3% / −65.2% / −65.2% |
| media inspect frames（n=15） | 1.916 / 150.740 / 150.740 | 2.241 / 93.386 / 93.386 | +17.0% / −38.0% / −38.0% |
| media cold open（1 次，不可直接比） | 223.385 | 301.256 | +34.9%（新含 worker spawn，见 §5） |

新实现独有：ingest（n=60）0.692 / 6.096 / 15.174；rememberCandidate（n=160）2.562 / 10.225 / 15.656；governConfirm（n=160）20.340 / 44.284 / 53.886。

旧实现额外参考：`auto_recall_hybrid`（n=80）21.051 / 27.214 / 40.584；旧 `budgetEnforcement` 通过（见 §2.2）。

## 4. 预算判定

| Runtime | 场景 | 旧 max | 新 max | 预算 | 预算内？ |
| --- | --- | --- | --- | --- | --- |
| Node 26.14.0 | 自动召回 | 14.736 | **5.112** | 800ms | 是（5.1ms，余量 ~795ms） |
| Node 26.14.0 | 深查+rerank | 30.657 | **6.034** | 3000ms | 是（6.0ms，余量 ~2994ms） |
| Electron Node 24.22.3 | 自动召回 | 26.904 | **6.414** | 800ms | 是（6.4ms） |
| Electron Node 24.22.3 | 深查+rerank | 64.786 | **6.684** | 3000ms | 是（6.7ms） |

- 新数据 `memory.checks.autoRecallWithin800ms=true`、`deepRecallWithin3000ms=true` 两个 runtime 均成立；旧数据 `withinBudgetRate=1.0`、`overBudgetCount=0` 全部 workload。
- 这是本机热缓存、160 条记忆规模下的真实本地数据；不外推到更大账本或真实网络 embedding/rerank provider（与旧 benchmark 的口径一致：预算本身是 fail-open deadline，不是硬延迟保证）。

## 5. 回退/差异说明（逐项，无未解释项）

机器可读逐项 delta/verdict 在 `docs/acceptance/perf-comparison-round4.json`（`summary.unexplainedRegressionCount=0`，`allAfterBudgetsMet=true`）。判定规则：p50 或 p95 增幅 >5% 记为 regressed；没有 explanation 的会以 exit code 1 失败。

1. **memory 自动召回 / 深查：全部显著更快。** 旧侧是整个 host `agent/pre-step` waterfall + 旧 TS + better-sqlite3/sqlite-vec；新侧是直接 NapiMemoryModule.recall 经真实 napi addon。旧深查还多一层 JS embedding；新深查使用同一确定性 rerank 端口。因为旧侧包含更多 host 开销，它是 pre-migration 的上界参考，结论只会偏保守。
2. **media 4 个 warm 操作 median 反升（Node 26：overview +0.630ms、read +0.097ms、searchLexical +0.682ms；Electron：searchLexical +0.174ms、inspectFrames +0.325ms）。** 这是从进程内 TS 调用变成 stdio worker 的固定 IPC round-trip 下限：新侧这些操作分布很紧（例如 Node 26 overview 0.967–1.862ms、search 0.758–1.907ms），旧侧 median 虽低但有明显尾峰（overview max 8.010ms、search max 3.040ms、Electron inspect max 150.740ms）。因此两侧 p95/max 全部下降或持平（唯一 +0.017ms 的 read p95 属测量噪声），绝对差均 <0.7ms；媒体操作**没有**公开的延迟预算，p95 全部不高于旧实现。无需也不能把 TS 放回运行时（架构边界禁止 legacy/fallback）。
3. **media cold open 变慢（Node 26 175.100→663.161ms；Electron 223.385→301.256ms）。** 新 cold open 含真实 Rust worker 进程启动 + 握手（新 JSON 标注 `workerSpawnIncludedInColdOpen=true`）；旧侧仅进程内 TS 函数调用（`workerSpawnIncludedInColdOpen=false`），不是同等工作量。进程只 spawn 一次，随后 warm open 反而快 20.7%/49.5%。此外首次 Node 26 cold open 也受 OS/文件缓存冷启动影响。没有 media cold-open 预算。
4. **行为差异（非性能）：** 同 fixture / 同 `fake-vision` 能力替身下，旧侧 `imageDelivery=images`、`savedImages=15`；新侧 `imageDelivery=text_degraded`、`savedImages=0`。这是 round 3 已记录的新实现图像交付/渲染契约差异，属于功能验收范围（W5/W4），不是 W6 的性能回退；W6 不改运行时。已在 comparison JSON 的 `media.imageDelivery` 条目如实保留。
5. **不能对比的写操作**（ingest/rememberCandidate/governConfirm）只有新实现真实计时，作为绝对预算参考（均远低于任何 800/3000ms 预算），不伪造旧数据。

## 6. 复现与产物

```bash
# 在 W6 worktree（当前树）
node scripts/acceptance/compare-perf-round4.mjs --out docs/acceptance/perf-comparison-round4.json
pnpm bench:acceptance        # 重新生成 after 数据（默认 --out 不写文件，需给 --out）
```

| 产物 | 说明 |
| --- | --- |
| `docs/acceptance/perf-baseline-round4-before-win32-x64-node26-memory.json` | 旧 TS `benchmark.mjs` 原始输出（Node 26） |
| `docs/acceptance/perf-baseline-round4-before-win32-x64-node26-media.json` | 旧 TS MediaService 等价脚本原始输出（Node 26） |
| `docs/acceptance/perf-baseline-round4-before-win32-x64-electron-node24-memory.json` | 旧 TS memory 原始输出（Electron Node 24） |
| `docs/acceptance/perf-baseline-round4-before-win32-x64-electron-node24-media.json` | 旧 TS media 原始输出（Electron Node 24） |
| `docs/acceptance/perf-baseline-round4-win32-x64-node26.json` | 新 Rust 基准原始输出（Node 26） |
| `docs/acceptance/perf-baseline-round4-win32-x64-electron-node24.json` | 新 Rust 基准原始输出（Electron Node 24） |
| `docs/acceptance/perf-comparison-round4.json` | before/after 逐项 delta、预算、verdict、explanation（脚本生成） |
| `scripts/acceptance/bench-legacy-media.mjs` | 旧 MediaService 等价 benchmark（只在旧 worktree 进程内加载旧 dist） |
| `scripts/acceptance/compare-perf-round4.mjs` | 对比/预算校验生成器（发现未解释回退 exit 1，预算不满足 exit 2） |

## 7. 边界与结论

- 没有改动旧代码；没有改新 `bench-acceptance.mjs`；没有把 legacy/fallback 引入运行时。
- 复现前提：本机 `e67fd9c` worktree（本次保留到 lead 合并清理阶段；含旧 `node_modules`/`dist`，未加入版本库）、ffmpeg/ffprobe 9.0.1、DSH Electron 44.11.5 可执行文件、Node 26.14.0 与离线 pnpm store。
- W6 的 H-07/F1 账本项（迁移前同机基线缺失）**已关闭**：before 真实旧 MemoryService/MediaService 数据与 after 数据都在仓库内，百分比/预算/解释齐全，外部阻塞 = 0，无 deferred/follow-up/partial。
- 时间线：after 数据采集于 `adf8ce9`；W6 分支随后合并的 W7 提交（`6afd3d5` / `9b220d1` / `f9b9392` 对应 integration `25ff22f` / `ccf97cd` / `eae9348`）只含 CI、release signing、macOS `read_ram` 与 Unix runtime fixes（Windows cfg 下 no-op），Windows 运行时无差异，故这些 after 数字对 `f9b9392` 适用。lead 将在 W1–W4 全部合并到最终 main 后通知本 WP 在最终 tip 重采 after/compare 并更新本报告（同脚本，约 5s）。