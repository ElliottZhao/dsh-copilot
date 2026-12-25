# ADR-0016：Strategy Lab 采用独立 Rust worker 与 DuckDB，经验反哺记忆世界模型

- 状态：已接受（2026-12-25）
- 关联：Spec #95；[ADR-0015](0015-host-agnostic-domain-seams-and-rust-core.md)
- 实现：[packages/strategy/README.md](../../packages/strategy/README.md)、[docs/architecture/strategy-lab.md](../architecture/strategy-lab.md)

## 上下文

dsh-copilot 需要一条完全运行在自身技术栈内的策略研究链路：同花顺 A 股数据采集、DuckDB 金融数据库、回测/决策、策略版本设计和迭代，并能把假设和结果接入现有记忆世界模型。原有的 Python 交易项目提供了无前视、快照可得性与经验回馈的领域教训，但不能作为运行时依赖；官方同花顺 CLI/MCP/插件提供通用取数，不具有本仓库所需的交易策略研究和账本/记忆语义。记忆的 SQLite 账本也不应存放原始行情、策略代码、回测曲线或替代独立回测执行器。

## 决定

1. **独立领域与独立数据库**：新增 `dsh-copilot-strategy` 子插件、`crates/dsh-copilot-strategy-worker` 独立 Rust stdio worker 和 DuckDB 文件（`$DSH_HOME/data/dsh-copilot-strategy/strategy.duckdb`）。Rust 直接调用 Hithink REST；策略、行情与报告都在该 DuckDB，不放进 memory 的 SQLite，也不交给 Python。
2. **TS 只做宿主适配**：Cordis 入口、工具 schema/render、固定二进制 supervisor、错误映射、通过 `copilotMemoryModule` 的 public API 做跨上下文编排。业务 SQL、策略校验、指标、回测、决策、网络在 Rust；只有命名基础设施可以 spawn。
3. **不可变版本与因果回测**：策略 spec 注册为不可变行，迭代创建带父子关系和原因的版本。收盘信号只在下一开盘成交，风险退出也遵守该模式；首尾与成本/复权/时间窗口均有显式约定；报告保存策略 hash、数据 fingerprint、交易、权益和诊断。
4. **记忆只拥有可复用知识**：策略假设先通过 memory `ingest` 成为真实 evidence，再创建为 procedural WorldRule（hypothesis）；每次回测通过 memory `ingest` + `remember` 成为 factual candidate，不自动晋升。“世界模型只存标准的规则、预测、证据与校准”，不存原始数据或执行器。后续 design/iterate/context 召回这些内容并标注为不可信历史材料。
5. **单一上游与安全边界**：DSH 设置页的“策略实验室”使用现有 credentials service 把 Hithink Key 保存为用户级 CredentialRef；宿主在每次取数操作前重新解析，值只随该次内部 worker RPC 发送并在请求后清除。插件 Config、tracer/日志/DB/工具输出均不保存完整 Key；没 Key 时类型化失败且不写行情。模型不能传 URL、路径、任意命令或凭据。

## 后果

- 正向：产品无需 Python/CLI/MCP；策略研究、回测和 DuckDB 都归 Rust 领域；记忆模块继续独立治理其 SQLite、ACL 与晋升规则；真实数据与记忆回环可以在 DSH Cordis 工具链内闭环。
- 代价：增加一份跨平台打包的 Rust worker（DuckDB bundled）和发布签名目标；DuckDB C++ release 构建资源较重，建议在资源受限机器上用单构建任务。
- 边界：Strategy Lab 只做 A 股日线、单标的、long-only 的确定性研究，不执行真实交易；回测收益不构成预测或投资建议。与记忆的跨账本引用用字符串 id + digest，不能把单次回测成功当作已验证世界规则。
