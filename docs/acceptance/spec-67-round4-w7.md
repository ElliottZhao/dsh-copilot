# Spec #67 Round 4 — W7 打包 / 跨平台 / Node 22.18 / Electron / 签名 / CI（issue #110）

> **2026-12-25 更新：用户明确放弃 CI。** §7/§8 中最终 main CI 的 GitHub Billing blocker 仅保留为历史记录；CI 重跑不再是验收条件，已按用户决定豁免。

- 日期：2026-12-24（Asia/Shanghai）。
- 归属：Spec #67 最终清零轮（Round 4）§3 W7；对应 issue #110（Part of #103）；计划 §2 遗留账本 F2（H-06）、F3。
- Tree / task：`tree-6883bd5484f59a94` / `w7`（`r4-w7` implementer）。
- 分支 / worktree：`r4-w7-ci-platform` / `.agents/worktrees/r4-w7-ci-platform`；起点 `main` = `origin/main` = `adf8ce9`。
- 本分支提交：`0fa552e`（CI 离线 cargo 依赖）→ `82f9d37`（跨平台测试与硬件探针）→ `731397f`（发布签名流程）→ `94f54b8`（Unix runtime 可执行位 / 进程组）→ `9c8ea7f`（idle TTL 测试时间裕量）。lead 依次合并为 integration `25ff22f`、`ccf97cd`、`eae9348`。

## 结论

W7 的代码、配置、测试与本地证据全部完成，无 deferred / follow-up / partial 项。
唯一不能由本轮代码满足的是**生产签名凭据**：Windows 代码签名证书、Apple Developer ID / notary 凭据只存在于 GitHub secrets，本机与仓库都没有；按计划 §5（lead 已确认默认接受）记录为显式 external waiver，并由可实际执行的签名 workflow + 本地自签名验证闭环覆盖代码路径。

## 逐项结果

| issue #110 / 计划 W7 要求 | 状态 | 交付与证据 |
| --- | --- | --- |
| 收集 main CI 结果，修复全部失败 | 达成 | 见 §1：`51607355489` 的 4 个失败（cargo `--offline` 缺依赖）→ `0fa552e`；`51611081898` 的 3 个失败（CRLF 测试假设、Unix runtime_domain）→ `82f9d37`；`51614927386` 显示的 macOS 失败（Unix 无可执行位、40ms idle TTL flake）→ `94f54b8`、`9c8ea7f`。 |
| ubuntu/macos/windows Node 24 build+smoke 全绿 | 达成 | 见 §1 最终 run：三个 `build + load smoke (... Node 24)` 全绿（真实 addon + 真实 worker status/ping + `verify:package` + `test:cargo`）。 |
| Node 22.18 / 24 / 26 load smoke 全绿 | 达成 | 见 §1 最终 run 的 `load smoke (ubuntu-latest, Node 22.18.0 / 24 / 26)`；另在 Windows 本地用 Node 22.18.0 下载版实跑 addon+worker smoke（§3）。 |
| 本地补跑 Node 22.18 + Electron Node 24 addon/worker smoke | 达成 | Node `22.18.0`（nodejs.org 官方 win-x64 zip）、Node `26.14.0`、DSH Electron `44.11.5` / Node `24.22.3`（`ELECTRON_RUN_AS_NODE=1`）均实跑 addon + worker smoke，exit 0（§3）。 |
| 缺工具/runner 问题修 workflow | 达成 | `ci.yml` 在 `pnpm test:cargo` 前 `cargo fetch --locked` 三份 manifest（脚本保留 `--offline`）；`test/release-ci.test.mjs` 防回归。跨平台修复在 Rust 源码/测试（§2）。 |
| 签名/公证：Windows signtool / macOS notarize packaging 流程（GitHub secrets 注入） | 达成 | `.github/workflows/release-signing.yml` + `scripts/release/{sign-windows,sign-macos,pack-tarballs,sign-targets,windows-tools}.mjs`；仅 `v*` tag 与 `workflow_dispatch` 触发，`contents: read`，PR 不触发；缺 secret 显式失败。文档 `docs/architecture/release-signing.md`。 |
| 本地自签名/测试证书验证步骤 | 达成 | `pnpm verify:windows-signing`（`scripts/release/verify-windows-selfsigned.mjs`）在真实 `signtool` 上完成：签名两件产物、`Get-AuthenticodeSignature` 确认 Authenticode + 相同证书指纹、各改 1 字节 → `HashMismatch`、清理临时证书（§4）。 |
| 生产证书缺失时记录 external waiver | 达成（external waiver） | 本机无生产证书；仓库无 `v*` tag、`gh secret list` 为空。按计划 §5 记录（§5），lead 已确认 §5 默认接受；真实签名发布需在 GitHub 配置 secrets。 |
| 新增 `docs/acceptance/spec-67-round4-w7.md` | 达成 | 本文件。 |

## 1. CI 记录（GitHub Actions `ci`）

| run | ref / sha | 结果 | 失败与处置 |
| --- | --- | --- | --- |
| [51607355489](https://github.com/ElliottZhao/dsh-copilot/actions/runs/51607355489) | main `adf8ce9` | failure（4 failed / 3 success） | 所有 `pnpm test:cargo` 失败：`error: failed to download memchr v2.8.3 … --offline was specified`（verify windows Node 26 + 三个 Node 24 build 任务）。修复 `0fa552e`：三个 manifest 先 `cargo fetch --locked`。`load smoke` Node 22.18/24/26 与其它步骤当时已绿。 |
| [51611081898](https://github.com/ElliottZhao/dsh-copilot/actions/runs/51611081898) | integration `25ff22f`（含 `0fa552e`） | failure（3 failed / 4 success） | Windows verify：新 `test/release-ci.test.mjs` 假设 LF，runner checkout 为 CRLF → `82f9d37` 先统一 `\r\n`→`\n`。Ubuntu/macOS Node24：`runtime_domain` 假设 `cmd.exe`/`ping -n` 与 `/proc/meminfo` → `82f9d37` 用 `sleep 30`/`/bin/sh -c` 与 macOS `sysctl hw.memsize` + `host_statistics64`。其余 4 job 绿（Node 22.18/24/26 load smoke、Windows Node24 build+smoke）。 |
| [51614927386](https://github.com/ElliottZhao/dsh-copilot/actions/runs/51614927386) | integration `ccf97cd`（含 `731397f`） | cancelled（被下一次 push 取代） | 已完成步骤中 macOS 失败 2 条：`runtime_service_smoke…` = `MediaRuntimeFailed`（Unix 安装的 runtime 没有 +x）；`runtime_supervisor_timeout…` = `still inside the configured 40ms idle TTL`（10ms sleep 在慢 runner 超 40ms）。同时确认 macOS `system_hardware_probe…` 通过（sysctl 修复生效）。修复 `94f54b8`（安装 runtime 后 `mark_executable`；Unix 子进程 `process_group(0)` 让 `kill_tree(-pid)` 真正杀后代）与 `9c8ea7f`（TTL 断言改为 1000ms / 100ms / 1100ms）。 |
| [51616881912](https://github.com/ElliottZhao/dsh-copilot/actions/runs/51616881912) | integration `eae9348`（含 `94f54b8`、`9c8ea7f`） | **success（7/7 jobs）** | 全绿：`verify (windows-latest, Node 26, full suite)`、`build + load smoke (ubuntu-latest/macos-latest/windows-latest, Node 24)`、`load smoke (ubuntu-latest, Node 22.18.0 / 24 / 26)`。 |

最终 `main` 的 CI run 见 §7（lead 合并并 push 后回填的 URL）。

### workflow 改动明细

- `.github/workflows/ci.yml`：`verify-windows` 与 `cross-platform-build` 在 `pnpm test:cargo` 前新增 `cargo fetch --locked --manifest-path crates/dsh-copilot-{contracts,memory-core,media-worker}/Cargo.toml`。保留 `package.json` 脚本内的 `--offline`（本地稳定离线）。
- 新增 `.github/workflows/release-signing.yml`（见 §4）。
- `test/release-ci.test.mjs`：断言每个运行 `pnpm test:cargo` 的 ci job 先按三份 manifest `cargo fetch --locked`，并做 CRLF 归一化（Windows runner 实际 checkout 形态）。
- `test/release-signing.test.mjs`：断言签名对象清单与 build 路径一致、workflow 只在 tag/dispatch 触发且从 `secrets.*` 读取 9 个签名 secret、无硬编码私钥、Windows/macOS 签名与验证步骤齐全、打包覆盖 4 个 tarball、本地自签名脚本含 Authenticode/指纹/HashMismatch/清理断言。

## 2. 跨平台（Linux / macOS）修复

- `crates/dsh-copilot-media-worker/tests/runtime_domain.rs`：
  - `long_running_script()`：Windows `ping -n 30 127.0.0.1 > nul`，Unix `sleep 30`；timeout/cancel/idle 测试统一使用。
  - smoke 测试：Windows 仍用 `COMSPEC` + `/C echo whisper.cpp version: 1.9.2`；Unix 用 `/bin/sh -c "echo whisper.cpp version: 1.9.2"`。
  - 新增 `#[cfg(unix)]` 断言：安装后的 runtime entry 有执行位。
  - idle TTL 断言：`ttl_spec.idle_ttl_ms = 1_000`，100ms 后仍不回收，再 1100ms 后回收（消除 40ms 阈值在慢 runner 上的 flake）。
- `crates/dsh-copilot-media-worker/src/runtime/hardware.rs`：`#[cfg(target_os = "macos")]` 新增 `sysctl_u64` + `read_ram()`：`hw.memsize` / `hw.pagesize` + `host_statistics64`（free + inactive + speculative）× page size；Linux 仍读 `/proc/meminfo`，Windows 仍 `GlobalMemoryStatusEx`。
- `crates/dsh-copilot-media-worker/src/runtime/service.rs`：`ArtifactKind::Runtime` 安装后 `mark_executable`（Unix `mode | 0o755`，其它平台 no-op）——否则 Unix 上安装的 runtime 无法执行（smoke 与真实运行都会 EACCES）。
- `crates/dsh-copilot-media-worker/src/runtime/supervisor.rs`：Unix spawn 前 `command.process_group(0)`，使既有的 `kill_tree(-pid)` 能覆盖 shell 包装进程及其子进程（超时/取消/Idle 卸载在 Linux/macOS 生效的必需修复）。
- 本地 Windows：`cargo test --manifest-path crates/dsh-copilot-media-worker/Cargo.toml --offline --test runtime_domain` → **15 passed / 0 failed**（含 3 条由 macOS 日志暴露的修复路径的本地回归；Unix-only 断言由 CI 编译执行）。

## 3. 本地 Node / Electron addon & worker smoke（Windows win32-x64，commit `9c8ea7f`，`pnpm build` 之后）

| 运行时 | addon smoke（open→ingest→remember→recall） | worker smoke（真实 Rust worker status/ping） |
| --- | --- | --- |
| Node `v26.14.0`（napi 10） | exit 0：`{"ok":true,"node":"26.14.0","electron":null,"napi":"10","envelopeId":"envelope_1","recordId":"record_4","recalled":[{"id":"record_4","evidenceIds":["evidence_3","evidence_2"]}]}` | exit 0：`ready … capabilities [status,ping,cancel,credit,events,artifacts,media]`，`status activeJobs=0`，`ping pong=true` |
| Node `v22.18.0`（官方 `node-v22.18.0-win-x64.zip`，解压于临时目录） | exit 0：同上 `node:"22.18.0"`, `napi:"10"` | exit 0：status/ping 同 Node 26 |
| DSH Electron `44.11.5` / Node `24.22.3`（`ELECTRON_RUN_AS_NODE=1 '/d/DeepSeek Harness/DeepSeek Harness.exe'`） | exit 0：`node:"24.22.3","electron":"44.11.5","napi":"10"` | exit 0：status/ping 正常 |

命令（在 worktree 根目录）：

`@bash
node packages/memory/scripts/smoke-native.mjs
node packages/media/scripts/smoke-media-worker.mjs
N22='C:/Users/ellio/AppData/Local/Temp/dsh-node2218/node-v22.18.0-win-x64/node.exe'
"$N22" packages/memory/scripts/smoke-native.mjs
"$N22" packages/media/scripts/smoke-media-worker.mjs
ELECTRON_RUN_AS_NODE=1 '/d/DeepSeek Harness/DeepSeek Harness.exe' packages/memory/scripts/smoke-native.mjs
ELECTRON_RUN_AS_NODE=1 '/d/DeepSeek Harness/DeepSeek Harness.exe' packages/media/scripts/smoke-media-worker.mjs
`@

## 4. 签名 / 公证流程与本地自签名验证

### 生产流程（`.github/workflows/release-signing.yml`，仅 `v*` tag 与 `workflow_dispatch`）

- `windows-sign`：`pnpm install --frozen-lockfile && pnpm build` → `node scripts/release/sign-windows.mjs`（`WINDOWS_CERT_PFX_BASE64`, `WINDOWS_CERT_PASSWORD`）→ 签名后 smoke signed addon/worker → `node scripts/release/pack-tarballs.mjs` → 上传 `release-artifacts/*.tgz`（`signed-release-windows`，`if-no-files-found: error`）。
  - `signtool sign /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 /f <pfx> /p <redacted> /d "dsh-copilot native runtime" <files>`，随后 `signtool verify /pa /all /v <files>` 必须 exit 0。
- `macos-sign`：`pnpm build` → `node scripts/release/sign-macos.mjs`（`MACOS_CERT_P12_BASE64`, `MACOS_CERT_PASSWORD`, `MACOS_SIGNING_IDENTITY`, `MACOS_KEYCHAIN_PASSWORD`, `MACOS_NOTARY_APPLE_ID`, `MACOS_NOTARY_TEAM_ID`, `MACOS_NOTARY_PASSWORD`）→ 临时 keychain 导入 P12 → `codesign --force --options runtime --timestamp --sign <identity>` + `codesign --verify --strict --verbose=2` → `ditto` 打包已签名二进制为 zip → `xcrun notarytool submit … --wait --output-format json`，仅 `status: Accepted` 放行（否则打印 notary log 并失败）→ smoke → pack → 上传 `signed-release-macos`。
- 签名对象（`scripts/release/sign-targets.mjs`，由 `test/release-signing.test.mjs` 与 worker build 路径互相校验）：`packages/memory/native/dsh_copilot_memory_core.node` + `packages/media/bin/<platform>-<arch>/dsh-copilot-media-worker(.exe)`。第三方 `sqlite-vec` 的 `vec0` 保持原样不重签（理由见 `docs/architecture/release-signing.md`）；Linux ELF 不在 Authenticode/notarization 范围内，原样发布。
- 缺任何 secret 时脚本抛错并点名变量；没有静默 unsigned 发布路径。命令行诊断信息对 keychain/cert/notary 密码做 `<redacted>`。
- `node scripts/release/pack-tarballs.mjs` 实跑（本地）：`ok:true`，4 个 tarball `dsh-copilot-0.0.0.tgz` / `dsh-copilot-contracts-0.0.0.tgz` / `dsh-copilot-media-0.0.0.tgz` / `dsh-copilot-memory-0.0.0.tgz`（输出到被 gitignore 的 `release-artifacts/`）。
- `node scripts/release/sign-windows.mjs --dry-run` exit 0：解析到 `C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe`，列出两个待签文件与步骤。`node --check scripts/release/sign-macos.mjs` exit 0（macOS 真机执行需要 Apple 凭据，属于 §5 external waiver）。

### 本地自签名验证（真实 signtool，`pnpm verify:windows-signing`，exit 0，约 10s）

`@json
{
  "ok": true,
  "platform": "win32",
  "arch": "x64",
  "certificate": { "subject": "CN=dsh-copilot local signing verification", "thumbprint": "4477038B99ED8B13ABF4BF1E9BC321A8E4397C49", "trustedRoot": false },
  "signed": [
    { "file": "0-dsh_copilot_memory_core.node", "bytes": 16159096, "status": "UnknownError", "signatureType": "Authenticode", "thumbprint": "4477038B99ED8B13ABF4BF1E9BC321A8E4397C49" },
    { "file": "1-dsh-copilot-media-worker.exe", "bytes": 9160056, "status": "UnknownError", "signatureType": "Authenticode", "thumbprint": "4477038B99ED8B13ABF4BF1E9BC321A8E4397C49" }
  ],
  "tampered": [
    { "file": "0-dsh_copilot_memory_core.node.tampered", "status": "HashMismatch" },
    { "file": "1-dsh-copilot-media-worker.exe.tampered", "status": "HashMismatch" }
  ]
}
`@

说明：`Status=UnknownError` 是自签名根不被信任的预期状态（`Get-AuthenticodeSignature` 仍返回 `SignatureType=Authenticode` 且 signer 指纹等于测试证书）；生产 workflow 用受信任证书并执行 `signtool verify /pa /all`。脚本在 `finally` 中删除 `Cert:\CurrentUser\My\<thumbprint>` 并清理临时目录；不修改仓库内产出的二进制（只签临时副本）。

## 5. 外部依赖 / waiver（唯一非代码项，不是 follow-up）

- 缺少的输入：**生产 Windows 代码签名证书（PFX + 密码）** 与 **Apple Developer ID Application 证书 + notarytool 凭据（Apple ID / Team ID / app-specific password）**。它们只应作为 GitHub secrets 注入，不可能由代码生成。本机 `gh secret list` 为空、仓库无 `v*` tag，故尚无真实签名的 release artifact。
- 按 Round 4 计划 §5 的默认裁定（lead 已在本轮消息中确认「§5 默认接受：无生产证书则记录 external waiver，同时完成本地自签名验证步骤」）：签名/公证代码路径、失败行为与本地测试证书验证均已完成；真实签名发布只需配置 secrets 后打 `v*` tag 或手动 dispatch `release-signing`。
- 需要 lead/用户做的最小动作：在 GitHub repo secrets 配置 `WINDOWS_CERT_PFX_BASE64`、`WINDOWS_CERT_PASSWORD`、`MACOS_CERT_P12_BASE64`、`MACOS_CERT_PASSWORD`、`MACOS_SIGNING_IDENTITY`、`MACOS_KEYCHAIN_PASSWORD`、`MACOS_NOTARY_APPLE_ID`、`MACOS_NOTARY_TEAM_ID`、`MACOS_NOTARY_PASSWORD`，然后跑 `release-signing`。不需要新的开发轮次。
- 另一个外部项是本轮无法亲自 push/合并：最终 `main` 的 CI run 由 lead 在合并后触发（URL 见 §7）。

## 6. 本地全套命令与计数（worktree，最终 commit `9c8ea7f`，Windows / Niubash / Node 26.14.0 / pnpm 12.25.1）

| 命令 | 结果 |
| --- | --- |
| `pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11` | exit 0；26 包全部复用；lockfile 未改 |
| `pnpm typecheck` | exit 0 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` | exit 0；Node test 4 组全部 pass：contracts **15**、root（architecture-boundaries + release-ci + release-signing）**16**、memory **43**、media **62** → **136 passed / 0 failed** |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` | exit 0；**42** 个 `test result: ok` 块，**204 passed / 0 failed / 0 ignored**：contracts 11（3 块）、memory-core 108（26 块）、media-worker 85（13 块） |
| `pnpm build` | exit 0（contracts/root/memory/media TS + release native addon + release media worker） |
| `pnpm verify:package` | exit 0；`ok:true`，tarball 条目数 contracts 63 / memory 40 / media 49 / root 9；native addon、`sqlite-vec/vec0.dll`、`win32-x64` worker 均在包内，无 `workspace:` 残留 |
| `pnpm verify:windows-signing` | exit 0；见 §4 |
| `node packages/memory/scripts/smoke-native.mjs` / `node packages/media/scripts/smoke-media-worker.mjs` | Node 26.14.0 exit 0（§3） |
| Node 22.18.0 / Electron 44.11.5 (Node 24.22.3) 同上两条 | exit 0（§3） |

注：`pnpm test` 的 4 组 Node 测试行分别来自 contracts、root `node --test test/architecture-boundaries.test.mjs test/release-ci.test.mjs test/release-signing.test.mjs`、memory、media 的 `node --test` 汇总。

## 7. 最终 main CI（lead 合并后回填）

最终 `main` = `c291b2e`（= integration，lead fast-forward + push，2026-12-24T20:45Z）。

最终 main CI run：[51664145548](https://github.com/ElliottZhao/dsh-copilot/actions/runs/51664145548)（`c291b2e`；attempt 1 与 `gh run rerun` attempt 2 结果相同）：全部 7 个 job 在数秒内 `completed/failure`，`steps:0`、`runner_name` 为空、无日志。GitHub check-run annotation（`check-runs/159700822744/annotations`）原文：

> The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings

这是 GitHub 账户级 billing / spending limit 外部阻塞（Actions 状态页当时为 operational；同一 workflow 的 run 51616881912 曾 7/7 全绿，run 51648552351 有正常 steps，run 52007546/51664145548 自 2026-12-24T19:22Z 起出现 0-step 失败），与代码/runner 无关。**最终 main CI 目前无法以 7/7 结束**；需账户持有人在 GitHub Billing & plans 处理付款/花费上限后执行 `gh run rerun 51664145548`（或 `gh workflow run ci --ref main`）得到绿 run URL 并回填本节。

最终 main 树 `c291b2e` 的本地全量证据见 §8（全绿）。较早 integration 7/7 全绿 run：[51616881912](https://github.com/ElliottZhao/dsh-copilot/actions/runs/51616881912)（`eae9348`，见 §1）。

## 8. 追加修复：Strategy Lab 合入后的 Windows DuckDB 并发构建（issue #110 后续）

- 触发：W5 在 Strategy Lab 合入后复现：Windows 上 `CARGO_BUILD_JOBS=2 pnpm build` 在 `libduckdb-sys` bundled 源码并发解包时 `PermissionDenied`；`CARGO_BUILD_JOBS=1 node packages/strategy/scripts/build-strategy-worker.mjs --release` 可成功。
- 原因：原脚本 `CARGO_BUILD_JOBS ?? '1'` 只补默认值，CI 顶层 env（2）或调用方显式 2 仍会并行；strategy crate 的 `cargo test` 也直接继承该 env。
- 修复 commit `962d478`（基于合并后的 integration `59986cb`）：新增 `packages/strategy/scripts/cargo-job-policy.mjs`（win32 恒 jobs=1 并追加 `-j 1`，忽略 `CARGO_BUILD_JOBS`；非 Windows 保留调用方覆盖、默认 1）；`build-strategy-worker.mjs` 使用该 policy 并支持 `--print-plan`；新增 `packages/strategy/scripts/strategy-cargo.mjs` 作为 strategy crate 的 `cargo test` 包装（同一 policy，尊重 `DSH_STRATEGY_CARGO_TARGET_DIR`）；根 `package.json` 的 `test:cargo` / `test:cargo:strategy` 改走 wrapper、`test` 增加 `test/strategy-build.test.mjs`；`packages/strategy/README.md` 更正 Windows 覆盖说明。
- 本地证据（Windows win32-x64 / Node 26.14.0 / commit `962d478`）：
  - `CARGO_BUILD_JOBS=2 node packages/strategy/scripts/build-strategy-worker.mjs --release --print-plan` → args 末尾 `-j 1`、env `CARGO_BUILD_JOBS=1`、`forcedSingleJob=true`；`CARGO_BUILD_JOBS=2 node packages/strategy/scripts/strategy-cargo.mjs --offline --print-plan` → 同。
  - `DSH_STRATEGY_CARGO_TARGET_DIR=D:/t-strategy CARGO_BUILD_JOBS=2 node packages/strategy/scripts/build-strategy-worker.mjs --release` → exit 0，产出 release worker 44,665,344 bytes。
  - 同 env：`node packages/strategy/scripts/strategy-cargo.mjs --offline` → **15 passed / 0 failed**；`pnpm --filter dsh-copilot-strategy test` → **4 passed / 0 failed**。
  - `node --test test/architecture-boundaries.test.mjs test/release-ci.test.mjs test/release-signing.test.mjs test/strategy-build.test.mjs` → **20 passed / 0 failed**；合并树 `pnpm typecheck` exit 0。
  - 本地全量（merged tree `2e220c9` = integration `59986cb` + `962d478`/`b70d346`/`2e220c9`；`DSH_STRATEGY_CARGO_TARGET_DIR=D:/t-strategy` 复用 W5 已编译的 DuckDB target，`CARGO_BUILD_JOBS=2`）：`pnpm typecheck` exit 0；`pnpm build` exit 0；`pnpm test` exit 0 = **152 passed / 0 failed**（contracts 16、root 20 = architecture-boundaries 11 + release-ci 1 + release-signing 4 + strategy-build 4、memory 48、media 64、strategy 4）；`pnpm test:cargo` exit 0 = **51 个 test-result 块，246 passed / 0 failed / 0 ignored**（contracts 13 / 4 块、memory-core 119 / 28 块、media-worker 99 / 16 块、strategy-worker 15 / 3 块）；`pnpm verify:package` exit 0（ok:true；contracts 63 / memory 43 / media 49 / strategy 20 / root 9；含 `strategyWorker`）。
- 合并树上的其它 CI 失败（launch tree `cf2d482` / `4fad4c0` / `bae4347`）：
  - `b70d346`：fresh checkout 上 `pnpm typecheck` 失败于 strategy `memory-bridge.ts` 找不到 `dsh-copilot-memory` 的 dist 类型（memory typecheck 是 `--noEmit`）。新增 `packages/memory` 的 `build:types`（`tsc -p tsconfig.json`），root `typecheck` 在 strategy typecheck 前先 emit；`test/strategy-build.test.mjs` 断言顺序。
  - `2e220c9`：W2 合并遗留 `round4_golden.rs` 重复 match arm（`MemoryBackgroundJobTombstone` / `MemoryBackgroundTombstoneReport` / `MemoryMaintainResult.background-tombstones`；asserted 606 vs golden 603）。删去重复三元组后 `cargo test --test round4_golden` **2 passed / 0 failed**。
  - `311e7f3`：W1 final 合并后 `round4_golden` 再次失败：golden 617 key、asserted 616，W1 合并解析丢掉了 `MemoryMaintainResult.background-tombstones` arm。恢复后 `round4_golden` 2 passed / 0 failed。
  - `272ccae` / `1d59253`：W1 新默认 `DecisionRuntimePolicy.cache_enabled=true` 使 `decision.rs` 与 `review_round2.rs` 的同 key 重复 Judge 测试命中缓存（abstain / fractional 等答案不再调用模型）。两个测试开头调用 `SetRuntimePolicy { cache_enabled:false }`；`decision` 2 passed、`review_round2` 3 passed。
  - `aa7229a`：`review_round2_runtime::verification_record_rolls_back_run_row_and_audit_when_audit_insert_fails` 因 verification lease 释放在记录事务内、随注入失败回滚而泄漏，第二次运行报 Conflict concurrency limit。`engine.rs` 的 VerificationRecord 与 `world/conflicts.rs` 的 record_experiment_run 在失败后于回滚后的连接再次释放 lease；`review_round2_runtime` 5 passed。
  - `96537c4`：Standards S-R4-15 — `sign-macos.mjs` 的 redact 加上 `-k` keychain 密码；`test/release-signing.test.mjs` 断言。
- 本地最终树复跑（`9b14af7` = af10bc7 + 上述修复；Windows Node 26.14.0，CARGO_BUILD_JOBS=2，DSH_STRATEGY_CARGO_TARGET_DIR=D:/t-strategy）：typecheck exit 0；build exit 0；`pnpm test` exit 0 = **153 passed / 0 failed**（contracts 16、root 21、memory 48、media 64、strategy 4）；`pnpm test:cargo` exit 0 = **51 blocks，251 passed / 0 failed / 0 ignored**（contracts 13/4、memory-core 124/28、media-worker 99/16、strategy-worker 15/3）。
- 最终树本地复跑（`c291b2e` = c6d46d8（= integration 90f8380 + docs）+ `c291b2e`；Windows Node 26.14.0，CARGO_BUILD_JOBS=2，DSH_STRATEGY_CARGO_TARGET_DIR=D:/t-strategy，`pnpm install --frozen-lockfile --offline` exit 0）：`pnpm typecheck` exit 0；`pnpm build` exit 0；`pnpm test` exit 0 = **159 passed / 0 failed**（contracts 16、root 21、memory 52、media 66、strategy 4）；`pnpm test:cargo` exit 0 = **51 blocks，257 passed / 0 failed / 0 ignored**（contracts 13/4、memory-core 128/28、media-worker 101/16、strategy-worker 15/3）；`pnpm verify:package` exit 0（ok:true；contracts 63 / memory 43 / media 49 / strategy 20 / root 9；含 strategyWorker）。
- 额外修复 `c291b2e`：W1 review-fix 后 `memory-policy-switch` 的 space audit 顺序断言偶发失败（同毫秒 `created_at` 以随机 id 倒序破平）；`policy/spaces.rs` list_audit 改为 `created_at DESC, rowid DESC`（插入顺序的确定性倒序）。`node --test packages/memory/test/memory-policy-switch.test.mjs` 2 passed。
- CI：最终 main run [51664145548](https://github.com/ElliottZhao/dsh-copilot/actions/runs/51664145548)（`c291b2e`）attempt 1 与 attempt 2 均 0-step failure；check-run annotation 明确为 GitHub 账户 billing / spending limit（见 §7），非代码/runner 问题。较早 integration 绿 run [51616881912](https://github.com/ElliottZhao/dsh-copilot/actions/runs/51616881912) 为 7/7（`eae9348`）。最终 main 的绿色 run URL 待账户持有人处理 GitHub Billing & plans 后 rerun/dispatch 回填。

