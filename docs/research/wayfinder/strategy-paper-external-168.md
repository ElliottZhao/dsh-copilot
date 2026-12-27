# Strategy Lab 券商纸面环境与实时行情外部接入准备：核验记录（#168）

- 核验日期：2026-12-27（Asia/Shanghai）；所有「今天」均指该日。
- 任务票：[#168 Strategy Lab 券商纸面环境与实时行情外部接入准备：凭据、样本与许可](https://github.com/ElliottZhao/dsh-copilot/issues/168)（`wayfinder:task`）；上游决策：[#140 Strategy Lab 模拟执行、订单账户风控与券商适配器契约：施工级决策](https://github.com/ElliottZhao/dsh-copilot/issues/140)；地图：[#113](https://github.com/ElliottZhao/dsh-copilot/issues/113)。
- 代码基线：`origin/main` @ `a78883d`（核验时 `origin` 仅 `main` 与既有 `research/*` 分支；`integration/spec-55-default-media-recon` @ `6724dd0` 为本地 checkout，两者均**没有** #140 的模拟执行/真实适配器实现——`crates/dsh-copilot-strategy-worker/src` 仍只有 backtest/hithink/indicators/model/service/store 等旧模块。因此本文所有适配器相关结论都是**外部条件与设计输入**，不是实现验收）。
- 性质：只做外部条件核验与接入准备；**不写生产代码、不改 DSH 凭据、不产生真实委托、不准备真实资金实盘**。本文是工程核验记录，不是法律意见。

## 0. 结论摘要（先看这里）

1. **今天不具备可核验的券商/柜台 paper 账户，也没有任何券商 API 凭据。** DSH credentials 只有 3 个 ref（`MAGPIE_GATEWAY_KEY`、`SILICONFLOW_API_KEY`、`HITHINK_FINANCE_API_KEY`），全部与券商无关；环境变量、浏览器 History/Login Data、用户目录均无 Alpaca/SimNow/CTP/其他券商凭据（Chrome Cookies 文件被占用未读取，见 §1）。没有执行任何开户、注册、key 生成或凭据写入。
2. **唯一真实可用的实时行情能力来自已配置的同花顺金融数据 Key，但只够「REST 轮询的 A 股日频/快照」**：今天用 DSH credentials 中已有的 `HITHINK_FINANCE_API_KEY` 实测（§2）：`/api/a-share/prices/snapshot`（HTTP 200 / `code=0`）、`/api/a-share/prices/historical` 的 `1d`、`1w`、`1mo` 公开可用；`interval=1m`、`5m`、`tick` 被拒（`code=1002 Invalid parameter format: interval`）；`/api/a-share/high-frequency/historical`（分钟级）返回 `code=2004`「同花顺AI客户端专用」。官方文档同样声明公开接入范围为日/周/月 K + 行情快照，**分钟 K、tick、Level-2 不在公开范围**（[官方 README](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/README.md#数据能力范围)）。因此 **`live` 时钟、实时行情推送、分钟/tick 撮合仍为 `unverified`/不可用**；快照轮询不能冒充实时流。
3. **推荐首选外部候选：Alpaca Paper**（公开条款允许全球个人用邮箱注册 Paper-Only 账户；paper 与 live 的 key 和端点分离；免费 Basic 数据含 IEX 实时行情与 WebSocket）。详见 §3。它的**可行性和限制来自官方文档，今天未登录、未注册、未拿到任何真实 Alpaca key，所以 Alpaca 适配器全部 `unverified`**。
4. **A 股真实适配器仍无可用候选凭据**：SimNow/CTP 仿真是期货仿真（且需要手机号注册），不是 A 股股票券商仿真；A 股券商官方模拟账号需用户自身账户与人工开通。本票不生成这些账号，A 股真实 broker adapter 继续 `unverified`。
5. **六类故障样本今天只取得可用的真实子集（鉴权的失败响应）**；委托/成交/拒单/撤单/429/持仓差异样本全部**未取得**（无券商凭据、未触发限流、无本地账本实现）。**没有用脚本编造或把 mock 输出伪装成真实故障夹具**。逐类状态见 §4。
6. **许可结论**：Alpaca 的公开条款允许个人非商业使用其服务及自动化接口，但对市场数据有明确限制——不得在无书面同意下复制、再分发或商业利用；paper 环境自身明示不模拟市场冲击、延迟滑点、排队位置、价格改善、监管费与分红（§5）。所以本地保存少量**脱敏**结构/错误样例用于个人非商业测试可以谨慎推进（正常使用 API 时客户端本就需要处理响应），但**公开仓库提交原始行情的全量响应、再分发行情或把它作为商业数据源不可**；本票产物只保留字段名、时间、计数与不含 key 的错误信封。同花顺同为个人凭据的闭源商业数据服务，公开仓库只有 MIT 代码许可，**不等同于行情再分发许可**；本次只做少量联调探针，不提交原始响应。Hithink 官网未找到独立的公开服务条款/价格/配额页面（只有文档站与 GitHub MIT LICENSE），**配额、费用与数据再分发条款未能从一手公开文本核实，标 `unverified`**，需以同花顺账号/管理页实际授权为准。
7. **本票应继续 OPEN（不宣布完成）**：§6 列出仍需维护者/账号持有者完成的外部动作。外部条件未满足前，实现按 #140 的诚实降级运行：`replay` 时钟 + 本地 `PaperVenueAdapter` + 进程内 mock；`live` 返回 `STRATEGY_CAPABILITY_UNAVAILABLE, reason:"live_feed_not_available"`；真实适配器不注册、能力全 `unverified`。

## 1. 核验范围与现状盘点（只读，不含任何秘密值）

| 检查项 | 结果（2026-12-27 17:00–17:20 CST） | 证据/命令口径 |
|---|---|---|
| DSH credentials（`$DSH_HOME/.credentials.yaml`，值未读出到输出） | `refs` 仅 `MAGPIE_GATEWAY_KEY`、`SILICONFLOW_API_KEY`、`HITHINK_FINANCE_API_KEY`；`records` 仅 `client-connection/browser-session`、`client-remote-connection/browser-session`。**无任何 broker/paper/行情订阅凭据 ref**。 | 只列 key 名；脚本内检查值长度/形状，不打印值。 |
| 环境变量 | 无 `APCA_*`、`ALPACA_*`、`IBKR*`、`CTP*`、`BINANCE*`、`OKX*` 等券商/交易所变量 | `env | cut -d= -f1` |
| 用户目录 | 无 `*alpaca*`/`*apca*`/`*simnow*` 等命名文件 | `find $HOME -maxdepth 2`（排除 AppData） |
| 浏览器痕迹 | 用 Alpaca/SimNow/CTP/fuyao/Binance/OKX 域名关键词查询 Chrome History：只见 `fuyao.aicubes.cn`（管理页/登录/文档/样例），Alpaca/SimNow 等无命中；Login Data 无已存登录 | 只读 Chrome History 副本；Cookies 文件被 Chrome 占用未强行读取（未据此宣称不存在会话） |
| `strategy_data_status`（真实宿主工具） | `hithinkCredentialConfigured: true`、`source: "file"`、`schemaVersion: "1"`、`bars: 0`；只有 Hithink Key，无实时订阅/券商状态字段 | 工具输出；仅证明宿主持有 Key，不等于权限已验。 |
| 无凭据探针 Alpaca paper API | `GET https://paper-api.alpaca.markets/v2/account` → **HTTP 401**；`/v2/clock` → **HTTP 401**（nginx 401） | 不带任何凭据头；见下 |
| 无凭据探针 Alpaca 数据 API | `GET https://data.alpaca.markets/v2/stocks/AAPL/trades/latest` → **HTTP 401**；`/v2/stocks/bars?...&feed=iex` → **HTTP 401** | 同上；只是「mint 未鉴权必拒」，**不证明账号权限**。 |
| 无凭据探针 Alpaca live 域 | `GET https://api.alpaca.markets/v2/account` → **HTTP 401** `{"message":"unauthorized."}` | 同上；`paper` 与 live 独立主机均存在。 |
| 无凭据探针 Hithink | `GET /api/a-share/prices/snapshot`（无 header）等 → HTTP 200 但业务 `code=2003 Missing X-api-key` / 无效 key 同码 | 阿里云 WAF 后真实端点可达。 |
| 已有实现（`origin/main` @ `a78883d`） | `crates/dsh-copilot-strategy-worker/src` 无 `paper`/`broker`/`adapter` 模块；`docs/architecture/strategy-lab.md` 仍是 v1 九工具/日线回测。 | `git ls-tree -r --name-only origin/main` |

> 说明：没有用运行时凭据管理 UI、CLI 登录、系统钥匙串或任何用户秘密来「借用」券商权限；没有执行 Alpaca signup、SimNow 注册或生成任何 API key，也没有把任何值写入 `.credentials.yaml` 或 issue。浏览器 cookies 因文件被 Chrome 正常占用而未读取内容，结论「无浏览器登录痕迹」仅依据 History/Login Data 与 DSH credentials。

## 2. 同花顺（Hithink）现有 Key 的实测权限边界（真实调用，2026-12-27）

- **凭据**：DSH CredentialRef `HITHINK_FINANCE_API_KEY`（已存在于 `$DSH_HOME/.credentials.yaml` 的 `refs`，由用户此前通过设置页保存；本票只复用它）。鉴权方式：HTTP Header `X-api-key`。Base：`https://fuyao.aicubes.cn`。没有把 key 回显、写进报告或提交到仓库；响应原件保存在本机未纳入 Git 的 `.local/`（不入库、不贴 issue）。
- **方法**：Node `fetch` 小步探针（每次请求间隔 ≥1.1 s，避免触发限流；只读 GET；未把数据写入 Strategy 的 DuckDB）。原始响应仅本机私有目录；下面只摘字段名、时间戳、状态码、计数与非秘密错误消息。

| 实测端点/参数 | 日期 | HTTP | 业务 code | 说明（实测） |
|---|---|---|---|---|
| `GET /api/a-share/prices/snapshot?thscodes=600519.SH` | 2026-12-27 | 200 | `0 success` | 返回 `data.timestamp`、`total`、`item[1]`；字段 `thscode,ticker,volume,turnover,last_price,price_change,price_change_ratio_pct,open_price,high_price,low_price,prev_price`。 |
| 同上重复 3 次（17:04:14 / 17:09:41 / 17:09:51 CST） | 2026-12-27 | 200 | `0` | `data.timestamp` 随请求时刻变化（如 `2026-12-27T09:09:41.000Z`）；但 `last_price` 为 `1531.49`、`volume` 为 `2068055`，与 12-24（周四）日线最后一行完全相同。**非交易时段/周末快照为上一交易日收盘值披上新的就绪时间；不能据此声称得到实时行情，也不能用快照 timestamp 当 tick 成交时间。** |
| `GET /api/a-share/prices/snapshot?thscodes=000001.SZ` | 2026-12-27 | 200 | `0` | 返回 `000001.SZ` 快照（`last_price` 12.06 等）；支持批量 `thscodes`。 |
| `GET /api/a-share/prices/historical?thscode=600519.SH&interval=1d&adjust=none`（近 7 天窗口） | 2026-12-27 | 200 | `0` | `data.interval=1d`、`adjust=none`；`item=5` 根（12-21..12-25 交易周，`date_ms` 以 UTC 前日 16:00 表示东八区零点）；最后 `close_price=1531.49`、`volume=2068055`，与快照 `last_price`/`volume` 一致。字段：`date_ms,open_price,high_price,low_price,close_price,volume,turnover`。 |
| `...&interval=1w`、`interval=1mo` | 2026-12-27 | 200 | `0` | 公开可用（`1w` 5 根、`1mo` 5 根，响应 `interval` 回显）；官方 README 也写公开范围日/周/月。 |
| `...&interval=1m` / `5m` / `tick` | 2026-12-27 | 200 | **`1002 Invalid parameter format: interval`** | 历史 K 线端点只接受日/周/月；分钟与 tick 不在公开 REST 契约。 |
| `GET /api/a-share/high-frequency/historical?...&interval=1m`（端内高频） | 2026-12-27 | 200 | **`2004`**「该数据为同花顺AI客户端专用…」 | 官方文档明示「端内专用，不作为端外接入入口；API Key 不赋予端内专用能力权限」（[API README §端内能力说明](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/docs/api/README.md)）。 |
| `GET /api/meta/tickers/search?q=600519&asset_type=a-share&limit=1` | 2026-12-27 | 200 | `0` | 返回 `thscode,ticker,name,exchange,asset_type,currency,list_date,end_date,last_trade_date,last_delivery_date`；用于 A 股代码消歧。 |
| 缺 `X-api-key` header | 2026-12-27 | 200 | **`2003`** `Missing X-api-key` | 真实鉴权失败信封；见 §4。 |
| `X-api-key` 为非凭据的合成测试值（运行时拼出，不是真实 key） | 2026-12-27 | 200 | **`2003`** `Invalid or revoked API key` | 真实鉴权失败信封；不显示测试值。 |
| 响应头 | — | — | — | 仅 `content-type`、`date` 等常规头；**没有** `X-RateLimit-*` 与 `Retry-After`（本次未触发 429）。 |

**官方契约（2026-12-27 抓取）**：

- 公开 REST 端点全部 `GET`；成功判据 **HTTP 200 且业务 `code == 0`**；响应信封 `{code,message,request_id,data}`。单只历史 K 线 `interval` 仅 `1d`，批量 `/prices/historical-batch` 支持 `1d`/`1w`/`1mo`、最多 10 个代码、窗口 ≤10 年（[prices 文档](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/docs/api/a-share/prices.md)）。现场文档与 GitHub 镜像一致。
- **限流**：官方文档写「账户触发秒限额或日限额时，REST API 返回 HTTP 429 和 `code=4001`；`message=rate_limited` 降低频率退避，`daily_limited` 明日再试」；业务错误码表 `4001` = 限流。**公开文档没有给出秒/日限额的具体数字，也没有写是否带 `Retry-After`**；本次实测 16 次小请求全部 HTTP 200，未触发 429。具体配额需登录管理页/账号授权查看 → **`unverified`**。实测未观察到 WebSocket/推送端点；官方 README 说的是 REST + MCP 工具（同 capability），无实时推送承诺 → **推送 `unverified`/未提供**。
- **官方 README 公开能力范围**：A 股最新行情（快照）与历史日 K；另有周/月；`分钟 K、tick、Level-2、港股和美股行情…超出本数据服务公开接入范围`。端内专用（资金流向/高频动向等）API Key 无权调用。公开 REST **不提供**逐笔成交、盘口/Level-2、分钟 K 或实时推送，所以不能满足 #140 的 `live` 时钟/高频撮合所需原始行情事件。
- **许可/价格**：官方 GitHub 仓库 LICENSE 为 MIT（仅**代码仓库**许可）。未在官网/文档站找到独立公开的服务条款、价格页、配额表或明确的商用/再分发授权；因此「同花顺个人 Key 是否允许保存响应用于测试、是否允许对外分发行情」**一手材料未核实，`unverified`**；按保守口径只在本机个人研究场景做最小探针，不发布原始响应、不声称可再分发。不要把它当作 Strategy Lab 的实时行情来源。

**对 #140 的映射**：

| #140 需要的能力 | 今天证据 | 状态 |
|---|---|---|
| `PaperVenueAdapter` + `MockVenueAdapter` 本地合约 | 设计已定；实现尚未交付（main 无相关代码） | 设计已定，**实现未验证（本票不测）** |
| 真实券商适配器（纸面账户） | 无任何 broker/paper 凭据；未产生真实委托/回报 | **`unverified`（无真实证据）** |
| `live` 时钟：实时行情流驱动本地撮合 | Hithink Key 只有日频/快照轮询且无推送；`paper` 环境未开通 | **`unverified` / 不可用**（按 #140 返回 `STRATEGY_CAPABILITY_UNAVAILABLE, reason:"live_feed_not_available"`） |
| 真实资金 `broker-live` | 明确禁用（#116/#158 决定 7），本票不准备 | **out of scope** |
| 脱敏故障夹具 | 只有鉴权失败 2 个真实信封；其余未取得 | 见 §4 |

## 3. 候选评估与推荐（基于 2026-12-27 一手公开资料）

| 候选 | paper 资格/成本 | 实时行情能力 | 交易 API 对 #140 的契合 | 许可/可得性 | 结论 |
|---|---|---|---|---|---|
| **Alpaca Paper（Trading API，US）** | 官方：全球任何人可用**邮箱**创建 Paper-Only 账户；paper 初始 $100k 可重置；paper key 与 live key 不同，base `https://paper-api.alpaca.markets`，**无需实盘账户** | 免费 Basic：美股/ETF **IEX 单交易所实时**（`wss://stream.data.alpaca.markets/v2/iex`；REST `data.alpaca.markets`，`feed=iex`）；约 200 个 REST 数据请求/分钟、WebSocket 30 symbols；历史自 2016、最近 15 分钟受限；全市场 SIP 需付费 Algo Trader Plus（$99/月，10,000 calls/min、不限订阅）。paper-only 明确只获 IEX 数据 | 现货股票/ETF/加密；market/limit/stop/stop-limit 等；REST 下单 + **`wss://paper-api.alpaca.markets/stream` 的 `trade_updates`**（`new/accepted/partial_fill/fill/canceled/rejected/replaced/pending_*` 等，文档明示二进制帧）；`client_order_id` 去重；`Idempotency-Key`（UUID≤36 字符，≥7 天同键同 body 重放，409/422 语义）；`/v2/account`、`/v2/positions`、`/v2/orders` 查询。Paper 官方明示不模拟市场冲击/信息泄漏/延迟滑点/排队/价格改善/监管费/分红；非可成交限价不成交、可随机 10% 概率部分成交、回报按 NBBO 撮合 | 条款：全球个人可注册；个人非商业使用；API 明确被客户协议涵盖并允许自动化系统；市场数据未经书面同意不得复制、分发、售卖或商业利用。隐私/数据处理跨境到美国 | **首选推荐**：首个真实纸面适配器候选；先 paper-only，不触碰 live；需用户本人用邮箱注册并把 key 存入 DSH credentials（本票未做） |
| **CTP 仿真 / SimNow（上期技术）** | 需**手机号**在 `simnow.com.cn` 注册；官方定位期货期权仿真；非 A 股股票券商 | 有期货行情与交易仿真，但属期货领域 | CTP 二进制 API 与 FIX/REST 差异大，需 native CTP 库；#136 的 A 股股票/期货衍生顺序在后 | 需中国大陆手机号与实名/验证码；条款未核查 | **不选为首批**；#168 边界内仅作 A 股以外的后补外部资源；**不是 A 股股票券商** |
| A 股券商官方模拟交易账号 | 需用户本人已有证券账户/App 人工开通，可能有适当性要求；各家无公开统一 API 或需机构资格 | 取决于券商 App/量化接口（如 QMT/PTrade 等，通常需资产门槛/权限） | 可能支持 A 股股票仿真委托/成交/撤单；但无统一 REST 契约，通常 Windows 客户端/柜台 API | 需账号与人工审批；本次无任何一家开通路径可直接程序完成 | **长期可另开学，不是本票今天可执行的候选**；A 股真实适配器 `unverified` |
| 加密交易所 Testnet（Binance/OKX 等） | 仅加密现货/合约，免费 testnet 需账号/注册或邀请 | 有 WebSocket 实时行情与撮合仿真 | 与 A 股 T+1/涨跌停/手数完全不同；可作为第二类适配器后续；**不解决 A 股** | 地域/条款各异，未核验 | 本轮不采用；后续若需加密市场另开决策 |
| Alpaca Broker API / 其他 B2B sandbox | 面向注册 broker partner，需公司/合同 | 更强但更重 | 不适合个人本地研究 | 不适用 | 不采用 |

**为什么选 Alpaca Paper**：它是唯一同时满足「公开说明可全球邮箱注册、无需实盘资金、独立 paper 端点与 key、REST + WebSocket 真实行情事件、幂等键和完整订单生命周期」的候选，与 #140 已引用的竞品依据（Alpaca paper）一致，且能最快产出六类真实外部样本中的委托/成交/拒单/部分成交撤单/鉴权失败。代价与边界：只有 IEX 单所实时行情（非全市场 SIP，深度不如付费/专业行情），paper 撮合不是交易所仿真，不能推导真实成交质量；Alpaca 是美股不是 A 股，不解决 #144 的 A 股规则或 A 股券商适配器；条款只允许个人非商业，若要对外提供托管/商业用途须另行取得书面同意。

**参考官方链接（均访问于 2026-12-27）**：

- Alpaca Paper Trading：<https://docs.alpaca.markets/us/docs/paper-trading>（原文：Anyone globally can create a Paper Only Account … sign up with your email address；paper-only 只有 IEX 数据；不模拟的 7 项；API 端点 `paper-api.alpaca.markets`；`Initial $100k`、paper key 不同）
- Alpaca About Market Data API：<https://docs.alpaca.markets/us/docs/about-market-data-api>（Basic vs Algo Trader Plus 表、IEX、30 symbols、200/min、10,000/min、$99/月、since 2016、latest 15 minutes；`APCA-API-KEY-ID`/`APCA-API-SECRET-KEY`）
- Alpaca Idempotency：<https://docs.alpaca.markets/us/docs/idempotency>（GET/PUT/DELETE 天然幂等；POST/PATCH 带 `Idempotency-Key`；UUIDv7/v4 ≤36 字符；至少 7 天；同键不同 body 422；409 处理中；`Idempotency-Replayed`；`client_order_id` 见 Working with /orders）
- Alpaca Working with /orders：<https://docs.alpaca.markets/us/docs/working-with-orders>；Orders on Alpaca：<https://docs.alpaca.markets/us/docs/orders-at-alpaca>（类型/生命周期/拒单原因）
- Alpaca Websocket Streaming：<https://docs.alpaca.markets/us/docs/websocket-streaming>（`wss://paper-api.alpaca.markets/stream`、`trade_updates`、事件列表、paper 返回二进制帧提示）
- Alpaca Real-time Stock Data：<https://docs.alpaca.markets/us/docs/real-time-stock-pricing-data>（`wss://stream.data.alpaca.markets/{version}/{feed}`，v2/iex、trades/quotes/bars/dailyBars/updatedBars、trade corrections/cancels、LULDs）
- Alpaca Market Data FAQ：<https://docs.alpaca.markets/us/docs/market-data-faq>（免费只 IEX；IEX 与 SIP 成交量差异示例）
- Alpaca 支持页「Is there a usage limit for…」：<https://alpaca.markets/support/usage-limit-api-calls>（2022-12 答复：目前 200 requests/min/account，超出返回 429；自增额不支持）——该旧支持答复与现行 docs 的 Basic 200/min、Plus 10,000/min 表可相互印证；Trading API 侧的精确契约以 docs 与实测为准。
- Alpaca 官方 Terms and Conditions（PDF）：<https://files.alpaca.markets/disclosures/library/TermsAndConditions.pdf>（2026-12-27 抓取：4 页，PDF 元数据创建于 2021-08-31，官网当前链接）；Alpaca Customer Agreement（PDF，文件名元数据 `AcctAppMarginAndCustAgmt v25 2026.06`）：<https://files.alpaca.markets/disclosures/library/AcctAppMarginAndCustAgmt.pdf>（`Use of Market Data and Waiver or Limitation of Liability`、`I consent to the use of automated systems … automated order entry and execution…`）
- 同花顺官方仓库：<https://github.com/Hithink-Tech-Org/Financial-API>（MIT LICENSE；README「数据能力范围」；`docs/api/README.md` 通用约定/错误码/端内能力；`docs/api/a-share/prices.md`）；官网文档站 <https://fuyao.aicubes.cn/docs/>、Key 管理 <https://fuyao.aicubes.cn/admin/>、聚合文档 <https://fuyao.aicubes.cn/llms.txt> / `llms-full.txt`；行情快照与历史 K 线页 <https://fuyao.aicubes.cn/docs/api-reference/prices/>

**推荐直接采用的落地决策（供主流程；不需再问用户）**：

1. 外部解锁路线先 **Alpaca Paper Only + Basic IEX**：新数据域 `us-equity` 的纸面适配器首选；不注册 live、不买付费订阅（费用属另开 HITL 决策）；只有拿到用户自己的 paper key 后才开始真实联调。凭据命名建议（仅提案，**今天均未写入**）：用 DSH 用户级 ref `ALPACA_PAPER_API_KEY_ID` 与 `ALPACA_PAPER_API_SECRET`（两条分存；也可由实现阶段决定用一条 JSON record，但必须保持 `authType: api_key`、endpoint `https://paper-api.alpaca.markets`、数据 `https://data.alpaca.markets`、WS `wss://paper-api.alpaca.markets/stream` 与 `wss://stream.data.alpaca.markets/v2/iex` 的角色分离）。**绝不把 live key、账号邮箱、密钥写进仓库/issue/日志**。现有 `HITHINK_FINANCE_API_KEY` 只作为 A 股日频/快照数据 provider 的既有凭据，**不当作实时流凭据**，也不改名/不重写。
2. 在 Alpaca paper key 到位并完成真实联调前，所有 Alpaca `capabilities` 逐项 `unverified`；`live` 时钟保持拒绝，A 股适配器继续 local/mock。
3. 数据许可边界：只在本机保存最小脱敏夹具；不外发/不再分发行情数据、不用付费源、不提交原始行情文件。若要公开受许可的样例，优先用 Alpaca 官方文档中的示例响应结构或本票自建的小型合成夹具，并明确标注「文档结构/合成，不是真实登录响应」。

## 4. 六类脱敏故障夹具：今天只取得子集，其余诚实缺失

要求出处：[#168](https://github.com/ElliottZhao/dsh-copilot/issues/168) 事项 4。期望未来夹具格式为**脱敏 JSON**（保留字段名/状态码/原因码/时间戳/必要数值关系；key、secret、账号、订单 ID、个人邮箱等一律替换为 `REDACTED`/稳定占位符），并记录来源（真实 paper / 公开文档示例 / 合成）与取得 UTC 时间。今天的实际结果：

| # | 要求的样本 | 今天结果 | 能提供的真实内容 | 状态 |
|---|---|---|---|---|
| 1 | 一次成功委托 + 成交回报 | **未取得** | 无券商凭据，不能下单；不伪造 | **blocked** |
| 2 | 一次拒单（含原因码） | **未取得** | 同上；Alpaca 文档有拒单/原因概念但未取得真实响应 | **blocked** |
| 3 | 一次部分成交后撤单 | **未取得** | 同上；Alpaca paper 文档说可随机 10% 概率部分成交，但未联调验证 | **blocked** |
| 4 | 一次限流 429（含 `Retry-After`） | **未取得** | Hithink 仅官方文档写 429/`code=4001`，实测 16 次请求没有触发，响应无 `Retry-After`/限流头；**不能伪造证明确认该头存在**；Alpaca 官方支持页提到 429 但未提供真实响应样例 | **blocked / `unverified`** |
| 5 | 一次鉴权失败 | **已取得（真实 Hithink，两条）** | 见下方 JSON；无 key、无账号信息、无真实 key 值 | **verified（针对 Hithink `/api/a-share/prices/snapshot` 鉴权路径）** |
| 6 | 一次持仓/资金快照与本地账本不一致 | **未取得** | 需要真实 paper 账户快照 + 本地 #140 账本实现；两者今天都不存在 | **blocked** |

**实际取得的真实样例（Hithink，脱敏，保留原始错误信封）**：

```json
{
  "fixtureId": "hithink-auth-missing-20261227",
  "source": "real-live-provider-response",
  "provider": "hithink-finance",
  "baseOrigin": "https://fuyao.aicubes.cn",
  "request": { "method": "GET", "path": "/api/a-share/prices/snapshot", "auth": "X-api-key omitted intentionally" },
  "response": { "httpStatus": 200, "body": { "code": 2003, "message": "Missing X-api-key", "data": null } },
  "retrievedAtUtc": "2026-12-27T09:09:43Z",
  "sanitization": "provider request_id omitted; no credential was sent; no market data returned"
}
```

```json
{
  "fixtureId": "hithink-auth-invalid-20261227",
  "source": "real-live-provider-response",
  "provider": "hithink-finance",
  "baseOrigin": "https://fuyao.aicubes.cn",
  "request": { "method": "GET", "path": "/api/a-share/prices/snapshot", "auth": "X-api-key set to a synthetic non-credential test string" },
  "response": { "httpStatus": 200, "body": { "code": 2003, "message": "Invalid or revoked API key", "data": null } },
  "retrievedAtUtc": "2026-12-27T09:09:45Z",
  "sanitization": "synthetic value never logged or persisted; provider request_id omitted; no real or third-party credential involved"
}
```

> 提醒接口实现：`code=2001` 是官方文档的「未认证」，但本次 **缺 header** 的实测是 `code=2003` + `message="Missing X-api-key"`；无效 key 也是 `2003 Invalid or revoked API key`。适配器应按 HTTP 状态 + 业务 `code` + 消息映射到 `STRATEGY_AUTH_REQUIRED|INVALID`，不能只按 docs 表猜 2001。Hithink 鉴权失败以 HTTP 200 返回，说明不能只看 HTTP 状态。

**实际取得的真实可用响应结构（仅为字段/计数摘录，不含原始行情值；非故障样本）**：见 §2 表；本机 `.local/wayfinder-168/raw-hithink/` 存有 18 个文件共约 15.6 KB：16 个原始响应 + 2 个探针摘要 JSON（未入库、未提交、不入 issue；用完可删）。原始响应中 `snapshot` 4 条（600519 共 3 次 + 000001 1 次）、`historical` 5 条（含被拒的请求）、`tickers/search` 1 条，以及高频/鉴权/无权限错误响应若干；**没有任何逐笔/分钟/tick 数据**。不做大文件/历史全量采集，不存受许可影响的行情库。

**未验证/没有采集的项（明确记录）**：Alpaca 的实时 WebSocket、IEX 订阅、REST 限流头、429、拒单原因、部分成交、撤单、持仓/资金返回均**未联调**，因为无 Alpaca 账号/key；本次对 `data.alpaca.markets`/`paper-api` 的无凭据 401 不是账号核验。Hithink 的秒/日配额具体数、429 实际响应与 `Retry-After`、是否存在推送通道均**未取得**，仅官方文字声明。

## 5. 许可与合规（访问日期均为 2026-12-27；不是法律意见）

### 5.1 Alpaca

- **是否允许本地自动化程序下单**：官方 Paper Trading 文档明确 Paper-only Account 可「fully utilize the Alpaca API and run your algorithm in our paper trading environment only」，且账户「for paper trading only」、不路由到真实交易所；官方 About Trading API 同样写「Paper trading is free and available to all Alpaca users…run your algorithm」。官方 Terms 把 API 纳入「Service」，并按个人非商业用途授予使用。因此**官方文档对个人非商业的 API 算法/paper 自动化有直接表述，是采用推荐的外部依据**。需注意区分：官方 Customer Agreement（v25 2026.06，主要面向 live/保证金开户）中的「I consent to the use of automated systems … by You and Your affiliates」是客户对 Alpaca 使用自动化系统的同意与风险披露（「You」指 Alpaca），**不是授予用户自动化交易权的条款**，不要引用为授权依据；paper-only 账户无需通过该 live 开户流程。Alpaca 可在判断 User Application 干扰服务时限制/拒绝连接（Terms：向他人提供的 User Application 须提前 30 天书面通知），应节制请求、不刷接口。本票没有注册，任何协议尚未对用户生效，注册时以届时最新版为准；本段不是法律意见。
- **是否允许保存回报数据用于测试**：Terms 的 `Personal and Non-Commercial Usage` 限定仅个人非商业；`Content` 段原文「Content is provided exclusively for personal and noncommercial access and use. No part of the Service or Content may be copied, reproduced, republished, uploaded, posted, publicly displayed, encoded, translated, transmitted or distributed in any way (including "mirroring") to any other computer, server, web site or other medium for publication or distribution or for any commercial enterprise, without Alpaca's express prior written consent.」；Customer Agreement §30 原文「I agree not to reproduce, distribute, sell or commercially exploit the market data in any manner without written consent from Alpaca.」→ **仅供个人本地开发/测试的临时处理可做，但公开仓库提交真实回报/行情全文、对外提供、商业利用或再分发未获允许；不要做数据湖、不要镜像/转售。** 需要保留的只是脱敏后的结构与错误样例（不含可重用行情价值）。
- **Paper 能力限制（官方声明，须写入假设）**：不模拟市场冲击、订单信息泄漏、延迟滑点、排队位置、价格改善、监管费、分红；不模拟股息；paper 与 live key 不同；Paper-only 仅 IEX 数据（非全市场 SIP）；订单量不按 NBBO 可用流动性校验，可非真实地全量成交；约 10% 随机部分成交概率；非可成交限价不成交；paper 是近似不是真实交易所仿真。**不能把 paper 结果当作实盘表现**。
- **跨境/隐私**：Alpaca 是美国券商（Alpaca Securities LLC / Alpaca Crypto LLC），注册与使用涉及个人数据跨境；本票不替用户注册、不填写个人资料、不出境任何用户数据。是否注册由用户本人在 `app.alpaca.markets/signup` 完成。

### 5.2 同花顺（Hithink）

- 官方仓库 `Hithink-Tech-Org/Financial-API` 的 MIT License 适用于**仓库代码/文档**，不自动等于行情数据的商业再分发授权；README 强调「实际权限、频率和时间范围以账号授权和接口文档为准」「分钟 K、tick、Level-2、港股/美股行情…超出公开接入范围」；端内专用能力 API Key 不赋予权限（实测 `2004` 验证）。
- 公开网页与文档站（`fuyao.aicubes.cn`）可访问的页面只含产品介绍、快速开始、API/MCP 文档与聚合文档；尝试常见 `/terms`、`/privacy` 等路径都回退到首页（404 的 SPA fallback，不是条款页）。**因此没有找到可引用的一手公开使用条款/价格/配额页面，保存数据用于测试与再分发的权利未核实 → `unverified`**。本次只按既有用户 Key 的正常产品使用范围做最小 GET 探针，不提交原始响应；后续如要把 Hithink 快速验证响应用于任何对外材料，须先由账号持有人在同花顺管理页/用户协议确认授权。

## 6. 仍需动作与阻塞（本票继续 OPEN 的原因）

外部条件不是本代理能通过代码或文字满足的：

1. **注册/开通 Alpaca Paper Only**：需用户本人邮箱与本人操作的注册表单（可能提交验证邮件、设置密码，必要时当地法域限制/验证）；本代理不代替用户接受协议或创建账号。开通后：Alpaca dashboard 生成 paper 的 API Key ID 与 Secret（不是 live key）；确认 paper account status 为 ACTIVE、paper-only 初始 $100k。
2. **安全存入 DSH credentials**：由用户在 DSH 设置页或本人显式操作下写入（建议 ref 名见 §3；若实现阶段还原生接入 host credential UI 则用该入口）。只记录 ref 名/是否存在，不读取值到 issue/日志。完成前不要创建任何 placeholder/密钥文件。
3. **真实联调取证（依赖 1+2）**：在 Alpaca paper 上用小额、可撤销的市价/限价单/故意无效单获取：成功委托+成交回报（包含 `trade_updates` 或轮询 `/v2/orders` 回报）、含 `code` 的拒单、部分成交后撤单、429+`Retry-After`/限流头、持仓/资金快照，并制造/核验本地账本与 venue 快照不一致样本；记录 UTC 时间、请求摘要与脱敏 JSON 夹具，逐项把能力标 `verified`。需控制频率并遵守 IEX 行情许可，不上传入库 raw 文件。
4. **A 股真实券商仿真**：若要解除 A 股券商适配器约束，需用户本人证券账户所属券商的模拟交易权限/撮合接口（通常人工开通/可能有资产/机构门槛），或接受只做美股/加密外部验证；当前**没有可用的 A 股官方模拟账户/API**，SimNow 仅期货且需手机号。此属另开 HITL/外部资源的客观缺口。
5. **实时行情流**：现有 Hithink Key 仅轮询/日频/快照，不满足；Alpaca IEX WebSocket 可在 paper key 到位后作为美股 paper `live` 的首个真实行情驱动候选，但必须实测 auth/subscription、延迟与事件完整性后才标 `verified`。A 股实时流（分钟/tick/盘口）目前无任何已授权通道，保持 `unverified`。
6. **限流与许可文字**：Alpaca 的 429 实际 `Retry-After` 表现与 Basic 订阅的精确头需联调确认（官方 support 与 docs 文字为外部依据，未取得响应）；Hithink 的价格/配额/数据再分发授权需从登录管理页或书面协议补齐（官方公开页未给出）。

**对 #140/后续实现的影响**：以上任何一项未满足，均按 #140 的诚实降级——`replay` 时钟是唯一已可实现的确定性路径；本地 `PaperVenueAdapter`/mock 可独立测试；真实适配器全部不注册/`unverified`；`live` 返回 `STRATEGY_CAPABILITY_UNAVAILABLE, reason:"live_feed_not_available"`；不把 Alpaca 文档、IEX 可公开访问、Hithink 快照或 mock 当成已验证实盘接入。待上述外部条件满足后再开独立实现票做真实适配器联调与验收。

## 7. 产物、证据与可复核性

- 本报告在一次性 `research/strategy-paper-168` 分支（从 `origin/main` @ `a78883d` 切出；仅 `docs/research/wayfinder/` 两份文档，不合并、不开 PR）。
- 本机私有证据（**未入库、未提交、不上传**）：`.local/wayfinder-168/raw-hithink/`（16 个原始响应 + 2 个摘要，共约 15.6 KB；原始响应含有限行情值，仅作本地复核）、`hithink-probe*.mjs`（从 `.credentials.yaml` 进程内读取 key，不写死也不打印 key；无效探针使用运行时拼出的合成测试串）、`evidence/`（Alpaca/Hithink 官方文档、官网/PDF 副本和 HTTP 探针头；`.local/` 在仓库根未被跟踪，本票未将它们加入 Git）。
- 未对仓库任何受跟踪文件、代码、DSH credentials、配置、DuckDB 或 Memory 做修改；未开 issue/PR；未提交任何凭据。
- **复核命令（不含秘密）**：用 DSH 设置页或本人已知账号确认 Hithink Key 存在；`curl -sS -D - -o /dev/null https://paper-api.alpaca.markets/v2/account` 应返回 401（无凭据时）；真实 Hithink 探针可重复 `hithink-probe2.mjs`（仅在受信任本地运行，会读 `.credentials.yaml` 并保存原始响应到 `.local`，请勿把原始输出提交）。注意：再次探针会消耗用户 Hithink 配额，次数要克制。
- **登记时间**：核验与取证 2026-12-27 16:58–17:20 CST（UTC 08:58–09:20）；后续若开通 Alpaca，请在本票补记新的取得时间与脱敏夹具位置，不覆盖本记录。
