# Spec #67 / Issue #79 最终验收报告

- 日期：2026-12-24（Asia/Shanghai）
- 验收分支：`t79-final-acceptance`，从 `integration/spec-67-rust-core` tip `43b1341` 切出
- 结论：**架构骨架迁移已落地，但双轴代码审查发现的安全门、超时与假成功数据缺陷需先修复；Issue #79 的 5 个验收 checkbox 并非全部达成。** 本报告逐项标注达成/未达成与证据，不用替代验证或新基线冒充未做的验收。
- 代码审查跟进：[Spec #67 双轴代码审查与处置记录](./spec-67-code-review.md)（`review-fixes` 分支逐项列出已修复、未修复的 blocker 与剩余风险）。
- 上位决策：[ADR-0015](../adr/0015-host-agnostic-domain-seams-and-rust-core.md)；当前接口/协议：[docs/architecture/](../architecture/)。

## 1. 验收 checkbox 逐项判定

| # | Issue #79 验收项 | 判定 | 已达成证据 | 未达成 / 未验证 |
| --- | --- | --- | --- | --- |
| 1 | 仓库中不再存在旧 TS 领域实现或其依赖；架构边界测试与 CI 全绿。 | **部分达成（CI 未实际运行）** | 旧 `MemoryService`/旧媒体领域文件/旧测试与依赖已删除；新增最终清理审计测试通过；`pnpm-lock.yaml` 无 `better-sqlite3`/`node-sqlite3-wasm`；运行时 TS 无 JS SQLite 驱动导入/无 LEGACY/FALLBACK 环境开关；一次性 `node:sqlite` 原型已删除；实际 tarball 校验通过。 | GitHub Actions workflow 已新增但**未在 GitHub 上执行**，本机也无法证明远端“CI 全绿”；旧测试是删除而非等价迁移；`packages/memory/test*` 仍只在测试中导入 `node:sqlite` 读取 fixture/验证向量元数据（非运行时依赖，审计测试明确放行）。 |
| 2 | 记忆 218 与媒体 124 条测试的接缝版全绿；黄金对照与迁移升级通过。 | **未达成** | 当前接缝测试全绿（见 §2）；冻结旧记忆账本 v9/v10 的原地迁移、黄金召回与检索黄金测试保留并通过；记忆 napi / 媒体 worker RPC 的真实二进制测试通过。 | 旧 218/124 条没有逐条迁移：当前是 contracts 8 条具名测试（Node `--test` 另把 3 个类型探针文件计为条目，输出 11）、architecture 11、memory 21、media 34、cargo 100。媒体旧黄金对照/旧测试随旧实现删除；没有旧/新实现逐字段差异对照，也没有旧媒体库升级黄金测试之外的完整行为等价证明。 |
| 3 | 真实 DSH 洁净 profile 全链路验收通过；性能不回退到无法满足既有预算。 | **部分达成** | 在隔离临时 `DSH_HOME` 下用真实 DSH 0.3.0-rc.5（Electron Node 24.22.3）新建 headless profile，安装实际打包产物后实测：插件加载、记忆 turn 捕获落库、预置 active 记忆经 pre-step 注入并让模型答出 `ORBIT-KESTREL`、五个媒体工具均 ok、`copilotMedia.status()` 返回 `degraded: []`（§3）；迁移后 auto recall / deep rerank 延迟远低于 800ms/3000ms 预算（§4）。 | 不是“完整全链路”：真实设置页 UI 未人工验收；真实宿主级热重载/卸载/崩溃恢复/取消/错误码故障注入未做（现有覆盖为 Cordis/协议测试）；媒体无真实推理适配器，`media_inspect` audio 仍 `audio_not_configured`；**仓库中没有迁移前同机性能基线**，因此无法证明“不回退”，只能证明当前预算满足。 |
| 4 | 打包产物在 Electron Node 24 与 Node ≥22.18 可加载；跨平台矩阵/签名验证。 | **部分达成（跨平台/签名/Node 22.18 未做）** | win32-x64：Node 26.14.0 与 DSH Electron 44.11.5 / Node 24.22.3 下真实加载 addon 完成 open/ingest/remember/recall，并驱动真实 Rust worker 完成 status/ping；发现并修复 `packages/memory/native/.gitignore` 导致 addon/sqlite-vec 从 tarball 消失的打包 bug；`pnpm verify:package` 实际打包断言通过。 | 本机未运行 Node 22.18.0；Linux/macOS、arm64 未运行；CI 三平台 + Node 22.18/24/26 矩阵仅配置未执行；**没有任何代码签名**（无证书、无签名步骤、未发布）；DSH Electron 的真实 GUI 安装/插件管理器加载未做。 |
| 5 | ADR/文档与实现一致；Spec #55 解除阻塞并可由其子票在新架构上实现。 | **部分达成（#55 未正式解除）** | README、AGENTS、两个子包 README 重写/更新；架构文档加 #79 修订说明；实现/设计/研究历史文档全部标注为迁移前历史资料；ADR-0015 增补最终验收状态；ADR-0002 去掉已删原型死链；#79 报告如实列出能力缺口。新接口/Rust worker/Spec #55 的 `Reconnaissance` 接缝已存在。 | 旧记忆能力子集与媒体推理/admin 能力未迁入，Spec #55 子票能否直接产出完整预期行为仍依赖补齐这些缺口；是否正式解除 #55 阻塞应由 lead/维护者根据本报告决定（本票未改 #67/#55 issue 状态，也未关 issue）。 |

## 2. 本机实际运行回归（win32-x64）

运行环境：Windows，Niubash；Node `v26.14.0`；DSH Electron `44.11.5` 内置 Node `24.22.3`；pnpm `12.25.1`；cargo/rustc `1.100.1`；24 个逻辑 CPU；ffmpeg/ffprobe 在 PATH。

| 命令 | 结果 |
| --- | --- |
| `pnpm install --frozen-lockfile --offline --store-dir C:\Users\ellio\.dsh\pnpm-store\v11` | 通过；lockfile 未改。 |
| `pnpm test`（验收前基线） | 通过；contracts 8 条具名测试（Node 输出 11 条目，含 3 个类型探针）、architecture 9、memory 21、media 34，全部 pass。 |
| `pnpm test:cargo` | 通过；contracts 6、memory-core 37、media-worker 57，共 100，0 failed。 |
| `pnpm build`（release addon + release worker + tsc） | 通过；生成 `packages/memory/native/dsh_copilot_memory_core.node`（8,111,104 B）、`native/sqlite-vec/vec0.dll`（289,280 B）、`packages/media/bin/win32-x64/dsh-copilot-media-worker.exe`（8,306,176 B）。 |
| `node packages/memory/scripts/smoke-native.mjs` | 通过：Node 26.14.0 / napi 10，`ok:true`，envelope→remember→recall 返回同一 record。 |
| `ELECTRON_RUN_AS_NODE=1 '/d/DeepSeek Harness/DeepSeek Harness.exe' packages/memory/scripts/smoke-native.mjs` | 通过：Node 24.22.3 / Electron 44.11.5 / napi 10，`ok:true`。 |
| `node packages/media/scripts/smoke-media-worker.mjs` | 通过：真实 worker 握手 ready（protocol 1/schema 1，capabilities 含 media），status 与 ping 正常。 |
| `ELECTRON_RUN_AS_NODE=1 '/d/DeepSeek Harness/DeepSeek Harness.exe' packages/media/scripts/smoke-media-worker.mjs` | 通过：Electron Node 24.22.3 下同样完成真实 worker status/ping。 |
| `node scripts/acceptance/verify-package-contents.mjs` | 通过：四个 tarball 中 contracts 42 文件、memory 37、media 43、root 9；memory 含 `package/native/dsh_copilot_memory_core.node` 与 `package/native/sqlite-vec/vec0.dll`；media 含 `package/bin/win32-x64/dsh-copilot-media-worker.exe`；打包后的 manifest 不含 `workspace:` 协议。 |
| `node --test test/architecture-boundaries.test.mjs`（新增 2 条后） | 通过：11/11（见 §5 改动）。 |
| `pnpm typecheck` / `pnpm test`（最终提交前复跑） | 见 §6 最终复跑记录（以最终提交前输出为准）。 |

**打包 bug 修复记录**：修复前实际执行 `pnpm pack` 得到 memory tarball 仅 94KB、35 个文件，不含 addon 与 sqlite-vec；原因是 `packages/memory/native/.gitignore` 中的 `*.node`/`sqlite-vec/` 覆盖了 `package.json#files`。删除该嵌套 ignore，把两条规则移到根 `.gitignore` 后，重新打包得到 37 个文件，包含 8.1MB addon 与 vec0.dll（tarball 由 94KB 级变为包含原生二进制）。这直接阻碍真实 DSH 安装后的 addon 加载，属于本次最终验收实际修复的关键缺口。

## 3. 真实 DSH clean-profile（不是模拟 Cordis 替代）

使用的真实安装：`D:\DeepSeek Harness`，CLI 版本 `0.3.0-rc.5`，Electron 44.11.5 / Node 24.22.3。CLI 通过下面方式直接运行（避免 `.cmd` 在含空格路径上的转发问题）：

```sh
ELECTRON_RUN_AS_NODE=1 '/d/DeepSeek Harness/DeepSeek Harness.exe' --expose-internals \
  '/d/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js' \
  --profile accept79 --patch <tmp>/accept79-overlay.yml --json "<task>"
```

### 3.1 隔离与安装步骤（已实际执行）

1. 新建临时 Windows 目录作为唯一 `DSH_HOME`（`C:\Users\ellio\AppData\Local\Temp\dsh-t79-home-AhZB4U`），不读写用户已有 profile 作为运行环境。
2. `DSH_HOME=<tmp> dsh --profile accept79 --from-default-profile headless --dump-config` 从 DSH 自带 headless 模板创建全新 profile；composed config 中没有旧插件。
3. 执行 `pnpm pack` 打包 contracts / memory / media / root；修好 `.gitignore` 后 memory tarball 含 addon 与 sqlite-vec。
4. 因为尚未发布到 npm registry，在**临时 profile** 的 `pnpm-workspace.yaml` 用 `overrides` 把四个 `dsh-copilot*` 0.0.0 指向本地 tarball（`file:`），`package.json` 直接声明四个依赖并把 `dsh-copilot` 加入 `dsh.profile.bundles`；`DSH_HOME=<tmp> dsh plugin --profile accept79 install --offline` 成功，hoisted 安装。`node_modules/dsh-copilot-memory/native/` 与 `node_modules/dsh-copilot-media/bin/win32-x64/` 中都能看到真实二进制。
5. `--dump-config` 输出末尾显示三个 `dsh-copilot` / `dsh-copilot-memory` / `dsh-copilot-media` 条目。
6. `--patch` overlay 只给临时 profile 增加指向本机 `http://127.0.0.1:3425/v1` 的 `llm-pi-ai` provider（模型 `auto/deepseek-v4.1-flash`）与 `agent-default-model`；环境变量 `MAGPIE_GATEWAY_KEY=local-placeholder`（本机网关不带鉴权时可用；未读取或复制用户凭据）。

### 3.2 记忆全链路（真实 DSH 会话）

- **Run 1（空 profile 首轮）**：`--json "Reply with the single word READY and nothing else."` → exit 0，最终消息 `READY`，stderr 为空。之后检查 `$DSH_HOME/data/dsh-copilot-memory/memory.sqlite`：由真实插件创建；`memory_envelopes` 1 行、`memory_envelope_blocks` 2 行、`evidence` 2 行（用户消息 + 最终助手消息），source_id 形如 `session-<id>:turn:1`，scope 为 task。说明 turn/end 捕获经真实 DSH 事件落库。
- **预置 active 记忆**：用 `NapiMemoryModule` 打开同一个 DSH 生成的账本，`remember action:'proposal'` 创建 `record_acc79_1`（初始 candidate；自动激活因策略返回 `auto_activation_blocked`，随后 `govern action:'confirm'` 使其 active，rev=2，scope `user:owner`，内容包含唯一自造代号 `ORBIT-KESTREL` 与“concise, evidence-backed answers”）。这不是通过 DSH 工具写，而是作为预先存在的记忆数据准备。
- **Run 2（新 session）**：任务 `What is the project codename mentioned in your injected memory? Reply with the codename only.` → exit 0，stderr 为空，最终消息 `ORBIT-KESTREL`。该代号只存在于预置账本，不在新会话历史或 workspace；这验证 `agent/pre-step` 召回经 Rust napi/FTS 检索并注入真实 DSH 模型上下文。
- **Run 3（媒体轮）**之后再次检查账本：原有 envelope 保留，新增的 turn 继续被捕获；真实 DSH 运行后锁文件由插件生命周期释放，我们的离线检查脚本可再次打开同一账本。

### 3.3 媒体五工具（真实 DSH 模型调用）

把仓库 fixture `crates/dsh-copilot-media-worker/tests/fixtures/tiny-2s.mkv`（31,315 B，ffprobe 时长 2064ms）复制到临时目录，任务要求模型对绝对路径依次调用五个媒体工具并复用 mediaId。真实 DSH `--json` 输出包含 5 个 `tool_call` 与 5 个 `tool_result`（status 均为 completed），最终消息：

```text
summary mediaId=med_f77372ecfbcc405e6acbb9c59b9e5233 open=ok overview=ok search=ok read=ok inspect=ok
```

实际工具渲染输出摘要：

- `media_open`：`opened`，时长 2064ms，content_hash `sha256:2858a0512d6581b017e59fcf73ab1a8535ff9076bf33fcb5ce54990f95fbf041`，31315 bytes，source local_path，coverage unknown no。
- `media_overview`：时长 2064ms，range [0,2064)，audio 2064ms / video 2064ms / speech 0ms / labels 0ms / speakers 0ms，coverageUnknown no，structural available，semantic not_analyzed。
- `media_search`（query `tiny`）：`no_hits`，returned 0 of 0，effectiveMode lexical，`degraded: embedding_not_configured`；这是诚实降级，不代表媒体为空。
- `media_read`：`ok`，returned 1 of 1，evidence id `evd_1c6b4b4e46b8dacb20dc41b835d872ee`，[0,2064)ms，类型 audio_event/audio_activity（energy threshold）。
- `media_inspect`（0–1000ms）：`ok`，imageDelivery `images`，request id `f8cd9214-4ac6-4f3a-b208-f1929936bfb5`，新增 1 帧 `frm_215a11e293c8a73296255fa764ed1d96`（0ms，160x120 JPEG，5567 bytes）；worker 写入 `$DSH_HOME/data/dsh-copilot-media/media.sqlite`（344,064 B）与 `media-worker-artifacts/frm_215a11e293c8a73296255fa764ed1d96.jpg`。说明真实 ffprobe/ffmpeg、worker SQLite 与宿主 `attachments.saveImages` 图像回写均运行。

### 3.4 设置 remote 服务（真实 DSH 运行时）

为验证 `ctx.copilotMedia` 在真实 DSH 中可用，在**临时 profile** 放了一个仅用于探测的 `accept79-probe` 插件（未进仓库、未进发布包），通过 overlay `insert` 加载；它 `ctx.inject(['copilotMedia'])` 后调用 `await c.copilotMedia.status()` 并把结果写到临时文件。真实 DSH 运行 exit 0，探测输出：

```json
{"ok":true,"statusKeys":["degraded","detail","generatedAt","installedArtifacts","notice","ready","selectedRuntime","selectedTier","semanticSearchAvailable","speechAvailable","tagAvailable","artifacts","capabilities","diarization","downloads","hardware","manifest","models","policy","recommendation","runtime","runtimes","speech","tag","tiers"],"speechConfigured":false,"capabilities":{"frameInspection":true,"lightProbe":true,"lightStructural":true,"modelDownload":true,"runtimeManagement":true,"semanticSearch":false,"smokeTest":true,"soundMusicLabels":false,"speechRecognition":false},"degraded":[]}
```

这证明真实 DSH 运行时中 `copilotMedia.status()` 的 worker 状态投影可用且无缺失宿主服务标记；**没有**在真实浏览器/DSH 设置页上点击九个 remote-methods，也没有验证旧 `client.js` 页面视觉/交互（Cordis `host-switch.test.mjs` 覆盖参数校验、九个 remote 方法翻译与卸载清理）。

### 3.5 真实 DSH 验收边界

- 该链路使用临时 `DSH_HOME` 与真实 DSH CLI/Electron Node，但通过 `overrides` 安装本地 tarball，而不是已发布 npm 包；也未经过 DSH GUI 的 Plugin Manager 页面。
- 只做了 headless（无 UI）最小链路；真实设置页、多模型/凭据、热重载、崩溃恢复、取消/超时与真实错误码 UI 未做。
- 设置 remote 探测插件和模型 overlay 仅存在于本次临时目录，未进入仓库/发布包；报告中已披露。
- 结果可重复性：需要本机安装 DSH 0.3.0-rc.5、可用本机 Magpie 网关和 ffmpeg；未把模型调用当作离线/CI 门禁。上面列出的步骤可复现；持久证据是仓库中的验收报告与性能 JSON，临时 `DSH_HOME` 属于本次运行环境。

## 4. 迁移后性能基线（可复现脚本）

脚本：`scripts/acceptance/bench-acceptance.mjs`（根 `pnpm bench:acceptance`）；原始数据：`docs/acceptance/perf-baseline-win32-x64-node26.json`、`docs/acceptance/perf-baseline-win32-x64-electron-node24.json`。

- 记忆：真实 napi addon，临时 SQLite；先做 60 次 ingest，再创建 160 条 active commitments（160 candidate + 160 confirm），warmup 后测 60 次自动 recall（`deep:false`，limit 5）与 30 次深查 `deep:true`（注入确定性内存 rerank 端口，验证 `reranked:true` 且 rerank 被调用 30 次）；每个数字是单次端到端调用耗时（ms）。
- 媒体：真实 release worker + 真实 ffprobe/ffmpeg，临时媒体库，fixture `tiny-2s.mkv`，15 次 warm 迭代；宿主 LLM/attachments 用测试替身（不访问网络）。`coldOpen` 包含 worker 首次 spawn + 握手（只测一次）。
- 预算参考：[memory-retrieval-rust.md](../architecture/memory-retrieval-rust.md) 记录的自动召回 800ms、深查 3000ms。

| 场景 | Node 26.14 p50 / p95 / max (ms) | Electron Node 24.22 p50 / p95 / max (ms) |
| --- | --- | --- |
| memory ingest（n=60） | 0.282 / 3.001 / 8.639 | 0.262 / 3.839 / 10.675 |
| memory remember candidate（n=160） | 1.711 / 8.056 / 11.407 | 1.753 / 8.070 / 11.171 |
| memory govern confirm（n=160） | 14.825 / 35.090 / 39.922 | 15.221 / 35.678 / 46.173 |
| memory recall auto（n=60） | 2.477 / 2.681 / 2.812 | 2.492 / 2.785 / 2.832 |
| memory recall deep+rerank（n=30） | 2.843 / 2.983 / 3.119 | 2.884 / 3.142 / 3.320 |
| media cold open（1 次，含 worker spawn） | 232.733 | 204.916 |
| media open existing（n=15） | 0.950 / 1.334 / 1.334 | 0.804 / 1.099 / 1.099 |
| media overview（n=15） | 0.663 / 0.994 / 0.994 | 0.692 / 0.931 / 0.931 |
| media read（n=15） | 0.785 / 1.147 / 1.147 | 0.658 / 0.965 / 0.965 |
| media search lexical（n=15） | 0.818 / 1.302 / 1.302 | 0.825 / 1.321 / 1.321 |
| media inspect frames（n=15，命中缓存） | 1.046 / 60.772 / 60.772 | 1.188 / 72.036 / 72.036 |

**预算判定**：两次运行自动 recall max（2.812 / 2.832ms）远低于 800ms；deep+rerank max（3.119 / 3.320ms）远低于 3000ms（本机热缓存、160 条规模，不外推大账本/网络模型）。**前后对比**：仓库中没有迁移前同机旧 TS 基线数据（旧 `eval/bench` 脚本只存在于已标注为历史的文档中，随旧实现删除且未保留可复跑实现），因此本报告**不给出迁移前后比值或“未回退”结论**；这些数据只能作为迁移后基线。

## 5. #79 在 worktree 中落地的实际改动

1. **打包关键修复**：删除 `packages/memory/native/.gitignore`，把 `/packages/memory/native/*.node`、`/packages/memory/native/sqlite-vec/` 移到根 `.gitignore`；修复了 `pnpm pack` 丢失 addon/sqlite-vec 的问题。新增 `scripts/acceptance/verify-package-contents.mjs`（`pnpm verify:package`）真实打包并断言内容。
2. **旧实现清理**：删除一次性 `packages/memory/prototype/sqlite-multimodal/`（只用 `node:sqlite`+`sqlite-vec` 的 throwaway 原型，已非生产代码）；更新 ADR-0002/设计文档死链。
3. **架构边界与审计**：`test/architecture-boundaries.test.mjs` 增加 2 条测试（现共 11 条）：打包清单/ignore 规则不得再隐藏原生二进制；全仓运行时 TS 不得导入 JS SQLite 驱动、包清单/lockfile 不得含被移除驱动、不得残留旧媒体 TS 领域文件或原型、不得出现 LEGACY/FALLBACK 等生产回退环境开关。
4. **CI**：新增 `.github/workflows/ci.yml`：windows Node 26 全量（typecheck/test/cargo/build/真实 addon+worker smoke/verify:package/bench 基线上传）；ubuntu/macos/windows 的 Node 24 构建+加载+打包验证+cargo 测试；ubuntu 上 Node 22.18.0/24/26 加载矩阵。**尚未实际执行。**
5. **性能基线**：新增 `scripts/acceptance/bench-acceptance.mjs` 及两份实测 JSON。
6. **文档**：重写根 `README.md`（去掉旧 eval/benchmark/better-sqlite3 段落）；更新 `AGENTS.md`、`packages/memory/README.md`、`packages/media/README.md`；所有 `docs/architecture/*.md` 顶部加 #79 修订说明；所有 `docs/implementation/`、`docs/design/`、`docs/research/` Markdown 顶部加“历史资料（迁移前 TS 架构）”提示；ADR-0015 增补最终验收状态；ADR-0002/设计文档去除已删原型链接；本报告。
7. 未关闭任何 issue、未 push、未改动源 checkout/集成分支与用户 profile（只读查看过用户 profile 的模型配置用于构造临时 overlay，未复制凭据）。

## 6. 最终提交前复跑记录

- `pnpm typecheck`：exit 0（contracts + root + memory + media）。
- `pnpm test`：exit 0；contracts 8/8 条具名测试（Node 报告 11 条目，另 3 个是 `test/types/*.ts` 编译探针）、architecture 11/11、memory 21/21、media 34/34（共 **74 条 JS 具名测试**，0 fail；Node 条目数 77 是含 3 个类型探针的计数）。这是验收提交时点的数字，`review-fixes` 之后的新增测试与最终计数见代码审查记录。
- `pnpm test:cargo`：exit 0；所有测试二进制合计 100 passed、0 failed（contracts 6、memory-core 37、media-worker 57）。
- `node --no-deprecation scripts/acceptance/verify-package-contents.mjs`（等价 `pnpm verify:package`）：exit 0；contracts 42 / memory 37 / media 43 / root 9 个打包文件，原生 addon、sqlite-vec 与 worker 均在 tarball 中。
- 真实 addon/worker 冒烟（Node 26.14 与 Electron Node 24.22.3）在本轮改动前后均 exit 0；本轮后续改动只涉及文档、.gitignore、测试与验收脚本，未改 Rust/TS 运行时实现。

## 7. 对关闭 #67 与后续工作的建议

1. **不要现在把 #79 标记为全部完成/关闭 #67**：checkbox 2 明确未达成，1/3/4/5 均仅部分达成。建议 lead 在 #79 记录本报告、承认工程收口与真实 DSH 最小链路已通过，同时保留或拆分未完成项为子票：
   - 旧 342 条测试/黄金行为的逐条等价迁移与差异对照（尤其媒体旧黄金、旧工具富输出、旧设置页）；
   - 未迁入记忆能力（反思/世界模型/观测页/实体冲突/评测决策/推广/ACL/ops 控制面）与默认 `MemoryModels` 编排；
   - 媒体 whisper.cpp/sherpa-onnx/ONNX 推理适配器、`MediaAdministration.index/analyze/music/inspectDelivery`、完整 retention/一致性修复；
   - CI 首次真跑并修复平台差异；补 Node 22.18、Linux/macOS、arm64 实测；
   - 发布签名（Windows 代码签名 / macOS 签名+公证 / Linux 发布校验与 SBOM）与真实 DSH GUI Plugin Manager 安装验收；
   - 真实设置页/热重载/崩溃恢复/取消/错误码的宿主级故障注入与旧 TS 同机性能基线（若需“不回退”声明）。
2. **Spec #55**：架构接口、worker 隔离、`Reconnaissance` 接缝与 clean profile 插件化安装已具备，可作为子票实现的基础；但若“解除阻塞”意味着旧功能完整验收，则尚未满足。建议明确把 #55 的阻塞条件改为“仅架构阻塞已解除；旧能力迁移缺口另列”，并由 lead 更新 #55/子票标签与依赖，而不是以 #79 全绿为前提。
3. **收口提交顺序**：先提交打包修复与验证/审计测试/CI/基准脚本/文档（本分支），合并 `integration/spec-67-rust-core`；在 PR/issue 中引用本报告；#67 的最终关闭由维护者根据“旧 342 条等价迁移/完整全链路/签名跨平台”的取舍决定——不要把本报告当作全部通过。

## 8. 代码审查勘误与 `review-fixes` 补充（2026-12-24）

双轴代码审查（Spec 15 条、Standards 27 条）在 b8d4499 上完成，完整处置见 [Spec #67 双轴代码审查与处置记录](./spec-67-code-review.md)。本报告需要更正的声明：

- **测试计数（H5）**：§2/§6 原写 contracts 11。实际 `test(...)` 具名测试为 **8** 条；Node `--test` 把 `packages/contracts/test/types/{memory,media,ports}.ts` 三个编译探针也各报告为一个通过条目，因此输出 11。JS 具名测试总数为 **74**，Node 条目总数 77。验收提交时点的 architecture 11、memory 21、media 34、cargo 100 静态计数不变；`review-fixes` 之后新增的测试使最终数字变化，见代码审查记录 §6。
- **健康/状态字段（H2/H3/H4）**：原报告没有指出设置/健康视图的硬编码假成功数据。`review-fixes` 已把记忆 `status()` 改为只投影 Rust 返回的 ledger 总数与真实配置，其余计数/队列/检索统计显式为 `null` + degraded 原因；`rebuild/verify` 返回 Rust 的真实 FTS 报表并把账本/图/向量一致性标为未报告（`null`），不再声称 `ledgerIntact: true`；媒体 `getStatus()` 不再在未接触 worker 时报 ready/counts/features。
- **图像出站许可（H-04）**：§3.3 的真实 DSH 运行记录发生在旧行为（只要模型支持 image 就 `saveImages`）下。`review-fixes` 在 TS 工具/宿主入口接入了 `OutboundPolicy.check`：`MediaRuntimeOptions.outboundPolicy` 未注入、抛错或 `allowed !== true` 时**不拉帧、不 `saveImages`**，`imageDelivery` 为 `text_degraded`。默认插件没有内置操作者策略，因此按新代码，未显式提供策略的宿主里真实 `media_inspect` 不会上传帧；§3.3 的 `imageDelivery: images` 证据不适用于新默认，需要宿主提供许可策略后重跑真实 DSH 图像链路。
- **做题范围**：上述修复不改变 §1 的最终判定。C-01、H-01、H-02（index/analyze/music/inspectDelivery 仍未实现）、H-03、H-05、H-06、H-07、M-01、L-01 以及 S2/S3/S6 等结构/测试/跨平台缺口仍在代码审查记录中列为 blockers/后续票。
