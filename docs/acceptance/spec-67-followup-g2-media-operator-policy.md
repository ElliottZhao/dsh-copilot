# Spec #67 follow-up：operator 派生图像出站许可策略（g2-media-operator-policy）

- Issue：#86（H-04 部分修复）。分支 `g2-media-operator-policy`，worktree `.agents/worktrees/g2-media-operator-policy`；基线 `integration/spec-67-rust-core` `326b9dc`。
- 实现提交：`9d9283a feat(media): add opt-in operator image outbound consent policy`；本验收文档为随后的独立 docs 提交，最终分支 SHA 以 `git log -1 g2-media-operator-policy` 与交付报告为准。
- 结论：**交付了显式 opt-in 的 operator consent/license 出站策略（宿主适配器）与其配置 schema、审计回调、fail-closed 测试和文档；默认行为不变（未配置策略时不拉帧、不 `saveImages`、`text_degraded`）。真实 DSH clean-profile 图像链路未在本分支复验（由 lead 统一复验后另行记录），H-04 的整体状态由 lead 汇总。**

## 已交付真实能力

### 1. operator 许可策略（`packages/media/src/outbound-policy.ts`，宿主适配器职责）

- 新导出 `createOperatorOutboundPolicy(config, { now?, audit? })`：实现既有 `OutboundPolicy` 端口（ADR-0015 将“图像能力与许可”归宿主适配器；不新增 TS 媒体领域规则、不拉帧、不写附件、不读写存储）。
- 配置字段（全部经插件 config 透传）：`enabled`（必须 `true`）、`consentRecordId`、`licenseRecordId`、`purposes`、`sourceKinds`、`mediaTypes`、可选 `principalIds`、`expiresAt`（ISO-8601 带时区）。
- 允许判定必须同时满足：`kind === 'image'`；请求带 principal/purpose/sourceKind/mediaType；`now < expiresAt`；principal 已认证且在 `principalIds`（省略=不限）；purpose ∈ `purposes`（来自 `OUTBOUND_PURPOSES`）；sourceKind ∈ `sourceKinds`（`local_path`/`dsh_attachment`/`derived_artifact`）；mediaType（大小写不敏感）∈ `mediaTypes`。
- 一律拒绝（`allowed:false`、`code:'MEDIA_CONFIRMATION_REQUIRED'` 并给出稳定 `reason`）：未配置/空策略对象不注入策略的既有默认；`enabled !== true`、缺字段、未知字段、类型错误、非法/无时区 `expiresAt`、到达或超过 `expiresAt`、时钟不可用、缺 `mediaType`、非 image 请求，以及任一 principal/purpose/sourceKind/mediaType 未覆盖。
- 非法配置**不**崩溃插件启动、**不**回退为允许：构造出 `configValid:false` 的 deny-all 策略，每次检查都拒绝并在审计中给出 `invalidReason`；其他媒体工具照常可用。
- 允许决定的 `reason` 包含 consent/license 记录标识、purpose/sourceKind/mediaType、principal 与到期时间；拒绝原因包含具体未覆盖字段或失效原因。
- 审计：`MediaRuntimeOptions.outboundPolicyAudit(event)` 宿主回调。每次 allow/deny 发出 `kind:'operator_outbound_policy'`、`at`（宿主时钟 ISO）、`allowed`、`reason`、`code?`、`configValid`、`requestId?`、`principalId?`、`purpose?`、`sourceKind?`、`mediaType?`、`mediaId?`、`consentRecordId?`、`licenseRecordId?`、`expiresAt?`。回调抛错不影响决定；事件不含帧字节或路径。审计**不持久化**（仅回调）。
- 优先级：显式宿主注入的 `MediaRuntimeOptions.outboundPolicy` 仍优先于 config 的 operator 策略；两者都没有时不注入策略（既有默认）。
- **未放宽** `tools.ts` 的检查顺序：仍是先由 `OutboundPolicy.check` 得到 `allowed === true`，之后才 `pullInspectArtifact` → `attachments.saveImages` → host image 块；否则 `imageDelivery: 'text_degraded'`。`tools.ts` 本分支未改。

### 2. 配置经插件 config/settings schema 透传

- `packages/media/src/contracts.ts`：新增 `OperatorOutboundPolicyConfig`；`MediaConfig`/`ResolvedMediaConfig` 增加 `outboundOperatorPolicy?`；`resolveMediaConfig` 透传该对象（空对象/未提供 → 不配置；其他任何值包括非法值保留给策略严格校验）。
- 新增 `Config: Schema<MediaConfig>`（`@deepseek-ai/schemastery`，Cordis 插件 config schema），并在 `packages/media/src/index.ts` 导出。schema 只暴露/描述 `outboundOperatorPolicy`，叶子字段故意用 permissive 校验：非法类型能进入策略并得到带审计的 deny-all，而不是让 Cordis 启动抛错或静默回退为允许；其他 media 配置字段原样透传（仍由 `resolveMediaConfig` 处理）。
- `pnpm-lock.yaml` 的改动仅 3 行：`packages/media` importer 新增 `@deepseek-ai/schemastery 3.20.1`（与 memory 包同版本、已在 lockfile 中）；因 Cordis `Config` schema 需要而必要。
- 测试 harness `packages/media/test-support/harness.mjs` 的 wrapper 在存在 `mediaPlugin.Config` 时一并挂上，使带 `runtimeOptions` 的 `mountMedia` 也经过真实 Cordis config schema 校验。

### 3. 测试（新增 9 条：7 条 `operator-outbound-policy.test.mjs` + 2 条 `host-switch.test.mjs`）

- `packages/media/test/operator-outbound-policy.test.mjs`（7）：
  - 覆盖齐全时允许，记录 consent/license/请求字段/`requestId`/`at` 审计与 reason；
  - 未覆盖 purpose/sourceKind/mediaType/principal 全部拒绝且 reason 入审计；
  - `principalIds` 省略不限 principal、缺 `mediaType` 与非 image kind 拒绝；
  - 到期时刻本身即拒绝、过期前允许、时钟不可用拒绝；
  - disabled、缺字段、类型错误、未知字段、非法 expiresAt、非对象等 16 种非法配置返回 `configValid:false` 的 deny-all 并审计；
  - 审计回调抛错不改变决定、null/畸形请求不抛错而拒绝；
  - 工具 seam 直接验证顺序：无策略/策略拒绝时 `pullInspectArtifact` 与 `saveImages` 调用数均为 0；允许时事件顺序严格为 `check → pull → saveImages`。
- `packages/media/test/host-switch.test.mjs`（新增 2，并保留既有 5 条）：
  - 经插件 config + Cordis schema + 真实 Rust worker 的 `apply` 全链路：显式 opt-in 满足条件时 `imageDelivery:'images'`、`saveImages>0`、hostImage 块附加；审计事件字段与工具结果 `requestId`/frame `mediaType` 一致；审计发生时 `attachments.calls.length === 0`（check 先于上传）；audio-only inspect 不查询图像策略、不 saveImages；
  - fail-closed 矩阵（经真实 mount + 真实 worker）：未配置、空对象（audit 0 次、不拉/不存）、disabled、consent/license/purposes/sourceKinds/mediaTypes/expiresAt 缺失、已过期、principal/purpose/sourceKind/mediaType 未覆盖、enabled 类型错误、策略值非对象 —— 全部 `ok:true` 但 `imageDelivery:'text_degraded'`、无 hostImage、`saveImages` 0 次；配置了策略时审计恰好 1 条 `allowed:false` 且 reason/code 符合预期。
- 既有 `host-switch` 中直接注入 `runtimeOptions.outboundPolicy` 的 no-policy/deny/allow 用例保持通过，默认不拉帧/不 saveImages 的回归保护未放宽。

## 实跑验证

环境：Windows + Niubash bash，worktree `.agents/worktrees/g2-media-operator-policy`（源码 checkout 未 build/test）。

| 命令 | 结果 |
| --- | --- |
| `pnpm install --frozen-lockfile --offline --store-dir C:/Users/ellio/.dsh/pnpm-store/v11` | 初次 exit 0；新增 schemastery 依赖后以 `pnpm install --offline --store-dir ...` 更新 lockfile（3 行）并 exit 0 |
| `pnpm typecheck` | exit 0（contracts/root/memory/media） |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test` | exit 0；node:test 汇总 101 pass / 0 fail：contracts 11、architecture boundary 11、memory 29、media 50（measure `media` 由 41 增到 50：+7 operator +2 host-switch） |
| `node --test test/architecture-boundaries.test.mjs` | exit 0；11 pass / 0 fail |
| `pnpm verify:package` | exit 0；`ok:true`，packages `{contracts:48, memory:40, media:49, root:9}`，native addon/sqlite-vec/worker 均在 tarball 内 |
| `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo` | exit 0；130 passed / 0 failed（30 个 test binary：contracts 6、memory-core 54、media-worker 70；本分支未改 Rust） |

补充：`pnpm test` 在全新 worktree 初跑时因缺少 `packages/media/bin/win32-x64/dsh-copilot-media-worker.exe` 失败；在本 worktree 执行 `CARGO_BUILD_JOBS=2 pnpm --filter dsh-copilot-media build:worker` 后通过（产物在 `.gitignore` 范围内，未提交）。`pnpm build` 的 release worker 重建曾因与并行 worktree 的 cargo 构建争用触发 run_code 10 分钟超时，不是本改动失败；随后 `pnpm verify:package` 使用已成功的构建产物通过。

### cargo 实跑记录

- 首次前台执行在 memory-core 编译期失败：`rustc` 以 `0xc0000409 STATUS_STACK_BUFFER_OVERRUN` 退出；重试时出现 `os error 1455`（页面文件太小），当时多个并行 worktree 正在 cargo 构建/测试（约 6 个 cargo 进程 + 4 个 rustc，空闲物理内存约 5GB）。这是本机资源争用，不是本分支改动（本分支未改任何 Rust 文件）。
- 之后以同一要求的环境变量在后台任务运行 `CARGO_BUILD_JOBS=2 RUST_MIN_STACK=33554432 pnpm test:cargo`：**exit 0**；`test result:` 汇总 **130 passed / 0 failed**（30 个 test binary：contracts 6、memory-core 54、media-worker 70）。日志在运行 worktree 的本机临时目录 `/tmp/cargo-test-g2b.log`，未入库。
- 另：一次 `pnpm build`（含 release media worker 重建）因与并行 worktree 的 cargo 构建争用，在前台 10 分钟预算内未完成；`dist/index.js` 已成功生成，随后 `pnpm verify:package` 通过。没有把构建失败当作通过，也没有伪造 cargo 计数。


## 改动文件

- TS 源码：`packages/media/src/outbound-policy.ts`（新）、`packages/media/src/contracts.ts`、`packages/media/src/index.ts`。
- TS 测试：`packages/media/test/operator-outbound-policy.test.mjs`（新）、`packages/media/test/host-switch.test.mjs`、`packages/media/test-support/harness.mjs`。
- 配置/依赖：`packages/media/package.json`（+`@deepseek-ai/schemastery: 3.20.1`）、`pnpm-lock.yaml`（+3 行 importer）。
- 文档：`packages/media/README.md`（operator 启用方式/字段/风险）、`docs/architecture/domain-contracts.md`、`docs/architecture/media-host-switch.md`、本文件。
- 未改 Rust、未改 `.local/`、源码 checkout、其他 worktree；未 push、未合入 integration；未动 issue 标签/状态、未触碰 #55–#66。

## 仍未达成 / 风险点（诚实清单）

- **真实 DSH clean-profile 图像链路未复验**：本分支只在 Cordis TestContext + 真实 Rust worker 的真实 `apply`/工具链路中验证；未在真实 DSH 0.3.0-rc.5 clean profile/Electron 用 operator config 重跑图像交付，按任务约定由 lead 统一复验后另行记录。未声称已复验。
- **不验证法律效力/外部记录**：策略只核对 operator 自声明的 `consentRecordId`/`licenseRecordId` 与覆盖字段，不读取或验证 consent/license 原文、不验证记录真实存在、不做法律判断。开启即 operator 自担风险。
- **审计不持久化**：只通过 `MediaRuntimeOptions.outboundPolicyAudit` 回调发出结构化事件（allow/deny 都发）；没有落盘审计表/日志轮转/查询 UI。默认 apply 不提供 sink，因此默认没有审计消费者。
- **无设置页 UI**：启停与字段目前只能通过插件 config（`cordis.patch.yml`/插件 config）与 schema 透传；未新增原生 Settings 页面控件/remote-method。
- **批次粒度**：沿用现有 `tools.ts` 契约，每个 inspect 上传批次只拿首帧 `artifact.mediaType` 调一次 `OutboundPolicy.check`；一个批次若含混合 mediaType，策略无法逐帧分别判定（本分支未改检查顺序与 DTO）。
- **到期是请求时判定**：策略在每次 check 用宿主时钟判定；没有后台定时撤销/主动通知；`apply` 路径使用系统时钟（测试可通过工厂 `now` 注入确定性时钟，host-switch 以过去时间验证过期）。
- **跨平台/签名**：只在 win32-x64 实跑；未验证 macOS/Linux、DSH Electron Node ABI 或代码签名。
- **H-04 整体状态**：默认仍是 fail-closed；本分支交付的是可显式启用的 operator 策略与文档/测试，H-04 是否从部分修复转完成由 lead 依据统一复验判定。
