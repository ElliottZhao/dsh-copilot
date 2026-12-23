# 工单 #51（T14）— 五视图 UX 与控制面

> **历史资料（迁移前 TS 架构）**：本文记录 #67 Rust 迁移之前的实现、工单、评审或设计输入；其中引用的 TypeScript 领域模块、脚本、测试数量与命令大多已在 #73/#78 删除或失效，不代表当前实现。当前架构见 ADR-0015（docs/adr/）与架构说明（docs/architecture/）；当前验收见 docs/acceptance/spec-67-final-acceptance.md。

- 父 spec：#37《dsh-copilot-memory — 自递归记忆改进》
- 分支：`t37-t14-views-control`
- 状态：T14 验收内容已实现并通过本地测试；未 push，未关闭 issue/改标签。
- 迁移：保持单一 v9→v10（`CURRENT_SCHEMA_VERSION=10`，无 v11）。T14 DDL 在独立模块 `views-control-schema.ts` 导出 `VIEWS_CONTROL_SCHEMA_V10_SQL`，追加到 `ledger.ts` 既有 version 10 SQL：`memory_controls`、`memory_control_audit`、`memory_learning_aggregates`（聚合表只含计数，无 claim/原文）。

## 规范 API 与视图映射

- `MemoryService` / `ctx.copilotMemory`：
  - `getLearningFeed(caller, options?)`（也接受无 caller 的可信本地 owner 页面调用）：仅由持久 `MemoryRecord` 版本链与 `memory_record_deletion_audit` 生成。白名单：`admitted/tier_changed/superseded/merged/demoted/retired/user_corrected/forgotten`；candidate、TaskState、低 durability 丢弃与策略拒绝不进入 feed，只在质量运维聚合。事件同时带扁平 Card 与 `card`，含 `title/claim/contextSummary/scope/applicability/evidenceTier/governanceStatus/validity/lastOutcome{label,method,confidence}/tokenCost/versionId/actions`。
  - `getMemoryDetail(ref, caller?, options?)`：读取真实 `ContextMemoryRecord`（logicalId/versionId 均可）并组装只读 Card + `MemoryExplanation`（`generatedFrom:'decision_history'`，`refs/versionRefs/decisionRefs/evidenceRefs/stages/trace`），仅来自存储的 evidence refs、policy_decisions、correction proposals、不可变版本、use/attribution/credit/outcome 历史，不接受自由文本解释。包含原话/文件/工具 locator（`evidence[].locator/sourceRef`）、context、applicability（conditions/exceptions/counterexamples）、decision trace、use/credit method 与 Dirichlet 后验、conflicts、version diff、version history、`whatWouldOverturnIt`、lastOutcome、tokenCost。已退休/失效/争议/过期且未删除的记录仍可读取（过期内容由保留清扫清空，不缓存旧文案）。
  - `getRecallReceipt(recallEventId, callerOrOptions?)`：保留 T04 原输出，新增可选 caller/options.caller 的 scope 读取校验；跨 scope 返回 `undefined`。回执含为何选中、id@version、rank/region/tokens、read/cited/applied、结果与 method/confidence。
  - `getMemoryControlState(callerOrOptions?)` / `listMemoryControlAudit(filterOrCaller?, filter?)`：控制状态与仅含 refs/状态/计数的审计读取。
  - `applyMemoryControl(input, callerOrOptions?)`：owner/admin（无显式角色时为可信用户；agent/subagent 或显式非 owner/admin 被拒）可 `pause/resume/never_ask/export/delete/retract/rollback/correct`。`pause` 支持 boolean、kind 名、数组或 `{learning:true,recall:false}`；scope 支持 `type:id`/对象/缺省全局；`ttl`/`ttlMs`/`expiresAt` 持久到期，读取时按注入 clock 计算失效；`neverAsk` 持久化且默认 true。
  - `getMemoryQualityOps`（别名 `getQualityOps`）：独立质量运维聚合：候选数、丢弃/机制噪声、策略拒绝、隐私阻断/脱敏、eval jobs、校准门、晋升/回滚率（分母 0→null）、保留/过期计数、`pendingApprovals:0`、`pendingApprovalItems:[]`；不返回单条候选或待拍板噪声，不包含 claim 文本。
- 宿主接缝 `apply(ctx, config)`：`MemoryService.config` 合并已持久化的 neverAsk/全局 pause（学习暂停映射 capture/reflection/consolidation；recall 映射 recallEnabled）；学习 Admission、policy engine 自动升级/降级、显式 read/search recall 与预测注入 quota 读取 scope 控制。持久化跨服务/账本重开，无需宿主重挂。
- `memory_page`：沿用 T10 已有规范工具/`queryPages`/`getPage`，页面回执与 scope 测试保持不变；五视图 UI 通过可信本地 remote 调用上述只读 API，不新增模型工具。

## 最小设置页/控制面（client.js）

- 原有 Settings/Plugins 页顶部新增五标签：学习动态 / 记忆详情 / 召回回执 / 控制面 / 质量运维（双语字典，`data-memory-views`、`data-memory-view-tab`、`data-memory-view-content`）。
- 学习动态仅渲染白名单事件 Card；无 candidate approve/confirm/reject 按钮；含详情、纠正、遗忘（连带永久遗忘二次点击）、暂停此 scope。
- 详情一处展示 whyRemembered/decision history refs+versions、evidence locator、applicability、lastOutcome、use/credit methods、conflicts、version diff/history、whatWouldOverturnIt；支持纠正、撤回、遗忘、暂停、回滚任一同逻辑旧版本（新不可变 revision）。
- 召回回执支持 recallEventId 输入/最近回执选择，展示 id@version、whySelected、read/cited/applied、outcome/method、versionRefs，一键打开详情。
- 控制面提供 neverAsk 切换、带 scope/ttl 的 pause/resume、导出、删除/撤回/回滚与操作审计显示（审计不含 claim 原文）。
- 质量运维独立标签，仅显示聚合计数，不出现单条候选/待拍板内容。
- 新增 Remote descriptors：`getLearningFeed`、`getMemoryDetail`、`getRecallReceipt`、`listRecallReceipts`、`getMemoryQualityOps`、`getMemoryControlState`、`listMemoryControlAudit`、`applyMemoryControl`；旧 descriptors 保留，现有设置页测试兼容。

## 验收映射

- AC-CAP-13-N1（正常/两次点击）：`views-control.test.mjs` feed/detail、`views-control-client.test.mjs` receipt→detail、feed correction/forget/pause；`memory_page` 既有 T10 测试继续通过。
- AC-CAP-13-N2（越权/scope）：跨 scope feed/detail/receipt/control 拒绝；agent 控制被拒；contracts 只读并由 check scope 返回 undefined。
- AC-CAP-13-N3（失败/TTL/降级）：持久 TTL 到期恢复；暂停实际阻止 admission、policy ladder、search recall、prediction quota；resume 恢复；无方法时 UI graceful unavailable。
- AC-CAP-13-N4（stale/过期/删除）：删除后 detail 消失、feed 只剩 contentless forgotten、export 不再含文本；runRetention 过期后 detail claim 清空、feed 不保留过期文案；negative/retired/disputed/unknown 在 detail 和 conflicts 中可见。
- AC-CAP-13-N5（版本/迁移/导出）：version diff/version history、旧版本 refs 保留、rollback 产生新版本 3；export 不含控制/派生表；单一 v10 迁移。
- AC-CAP-13-N6（UX）：学习动态仅白名单、无候选审批按钮、Card 必填字段断言、MemoryExplanation 来自 decision_history 且带 refs/versions、两交互纠正/遗忘/暂停、质量运维与 feed 独立。
- AC-CAP-14-N6（界面/隐私断言）：质量运维隐私计数聚合；控制审计无 claim/reason 原文；delete/retain/export 后视图与导出联动不泄漏；private 记录仅在 caller 可见 scope 返回。

## 验证（本地）

- `pnpm typecheck` 通过。
- `pnpm --filter dsh-copilot-memory test`：371 tests / 371 pass（原有 361 + T14 7 API + 3 UI）。
- T14 测试只经 `MemoryService` 公共 API、真实临时 SQLite（`MemoryLedger` + 注入 clock）、浏览器 `client.js` 公共模块工厂/React fake、以及现有 `apply`/descriptors 契约；未直接改私有 SQLite 表来伪造状态。

## 边界 / 风险

- 控制面临时 scope pause 的层级关系未扩展到跨 scope 的父级传播；当前按精确 scope（global 对所有生效）。UI 默认 scope 输入留空即 global；用户需输入 `type:id` 暂停指定 scope。
- export 仍复用 T08/T17 的规范 v2 构建（派生视图不导出）；控制面导出的 payload 返回给调用方，不新增持久副本类型。实际 DSH 浏览器 Remote 的 object codec 由宿主 Typert 解析，测试覆盖了 descriptor 形状与 fake service 交互。
- 质量运维校准/队列数字来自现有 T02/T09/T12/T06 表聚合；数值阈值仍以 R0/T15 冻结为准，不宣称为 calibrated 生产结论。
