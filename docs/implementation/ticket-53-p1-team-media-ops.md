# 工单 #53（T16）— P1：团队共享 ACL、多模态 MediaRef、可携带/运维

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 父 spec：#37《dsh-copilot-memory — 自递归记忆改进：过程评价、召回归因与零审批晋升》
- 分支：`t37-t16-team-acl`（从集成分支 `spec-37-self-recursive-memory` tip `128d13b` 创建）
- 状态：实现与本地验收测试通过（typecheck/build；memory 全量 403 tests / 403 pass / 0 fail / 0 skipped；T16 新增 16 个测试）。`CURRENT_SCHEMA_VERSION=10`，只在单一 v9→v10 迁移中追加 DDL，无 v11。
- P0 合同未降级：CAP-01..14 的原有测试与 T15 capability matrix 映射全部保留并通过。T15 的 growth gate 仍为 **No-Go**（`growthClaim=none`），本票不宣称“越用越聪明”或实证上持平前沿。
- 未 push、未关 issue。

## 交付的公共入口（全部经 `MemoryService` / `apply(ctx, config)` 接缝）

### CAP-15 团队共享 / Space ACL (`team-acl-*.ts`)

- `MemoryService.createMemorySpace(input, caller)` → `MemorySpace { id, type: personal|project|team, ownerId, name, createdAt, updatedAt }`。创建者成为 owner（`SpaceMember` 的 user/owner 行与审计同事务写入）。
- `getMemorySpace(spaceId, caller)` / `listMemorySpaces(caller)`：只返回调用方为 active owner/member 的空间。
- `grantSpaceMember(spaceId, { principalType: user|agent|role, principalId, role: owner|writer|reader }, caller)` / `revokeSpaceMember(spaceId, target, caller)` → `{ ok, code?, member? }`。仅 active owner 可调用；写/读角色等级为 owner ≥ writer ≥ reader；撤销即时生效（每次读取都从 SQLite 重查 `revoked_at IS NULL`，不缓存）；可再授权；owner 行受保护；未知/无效 principalType/role 拒绝。
- `listSpaceMembers(spaceId, caller)` / `listSpaceAudit(spaceId, caller)`：仅成员可见；成员行保留 `revokedAt` 历史；审计含 `space_created` / `member_granted` / `member_revoked` / `record_admitted` / `record_copied` / `record_forgotten`，detail 仅 role、logicalId、版本、id 等无内容元数据。
- 写入：`admitMemoryRecord({ ...input, spaceId, scope:{type:'team',id:spaceId} }, caller)`。需要 writer/owner；记录 scope 强制为 `team:<spaceId>`，`ContextMemoryRecord.spaceId` 落库在 `memory_record_versions.space_id`；actor 继续由 `provenance.actor` 记录；其他 scope 的 `spaceId` 写入被拒（`MEMORY_SCOPE_CONFLICT`）。reader/非成员得到 `MEMORY_SPACE_FORBIDDEN` 且不落记录。
- 查询：`searchSpaceMemory(caller, { query?, spaceId?, spaceIds?, limit?, includeHistory? })` → `{ ok, code?, items: ContextMemoryRecord[], total, truncated, spaceIds, mediaRefs, notice }`。有效空间集 = 请求的空间 ∩ 调用方 active 成员关系；请求任何未授权空间返回 `MEMORY_SPACE_FORBIDDEN` 且不返回内容；不指定时只搜索调用方所属空间。匹配 claim/context/类型/关联 evidence 文本（含 OCR/ASR 派生文本），同时返回匹配证据的 MediaRef。
- 单空间/列表读取：`getSpaceMemoryRecord(spaceId, ref, caller)`（按 logicalId 或 versionId）、`listSpaceMemoryRecords(spaceId, caller, options?)`；非成员/被撤销成员得 `undefined`/`[]`。普通 scope API（`getMemoryRecord` / `listMemoryRecords` / `listMemoryUnitViews` 等）不会看到 team-scoped 记录（team 不在 host-visible scope 集合；测试覆盖）。
- 共享证据：`getSpaceEvidence(spaceId, evidenceId, caller)`：仅 active 成员且该证据被本空间某记录引用时返回 `MemoryEvidenceRef`（含 MediaRef）。
- 跨空间复制：`copyMemoryRecordToSpace({ sourceRef, targetSpaceId }, caller)`：目标需 writer/owner，来源需调用方可见（host scope 或所属 team 空间）；产生**新 logicalId + 新 versionId(version=1)**，`scope=team:<target>`、`spaceId=target`、`originRef='<sourceLogicalId>@<sourceVersionId>'`；不改源记录 scope、不覆盖源，审计 `record_copied`。返回 `{ ok, record, sourceLogicalId, sourceVersionId, originRef }`。
- 删除：`forgetSpaceMemoryRecord(spaceId, ref, reason, caller)`：writer/owner 可删（reader/非成员拒绝）；走既有 `forgetMemoryRecord` 级联（派生/信用/审计等）；同时清该记录独享 evidence 的 MediaRef 元数据（原媒体文件不动）；成功后写 `record_forgotten` 审计。

### CAP-16 多模态 MediaRef (`media-ref-*.ts` + Memory Envelope)

- 合同 `MediaRef { mediaId, kind: image|audio|video|file, locator, contentHash, mime, language, timeRange, transcriptRef? }`（读回还含 `evidenceId`, `envelopeId`, `scope`）。`timeRange` 为 `{startMs?,endMs?}|null`，缺失用 null（unknown，不填 0 语义）。
- `MemoryEnvelopeInput.chunks[i].mediaRef`（metadata-only）→ envelope ingest 校验并在同一事务内写入 `media_refs`；`MemoryEnvelopeBlock.mediaRef`、`MemoryEvidenceRef.mediaRef`、`getEvidence`、`getEnvelope`、`listEnvelopes` 均反向链接同一 MediaRef；记录 `evidenceRefs` 继续指向 evidence（`getMemoryRecord` 后经 `getEvidence` 可拿到 MediaRef）。
- 校验：kind/mime/language/contentHash/mediaId/locator/timeRange 严格校验；拒绝 `data:` 内联、拒绝未知字段（含 `bytes`/`content` 等二进制载荷键）；MediaRef 表仅保存元数据列（无 BLOB）。测试用 4MB 原始文件：SQLite 文件远小于原二进制、数据库/WAL 字节中不出现二进制 marker。
- 可见性继承：`getMediaRef` / `listMediaRefs` / `searchMediaRefs(caller, query, {scope?, kind?, limit?})` 以源 evidence 的 scope 为准；team 空间内 evidence 仅 active 成员可见；分享到 team 空间的记录通过空间成员继承其证据及 MediaRef 的可见性，撤销后立即消失；未分享的 mediaRef 对其他 caller 不可见。`getSpaceEvidence`/`searchSpaceMemory.mediaRefs` 是共享证据接口。
- OCR/ASR 派生文本：以普通不可变 envelope block 保存，`block.language` 与 `mediaRef.language` 保留原语言；上测试以 `zh-CN` ASR 文本（DeepSeek/深圳/张伟/O'Reilly）证明内容逐字保持、可中文检索，不翻译/不改写专名。`transcriptRef` 可选，缺省指向该派生文本 evidence id；envelope derivation 记录 `stage: ocr|asr` + model/version。
- 删除只清引用/索引：`forgetMemoryRecord` 清该记录独享 evidence 的 `media_refs` 行并回报 `counts.mediaRefs`；`forgetEnvelope` 清对应 envelope 的 MediaRef；`purgeCommitment`/`purgeEnvelope` 删除 evidence 时同步删 MediaRef 行。原始媒体文件/字节始终不由 memory 插件打开或删除（测试用真实临时文件验证存在且逐字节不变）。

### CAP-17 可携带 / 运维 (`ops-*.ts`, `cli.mjs`)

- pages Markdown：复用并验证 `exportPagesMarkdown(caller, options)` / `exportPageMarkdown(ref, caller)`（派生声明、标题、引用 `[logicalId@versionId]`、版本/asOf/stale、编辑后 revision=2、caller-scoped）。
- metrics：`getMemoryMetrics()` → `MemoryMetrics`（policyVersion `memory-metrics/v1`, `contentFree:true`）：计数（records/versions/evidence/envelopes/spaces/members/audit/mediaRefs/pages/observations）、jobs、calibration、promotions、privacy、inference（rows/totalTokens|null/unknownTokenRows/failedOrSkippedRows）、storage（backend/journalMode/wal/secureDelete，无路径）、webhooks（subscriptions/pending/failed）、degraded/warnings。不包含 claim/excerpt/statement/query/路径；无 usage 时 totalTokens=null（不填 0）。
- webhooks：`registerMemoryWebhook({url, events?}, caller)` / `listMemoryWebhooks()` / `removeMemoryWebhook(id)`；http(s)、无凭据/query/fragment、事件白名单 `memory.record.admitted|forgotten|copied`、`memory.space.created|member_granted|member_revoked`、`memory.media_ref.registered`、`memory.retention.completed`。`emitMemoryWebhookEvent(type,data)` 仅保留白名单 id/count 标量（claim/excerpt/content/url 等被丢弃），逐订阅写 `memory_webhook_deliveries(status='pending'|'delivered'|'failed'|'skipped')`。`setMemoryWebhookSink(sink|undefined)` 或 `apply` 的 optional `memoryWebhookSink` 宿主服务注入实际投递；`deliverMemoryWebhooks({limit?})` 报告 `{attempted, delivered, failed, skipped, pending}`；无 sink 保持 pending 并计入 skipped（不伪造成功）；抛错→failed/errorCode，非 2xx→failed/statusCode。`listMemoryWebhookDeliveries(filter?)` 读无内容记录（不返回 payload）。
- CLI：`packages/memory/cli.mjs` + `src/ops-cli.ts`（`runMemoryOpsCli`）；`node packages/memory/cli.mjs metrics|viewer|pages|webhooks|webhook-deliveries --ledger <file> [--user <id>] [--scope <type>] [--project/--task/--session <id>] [--limit n]`；stdout 为 JSON/Markdown，错误走 stderr+非 0；无 `--ledger`/未知命令 exit 2；无 `--user` 的 viewer/pages exit 2。测试以真实子进程执行。
- Viewer：`getMemoryViewer(caller, {scope?, limit?})` → `MemoryViewerProjection`（policyVersion `memory-viewer/v1`, `readOnly:true`, `authorization:'caller-scoped'`, `availableActions:['view_detail','view_evidence']`，metrics + caller-scoped records/pages/spaces/mediaRefs）；不可写、无控制动作、不跨 scope（另一 caller 的 claim/page 不出现）。

## Schema / 合规 / 生命周期接入

- 新表全部在 `TEAM_ACL_SCHEMA_V10_SQL` / `MEDIA_REF_SCHEMA_V10_SQL` / `OPS_SCHEMA_V10_SQL`，追加进 `ledger.ts` 的同一个 `V10_SCHEMA_SQL`（`CURRENT_SCHEMA_VERSION=10`）：`memory_spaces`, `memory_space_members`, `memory_space_audit`, `media_refs`, `memory_webhooks`, `memory_webhook_deliveries`。
- `memory_record_versions` 在同一次迁移中幂等 `ALTER` 增加 `space_id TEXT`, `origin_ref TEXT`（`applyTeamAclColumns`）+ 索引 `idx_memory_record_versions_space`；导入路径保留两列。
- 合规：所有新表有 `sensitivity` + `retention_policy` 并通过 `verifyV10SchemaGate`（表/索引/compliance 列完整性门）；加入 `V10_COMPLIANCE_GUARD_TABLES` 与 `COMPLIANCE_TABLE_RETENTION_DEFAULTS`：spaces/members/webhooks=`state`，audit=`indefinite`，media_refs/deliveries=`evidence-30d`（按既有 sweep 处理，source 失效即清）；敏感内容写入统一经 compliance 守卫。
- 导出 v2 白名单新增 `memorySpaces`, `spaceMembers`, `memorySpaceAudit`, `mediaRefs`, `memoryWebhooks`：`portability.ts` 生成（隐私扫描）、导入校验（结构/引用/隐私/大小/whitelist）与 `memory-portability-service.ts` 同事务恢复；`memoryRecords` 携带 `spaceId`/`originRef`；导入后空间/成员/审计/MediaRef/webhook 保留，导出→导入→再导出一致（MediaRef 按 mediaId 排序比较）。webhook delivery 队列作为运维瞬时状态不导出。
- `MemoryService` 为保持 facade 体积预算（`service-decomposition.test.mjs` < 2000 行），把 T16 P1 公开方法以 prototype installer（`team-media-ops-methods.ts`，仿既有 `installAutonomyBudgetMethods`）安装，并有 module augmentation 类型声明；公共 `ctx.copilotMemory` 方法与导出类型齐全。
- `MemoryCaller` 可选 `agentId`/`roles` 仅用于 team principal 匹配；`callerFromAgent` 透传 `agent.id`。模型工具的 scope enum 保持 host 可解析的 `user|project|session|task`，team scope 只经明确 team API 管理，避免把不可解析 scope 暴露给模型。
- `apply(ctx, config)` 额外可选发现 `ctx.get('memoryWebhookSink')`/`inject(['memoryWebhookSink'])` 并 `setMemoryWebhookSink`；缺省时 webhook 投递显式 pending/skipped 降级。

## 验证证据

- `pnpm --filter dsh-copilot-memory typecheck`：通过。
- `pnpm --filter dsh-copilot-memory build`：通过。
- 新增测试：`test/team-acl.test.mjs`（6 tests：CAP-15 N1..N5 + v10/migration gate）、`test/media-ref.test.mjs`（5 tests：CAP-16 N1..N5）、`test/ops-portability.test.mjs`（6 tests：CAP-17 N1..N5 + apply host webhook sink 接缝）。共 17 个新测试（含 1 个 `apply(ctx, config)` 宿主 webhook sink 接缝测试），均只走 `MemoryService` 公共方法与 `cli.mjs`/`runMemoryOpsCli` 接缝；真实临时 SQLite、真实临时媒体文件、真实子进程。
- memory 全量：**403 tests / 403 pass / 0 fail / 0 skipped**（T01–T15/T17 原有 386 + T16 17）。
- 可复算矩阵：`node eval/collect-test-results.mjs --out <results.json>`（逐文件真实 `node --test --test-reporter=tap` 收集）→ `node eval/capability-matrix.mjs --results <results.json> --report ../../docs/implementation/ticket-53-capability-matrix.json`。结果：[ticket-53-capability-matrix.json](ticket-53-capability-matrix.json)（与已按 T16 结果重生成的 [ticket-52-capability-matrix.json](ticket-52-capability-matrix.json) 相同）。
- `eval/fixtures/capability-acceptance.json` 的 CAP-15/16/17 已从 `implemented:false` + 空 tests/evidence 更新为真实实现：`implemented:true`，每个 N1..N5 精确映射到 `T16/CAP-1x AC-CAP-1x-Nn` 的测试名与存在证据文件；`growth-gate.test.mjs` 中 T15 对 P1 `implemented:false` 的唯一断言相应改为 true 并检查 P1 AC 均有测试映射；P0 CAP-01..14 的映射未改。

## 风险 / 未实现 / unknown（不得当作已核实）

- **真实 OCR/ASR / 媒体解析引擎未接入**：本票只实现 MediaRef 引用合同、校验与派生文本保存；测试里的 OCR/ASR 文本由确定性 fixture 提供（derivation 记录 stage/model/version），不证明任何真实模型的语言保持效果。媒体采集/解析器/memory bridge 按 spec 不在范围。
- **Webhook HTTP 传输未内置**：`deliverMemoryWebhooks` 只调用宿主注入的 `MemoryWebhookSink`；没有真实网络投递、重试/退避、签名或持久 worker；无 sink 时保持 pending 并报告 skipped（unknown 不伪装 success）。真实宿主接入与端到端网络投递未核实。
- **Viewer 是只读 JSON projection + CLI，不是新的 Web 页面/HTTP daemon**：未新增独立 UI 控件或浏览器 Viewer；Settings/客户端 UI 集成未核实。CLI 也未被宿主进程自动调用。
- **团队记录只经 team API 可达**：普通 P0 `memory_search` / `memory_get` / `listMemoryRecords` 等不返回 team-scoped 记录（安全隔离）；未把团队共享接入自动召回/模型工具面或旧的 legacy commitments。团队 principal 解析仅 `caller.userId`/`caller.agentId`/`caller.roles`，角色/agent 成员关系由调用方提供的 hardened host caller 上下文决定；真实宿主身份/角色映射和 UI 管理未核实。
- **无多租户/跨租户机制**：单 SQLite 账本（本地单租户假设）；没有云同步、租户隔离层或计费。跨租户访问不作支持声明；跨空间复制始终要求目标 writer/owner 且源可见。
- **空间管理受限**：不支持 ownership transfer、删除空间/离开空间 API（只实现成员 grant/revoke；owner 行受保护）；空间/成员/审计 `retention_policy` 为 `state`/`indefinite`，随显式保留策略不自动 TTL（成员/审计保留历史）。spaces/members 的删除级联分支未单独测试。
- **Webhook webhook 事件自动触发面有限**：目前 record admitted/forgotten/copy、space created/member grant/revoke 会 enqueue；`memory.media_ref.registered`、`memory.retention.completed` 在事件枚举中但未在所有实现路径自动 enqueue（由显式 `emitMemoryWebhookEvent` 可发）；订阅者外投行为、SSRF/出域控制、速率限额未做（URL 仅 http(s)/无凭据/无 query+fragment 校验）。
- **MediaRef 与记录的绑定**：MediaRef 绑定到 envelope block/evidence，不直接挂在 record 行；`searchSpaceMemory` 返回匹配记录证据的 mediaRefs（对多记录共享同一 mediaId 去重），没有独立的多模态向量索引或音视频分段检索（仅元数据 + 关联 evidence 派生文本的确定性关键词匹配）。
- **未核实真实宿主/生产集成**：全部验收是本地确定性测试 + 真实临时 SQLite/临时文件/子进程，不是生产数据、真实模型或真实网络结果。T15 growth gate 仍 No-Go（合成 fixture 18/臂 < MDE 170/臂），矩阵的 17/17 verified 只表示本合同清单的 AC 测试通过，不等于实证上“持平前沿”或“越用越聪明”。
