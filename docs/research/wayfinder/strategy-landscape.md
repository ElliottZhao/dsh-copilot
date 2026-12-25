# Strategy Lab 头部同类项目/产品能力盘点与差距候选

- 票：#120「Strategy Lab 头部同类项目/产品能力盘点与差距候选」，wayfinder 地图 #113
- 研究分支：`research/strategy-landscape`（基于 main `3bbf0a0`）；报告日期 / 所有 URL 访问日期：**2026-12-25（Asia/Shanghai）**
- 性质：Research 输入，**只陈述事实与候选，不做做/暂缓/不做的取舍**；取舍留给后续 grilling。
- 事实标准：只使用一手来源（官方文档、官方仓库 README/源码、官方发布页、官方产品页）；未核实项记为「—」或「未验证」。

## 0. 结论速览（给父代理的摘要）

- 本次纳入 **N=16** 个头部/代表项目：6 个通用回测/量化框架，5 个 A 股或因子研究平台/数据工具，4 个 LLM 投研/自动研发框架，外加 1 个开放数据研究平台（见 §2）。
- 按「一手文档明确记载」计数的最高普遍度候选 GAP（分母 N=16，✓ 仅计明确记载，◐ 另列）：
  1. **交互式图表/可视化/报告导出**：✓ 12/16（另有 RDA ◐）— 我们无（只有 DSH 文本工具输出 + 一个设置页）。
  2. **自定义策略/研究逻辑（代码、表达式或扩展）**：✓ 11/16（另有 3 ◐）— 我们仅固定声明式 DSL，无代码/表达式扩展。
  3. **多资产/多市场覆盖**：✓ 9/16（另有 7 ◐）— 我们只支持 A 股日线，与现状边界直接冲突，仍列为候选。
  4. **组合/多标的横截面回测**：✓ 9/16（另有 4 ◐）— 我们只支持单一标的、long-only，与现状边界直接冲突，仍列为候选。
  5. **广数据覆盖（基本面/公告/新闻/宏观/另类/多频行情）**：✓ 8/16（另有 4 ◐）— 我们仅同花顺 A 股日线 OHLCV/成交额。
  6. **因子研究（因子库/IC 分析/归因/因子表达式）**：✓ 7/16（另有 4 ◐）— 我们无（只有 5 个技术指标 + 布尔条件）。
  7. **模拟/实盘交易执行**：✓ 6/16 — 我们无，与现状「不接账户不下单」直接冲突，仍列为候选。
  8. **基准指数对比/风险归因/风险模型**：✓ 5/16（另有 5 ◐）— 我们仅同标的买入持有收益与固定指标，无指数基准、无因子归因。
  9. **参数优化/网格/自动搜索**：✓ 4/16（另有 1 ◐）— 我们无（`strategy_iterate` 是单次人工/模型驱动补丁，不是搜索）。
  10. **LLM 多智能体投研/研报**：✓ 2/16（另有 4 ◐）— 我们在 DSH 内可由 LLM 调用九工具，但无内置多智能体/研报智能体。
  11. **walk-forward/滚动样本外/交叉验证**：✓ 1/16（另有 2 ◐）— 我们无；普遍度低于其它候选，但属于验证质量候选。
- 我们已具备、不是 GAP 的对照项：日线回测引擎（✓ 10/16）、交易成本/滑点（✓ 7/16）、风控与退出（✓ 3/16，另有 10 ◐）、**不可变策略版本 + 父子对比**（✓ 1/16，另有 5 ◐，我们反而有独立实现）、记忆世界模型回路（本次未见竞品有等价的一手记载）。
- 质量 GAP 候选（详见 §5）：平台覆盖（仅 win32-x64 实测；CI 配置未执行）、性能/规模化无基准、UX 无研究控制台、文档/教程薄、分发无签名/无已发布包、A 股微观结构保真（默认 `lotSize=1` 不是真实申报手数，未建模涨跌停/停牌/ST/公司行动）、单一数据上游与配额压力未测、国际化、脱离 DSH 的自动化接口。

## 1. 我们的真实基线（当前实现，非迁移前历史）

### 1.1 定位与边界

- DSH 内独立子插件 `dsh-copilot-strategy`：A 股日线 OHLCV/成交额，Rust 直接请求 Hithink REST，DuckDB 存储；单标的、long-only、一次一个仓位、因果指标、收盘信号→次开盘成交、成本与风控退出、不可变版本迭代、与 memory 世界模型联动。见 [architecture/strategy-lab.md](../../architecture/strategy-lab.md) §1、§5。
- 当前**不做**：交易下单、短线/逐笔/盘口、基金/期货/期权；仅 win32-x64 / Node 26.14.0 本机验收通过，CI 已配置但本轮未执行；无代码签名。见 [acceptance/strategy-lab.md](../../acceptance/strategy-lab.md)「诚实边界与未验证项」与 [README.md](../../../README.md)「当前诚实边界」。
- 边界不是预设硬约束：本报告所有「与现状冲突」都只是标注，不是结论。

### 1.2 九个模型工具（唯一对外面）

`strategy_data_sync`、`strategy_data_status`、`strategy_design`、`strategy_run`、`strategy_report`、`strategy_list`、`strategy_analyze`、`strategy_iterate`、`strategy_context`。来源：[packages/strategy/README.md](../../../packages/strategy/README.md)「九个模型工具」。
- 无独立 CLI/HTTP/MCP 面（仅 DSH 插件工具）；设置页 `packages/strategy/client.js` 只注册「策略实验室」凭据设置区，无图表页。

### 1.3 策略 DSL 与回测引擎（源码验证）

- `StrategySpec` 是**单标的**：`symbol` 校验为 600519.SH 这类 9 位 thscode（`SH`/`SZ`/`BJ`）；`adjust` 只接受 `backward`/`none`，拒绝 `forward`；回测窗口最长为 3660 天（`model.rs` `StrategySpec::validate`）。
- 指标只有 5 种：`sma`、`ema`、`rsi`、`atr`、`volume_sma`（`IndicatorKind`，period 2–500，最多 32 个自定义指标）。
- 条件为单一 `all`/`any` 嵌套或一个 `left/operator/right` 比较；运算符 `< <= > >= == != crossesAbove crossesBelow`；操作数只能是数字或 `open/high/low/close/volume/turnover` 或自定义指标；不可调用任意函数、不可写代码/表达式。
- 风控：`stopLossPct`、`takeProfitPct`、`trailingStopPct`、`maxHoldDays`；成本：买卖佣金 bps、滑点 bps、卖出印花税 bps；仓位：`positionFraction`、`lotSize`、`initialCapital`。
- 因果约定：t 收盘信号在 t+1 开盘成交；风控条件收盘判断、下一开盘退出；最后一根 bar 仍持仓则按最后收盘价扣成本平仓（`end_of_data`）；无前视；资金不足记 `unfilled_entries`，不融资。见 [packages/strategy/README.md](../../../packages/strategy/README.md) §回测/决策引擎的明确约定。
- 报告字段：总收益、CAGR、最大回撤、Sharpe、Sortino、Calmar、年化波动率、成交数、胜率、盈利因子、平均交易收益、平均持有天数、暴露、费用、最终权益、买入持有收益、超额收益；交易、权益曲线、逐年收益、确定性诊断。见 [packages/strategy/README.md](../../../packages/strategy/README.md)「产品能力」。
- 诊断是确定性规则（`backtest.rs` `build_diagnostics`）：`no_trades`、`small_sample`（<10 笔）、`non_positive_return`、`underperforms_buy_hold`、`deep_drawdown`、`profit_factor_below_one`、`unfilled_entries`；**没有** walk-forward、样本外切分、参数敏感性/多重检验校正、指数基准、因子归因。
- 版本与可复现：策略 spec 规范化后 SHA-256 保存为不可变行；`strategy_iterate` 只接受 JSON merge patch（需 `reason`），新版本/父子关系，旧报告不覆盖；报告保存 engine version、strategy hash、数据指印（含价格/量/日期/adjust）、交易与权益曲线。

### 1.4 数据与存储

- 唯一上游：Hithink `https://fuyao.aicubes.cn`；`/api/a-share/prices/historical` 取 `interval=1d`，单次最多 10 年、单标的查询；`rate_limited` 可稍后重试，`daily_limited` 不自动重试。见 [packages/strategy/README.md](../../../packages/strategy/README.md)「数据与许可」、[architecture/strategy-lab.md](../../architecture/strategy-lab.md) §4。
- DuckDB 表：`securities`、`daily_bars`、`data_syncs`、`strategies`、`backtest_runs`、`memory_links`；一次 sync 在一个事务中替换同 symbol/adjust/日期范围，失败不写任何 bar。见 [architecture/strategy-lab.md](../../architecture/strategy-lab.md) §3。
- 无财务/公告/新闻/宏观/因子/分钟/tick/Level-2 数据，无其他市场。

### 1.5 记忆联动（本次盘点中少见的产品化差异）

- `strategy_design` → memory `ingest` 证据 → `world.create-rule`（procedural、status=hypothesis）→ DuckDB memory link；`strategy_run` → `ingest` 回测 note → `remember(action=candidate, kind=fact, predicate=backtest_observation)`，**不自动晋升**；`design/iterate/context` 返回有界 WorldRule（最多 20 条）、recall（最多 5 条/1800 字符）与门控预测，标注不可信历史参考。见 [packages/strategy/README.md](../../../packages/strategy/README.md)「记忆联动」、[architecture/strategy-lab.md](../../architecture/strategy-lab.md) §6。
- scope 仅从 live Agent session 派生、不接受模型参数；不直接打开 memory.sqlite；无记忆时结构化 `{available:false, reason}`，策略仍可完成。

### 1.6 验收证据与弱点（本身就是质量候选的证据）

- 16 个 Rust 测试、strategy host 7 个测试通过；全 JS 155 passed；真实 Hithink smoke 为 57 根日线、1 笔交易；无性能基线；设置页仅在 GUI 打开验证。见 [acceptance/strategy-lab.md](../../acceptance/strategy-lab.md)「验证命令与结果」「真实 Hithink smoke 的证据」。
- 仅 win32-x64 / Node 26.14.0 通过；CI 已配置 Linux/macOS/Windows，但未实际执行；无代码签名；Hithink 套餐配额未压测；DuckDB release 在 Windows 单任务构建 16m06s。见 [acceptance/strategy-lab.md](../../acceptance/strategy-lab.md)「诚实边界与未验证项」。

## 2. 头部项目名单（N=16）与入选理由

名单按「领域代表性 × 公开一手资料可核实性」选取；没有做成对排名，也不声称穷尽。覆盖：通用回测引擎、AI/因子/组合平台、A 股研究平台与数据 API、LLM 投研/多智能体/自动研发、开放研究数据平台。

| 代码 | 项目 | 一句话定位 | 为何入选 | 一手来源 |
|---|---|---|---|---|
| QC | QuantConnect（LEAN 引擎 + QuantConnect Cloud） | 开源 LEAN 多资产引擎 + 云端研究/回测/优化/实盘一体的算法交易平台 | 同时覆盖回测、WFO、优化、多资产、实盘、云端与研究报告的事实标准级平台 | [docs](https://www.quantconnect.com/docs/v2)、[WFO](https://www.quantconnect.com/docs/v2/writing-algorithms/optimization/walk-forward-optimization)、[live](https://www.quantconnect.com/docs/v2/writing-algorithms/live-trading) |
| BT | Backtrader | 经典 Python 事件驱动回测/实盘框架（多数据源、optstrategy、analyzers、绘图） | 最广泛使用的开源回测框架之一；多数据、优化、analyzers、实盘接入是常见基线 | [Cerebro](https://www.backtrader.com/docu/cerebro/)、[Analyzers](https://www.backtrader.com/docu/analyzers/analyzers/) |
| ZL | Zipline Reloaded | 继承 Quantopian 的 Python 事件驱动回测库，带 Pipeline 因子接口；新功能转向 ML4T Backtest | 事件驱动回测 + 横截面因子 Pipeline 的代表；也是回测框架演进/停止新增功能的观察样本 | [README](https://github.com/stefan-jansen/zipline-reloaded)、[API](https://zipline.ml4trading.io/api-reference.html) |
| VBT | VectorBT（社区版 + VectorBT PRO） | 基于 pandas/NumPy 的向量化回测与研究库；PRO 增加交叉验证、组合优化等 | 向量化/参数扫描/交互式图表的代表；PRO 展示研究平台加速路线 | [docs](https://vectorbt.dev/)、[Features](https://vectorbt.dev/getting-started/features/)、[vs PRO](https://vectorbt.dev/getting-started/upgrade/) |
| QL | Microsoft Qlib | 开源 AI 量化平台：数据层、因子表达式、模型训练、组合回测、实验管理与在线服务 | AI 量化/因子平台头部；与我们同处「AI + 策略研究」语境 | [README](https://github.com/microsoft/qlib) |
| VN | VeighNa（vn.py） | 国内开源 Python 量化交易框架：多市场网关、回测、实盘；4.0 加入 `vnpy.alpha` 多因子 ML | 中文量化交易框架代表；多市场网关、实盘、GUI 回测、alpha/ML 是我们的邻近对照 | [README](https://github.com/vnpy/vnpy) |
| JQ | JoinQuant 聚宽 | 云端 A 股量化研究/回测/模拟/实盘接口平台，配套 JQData 与 jqfactor_analyzer | 中文 A 股量化平台头部；回测、模拟、实盘、策略库、数据/因子/归因完整链条 | [官网](https://www.joinquant.com/)、[jqdatasdk](https://github.com/JoinQuant/jqdatasdk)、[jqfactor_analyzer](https://github.com/JoinQuant/jqfactor_analyzer) |
| RQ | RiceQuant 米筐 | 面向 A 股/多品种的量化研究与回测/模拟交易平台，配套 RQData、因子研究、归因、组合优化工具 | A 股商业研究平台代表；文档公开程度高，覆盖因子 IC、回测、模拟、研究 notebook | [量化平台文档](https://www.ricequant.com/doc/quant/)、[回测](https://www.ricequant.com/doc/quant/backtest)、[因子研究](https://www.ricequant.com/doc/quant/factor-system) |
| WQ | WorldQuant BRAIN | WorldQuant 的 crowdsourced alpha 仿真平台：数据集、模拟、绩效看板、竞赛/社区 | 因子仿真 + 云平台 + 绩效反馈 + 研究社区的代表；商业因子平台的极端样本 | [worldquant.com/brain](https://www.worldquant.com/brain/) |
| BQ | BigQuant | 中文 AI 量化平台：AIStudio 策略、Bigtrader 回测/模拟/实盘、BigAlpha 因子、DAI 数据、QuantChat 大模型助手、BigCharts | A 股 AI 量化全栈平台代表；LLM/因子/可视化都在一个平台里 | [快速入门](https://bigquant.com/wiki/doc/vUUNGn59Qf) |
| TS | Tushare Pro | 中文财经数据 API（股票/基金/期货/港股等，HTTP/Python/MATLAB/R SDK；提供 MCP、Skills AI 接入） | A 股数据工具头部；用于对照「数据广度 × AI 接入」 | [数据接口](https://tushare.pro/document/2)、[平台介绍](https://tushare.pro/document/1)、[Tushare MCP](https://tushare.pro/document/1?doc_id=553) |
| TA | TradingAgents（Tauric Research） | 终端式多智能体金融研究产品：Equity Research / Macro Strategy / Quant Research / Risk Analysis 专家、skills、来源引用、PDF/MD 导出 | LLM 投研/多智能体代表；与「DSH 内 LLM 调策略工具」可比 | [README](https://github.com/TauricResearch/TradingAgents)、[usage](https://github.com/TauricResearch/TradingAgents/blob/main/docs/usage.md) |
| FR | FinRobot（AI4Finance） | LLM 金融智能体平台：股票研究、估值（DCF/DDM/LBO/WACC/可比/蒙特卡洛）、13 章研报、来源追踪、native desktop | 开源金融智能体代表；有「确定性计算 + LLM 叙述」与完整研报产品 | [README](https://github.com/AI4Finance-Foundation/FinRobot) |
| RDA | Microsoft RD-Agent（R&D-Agent-Quant） | LLM 驱动的研发自动化框架，在 Qlib 上做因子/模型联合进化循环（`rdagent fin_quant` / `fin_factor` / `fin_model`） | LLM 自动因子/策略研发代表；与我们的「假设→迭代→回测」最直接可比 | [README](https://github.com/microsoft/RD-Agent) |
| FM | FinMem | 分层记忆 + 投资者画像 + 决策的 LLM 交易智能体研究框架 | LLM 交易智能体 + 分层记忆的代表；对照我们的世界模型/记忆回路 | [README](https://github.com/pipiku915/FinMem-LLM-StockTrading) |
| OBB | OpenBB（Open Data Platform） | 面向分析师、量化与 AI agent 的开放数据平台：Python、Workspace、Excel、MCP、REST | 开放研究数据/工具链头部；作为「研究数据 + AI agent 接入」方向对照 | [README](https://github.com/OpenBB-finance/OpenBB) |

## 3. 功能能力矩阵（项目 × 能力）

图例：**✓** = 本次在一手文档中找到明确功能记载；**◐** = 部分/限定（如仅 PRO、仅商业版、仅数据或仅教程/历史文档、仅某类资产）；**—** = 本次未在一手页面核实（**不等于**确认没有）。N=16。计数只有 ✓ 进入分子；◐ 另列，避免夸大普遍程度。

列代码：QC QuantConnect；BT Backtrader；ZL Zipline Reloaded；VBT VectorBT；QL Qlib；VN VeighNa；JQ JoinQuant；RQ RiceQuant；WQ WorldQuant BRAIN；BQ BigQuant；TS Tushare；TA TradingAgents；FR FinRobot；RDA RD-Agent；FM FinMem；OBB OpenBB。

| 能力 | QC | BT | ZL | VBT | QL | VN | JQ | RQ | WQ | BQ | TS | TA | FR | RDA | FM | OBB |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| F1 日线历史回测引擎 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — | — | ◐ | ◐ | ◐ | — |
| F2 多资产/多市场覆盖（数据或回测） | ✓ | ✓ | ◐ | ✓ | ◐ | ✓ | ✓ | ✓ | ◐ | ✓ | ✓ | ◐ | ◐ | ◐ | ◐ | ✓ |
| F3 组合/多标的横截面回测 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ◐ | ✓ | — | ◐ | — | ◐ | ◐ | — |
| F4 分钟/tick/高频回测 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ◐ | ✓ | — | ◐ | — | — | — | — | — | — |
| F5 参数优化/网格/自动搜索 | ✓ | ✓ | — | ✓ | — | ✓ | — | — | — | — | — | — | — | ◐ | — | — |
| F6 walk-forward/滚动样本外/交叉验证 | ✓ | — | — | ◐ | ◐ | — | — | — | — | — | — | — | — | — | — | — |
| F7 自定义策略/研究逻辑（代码或表达式） | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — | ◐ | ◐ | ✓ | ◐ | — |
| F8 因子研究（因子库/IC/归因/因子表达式） | ◐ | — | ◐ | ◐ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ◐ | — | — | ✓ | — | — |
| F9 基准指数对比/风险归因/风险模型 | ✓ | ◐ | ✓ | ◐ | ✓ | ◐ | ✓ | ✓ | ◐ | ◐ | — | — | — | — | — | — |
| F10 交易成本/滑点建模 | ✓ | ✓ | ✓ | ✓ | ◐ | ✓ | ✓ | ✓ | ◐ | ◐ | — | — | — | ◐ | — | — |
| F11 风控与退出（止损/止盈/仓位/风控模型） | ✓ | ✓ | ◐ | ◐ | ◐ | ✓ | ◐ | ◐ | ◐ | ◐ | — | ◐ | ◐ | — | ◐ | — |
| F12 模拟/实盘交易执行（含券商） | ✓ | ✓ | — | — | — | ✓ | ✓ | ✓ | — | ✓ | — | — | ◐ | — | — | — |
| F13 广数据覆盖（基本面/财务/公告/新闻/宏观/另类） | ✓ | — | — | — | ◐ | ◐ | ✓ | ✓ | ✓ | ◐ | ✓ | ✓ | ✓ | ◐ | ◐ | ✓ |
| F14 LLM 多智能体投研/研报 | — | — | — | — | ◐ | — | — | — | — | ◐ | — | ✓ | ✓ | ◐ | ◐ | — |
| F15 LLM/自动策略与因子研发 | — | — | — | — | ◐ | ◐ | — | — | — | ◐ | — | — | ◐ | ✓ | — | — |
| F16 图表/可视化/报告导出 | ✓ | ✓ | — | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — | ✓ | ✓ | ◐ | — | ✓ |
| F17 实验/版本管理/策略对比 | ◐ | — | — | — | ✓ | — | ◐ | — | ◐ | — | — | ◐ | — | ◐ | — | — |
| F18 云托管/团队协作/社区 | ✓ | — | — | — | — | ◐ | ✓ | ✓ | ✓ | ✓ | ◐ | — | — | ◐ | — | ◐ |

### 3.1 能力台账：具备名单、分母 N、我们的状态与证据

「我们的状态」以仓库基线为准：**已有** = 当前九工具/引擎可用；**部分** = 有邻近实现但不构成同等能力；**无** = 当前没有。
- **F1 日线历史回测引擎**：✓ **10/16**（QC、BT、ZL、VBT、QL、VN、JQ、RQ、WQ、BQ）；◐ 3（FR、RDA、FM）；**我们：已有**；证据：[S1,S6,S9,S11,S14,S15,S16,S19,S24,S25](#8-一手来源与访问日期)。
- **F2 多资产/多市场覆盖（数据或回测）**：✓ **9/16**（QC、BT、VBT、VN、JQ、RQ、BQ、TS、OBB）；◐ 7（ZL、QL、WQ、TA、FR、RDA、FM）；**我们：无**；证据：[S1,S6,S15,S17,S19,S26,S33,S11,S14](#8-一手来源与访问日期)。
- **F3 组合/多标的横截面回测**：✓ **9/16**（QC、BT、ZL、VBT、QL、VN、JQ、RQ、BQ）；◐ 4（WQ、TA、RDA、FM）；**我们：无**；证据：[S1,S6,S10,S14,S15,S19,S25](#8-一手来源与访问日期)。
- **F4 分钟/tick/高频回测**：✓ **7/16**（QC、BT、ZL、VBT、QL、VN、RQ）；◐ 2（JQ、BQ）；**我们：无**；证据：[S1,S6,S10,S12,S14,S15,S19](#8-一手来源与访问日期)。
- **F5 参数优化/网格/自动搜索**：✓ **4/16**（QC、BT、VBT、VN）；◐ 1（RDA）；**我们：无**；证据：[S4,S6,S15,S11](#8-一手来源与访问日期)。
- **F6 walk-forward/滚动样本外/交叉验证**：✓ **1/16**（QC）；◐ 2（VBT、QL）；**我们：无**；证据：[S2,S13,S14](#8-一手来源与访问日期)。
- **F7 自定义策略/研究逻辑（代码或表达式）**：✓ **11/16**（QC、BT、ZL、VBT、QL、VN、JQ、RQ、WQ、BQ、RDA）；◐ 3（TA、FR、FM）；**我们：部分**；证据：[S1,S6,S9,S11,S14,S15,S16,S19,S24,S25,S31](#8-一手来源与访问日期)。
- **F8 因子研究（因子库/IC/归因/因子表达式）**：✓ **7/16**（QL、VN、JQ、RQ、WQ、BQ、RDA）；◐ 4（QC、ZL、VBT、TS）；**我们：无**；证据：[S14,S15,S17,S18,S19,S20,S21,S24,S25,S31](#8-一手来源与访问日期)。
- **F9 基准指数对比/风险归因/风险模型**：✓ **5/16**（QC、ZL、QL、JQ、RQ）；◐ 5（BT、VBT、VN、WQ、BQ）；**我们：部分**；证据：[S5,S10,S14,S18,S19,S20](#8-一手来源与访问日期)。
- **F10 交易成本/滑点建模**：✓ **7/16**（QC、BT、ZL、VBT、VN、JQ、RQ）；◐ 4（QL、WQ、BQ、RDA）；**我们：已有**；证据：[S1,S6,S10,S11,S15,S19,S20](#8-一手来源与访问日期)。
- **F11 风控与退出（止损/止盈/仓位/风控模型）**：✓ **3/16**（QC、BT、VN）；◐ 10（ZL、VBT、QL、JQ、RQ、WQ、BQ、TA、FR、FM）；**我们：已有**；证据：[S1,S6,S15,S28](#8-一手来源与访问日期)。
- **F12 模拟/实盘交易执行（含券商）**：✓ **6/16**（QC、BT、VN、JQ、RQ、BQ）；◐ 1（FR）；**我们：无**；证据：[S3,S6,S15,S16,S17,S19,S23,S25](#8-一手来源与访问日期)。
- **F13 广数据覆盖（基本面/财务/公告/新闻/宏观/另类）**：✓ **8/16**（QC、JQ、RQ、WQ、TS、TA、FR、OBB）；◐ 5（QL、VN、BQ、RDA、FM）；**我们：无**；证据：[S1,S17,S19,S24,S26,S28,S30,S33](#8-一手来源与访问日期)。
- **F14 LLM 多智能体投研/研报**：✓ **2/16**（TA、FR）；◐ 4（QL、BQ、RDA、FM）；**我们：部分**；证据：[S28,S29,S30,S31,S32](#8-一手来源与访问日期)。
- **F15 LLM/自动策略与因子研发**：✓ **1/16**（RDA）；◐ 4（QL、VN、BQ、FR）；**我们：部分**；证据：[S31,S14,S15,S25,S28,S30](#8-一手来源与访问日期)。
- **F16 图表/可视化/报告导出**：✓ **12/16**（QC、BT、VBT、QL、VN、JQ、RQ、WQ、BQ、TA、FR、OBB）；◐ 1（RDA）；**我们：无**；证据：[S1,S5,S7,S11,S14,S15,S16,S19,S20,S24,S25,S28,S30,S33](#8-一手来源与访问日期)。
- **F17 实验/版本管理/策略对比**：✓ **1/16**（QL）；◐ 5（QC、JQ、WQ、TA、RDA）；**我们：已有**；证据：[S14,S28](#8-一手来源与访问日期)。
- **F18 云托管/团队协作/社区**：✓ **5/16**（QC、JQ、RQ、WQ、BQ）；◐ 4（VN、TS、RDA、OBB）；**我们：无**；证据：[S1,S16,S19,S24,S25,S26,S33](#8-一手来源与访问日期)。

## 4. 功能 GAP 候选（只列候选，不做取舍）

表内「普遍程度」= ✓ 数/16（◐ 数另列）。「与现状的冲突」列是事实标注：**冲突**表示当前文档明确把该能力排除在产品边界之外；**不冲突**表示当前边界内也可做；**部分**表示需要扩展边界但不是另起炉灶。

| ID | 候选 GAP | 头部做法与一手证据 | 普遍程度（✓/16，◐） | 我们的状态与仓库证据 | 与现状边界 |
|---|---|---|---|---|---|
| FG-1 | **交互式图表/可视化/报告导出** | QC 回测结果页有 Strategy Equity/Drawdown/Benchmark 等图表（S5）；BT `Cerebro.plot` 与 analyzers（S6,S7）；VBT Plotly/Jupyter widgets、交互图（S11,S12）；Qlib 图形化报告（S14）；vn.py 可视化分析（S15）；JQ/RQ/BQ/BRAIN 均为 Web 控制台（S16,S19,S24,S25）；TradingAgents 导出 PDF/Markdown（S28,S29）；FinRobot 13 章研报（S30）；OpenBB Workspace（S33）；RD-Agent Web UI 看 trace（S31） | **12/16**（◐1） | **无**：只有九工具返回结构化文本和 `settings.section` 凭据页（`packages/strategy/client.js`）；无图表、无 PDF/HTML 导出。报告字段本身已有，可视为表达层缺口 | 不冲突 |
| FG-2 | **自定义策略/研究逻辑（代码、表达式、扩展函数）** | QC Python/C#（S1）；BT `Strategy` 子类（S6）；ZL `handle_data`（S10）；VBT 任意 pandas/NumPy 信号（S11）；Qlib 自定义 model/strategy（S14）；vn.py 策略类（S15）；JoinQuant/RiceQuant Python 策略（S16,S19）；BRAIN alpha 表达式（S24）；BigQuant AIStudio（S25）；RD-Agent 生成代码（S31） | **11/16**（◐3） | **部分**：声明式 DSL 仅 5 个指标 + `all/any`/8 个比较符 + 固定操作数；拒绝未知字段/未知引用（`model.rs` `StrategySpec::validate`）；无代码会话、无自定义指标公式、无状态/自定义下单逻辑 | 不冲突（但会改变 DSL 的简单/可验证取舍） |
| FG-3 | **多资产/多市场覆盖（数据或回测）** | QC 文档有 US Equity/Options/Crypto/Futures/Forex/Index/CFD 等 Asset Classes（S1）；BT 多数据源、resample/replay/rollover（S6）；VBT 任意数组（S11）；vn.py 国内外股票/期货/期权/ETF 网关（S15）；RQ 股票/指数/ETF/期货，企业版期权/可转债/tick（S19）；BQ 股票/期货等（S25）；JQData 覆盖国内二级市场品种与多频（S17）；Tushare 股票/基金/期货/港股/美股（S26）；OpenBB 多资产（S33） | **9/16**（◐7） | **无（与现状冲突）**：`StrategySpec.symbol` 只接受单只 A 股 thscode；Hithink 只取 A 股日线；[architecture §1](../../architecture/strategy-lab.md) 明确排除基金/期货/期权 | **冲突** |
| FG-4 | **组合/多标的横截面回测** | QC/ BT / ZL（多数据/Pipeline）/ VBT `Portfolio.from_signals` 多资产（S1,S6,S10,S11）；Qlib `TopkDropoutStrategy`、`EnhancedIndexingStrategy` 组合策略（S14）；vn.py `vnpy_portfoliostrategy` 与 `vnpy.alpha` 截面多标的（S15）；JQ/RQ 回测与选股（S16,S19）；BQ StockRanker 选股/组合示例（S25） | **9/16**（◐4） | **无（与现状冲突）**：`positionFraction` 只用于单标的一次一个仓位；无组合权重/再平衡/多标的横截面选股/组合风险预算 | **冲突** |
| FG-5 | **广数据覆盖（基本面/财务/公告/新闻/宏观/另类/多频）** | QC 数据集与另类数据（S1）；JoinQuant JQData 量价+财务+因子+CNE5/CNE6（S17）；RQ 财务/因子/tick/期权/转债数据（S19）；BRAIN 宣称 400,000+ Data Fields（S24）；BQ 数据平台 DAI（S25）；Tushare 股票/基金/期货/港股等（S26）；TradingAgents 读 filings/statements/news/macro（S28,S29）；FinRobot 市场数据+公司 filing（S30）；OpenBB 多资产数据（S33） | **8/16**（◐4） | **无**：只有 Hithink 的 A 股日线 OHLCV/成交额（`interval=1d`），单次窗口≤10 年；无财务、公告、新闻、宏观、因子、分钟/tick；无第二数据源 | 不冲突（扩展数据面不违背现有模型边界） |
| FG-6 | **因子研究（因子库/因子表达式/IC 分析/归因）** | Qlib `Alpha158`、因子表达式与数据层、回测/分析（S14）；vn.py Alpha158/Alpha101、因子表达式引擎与模型（S15）；JoinQuant JQData alpha/技术/聚宽因子、CNE5/CNE6 与 jqfactor_analyzer 单因子/归因（S17,S18）；RQ 因子创建、IC/收益分析、审核/发布/跟踪（S21）；BRAIN alpha 仿真（S24）；BQ BigAlpha 因子平台（S25）；RD-Agent `fin_factor` 自动因子演化（S31） | **7/16**（◐4） | **无**：仅有 5 个价格/量技术指标 + 布尔条件；无因子池、无横截面 IC/分层/换手分析、无因子表达式、无归因/风险模型、无因子生命周期 | 不冲突（可作为新研究层，或需要单标的之外的横截面） |
| FG-7 | **模拟/实盘交易执行（含券商）** | QC live mode 实时行情、同一算法回测/实盘、多券商（S3）；BT Live Trading（IB、Oanda 等，S6）；vn.py 多交易接口网关 + `paper_account` + 实盘（S15）；JoinQuant 模拟交易/实盘交易接口（S16）；RQ 实时模拟交易（S19,S23）；BQ Bigtrader 模拟/实盘交易（S25） | **6/16**（◐1） | **无（与现状冲突）**：`docs/architecture/strategy-lab.md` §1 明确「不提供交易下单」；无 broker、无账户、无订单状态机、无实时行情 | **冲突** |
| FG-8 | **基准指数对比/风险归因/风险模型** | QC Results 页有 Benchmark、Drawdown、Exposure、Portfolio Turnover、Sharpe/PSR 等（S5）；Zipline `benchmark_returns`/`metrics_set`（S10）；Qlib 有 risk model 与 risk_analysis 报告（S14）；JoinQuant 归因/CNE5/CNE6（S17,S18）；RQ 可设置基准合约，并提供 RQPAttr 归因工具（S19,S20） | **5/16**（◐5） | **部分**：有买入持有收益、超额收益、Sharpe/Sortino/Calmar/最大回撤/波动率等；**没有**可设置的指数基准、Alpha/Beta、归因、行业/风格暴露、风险模型；买入持有仅同标的 | 不冲突 |
| FG-9 | **参数优化/网格搜索/自动搜索** | QC `Optimization` 文档（S4）与 WFO 中的优化周期（S2）；BT `optstrategy`/optimization（S6）；VBT 参数扫描/参数网格（S11,S12）；vn.py `cta_backtester` 图形界面回测分析与参数优化（S15） | **4/16**（◐1） | **无**：无参数网格/搜索/多目标；`strategy_iterate` 是「给定 changes + reason 的单个 child」；`strategy_list` 不自动比较候选参数 | 不冲突（属于同一单标的/DSL 内的研究效率） |
| FG-10 | **walk-forward / 滚动样本外 / 交叉验证** | QC Walk Forward Optimization 文档：按 trailing window 定期调整参数/逻辑（S2）；VBT PRO 自动 cross-validation、时间序列 splitter（S13）；Qlib 有 Online serving & automatic model rolling、DDG-DA 等滚动/时变研究（S14） | **1/16**（◐2） | **无**：没有样本外切分、滚动重训/重估、数据分割泄漏检查；诊断只有 `small_sample` 等提示 | 不冲突（但会引入更复杂的可信度/统计正确性要求） |
| FG-11 | **LLM 多智能体投研/研报** | TradingAgents：主 agent 规划 + Equity Research / Macro Strategy / Quant Research / Risk Analysis 专家 agents、可扩展 skills、逐图来源与 numbered sources、PDF/MD 导出（S28,S29）；FinRobot：deterministic compute + LLM narration、equity research cockpit、13 章研报、DCF/DDM/LBO/WACC/comps/Monte Carlo、provenance（S30）；RD-Agent 有 Web UI 看 trace（S31）；FinMem 有 profiling/memory/decision 的 LLM 交易智能体（S32） | **2/16**（◐4） | **部分**：DSH 的 LLM 可调用九工具完成设计/回测/分析/迭代；但插件本身无多智能体、无研报生成器、无引用协议、无独立图表/估值模型 | 不冲突（可作为 host/LLM 层扩展） |
| FG-12 | **LLM/自动策略与因子研发** | RD-Agent：`rdagent fin_quant` / `fin_factor` / `fin_model`，Qlib 闭环自动因子/模型联合进化（S31）；Qlib 与 RD-Agent 集成（S14）；vn.py Fusion「智策投研」按策略描述生成代码并衔接回测/参数优化（S15）；FinRobot 有 agent_trade_strategist 等 strategy writing/backtesting 教程（S30）；TradingAgents「Quant Research」agent 覆盖 returns/volatility/drawdowns/technical indicators（S28,S29）；BigQuant QuantChat（S25） | **1/16**（◐4） | **部分**：`strategy_iterate` + `reason` + 假设/回测/召回记忆为 LLM 驱动迭代提供了闭环原语；但没有内置自动搜索、因子挖掘、并行候选、代码生成或多智能体 | 不冲突 |
| FG-13 | **实验/版本管理/策略对比**（我们的已有项，供对照） | Qlib Experiment Management/QlibRecorder（S14）；TradingAgents sessions/resume（S29）；RD-Agent trace/Web UI（S31）；QC Cloud 项目/结果（S5 未核实版本）；JQ/RQ/BQ/BRAIN 保存策略/回测记录（S16,S19,S25） | **1/16**（◐4） | **已有（相对优势）**：不可变 spec + SHA-256 + parent/root/version + reason；`strategy_iterate` 父子指标差；旧报告不覆盖；DuckDB 保存全部报告与 memory links | 不冲突 |
| FG-14 | **云托管/团队协作/社区** | QC 云平台/社区；JoinQuant 社区/策略库；RiceQuant Workspace 团队协作；BRAIN 竞赛/咨询师社区；BigQuant 社区/学院；vn.py/Tushare 有社区/商业服务（S1,S15,S16,S19,S24,S25,S26,S33） | **5/16**（◐4） | **无**：本地 DSH 插件、DuckDB 单文件；无账号/多人/云调度/策略分享 | 不冲突（另起产品形态，不是纯功能增强） |


### 4.1 我们已经具备、不应误列为 GAP 的能力（对照）

- **因果回测 + 固定成交语义**：t 收盘信号→t+1 开盘成交；风控条件同样次开盘；最后 bar 按收盘平仓；显式成本；无前视。见 [packages/strategy/README.md](../../../packages/strategy/README.md) §回测/决策引擎。
- **可复现报告**：engine version、策略 SHA-256、数据指印（价格/量/日期/adjust）、初始资金与日期范围、完整交易/权益曲线、旧报告不覆盖。见同文「结果可复现」。
- **不可变策略版本 + 父子对比 + 迭代原因**；**memory 世界模型联动**（hypothesis + candidate + 有界 recall，不自动晋升）；**凭据走 DSH 设置页 credentials**，Key 不落库/日志；**九工具面**可由 LLM 直接调用。
- **交易成本建模**（佣金双边、卖出印花税、滑点 bp）与**四种风控退出**（止损/移动止损/止盈/最大持有期）属于已有项；竞品中反而常见的是「可编程但不内置」。

## 5. 质量 GAP 候选（性能、可靠性、UX、平台覆盖、文档等）

质量属性难用统一二值矩阵公平计数；本节给出候选、竞品一手证据和我们的现状/证据，并在可点数处给出粗略下界（不作为精确统计）。

| ID | 类别 | 质量 GAP 候选 | 头部项目一手证据 | 我们的现状与证据 |
|---|---|---|---|---|
| QG-1 | 平台覆盖 / 分发 | **平台覆盖窄、分发门槛高**：仅在 win32-x64 本机实测，CI 配置但从未执行；无代码签名；仓库 README 指示需先 `pnpm build` 后本地安装，未见公开分发包或云形态。 | QC 以浏览器云平台 + 跨平台 LEAN（S1）；Qlib 支持 Python 3.8–3.12、pip（S14）；vn.py README 标注 Windows/Linux/macOS（S15）；JoinQuant/RiceQuant/BRAIN/BigQuant 均为浏览器平台；Tushare 提供 HTTP/Python/MATLAB/R SDK（S27）；OpenBB 提供 pip/Workspace/Excel/MCP/REST（S33）。**至少 12/16 明确有浏览器、跨平台包或 HTTP 接入** | [acceptance/strategy-lab.md](../../acceptance/strategy-lab.md)「诚实边界与未验证项」：仅 win32-x64/Node 26.14.0 本机通过；CI 已配置未执行；[README.md](../../../README.md) 无代码签名、需 build 后安装 |
| QG-2 | 性能 / 规模 | **缺少性能与大规模验证基准**：无回测吞吐/延迟/内存基准，只验证了 57 根日线、1 笔交易；单 worker（架构文档）；Windows DuckDB release 单任务构建 16m06s；未做长区间/多标的重下。 | VBT 宣称向量化/Numba/Rust，可「test many thousands of strategies in seconds」（S11）；QC 云平台（S1）；Qlib README 有 Data Server performance 段落与 High-Frequency 支持（S14）；RQ 企业版给回测内存/同时回测数资源档（S19） | [acceptance/strategy-lab.md](../../acceptance/strategy-lab.md)：16 Rust + 7 host tests；真实 smoke 57 根日线；构建 16m06s；无性能基线文件 |
| QG-3 | UX | **没有研究控制台/交互式结果探索**：无权益曲线图、回撤图、交易清单表、指标看板、参数滑块、策略编辑器；只有聊天文本结果和设置页。 | QC Results 图表（S5）；VBT Plotly/Jupyter widgets（S11,S12）；BT plot（S6）；Qlib 图形报告（S14）；vn.py GUI 回测分析（S15）；JoinQuant/RiceQuant/BRAIN/BigQuant 网页结果页（S16,S19,S20,S24,S25）；RD-Agent Web UI trace（S31）；TradingAgents/FinRobot 报告导出（S28,S30） | `packages/strategy/client.js` 仅注册 `settings.section`（凭据设置）；九工具返回 JSON 文本；无图表/导出工具 |
| QG-4 | 文档 | **文档/教程/示例深度薄**：仅 README（产品+DSL+边界）、architecture、acceptance，无独立文档站、API reference、示例库、课程/notebook；未说明与真实 A 股规则差异的系统教程。 | QC Docs 全站含 WFO/Live/Statistics 等（S1）；BT/ VBT 文档站与 cookbook（S6,S11）；Qlib ReadTheDocs 多组件文档（S14）；RiceQuant 文档含回测/因子/研究/模拟各章（S19）；JoinQuant 有 API 文档与策略库（S16 meta）；RD-Agent 文档与 demo（S31）；TA usage/CLI 文档（S29）；TradingAgents README 多语言链接（S28） | [packages/strategy/README.md](../../../packages/strategy/README.md) 155 行；[architecture/strategy-lab.md](../../architecture/strategy-lab.md) 83 行；[acceptance/strategy-lab.md](../../acceptance/strategy-lab.md) 59 行（本地行数） |
| QG-5 | 验证 / 测试 | **验证范围与发布成熟度弱**：本机测试覆盖 16+7；无公开 CI 绿灯；无跨平台证据；验收记录未展示崩溃/限流/配额/大数据故障注入；无签名/公证。 | QC 云平台/跨平台引擎（S1）；Qlib 支持多 Python 版本（S14）；vn.py README 有 CI badge 与平台 badge（S15）；RD-Agent 有 benchmark 与 Web UI trace（S31）；Tushare 有 SDK 矩阵（S27）；OpenBB 有公开包（S33）——竞品普遍以公开 CI、发布物和文档站展示成熟度（未逐个统计） | [acceptance/strategy-lab.md](../../acceptance/strategy-lab.md)：16 Rust passed；7 host passed；155 JS passed；CI 配置未实际执行；无签名；Hithink 配额未压测；设置页未由测试自动输入 Key |
| QG-6 | 数据/建模保真 | **A 股微观结构保真不足**：默认 `lotSize=1` 是研究单位而非真实 100 股申报手数；无涨跌停/停牌/ST/退市/分红送转/公司行动/T+1 细节的显式建模说明；后复权序列被声明为研究尺度；只有日线 OHLCV/成交额。 | RiceQuant 回测文档明确 A 股/ETF 发单接口 `order_shares`/`order_lots`、日/分钟/tick、基准、滑点/佣金倍率（S20）；QC 有订单类型/滑点/费用/公司行动文档（S1）；Qlib 提供 Point-in-Time 数据库与数据健康检查（S14）；JoinQuant JQData 有 CNE5/CNE6 风险模型（S17） | [packages/strategy/README.md](../../../packages/strategy/README.md)「仓位与单位」「成本」「数据与许可」；[acceptance/strategy-lab.md](../../acceptance/strategy-lab.md)「诚实边界」 |
| QG-7 | 可靠性 | **单一数据上游 + 配额/限流风险未验证**：只有 Hithink；`daily_limited` 不自动重试；`rate_limited` 稍后重试；超时会杀 worker 并在下次懒启动；无备用数据源/缓存预热策略；配额未压测。 | QC Live/Data Providers 多数据提供方（S1,S3）；Tushare 是独立数据源（S26）；OpenBB 多数据集成（S33）；Qlib 可离线/在线切换与本地数据服务（S14）——竞品多有可替换数据源/多 provider（未逐一计数） | [architecture/strategy-lab.md](../../architecture/strategy-lab.md) §3、§4；[acceptance/strategy-lab.md](../../acceptance/strategy-lab.md)「诚实边界」：未对 Hithink 套餐配额压测 |
| QG-8 | 国际化 | **中文单语文档**：仓库文档、工具描述、错误文案以中文为主；无英文文档/多语言 README/国际化 UI。 | TradingAgents README 有 English/Deutsch/Español/Français/日本語/한국어/Português/Русский/中文 等语言入口（S28）；Qlib/QC/BT/VBT 英文文档；Tushare 有中英数据接口（S26）；FinRobot README 英文（S30） | 仓库 README、packages/strategy/README.md、docs 均为中文；工具描述为中文 |
| QG-9 | 自动化 / 集成面 | **只有 DSH 工具面，缺独立可自动化接口**：无 standalone CLI、HTTP/REST、MCP server、Python SDK；外部流水线/agent 只能在 DSH 里调九工具。 | Qlib `qrun` CLI 与 workflow 配置（S14）；RD-Agent CLI（`rdagent fin_quant` 等）与 `rdagent server_ui`（S31）；QC LEAN CLI / Cloud API（S1）；Tushare MCP/Skills 与 HTTP/Python SDK（S27）；OpenBB MCP/REST/Python（S33）；TradingAgents 安装脚本/CLI（S28,S29） | [architecture/strategy-lab.md](../../architecture/strategy-lab.md) §3 只描述 DSH 内部 supervisor/worker 协议；九个工具为 DSH 专属；README 无 CLI/HTTP/MCP |
| QG-10 | 统计/验证纪律 | **无内置样本外/过拟合防线**：没有训练/验证/测试切分、walk-forward、数据窥探检查、参数搜索与多重检验修正；`small_sample` 等只是事后提示。 | QC WFO（S2）；VBT PRO cross-validation/time-series splitter（S13）；Qlib 在线 serving/自动 model rolling 与 DDG-DA（S14）；RQ 因子审核/发布/跟踪与回测（S21）；FinRobot 以 provenance/audit operators 展示 caveats（S30） | [packages/strategy/README.md](../../../packages/strategy/README.md)「收益指标」：小样本可能夸张，需结合诊断与样本外验证（但产品不提供样本外工具）；`backtest.rs` 仅有 `build_diagnostics` |
| QG-11 | 维护/生态 | **缺少外部社区与长期维护信号**：新插件、无外部用户/贡献/issue 生态、无公开路线图/发布节奏；本地验收是本轮唯一证据。 | Qlib 51.4k stars（S14）；vn.py 46.9k stars（S15）；FinRobot 8.5k stars（S30）；QC/BT/RQ/JQ/Tushare/OpenBB 文档、社区/商业支持（S1,S6,S19,S16,S26,S33） | README 规格 #95、tickets #96–#102；无外部采用数据 |
| QG-12 | 数据范围上限 | **回测数据窗口硬上限 10 年**：上游 A 股日线单次窗口≤10 年，spec 也拒绝 >3660 天窗口；无更长历史的多段拼接方案。 | README 数据集表列出 US Market/China Market 数据集（S14）；Tushare 提供多类数据（S26）——本次未逐项核实竞品可回测的具体年限 | [architecture/strategy-lab.md](../../architecture/strategy-lab.md) §4；[README.md](../../../README.md)「官方接口限制」 |

> 质量候选的计数说明：除 QG-1 的「至少 12/16 有多端/跨平台/HTTP 接入」是从各自一手文档可见形态得出的下界外，其余质量项多为一手文档中的定性/能力事实，不强行折成统一分数；它们用于触发后续 grilling。

## 6. 扫描局限与未验证事项

- **时间点**：全部判断为 2026-12-25 的快照；项目会变。每个链接均标注访问日期，但未保存快照副本。
- **范围**：N=16 是目的性抽样（backtest/量化平台/数据/LLM 投研），不是系统综述；未含 Alphalens、Backtesting.py、AkShare、StockSharp 等更多项目；Quantopian 已停运。
- **一手来源限制**：仅使用官方文档/官方仓库/官方产品页；未使用二手测评；未安装或运行任何竞品，因此不比较实际性能、回测正确性或易用性分数。
- **未核实（登录/动态渲染/截断）**：WorldQuant BRAIN 的表达式语言、交易规则细节与模拟设置文档位于登录后平台（本次只核实官方介绍页的 simulation platform、data sets/tools、performance dashboards、value-add measures、400,000+ data fields）；JoinQuant 帮助文档为动态渲染，本次只核实官网 meta 描述与官方 GitHub `jqdatasdk`/`jqfactor_analyzer` 文档；BigQuant 快速入门页标注「历史文档」，其 AIStudio/Bigtrader/BigAlpha/QuantChat 为本次可见的官方 wiki 导航/正文，当前版本是否一致未验证；
- **符号解释**：矩阵里的「—」仅表示本次一手页面未找到明确记载，不表示该产品绝对没有；例如个别能力可能存在于付费版/未公开文档/源码中。计数为**保守下界**。
- **我们的状态**：依据 worktree `3bbf0a0` 的 README、ADR-0015/0016、packages/strategy/README、architecture、acceptance、worker 源码；未把 `docs/research`、`docs/design`、`docs/implementation` 的迁移前资料当现状（本报告自身除外）。
- **未验证项**：CI 跨平台/绿灯、真实配额、跨平台构建、外部用户可用性、竞品实测性能、部分竞品的“未核实”能力。

## 7. 方法备注（引用与计数口径）

- 访问日期统一记为 **2026-12-25**；引用链接见 §8。
- ✓ 只在当前一手页面有明确功能描述时使用；◐ 用于限定版本/仅数据/仅教程/仅历史文档/仅供部分资产；— 未核实。
- 普遍程度 = ✓ 项目数 / 16；◐ 单列，不与 ✓ 合并。
- 「我们的状态」：已有 / 部分 / 无，来自 §1 基线；「与现状边界的冲突」只是把竞品能力与当前文档边界并置，**不是**建议突破边界。

## 8. 一手来源与访问日期

访问日期均为 **2026-12-25**（Asia/Shanghai）。S 编号在本报告表格中使用。

- **S1** QuantConnect Docs：<https://www.quantconnect.com/docs/v2>
- **S2** QuantConnect — Walk Forward Optimization：<https://www.quantconnect.com/docs/v2/writing-algorithms/optimization/walk-forward-optimization>
- **S3** QuantConnect — Live Trading：<https://www.quantconnect.com/docs/v2/writing-algorithms/live-trading>
- **S4** QuantConnect — Optimization Parameters：<https://www.quantconnect.com/docs/v2/writing-algorithms/optimization/parameters>
- **S5** QuantConnect — Backtesting Results / Statistics：<https://www.quantconnect.com/docs/v2/cloud-platform/backtesting/results>
- **S6** Backtrader — Cerebro：<https://www.backtrader.com/docu/cerebro/>
- **S7** Backtrader — Analyzers：<https://www.backtrader.com/docu/analyzers/analyzers/>
- **S8** Backtrader — Optimization: Improvements：<https://www.backtrader.com/docu/optimization-improvements/>
- **S9** Zipline Reloaded — README：<https://github.com/stefan-jansen/zipline-reloaded>
- **S10** Zipline Reloaded — API Reference：<https://zipline.ml4trading.io/api-reference.html>
- **S11** VectorBT — Getting started：<https://vectorbt.dev/>
- **S12** VectorBT — Features：<https://vectorbt.dev/getting-started/features/>
- **S13** VectorBT vs PRO — Features and Upgrading：<https://vectorbt.dev/getting-started/upgrade/>
- **S14** Microsoft Qlib — README：<https://github.com/microsoft/qlib>
- **S15** VeighNa (vn.py) — README：<https://github.com/vnpy/vnpy>
- **S16** JoinQuant 聚宽 — 官网 / 帮助入口（meta 描述）：<https://www.joinquant.com/help/api/help>
- **S17** JoinQuant jqdatasdk — README：<https://github.com/JoinQuant/jqdatasdk>
- **S18** JoinQuant jqfactor_analyzer — README：<https://github.com/JoinQuant/jqfactor_analyzer>
- **S19** RiceQuant — 量化平台文档简介：<https://www.ricequant.com/doc/quant/>
- **S20** RiceQuant — 回测：<https://www.ricequant.com/doc/quant/backtest>
- **S21** RiceQuant — 因子研究：<https://www.ricequant.com/doc/quant/factor-system>
- **S22** RiceQuant — 投资研究：<https://www.ricequant.com/doc/quant/research>
- **S23** RiceQuant — 实时模拟交易：<https://www.ricequant.com/doc/quant/pt>
- **S24** WorldQuant BRAIN — 官方产品页：<https://www.worldquant.com/brain/>
- **S25** BigQuant — 快速入门（官方 wiki，页面标注历史文档）：<https://bigquant.com/wiki/doc/vUUNGn59Qf>
- **S26** Tushare Pro — 数据接口：<https://tushare.pro/document/2>
- **S27** Tushare — 平台介绍（含 Tushare MCP / Skills 入口）：<https://tushare.pro/document/1>
- **S28** TradingAgents — README：<https://github.com/TauricResearch/TradingAgents>
- **S29** TradingAgents — Using TradingAgents (docs/usage.md)：<https://github.com/TauricResearch/TradingAgents/blob/main/docs/usage.md>
- **S30** FinRobot — README：<https://github.com/AI4Finance-Foundation/FinRobot>
- **S31** Microsoft RD-Agent — README：<https://github.com/microsoft/RD-Agent>
- **S32** FinMem — README：<https://github.com/pipiku915/FinMem-LLM-StockTrading>
- **S33** OpenBB — README：<https://github.com/OpenBB-finance/OpenBB>
- **S34** Tushare MCP — 文档：<https://tushare.pro/document/1?doc_id=553>

### 仓库内基线引用（非外部来源）

- [README.md](../../../README.md) — 产品总览、当前诚实边界
- [ADR-0015](../../adr/0015-host-agnostic-domain-seams-and-rust-core.md)、[ADR-0016](../../adr/0016-strategy-lab-rust-duckdb.md)
- [packages/strategy/README.md](../../../packages/strategy/README.md) — 九工具、DSL、回测约定、记忆联动、数据边界
- [docs/architecture/strategy-lab.md](../../architecture/strategy-lab.md) — 当前接缝、worker/DuckDB、边界
- [docs/acceptance/strategy-lab.md](../../acceptance/strategy-lab.md) — 验收证据与未验证项
- `crates/dsh-copilot-strategy-worker/src/model.rs`、`backtest.rs`、`service.rs`、`store.rs` — DSL、指标、回测/诊断、版本与存储实现
