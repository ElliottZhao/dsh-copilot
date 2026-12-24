# Spec #67 补齐轮 3 — Issue #93 真实 DSH `MEDIA_SOURCE_UNAUTHORIZED` 诊断、回归与 clean-profile 复验

- 日期：2026-12-24（Asia/Shanghai）。
- 分支：`g3-host-auth-repro`；worktree：`.agents/worktrees/g3-host-auth-repro`；基线：`e501f89`。
- 实现提交：`5d34b4f`（`fix(media): normalize Windows user path grants before worker match`）；本验收文档在其后提交。
- 范围：只处理 #93（补齐轮 3；H-06/H-07 的该次真实失败）。不修改 #55–#66，不改 Rust 领域实现、不恢复 TS 领域实现、不加生产开关。

## 1. 结论

**根因已确定并复现：这是宿主适配器的 Windows 路径规范化不一致，不是 cwd 限制，也不是 current-turn 事件选取边界。**

`packages/media/src/host.ts` 的 `authorizationFromExec` 对用户文本中的绝对路径执行 `isAbsolute(candidate) ? candidate : ...`，在 Windows 上原样保留了 `C:/...` 的前斜杠授权。`packages/media/src/tools.ts` 的 `media_open` 则对模型给出的 `path` 无条件调用 `node:path.resolve(...)`，把请求中的 `C:/...` 规范化为 `C:\...`。Rust worker 的 `authorize_source` 仍按 host 下发 grant 的 exact string 匹配（`grant.locator == locator || grant.host_path == locator`），两个拼写永不相等，于是返回 `MEDIA_SOURCE_UNAUTHORIZED`。模型第二次改用反斜杠仍无法命中，因为 grant 还是用户消息里的前斜杠原串。这同时解释了 round-2：Run4 的用户消息本身使用反斜杠，grant 与请求恰好同一拼写，所以成功；看似与 cwd 相关只是两次提示文本的路径分隔符同时变了，cwd 不是决定因素。

## 2. 已证实证据（不是推测）

- 对保留的 round-2 Run3 失败会话 `session-1b26d2a5-bd4b-4430-8550-10e5e228b837` 的 `session.v4.jsonl.zstd` 解压得到 39 条记录，其中 `seq=4` 为 `turn/start {turn:1}`，`seq=8` 为 `surfaceOp:"append"` 的 `user/message`，`role:"user"`、`data.source.kind:"user"`，直接用户文本含 `C:/.../dsh-r2-home/media/tiny-2s.mkv`（前斜杠）。
- 同一会话随后出现 `agent-instructions`、`runtime-context`、`skill-catalog`、`copilot-memory` 等注入 `user/message`（`source.kind` 均不是 `user`）；它们只作模型上下文，`authorizationFromExec` 正确忽略，从未给它们授权。
- 用基线源码加载这 39 条真实事件做只读诊断：`extractPathCandidates` 从直接用户文本准确抽出该前斜杠路径；`currentTurnEvents` 选中 `turn=1`；`authorizationFromExec` 的 `localPaths` 为未规范化的 `C:/.../tiny-2s.mkv`，`createMediaCallContext` 也把同一未规范化字符串放进 `MediaInputGrant.locator/hostPath`。这排除“没抽取到”“没找到 turn/start”“被 memory-recall 注入干扰”等假设。
- 基线源码上新增回归契约后实跑为红：`authorizationFromExec` 实际返回 `C:/Users/.../tiny-2s.mkv`，期望同一主机解析器输出 `C:\Users\...\tiny-2s.mkv`；1 failed / 0 passed。修复后该测试与新增真实 worker 测试转绿（见 §4–§5）。
- 根因的跨层对照：Rust `crates/dsh-copilot-media-worker/src/media/mod.rs::authorize_source` 只接受 host 签发的 exact grant；修复没有改这个安全规则，也没有在 worker 中做宽松比较。

## 3. 改动

| 文件 | 改动 |
| --- | --- |
| `packages/media/src/host.ts` | `authorizationFromExec` 对已判定为 absolute 的候选也调用 host `resolve(candidate)` 再写入 grant；相对路径仍仅在 host cwd 存在时 resolve，cwd 缺失时保持原样 fail-closed。注释说明原因。 |
| `packages/media/test/host-auth-repro.test.mjs` | 新增 5 条回归/契约测试（4 条宿主单测 + 1 条真实 Rust worker 集成）。 |

安全语义保持：只有当前 turn 的 latest `turn/start` 之后、`surfaceOp` 不是 `{op:'replace'}`、`source.kind === 'user'` 的 `user/message` 才产生 grant；assistant/无 source/runtime-context/copilot-memory 注入不授权；上一 turn 不授权；无 `turn/start` 或读取抛错为空；URI、UNC、控制字符、伪路径仍被拒绝。规范化只统一同一个 absolute 路径的 host 拼写，不把非授权路径加入 grant；Rust 仍做安全路径校验与 exact grant 匹配，`media_open` 的 cwd 相对解析和 workers 的 `MEDIA_SOURCE_UNAUTHORIZED` 错误码不变。

新增测试覆盖：

1. 复刻真实 Run3 的事件形态（`turn/start` + 直接 user 前斜杠路径 + runtime-context/skill-catalog/copilot-memory 注入），核对 `authorizationFromExec` / `createMediaCallContext` 的 turnId、cwd、单一 canonical grant，以及输入顺序。
2. `extractPathCandidates` 的引号内带空格路径、裸绝对路径、裸文件名、尾标点清理、无路径自然语言、URI/UNC 不抽取。
3. current-turn 边界（上一 turn 被忽略）、`surfaceOp:{op:'replace'}` 的 message 被跳过、多种注入 user/message 不授权、重复 path 去重、多个 direct user message 的首次出现顺序稳定，并由 `createMediaCallContext` 保持 grant 顺序。
4. `readEvents` 抛错时保持空授权，`turnId` 为 `...:turn:last`。
5. `mountMedia` + 真实 Rust worker：cwd 为临时目录，用户文本给前斜杠绝对路径，`media_open` 用前斜杠成功 opened，用反斜杠请求同一文件得到 existing 且同一 mediaId；其他伪造文件、只在 runtime-context/copilot-memory 注入中出现的路径、上一 turn 的路径全部 `MEDIA_SOURCE_UNAUTHORIZED`，错误不回显路径。

修复后的实现关键行：`const absolute = isAbsolute(candidate) ? resolve(candidate) : (cwd !== null ? resolve(cwd, candidate) : candidate);`。

## 4. 实跑验证（最终树）

环境：Windows win32-x64；shell Node v26.14.0、pnpm 12.25.1、rustc/cargo 1.100.1；Electron 44.11.5 内置 Node 24.22.3、NAPI 10；DSH CLI 0.3.0-rc.5。

| 命令 | 结果 |
| --- | --- |
| 基线红测试（仅新增 `host-auth-repro.test.mjs` 的首条） | exit 1；1 failed / 0 passed，见 §2 实际/期望差异 |
| `node --test packages/media/test/host-auth-repro.test.mjs`（修复后，真实 worker 已构建） | exit 0；**5 pass / 0 fail**（4 单测 + 1 真实 worker 集成） |
| `pnpm typecheck` | exit 0 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` | exit 0；Node **114 pass / 0 fail**：contracts 11、architecture-boundaries 11、memory 36、media 56（含本次新增 5 条） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` | exit 0；**38 个 test-result 块，170 passed / 0 failed / 0 ignored** |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm build` | exit 0；最终重新复制 release worker（8,865,792 B） |
| `pnpm verify:package` | exit 0；`ok:true`、`failures:[]`；contracts 60、memory 40、media 49、root 9；含 addon、sqlite-vec、worker |

注意：`pnpm test` 的 media 测试脚本会重建/复制 debug worker 到包内 `bin/`，因此最终打包前重新运行了根 `pnpm build` 并核对 tarball 里的 worker 是 8,865,792 B 的 release 产物（不是 15,363,072 B 的 debug 产物）。

## 5. 最终源码打包与隔离真实 DSH clean-profile 复验

### 5.1 全新 profile 与安装

- 隔离 `DSH_HOME`：`C:/Users/ellio/AppData/Local/Temp/dsh-g3-home-1798105015`（只用临时目录，不读写用户已有 profile/`.local`）。
- 用真实 DSH CLI 执行 `--profile acceptg3auth --from-default-profile headless --dump-config` 创建全新的 `acceptg3auth`；创建时转储中 `dsh-copilot` 条目为 0。
- 从最终源码（实现修复 + 文档之前、构建/测试后的最终树）执行 `pnpm pack`，生成并安装到该 profile 的四个 tarball（均在本轮隔离 home 的 `tarballs/`，未进 git）：contracts 51,912 B、memory 5,750,611 B、media 4,049,375 B、root 6,276 B。SHA-256：contracts `446c90861af3…38a8b04f`、memory `f628274774cb…01209588`、media `a01481d5c55b…a941fe17`、root `c6fefc44936c…189d0d72`。memory tarball 含 `native/dsh_copilot_memory_core.node` 与 `native/sqlite-vec/vec0.dll`；media tarball 含 `bin/win32-x64/dsh-copilot-media-worker.exe`（release，8,865,792 B）且 `dist/host.js` 包含修复后的 `resolve(candidate)`；root tarball 含 `dist/index.js` 与 locale/icon。
- 用 `DSH_HOME=<隔离 home> ... dsh plugin --profile acceptg3auth install --prefer-offline` 安装最终 tarballs：exit 0，复用全局 pnpm store 7 个包、0 下载，安装为物理 package copy；profile 的 `node_modules/dsh-copilot-memory/native/`、`node_modules/dsh-copilot-media/bin/win32-x64/` 中含真实二进制。安装后 `--dump-config`（444 行，含模型 overlay）出现 7 处 `dsh-copilot` 配置条目。
- 模型 overlay 仅给该临时 profile 增加本地 Magpie provider `http://127.0.0.1:3425/v1`、`agent-default-model: magpie / auto/deepseek-v4.1-flash`，环境 `MAGPIE_GATEWAY_KEY=local-placeholder`（未读取/复制用户凭据）；网关实测 HTTP 200。

### 5.2 真实 DSH 会话结果

所有运行都是真实 DSH CLI/Electron Node headless 进程，使用临时 `DSH_HOME`、隔离 profile 与最终 tarballs，不是 Cordis 替身。`--json` NDJSON 证据位于该临时 home 的 `run-*.json`、stderr 在 `run-*.err`。

| 运行 | 场景 | 实际结果 |
| --- | --- | --- |
| `run-ready.json` | repo cwd；`Reply with the single word READY and nothing else.` | exit 0；final `READY`；随后只读检查记忆库：`memory_envelopes=1`、`memory_envelope_blocks=2`、`evidence=2`，Rust napi 与捕获落库真实工作。 |
| 预置记忆（NapiMemoryModule） | 从最终源码 dist + 真实 addon 打开同一账本；remember proposal `record_027f9c19-68be-4235-b2fe-c2bb8d562057` 为 candidate rev1，govern confirm 后 active rev2；直接 recall 命中 | exit 0；内容含唯一自造代号 `HARBOR-G3-93` 与历史提示路径（路径只放在记忆里，不作为宿主 grant）。 |
| `run-recall.json` | 新 session；询问 injected memory 中的 project codename，只回代号 | exit 0；final **`HARBOR-G3-93`**（只存在预置记忆）；两轮后账本 `memory_envelopes=2`、`blocks=4`、`evidence=5`，证明 pre-step recall 注入真实工作。 |
| `run-media-forward.json` | **repo cwd** `D:\workspace\项目\dsh-copilot`；用户消息给出前斜杠绝对路径 `C:/.../dsh-g3-home-1798105015/media/tiny-2s.mkv`，要求 open/overview/search/read/inspect | exit 0；24 条输出事件；**5 tool_call / 5 tool_result 均 completed**，全部用同一 `mediaId=med_9dc2be1211c0676bb6fcad0c79fae0dc`；final `summary mediaId=med_9dc2be1211c0676bb6fcad0c79fae0dc open=ok overview=ok search=ok read=ok inspect=ok`。open：opened，2064ms、31315 B、content_hash `sha256:2858a051…fbf041`；overview：duration 2064ms、range [0,2064)、audio/video 2064ms、speech/labels/speakers 0、coverageUnknown false、structural available/semantic not_analyzed；search：no_hits、returned 0、lexical、degraded `embedding_not_configured`；read：ok、1 of 1，evidence `evd_91b14df1c066fe1b3933deda14240981`（[0,2064), audio_event/audio_activity）；inspect：ok、text_degraded（无 operator 出站策略的默认 fail-closed，符合预期）、160x120 JPEG 5567 B 本地帧 `frm_fa7d3fa20eed517f1bcf377428ff4733`。worker 真实创建 `$DSH_HOME/data/dsh-copilot-media/media.sqlite`（344,064 B）。 |
| `run-media-memory-deny.json` | 新 session；只告诉模型 injected memory 的 `HARBOR-G3-93` 含历史 media hint，prompt 不含完整视频路径 | 模型按记忆调用 `media_open(path=.../media/memory-only.mkv)`；tool_result 为 `media_open error: MEDIA_SOURCE_UNAUTHORIZED ...`；没有打开/测量；证明 copilot-memory 注入不是 grant。 |
| `run-media-cross-turn.json` | `--session-id session-66c32350-33fb-440a-8c68-d47b85fb150b` 恢复上一 media session；新 turn 不给路径，叫模型再开同一文件 | 持久会话确有 `turn/start` turns `[1,2]`；direct user messages 位于 seq 8、42，第 2 条不含 path；模型调用同一前斜杠路径仍返回 `MEDIA_SOURCE_UNAUTHORIZED`。证明跨 turn grant 不外溢。 |
| `run-media-fabricated-deny.json` | 新 session；prompt 只分开给目录 `.../media` 与文件名 `fabricated.mkv`，要求模型自行拼接后调用，完整绝对路径从未作为连续用户文本出现 | 模型拼出 `C:/.../media/fabricated.mkv` 并调用 `media_open`；tool_result 返回 `MEDIA_SOURCE_UNAUTHORIZED`。证明未授权的拼接/伪造路径不能借词法抽取获得权限。 |

补充：DSH 把工具业务失败包成 `tool_result.status="completed"` 的 normal result，上述拒绝的证据是 result 内容中的 `media_open error: MEDIA_SOURCE_UNAUTHORIZED`（及 category `authorization`），不是进程非零退出；各运行 DSH exit 0、stderr 为空。

证据断言脚本（仅在本 worktree ignored `.local/`，不是交付源码）已实际运行并输出：`{"ok":true,"checks":["memory READY","memory recall codename","five media calls completed with forward-slash grant","memory-only path denied","cross-turn same-session path denied","assembled fabricated path denied"]}`。六次 DSH run 后在隔离 home 只读检查：`memory_envelopes=6`、`memory_envelope_blocks=12`、`evidence=13`；`media.sqlite` 344,064 B。未读取/修改源 checkout 或 `.local/`。

### 5.3 这一轮没有变成哪些宣称

- 没有重跑真实设置页/GUI、Plugin Manager UI、operator 图像出站策略的真实 DSH 允许链路、Whisper 模型 smoke、热重载/崩溃恢复/取消的真实宿主级故障注入、跨平台/Node 22.18、代码签名或远端 CI。本轮只补了 #93 的该次授权失败及相关拒绝条件。
- **不把本轮结论当作 Spec #67 fully accepted**；round-2 的 H-05/H-06/H-07 整体缺口和其他 partial/deferred 仍然存在。本轮只关闭该 H-06/H-07 真实失败的直接原因，并刷新 win32-x64 当前树上的最小 clean-profile 证据。
- 未扩大到大小写不敏感或 symlink/realpath 别名匹配：worker 仍按 host 规范化后的 exact string grant 授权，路径大小写差异仍不会被当成同一授权；这是保守行为，不是本轮放宽。
- 未 push、未合并到 integration、未关闭 #93 或改标签；这些交由 lead 统一处理。
