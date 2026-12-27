# 竞品一手事实：策略分享、协作、云同步与自托管

> Wayfinder #143（`dsh-copilot-strategy` 的可选云同步、只读分享、自托管入口）· fresh-context 研究输入。
> 访问日：**2026-12-27（Asia/Shanghai）**。只查公开一手来源，不登录、不注册、不付费、不运行竞品；本文件只陈述事实与标注为推断的启发，不替决策票定方案。
> 口径：**事实** = 官方文档/官方仓库当期文本明确写了；**推断** = 对 #143 的启发，不是竞品承诺。页面读不到的功能写「未核实」，不等于它不存在。

## 0. 速览：最值得带进决策的结论

1. **公开可查看 ≠ 可安全收回，也不等于协作。** QuantConnect 的公开回测链接同时暴露报告和项目文件，官方明说有链接的人都能访问，即使删项目；官方反而不建议拿它做团队协作。RiceQuant 的成员分享则逐级区分「可回测但看不到代码／可见代码／可编辑」。
2. **「能看结果」和「能看策略源码」应当是两个独立位。** RiceQuant 有三个明确档位；它的因子产品库还给了一个更细的范例：全 workspace 可使用、引用已发布因子，但只有作者和管理员能看实现。
3. **策略代码、回测快照、行情数据是三种资产。** QuantConnect 下载行情只许本组织内部 LEAN 使用、不得再分发或转换；BigQuant 公共分享的许可证会覆盖用户公开帖内容，三方数据另受其条款约束。分享设计不能默认把整个数据目录或工作目录打包。
4. **「本地优先」不自动等于「离线且不同步」。** QuantConnect Local Platform 默认每次保存即回写云端，只有 Institution 的 anonymous project 不同步；团队编辑还有单写者锁（连 AI 助手也算编辑者）。可关同步，但官方指出本地 agent 并发编辑会冲突。
5. **克隆要分清复制什么。** QuantConnect 克隆只复制项目文件，不带回测结果和实盘历史；迁移组织也不带 Object Store。分享一个链接、复制一份策略、迁移一个工作区，各自保留/丢弃的资产不同。
6. **可复现不是把产物打包回来。** QuantConnect 明确警告本地与云回测可能因本地数据过期而统计不同；Qlib Recorder 能记录参数、指标、产物，却明说 pickle 对象跨环境可能不兼容，新源码还收紧了不可信产物加载。这支持把「输入身份、运行器/数据版本、结果产物、来源声明」分开建模（推断）。
7. **有实验同步骨架可借鉴，但它不是只读协作。** Qlib Recorder 用 MLflow 风格的 Experiment→Run→Params/Metrics/Artifacts；TradingAgents 把同步做成默认关闭的显式 opt-in，并只上传模型实际读到的外部数据文本，不上传完整原始数据；还会在两端不一致时暂停该会话同步。
8. **自托管入口最好是一个明确边界的服务面。** RD-Agent 的自托管 Web UI 默认只绑 127.0.0.1，所有 API 连本机都要求 token，cookie 仅 HttpOnly/SameSite，远端访问需显式绑定并建议 HTTPS 反代；但它是单一 operator token，不是面向只读访客的 RBAC。OpenBB Workspace 则把 Viewer（只读）、Analyst、Admin、Data Manager 做成标准角色，并有 team workspace 与审计。
9. **开源许可不是一句话。** RQAlpha 的 LICENSE 是「非商业遵守 Apache 2.0；商业用途须米筐授权」；TradingAgents、LEAN CLI、OpenBB ODP 是 Apache 2.0，Qlib、RD-Agent、vn.py 是 MIT，Freqtrade 是 GPLv3。可借鉴接口与交互，不等于可拷贝代码。
10. **公开分享会改变授权与失控面。** BigQuant 协议写明，在公共区域发布的内容授予平台与其他注册用户「可再授权、可转让、永久、不可撤销」的广泛许可；私有内容也只是「尽最大努力不公开」。这类条款不宜原样照搬。

## 1. QuantConnect（LEAN / LEAN CLI / Cloud）

### 事实

- **项目协作与权限**（[Collaboration](https://www.quantconnect.com/docs/v2/cloud-platform/projects/collaboration)）：所有者可按用户名添加 collaborator，也可选整个组织（占一个名额）；可勾选 **Live Control**。同一时刻只允许一个协作者获得编辑控制，其他人只读，文档明确「**This includes AI assistants**」。Free / Quant Researcher 不支持协作者，Team / Trading Firm 每项目 10，Institution 不限。移除成员由所有者操作。共享库要单独加 collaborator，仅加项目不会获得库访问权。
- **克隆/迁移的保留范围**（同上）：Clone 复制项目文件，但**不保留回测结果和实盘部署历史**；Migrate 复制项目文件，**不保留 Object Store**。团队组织中的项目归创建者所有；Trading Firm/Institution 的项目归公司所有，以便顾问离场后代码留在公司。
- **IP 与公开的后果**（同上；[Security and IP](https://www.quantconnect.com/docs/v2/cloud-platform/security-and-ip)）：代码默认私有；向论坛分享算法时需将代码进入公有领域。Security 页称除非 Institution，Project Encryption 是唯一可支持让代码不可读的方式，不允许自行混淆源码。
- **公开回测分享**（[Backtest Results → Share Results](https://www.quantconnect.com/docs/v2/cloud-platform/backtesting/results#16-Share-Results)；[Collaboration → Share Projects](https://www.quantconnect.com/docs/v2/cloud-platform/projects/collaboration)）：Make Public 后可复制 Backtest URL 或 iframe；链接打开的是回测结果**和项目文件**。官方写明：公开后文件对任何访问链接的人可读，甚至删除项目后仍如此；不推荐用公开链接做协作。文档同时写点击 Make Private 可重新设为私有，以及执行中提前生成的分享链接可能结果不全——「永久可访问」与「Make Private」之间的实际撤回语义需产品验证，不能只按一个开关设计。默认未公开则只有自己能看结果。
- **本地/云形态**（[LEAN CLI Getting Started](https://www.quantconnect.com/docs/v2/lean-cli/key-concepts/getting-started)、[Backtesting Deployment](https://www.quantconnect.com/docs/v2/lean-cli/backtesting/deployment)、[Cloud Synchronization](https://www.quantconnect.com/docs/v2/lean-cli/projects/cloud-synchronization)）：CLI 可本地跑回测，默认在 `quantconnect/lean` Docker 镜像里，须本机有数据；默认数据提供器是本机。`lean cloud pull/push` 同步云端项目，`lean cloud backtest` 跑云端回测。拉取时**云项目的配置值覆盖本地配置**；协作者可拉项目但未获授权则拉不到共享库。本地回测结果默认落 `<project>/backtests/<timestamp>` 的 JSON，可 `--output` 指定目录。
- **本地数据目录边界**（[LEAN CLI Datasets](https://www.quantconnect.com/docs/v2/lean-cli/datasets/format-and-storage)、[Organization Workspaces](https://www.quantconnect.com/docs/v2/local-platform/development-environment/organization-workspaces)）：数据用 CSV/JSON 等平面可读文件并压缩存储；`data-folder` 可配置，**数据目录是 CLI 启动的所有 Docker 容器唯一挂载的本地目录**。每个组织 workspace 自带独立 `data/`，因为各组织的数据许可不同。`--data-provider-historical` 可按需下载云数据到本地并缓存（[Deployment](https://www.quantconnect.com/docs/v2/lean-cli/backtesting/deployment)）。
- **Local Platform 自动同步**（[Synchronization](https://www.quantconnect.com/docs/v2/local-platform/development-environment/synchronization)、[Configuration](https://www.quantconnect.com/docs/v2/local-platform/development-environment/configuration)）：除 anonymous project 外，默认每次保存会把本地和云端项目一起保存；设置可选全部 / 仅当前打开项目 / 关闭。官方建议本地 agent 编辑时关闭或限制同步以免与云端版本冲突。anonymous（纯本地、不同步）项目仅 Institution 组织成员可用。推送只上传 `.py`、`.cs`、`.ipynb`，不是任意 json/csv/html 全量备份。
- **本地也有 Remote 协作**（[Local Collaboration](https://www.quantconnect.com/docs/v2/local-platform/development-environment/collaboration)）：同样有 Live Control 和单编辑者只读锁，Free/Quant Researcher 不支持。
- **自托管不是完整开源云替代**（[Private Cloud](https://www.quantconnect.com/docs/v2/local-platform/private-cloud)）：Local Platform 的 Private Cloud 是加购项，要求 Institutional Subscription，按服务器授权、最多扩到 10 台；客户端在研究员笔记本的 VS Code 上运行/发起研究、回测、优化、实盘，作业与集中数据跑在**企业本地网络**的中心服务器上，结果流回 UI。`lean private-cloud start --master/--slave` 启动调度节点。Security 页称 Local Platform 可全 on-prem，并支持离线 anonymous 项目。
- **开源范围与数据许可**：LEAN 引擎和 LEAN CLI 仓库带 Apache 2.0 LICENSE（[Lean](https://github.com/QuantConnect/Lean/blob/master/LICENSE)、[lean-cli](https://github.com/QuantConnect/lean-cli/blob/master/LICENSE)）；这不等于 QuantConnect Cloud 或其数据可自托管/再分发。数据许可页称大多数数据集不能自由再分发；[Datasets → Licensing](https://www.quantconnect.com/docs/v2/cloud-platform/datasets/licensing) 和 [Local Platform → Downloading Data](https://www.quantconnect.com/docs/v2/local-platform/datasets/downloading-data) 写明：Download license 只许获授权组织内部 LEAN 使用，**不得再分发，也不得以任何格式转换**；研究者可分享由数据得到的图表图片，前提是原数据不能从图中重建。Security and IP 页还称部分数据许可要求数据留在云中，条款禁止以任何方式导出，违反可终止账号；Institution 签署 derived data 协议后才涉及导出派生文件。
- **复现**（[LEAN CLI Deployment](https://www.quantconnect.com/docs/v2/lean-cli/backtesting/deployment)）：文档提示本地跑出的总体统计若与云端不同，可能是本地数据过期，建议删掉并重新下载。**未核实**：LEAN/Cloud 是否有面向用户的回测报告内容哈希、不可变报告 ID、数据集版本绑定或只读署名机制；本次读到的分享文档没有这些承诺。

### 对 #143 的启发（推断）

- 只读分享应明确是 **报告只读**、**可交互重跑**还是**可看代码**；QuantConnect 把结果与代码绑在同一个公开链接，是反例，不应照搬为默认。
- 如提供「撤销分享」，要定义撤销是否回收已缓存/嵌入内容、是否影响历史回测快照；QuantConnect 文档的永久可访问表述说明「权限撤销」与「已发布副本」应分开考虑。
- 本地写盘与云同步应可独立关闭；若以后多端写，应借鉴编辑租约/锁，而不是静默 last-write-wins。同步不拖欠回测历史、附件、数据等大对象，QuantConnect 多处明确不保留。
- 自托管可以作为集中执行 + 集中数据的独立部署形态；数据许可必须按组织/授权边界隔离，不能因为「同一台服务器」混合。

## 2. JoinQuant（聚宽）

### 事实

- **可核实到的官方接口/文档**：官方帮助用前端异步加载（[帮助页](https://www.joinquant.com/help/api/help)）；本期读取了其公开帮助接口的 API 文档与 JQData 文档（[getContent?name=api](https://www.joinquant.com/help/api/getContent?name=api)、[getContent?name=JQData](https://www.joinquant.com/help/api/getContent?name=JQData)，2026-12-27）。API 文档「安全」节称策略 HTTPS 传输、**加密存储在数据库**、回测在隔离且受限的进程中运行、不能写/执行任意文件；研究/回测通过 `read_file`/`write_file` 访问的是账号的**私有空间**。这证明默认私有/隔离的工程取向，不足以推出策略列表有哪些公开/克隆档位。
- **匿名访问边界**：本期未登录请求 [算法列表](https://www.joinquant.com/algorithm/index/list)、新建、克隆入口均先跳到登录页；[首页](https://www.joinquant.com/)当期只返回嵌 `fund.joinquant.com` 的壳。官方帮助搜索接口对「克隆策略／公开策略／私有策略／分享策略」等返回的是无关 API 条目，未找到可引用的可见性规则。**未核实**：(a) 是否支持公开策略库、他人克隆、密码访问、组织/团队角色；(b) 回测报告可否匿名链接分享、过期/撤销；(c) 是否有私有化/本地自部署平台。不把二手教程里的「公开/克隆」当作事实。
- **JQData 本地数据**（[JQData 文档](https://www.joinquant.com/help/api/help#JQData:JQData-本地量化数据说明书)）：官方说明书覆盖本地使用 JQData 的账号、连接许可、每日调用流量、数据范围；文档列明试用账号与正式账号的期限、连接数和每日总量差异。它是数据 API 服务，不等同于可把聚宽回测平台搬到本地。
- **JQData 用户协议**（同上内嵌「JQData用户协议」）：用户只能在授权的范围（期限、品种、时间、调用条数等）内使用；未经事先书面许可不得将 JQData 及相关文档/信息提供给第三方或用于约定之外目的；对使用数据或**用数据加工后的数据**承诺只做研究、不作商业用途；对账号、密码、文件、信息和数据承担保密义务。协议还明确数据来自交易所、第三方数据商及公开可得原始数据，经公司设计整理后的新数据知识产权归公司。**这些都是 JQData 的条款**，不宜外推成整个聚宽社区或付费机构合同的全部条款。

### 对 #143 的启发（推断）

- 国内平台可核实的公开材料更偏数据服务合同与运行时隔离，策略协作 UI 却在账号后面。票里若以「JoinQuant 也有某可见性模式」作论据，目前证据不足。
- 可借鉴「私有空间是每个用户的默认边界」与「数据许可按连接/授权范围计数」；派生数据仍可能被合同约束，分享预览图/汇总指标前要有单独的数据边界判断，而不是只判断是否含原始 K 线。
- 未核实部分建议由能合规看到登录后帮助的同事补证，或明确不纳入比较依据。

## 3. RiceQuant（米筐）/ RQAlpha

### 事实

- **Workspace 是组织也是资源属主**（[量化平台简介 → 工作空间](https://www.ricequant.com/doc/quant/#workspace)）：一个用户可加入多个 workspace，角色分普通用户与 Workspace 管理员；因子、策略、模拟交易等资源属于 workspace，切换空间时资源列表跟着变。管理员可邀请/删除成员、移交管理员、解散空间；**删除成员时可指定其他用户接手其资源**。官方文档同页称米筐有浏览器在线回测平台，也有本地化产品（RQAlpha 等）。企业版列有更多数据/资源、因子发布审核等。
- **策略分享权限三档**（[策略协作](https://www.ricequant.com/doc/quant/strategy-cooperation)）：把策略分享给**同一 workspace 的其他用户**，对方策略列表显示其权限。
- **可运行回测档**：可调整运行参数、跑回测、看历史回测结果；**无权看策略代码**；不能删除、改名等修改。
- **可见代码档**：能看代码，能调参/回测/看历史、启动模拟交易；不能改代码、删除策略或历史回测。
- **可编辑档**：在可见代码之外，可改代码/策略名、删策略/历史、改历史回测备注。
- 模拟交易另分两档：可见代码（能看代码与结果、不能操作）／可编辑（可暂停、停止、删除、改代码）。
- **可复用不见源码的团队资产范例**（[因子研究](https://www.ricequant.com/doc/quant/factor-system)）：已发布到产品库的因子对 workspace 成员可见、可被引用到新因子或投资研究/策略/模拟；但**只有作者和管理员能看具体代码**。企业版管理员可审核、发布、下架、删除、重算；发布前需检验。这里「可用」不是「可下载/可编辑」。
- **RQAlpha 的本地运行**（[官方仓库 README](https://github.com/ricequant/rqalpha/blob/master/README.rst)、[介绍](https://rqalpha.readthedocs.io/zh-cn/latest/intro/overview.html)、[安装](https://rqalpha.readthedocs.io/zh-cn/latest/intro/install.html)、[运行](https://rqalpha.readthedocs.io/zh-cn/latest/intro/run_algorithm.html)）：`pip install rqalpha`，CLI `rqalpha run -f ... -s ... -e ... -o result.pkl`；`rqalpha download-bundle` 下载官方免费 A 股日级别回测 bundle 至 `~/.rqalpha`（可 `-d` 指定，文档写按月更新）。开源版免费只放 A 股日线，分钟/tick 可使用自己的数据源或去 Ricequant 平台；见[扩展数据源](https://rqalpha.readthedocs.io/zh-cn/latest/development/data_source.html)可在策略中读 CSV/数据库或扩展数据层。RQData 通过 `rqdatac` API 提供本地调用，README 提供私有化部署咨询链接，**未核实具体私有化架构、许可与再分发条款**。
- **产物与再现**（[介绍](https://rqalpha.readthedocs.io/zh-cn/latest/intro/overview.html)、[sys_analyser README](https://github.com/ricequant/rqalpha/blob/master/rqalpha/mod/rqalpha_mod_sys_analyser/README.rst)、[参数调优](https://rqalpha.readthedocs.io/zh-cn/latest/intro/optimizing_parameters.html)）：回测可输出 pickle，含 summary、组合/持仓、trades、plots 等；`sys_analyser` 可 CSV、画图，`rqalpha report` 从 pickle 生成报告 CSV；策略参数可从命令行 `--extra-vars` 或配置 `extra.context_vars` 传入，批处理示例把参数写进输出文件名。**未核实**：RQAlpha 自带对代码/数据集/报告的 hash、签名或锁定复现的机制；所见文档主要是一次运行的本地文件产物。未在 RQAlpha 文档见到分享链接、团队权限或云同步服务。
- **许可证**（[RQAlpha LICENSE](https://github.com/ricequant/rqalpha/blob/master/LICENSE)、[README](https://github.com/ricequant/rqalpha/blob/master/README.rst)）：非商业用途（含高校/研究所科研等）按 Apache 2.0；商业用途若未经米筐授权，个人不得商业使用、任何法人或其他组织不得为任何目的使用；README 明写「仅限非商业使用，如需商业使用联系」。不是纯 Apache-2.0。

### 对 #143 的启发（推断）

- 三档策略权限很贴近只读分享：可以借鉴「只读结果但允许运行」与「源码只读可见」的区分；但注意「可运行回测」不是零副作用——对方能改参数并留下运行记录，适合标成受限协作者而非纯访客。
- 面向匿名第三方的只读报告可另设更窄能力（只看固定报告，不能重算）。本次没有看到米筐有匿名公开链接，三档均是 workspace 成员权限。
- 「可用但不暴露实现」的因子产品库模式映射到 Strategy Lab，可表达为：访客能看经过渲染的只读报告/配置摘要或运行某固定版本，但拿不到策略表达式/源码、不能改定义。不要把它误解为开源许可证许可。
- RQAlpha 证明离线 CLI 可行；最小可携带单元是策略文件 + 参数 + 数据 bundle，外加重跑得到的产物。若要证明同一次结果，Strategy Lab 需自己补运行元数据（推断），RQAlpha 并不送来源证明。

## 4. WorldQuant BRAIN

### 事实

- **官方产品叙事是托管在线模拟平台与顾问计划**：[BRAIN 产品页](https://www.worldquant.com/brain/)称用户登录 BRAIN、利用平台数据集和工具实时构建并测试 alpha，参与竞赛；列为有 performance dashboards、数据字段/工具、社区。公开的 [Research Consultant](https://worldquantbrain.com/consultant) 页列出顾问可解锁更长模拟周期、更多数据字段、multi-simulation、Python API、SuperAlphas 等，按等级/邀请；没有描述自部署或私有云。
- **平台文档不可匿名读取**：[platform.worldquantbrain.com](https://platform.worldquantbrain.com/) 仅返回 JS 壳；本期无登录。因此 **未核实**：(a) simulation 能否分享、是否只读链接/链接有效期/撤销；(b) 团队或顾问角色权限、私有/公开 alpha 的区分；(c) BRAIN 平台自身的 API/数据条款、alpha 的归属与再分发；(d) 结果快照、代码绑定、来源证明。官方公开页只足够证明产品是在线平台，**不足以断言「平台仅托管且完全没有分享/团队功能」**。
- **可读的只有网站条款，不要误套到平台数据**：[WorldQuant 网站使用条款](https://www.worldquant.com/terms-and-conditions/)对 Website Content 仅授予个人、非商业查看及有限摘录许可，禁止未经书面许可修改/分发/发布等；并称向公开投稿区域提交的 Submitted Materials 会授权 WorldQuant 广泛使用。此页标题是「WorldQuant.com Website Terms of Use」，不是 BRAIN 平台注册协议；平台实际条款仍未核实，不能拿它当数据许可结论。

### 对 #143 的启发（推断）

- 这条只适宜做「平台型竞品的一手可见事实有限」的证据，不能当团队/分享设计范本。
- 顾问 API 说明高级模拟/数据能力可分级解锁，但这与「策略只读外部分享」是不同轴；没有证据表明其权限模型可直接借鉴。未核实项留空，不用二手截图补全。

## 5. BigQuant

### 事实

- **是 Web 平台 + 社区，用户可选择私有**：[BigQuant 用户使用协议](https://bigquant.com/wiki/doc/oSyCHIHzNm)开头称平台用于开发测试交易算法，社区用于结识其他开发者并分享算法、工具、想法、策略与投资经验；用户可决定保留在其上编写的策略/算法，若选择部分或全部私有，平台将「尊重该决定」但受隐私政策与条款约束。官方[「用户交流」集合](https://bigquant.com/wiki/collection/YbyzplDKPp)是该社区板块的实例（大量策略/回测问答内容）。
- **私有是服务承诺，公共分享是强授权**（同协议）：「所有权」节称用户拥有提交内容；未选择分享时「尽最大努力」设为不公开，但法定/监管/安全/侵权/诉讼等情形可访问审查。**一旦在网站和社区公共区域发布**，即授予 BigQuant 与其他注册用户可转授权、可转让、免版税、永久、不可撤销的许可，可复制、改编、分发、演绎及利用，无须付费或另行许可。协议要求转载他人共享内容时署作者并链接原帖。
- **可观察与可再分发边界**（同协议）：平台可能为验证回归或标准化绩效审核回测/实盘**绩效结果**，但称不查看策略算法；可与第三方共享**匿名化绩效统计**。第三方数据受其自身提供商条款；「数据免责声明」称服务含一些不得复制或分发、且不保证准确/完整/及时的数据。因此平台公共区域的策略内容、平台模板报告、第三方行情不是同一许可资产。
- **本地 SDK/私有化部署**：本期在官方仓库/文档未读到可核实的 SDK 双向同步说明，也未核实其私有化部署的形态、定价、交付边界。搜索仅见第三方汇总宣传语；按约定不采信为事实。**未核实**：策略的细粒度共享/只读角色/密码/过期/撤销、回测报告的独立只读链接、版本与复现标识。

### 对 #143 的启发（推断）

- 反例：把「发布到社区」和「给某位同事只读看一份报告」混成同一个分享动作，会把内容送进一个永久、广泛的许可场域。产品文案应区分 **私有 → 指定对象只读 → 公开发布**，并明确不可撤回的公开副本。
- 「尽最大努力私有」不足以作为技术隔离保证；若要面向机构，访问控制、审计、数据驻留需要可证明的实现（推断，非对 BigQuant 实际安全性的断言）。
- 只发匿名汇总/绩效统计也有数据治理权衡；可借鉴将「可公开的聚合指标」与「原始明细/行情/源码」分级，但不能仅凭平台协议判断最终法律许可。

## 6. vn.py / VeighNa

### 事实

- **可自持的本地 Python 框架**（[官方 GitHub README](https://github.com/vnpy/vnpy/blob/master/README.rst)，2026-12-27 读取）：README 标版本 4.6.0，支持 Windows / Ubuntu / macOS 安装方式；`python -m pip install vnpy`，桌面端用 `vnpy[gui]`；也有 run.py 无界面运行示例。默认数据库 SQLite「单文件、无需数据服务」，可选 MySQL、PostgreSQL、QuestDB 等适配器。MIT 许可。
- **本地功能与跨进程服务**（同上）：包含 CTA 策略、回测、参数优化、组合策略等应用；`paper_account` 是纯本地仿真模块；`rpc_service` 可将进程作行情/交易路由服务端供多客户端连接，用于分布式部署；`webtrader` 面向 B/S 架构提供 REST 与 WebSocket 服务端。`data_manager`、`data_recorder` 面向本地数据库的数据管理与录制。`vnpy.alpha` 将数据、模型训练、信号、策略回测通过 lab 串起来（README 明确致敬 Qlib），不等同于云端协作。
- **社区与账号不是策略云同步**：README 提官方论坛（提问求助/经验分享）、QQ/微信交流群。VeighNa Station 的登录是启动桌面 Trader 的账号（论坛账号密码），不是把策略/回测托管到云端的描述。**未核实/一手未见**：内置策略只读分享链接、团队权限角色、结果同步服务、回测报告签名或数据版本证明。不能把 RPC/Web 服务模块等同于已提供用户级协作。

### 对 #143 的启发（推断）

- 说明「可自托管」可分为核心本地库、桌面 GUI、后台/无界面服务、可选 RPC/Web 入口几层；不必把完整协作云塞进桌面产品。
- 本地存储与用户自行选择的数据源加强了数据不离机卖点，但代价是用户负责备份、同步和多端一致性。Strategy Lab 若做可选入口，应保持默认纯本地可用，不必强迫常驻服务（推断）。

## 7. Tushare

### 事实

- **数据是授权服务而非可自由再分发的本地资产**：[Tushare 数据服务协议](https://tushare.pro/document/1?doc_id=405)（2026-12-27 页面文本）约定了注册账号、按积分/权限与有效期付费获取数据服务；给予的许可是个人的、不可转让、非商业用途、可撤销、有期限、非排他性的，且写明仅可为非商业目的、仅可用作个人查看。用户不得把账号以转让、出租、借用、分享、出售等任何方式给他人使用；也不得未经授权销售/转让服务资格。协议还称可能随数据版权等调整权益规则，且数据/整理计算结果仅供参考、不保证准确性完整性。
- **边界**：这是对公开个人数据服务协议的记录，不用它替代机构采购合同或其他产品条款；Tushare 是否存在针对机构的另行书面授权/再分发许可，本次未核实。其自身是托管数据 API，不是策略回测/分享平台；本次未读到策略分享或本地自部署产品。

### 对 #143 的启发（推断）

- 若用户本地 DuckDB 的行情来自带类似限制的数据服务，即使 RDB 在用户盘上，也不能因此默认允许把查询结果、数据集或其派生表发给协作者。分享策略规则与分享一份回测所需的输入数据应分开授权。
- 「自己的行情导入」也需保留来源/授权元数据，才能避免只读报告在不知不觉中泄露不许再分发的字段。

## 8. Qlib（Microsoft）

### 事实

- **本地研究框架，不是团队协作云**：[README](https://github.com/microsoft/qlib/blob/main/README.md)称开源、AI 导向的量化投资平台，覆盖数据处理、模型训练、回测、分析及在线服务；`pip install pyqlib`，有 Docker 镜像；`qrun <config.yaml>` 从 YAML 配置执行完整工作流（数据集、模型、记录等）。MIT 许可。
- **数据集不是官方承诺的可再分发包**：README 的 Data Preparation 处写「Due to more restrict data security policy. The official dataset is disabled temporarily」，指向社区提供的替代数据源；另称公开数据集来自 Yahoo collector，用户应尽量准备自有数据，且不能基于其离线数据增量更新某些字段。官方没有给「所有 Qlib 数据可自由上传/分享」的许可结论。
- **实验追踪模型**（[Qlib Recorder: Experiment Management](https://qlib.readthedocs.io/en/latest/component/recorder.html)、[官方源文档](https://github.com/microsoft/qlib/blob/main/docs/component/recorder.rst)）：QlibRecorder 提供 ExperimentManager → Experiment → Recorder 层级；每个 Recorder 对应一次 run；提供 `log_params`、`log_metrics`、`log_artifact/local_path`、`download_artifact`、`save_objects/load_object`、标签与查询等。文档称有基于 **MLflow** 的具体实现 `MLflowExpManager`，可用 `mlflow ui` 查看结果，tracking URI 指向产物/指标存储位置。`RecordTemp` 提供 SignalRecord（预测）、SigAnaRecord（IC/ICIR/RankIC 等）、PortAnaRecord（回测结果）模板。这是模型研发的可追溯性组件，不是带成员权限的分享页面。
- **复现限制与安全提醒**（同上 Known Limitations 与 README 顶部）：文档说 Python 对象以 pickle 保存，保存与加载环境不同可能出问题。README 顶部关于**尚未发布的源码默认值**：重新加载已保存模型/数据集、恢复训练等，recorder loads 受限，须确认落盘内容可信并显式 `trusted=True`（并指出这项改动在含它的 tagged release 前仍未发布，应按实际版本看）。这不是已完成发布的保证；它清楚暴露了「可下载的实验产物属不可信输入」的风险面。
- **数据服务模式**（[README Offline and Online Mode](https://github.com/microsoft/qlib/blob/main/README.md#offline-mode-and-online-mode)、[Online & Offline mode](https://qlib.readthedocs.io/en/latest/advanced/server.html)）：默认 Offline，把数据部署在本地；Online 把数据和缓存作为共享数据服务由多个客户端共享，以提升缓存命中、减少磁盘占用。Qlib-Server 是配套集中式数据/缓存服务，文档以性能与缓存为中心。**未核实/一手未读到**：Qlib 提供面向策略的公开/只读链接、RBAC、密码、到期或撤销机制；Recorder 的远程服务能力也未被描述成协作权限系统。Qlib 的共享主要是数据服务层面的共享（推断性概括）。

### 对 #143 的启发（推断）

- Recorder 的 Run→Params/Metrics/Artifacts 是值得借鉴的数据模型：一次回测/实验可拥有不可变 ID、输入参数、指标、输出产物与标签；但别把可下载 artifact 当可信代码或可移植证据。
- Artifact 信任边界若将来实现导入/导出，应借鉴其「默认不加载、显式信任、验证写入者」方向；且注意上游该安全默认还未在正式发行中落地，不能引作现成承诺。
- 「离线本地是默认、共享数据服务是独立在线模式」与 Strategy Lab 定位相近；但 Qlib 的在线是性能缓存层，不应误写成云协作已具备。

## 9. RD-Agent（Microsoft）

### 事实

- **本地/自托管研究代理**：[README](https://github.com/microsoft/RD-Agent/blob/main/README.md)标 Linux only，多数场景需 Docker；可 conda + `pip install rdagent`，MIT 许可。自动化量化研发包括因子/模型循环；官方 Azure 网页 demo 是展示，不是唯一运行方式。README 讲的是可下载运行的开源工具，未见托管策略 SaaS 或多租户工作区。
- **运行记录/前端与认证**（README 的 Streamlit UI、Web UI、security 和 storage 节）：`rdagent ui` 用 Streamlit 看运行日志；另有 `rdagent server_ui` 的 Flask 后端 + `web/` 新前端，实时交互和 trace 查看，当前不支持 data_science 场景。后端默认只听 `127.0.0.1`；**所有 API 访问都需认证，包括 localhost**；不设 `UI_SERVER_AUTH_TOKEN` 服务拒绝启动。首次打开可把 token 换为 HttpOnly、same-site 的浏览器 cookie，API 可用 Bearer header；跨源默认关闭，需精确 origin allowlist。若要他机访问，须显式 `--host 0.0.0.0` 配 token，官方建议外部暴露放 HTTPS 反代且避免日志记录含 token 的查询串。
- **权限与信任边界**：Web UI 会启动生成并执行代码的任务，官方说经过认证的访问应视为**受信任的 operator access**，worker 应隔离、最小权限、限制外联、不给主机凭据或 Docker socket。**未核实/一手未见**：board 的逐用户角色、只读 viewer、公开链接分享或按报告粒度的 ACL；httpOnly cookie/单一 token 是入口认证，不可等同细粒度协作授权。
- **持久化安全**（README storage/compatibility）：`UI_TRACE_FOLDER` 保存生成的 trace 数据与进程日志，`UI_UPLOAD_FOLDER` 独立保存上传；上传刻意放在 trace 目录之外，避免被发现并反序列化。默认不反序列化 legacy pickle trace（可执行代码风险），仅在完全可信目录时 opt-in。上传拒绝 `.dill/.pickle/.pkl/.py/.pyc/.pyo` 等可执行扩展，`/upload` 只收真实文件、不接受服务端取件 URL/路径。data-science trace 分享链接不再接受 URL 控制的 `log_folder`：链接可保留所选 trace，但接收方须自己有对应 log 目录或自行在 UI 选。注意这是特定 data-science 场景的链接行为，不是整套可撤销公开分享产品。

### 对 #143 的启发（推断）

- 自托管 Web 入口默认回环绑定、显式远程开放、认证从第一秒存在、HttpOnly cookie 与精确 Origin 校验，这些可借鉴为「可选入口」的安全基线。桌面本机场景也要防恶意网页访问 localhost API。
- trace/日志可能含敏感信息，上传与 trace 分目录、不默认反序列化不可信持久对象、分享链接只引用 ID 而不决定读取任意本机路径——都可迁移为只读报告服务的原则；但要自建用户/访客模型，RD-Agent 没有可直接照搬的 RBAC。

## 10. TradingAgents（Tauric Research）

### 事实

- **当前官方形态是本地终端金融研究代理**：[README](https://github.com/TauricResearch/TradingAgents/blob/main/README.md)有 `tradingagents` 命令、子 agent 与 skills 等说明；Apache-2.0。访问日的 [docs/install.md](https://github.com/TauricResearch/TradingAgents/blob/main/docs/install.md)称发布 Linux x64/arm64 与 macOS 的单文件 executable，也支持 npm 安装，附 SHA256SUMS 校验更新；**没列 Windows 构建**。模型可接 Tauric API、各家 API 或 self-hosted vLLM/Ollama。它更偏研究结论生成，不能当作已核实具备 Strategy Lab 式策略规则回测、版本库或自托管服务端的竞品。
- **会话、引用与导出**（[README](https://github.com/TauricResearch/TradingAgents/blob/main/README.md)、[docs/usage.md](https://github.com/TauricResearch/TradingAgents/blob/main/docs/usage.md)）：session 保存在本地并可 `/resume`；`/export` 把最后答案存 PDF 报告（标题、日期、模型、问题、答案表格、编号来源）或把会话/转写存 Markdown；普通答案逐数字标编号来源，来源列表含工具、提问、数据出处、日期。PDF/Markdown 是导出文件，不是官方所说的在线只读分享链接。
- **云同步机制（很直接可借鉴）**（[docs/usage.md → Sync](https://github.com/TauricResearch/TradingAgents/blob/main/docs/usage.md#sync)、[docs/configuration.md](https://github.com/TauricResearch/TradingAgents/blob/main/docs/configuration.md)）：配置/会话存于 `~/.tauric/tradingagents/`。只有用户主动启用（或用 `tradingagents sync on`）并拥有 Tauric API key 时，会话才复制到 Tauric 账户；默认关闭，启动时只询问一次。启用会从会话开头同步（包括启用前的内容）；**关闭同步不会删除已上传副本**。同步内容包括问题、答案、工具参数/结果、各 agent 工作内容、召回记忆。**完整数据只对 Tauric 自有数据复制**；其他来源的数据和过大结果只同步模型读到的**文本**。同步副本计入账户存储额度；跨设备可见/恢复；若本机与账户副本不一致，会暂停该会话同步并提示；删除 session 同时删本地与开启时的远端副本（仅存云端的也可删）。
- **未核实**：只读外部分享链接、协作者角色/组织团队、匿名访问密码、过期时间或只读报告不可变版本。Sync 是跨设备个人副本，不是已证明的共享权限模型。也没有独立证明其结果来源标记等于加密签名、不可伪造溯源或数据版本哈希。

### 对 #143 的启发（推断）

- 「sync 默认关闭、opt-in 后仍只同步脱敏后的最小内容、本地为主、关闭不撤回既有副本、冲突暂停而不是乱覆盖」是一套很接近本地优先产品的同步语义；可拿来当产品契约清单，而非证明它对协作足够。
- 来源列表（工具/参数/数据出处/日期）是适合只读报告的展示方式；若要让接收者验证结果未被改写，Strategy Lab 需另加内容摘要/来源证明，不能只靠脚注文字（推断）。
- 「完整原始行情/第三方结果不随会话走，只带模型读到的文本」也提醒：摘要文本未必不含行情数值，仍需按来源许可与敏感度判断（推断）。

## 11. OpenBB（ODP + Workspace）

### 事实

- **开源内核与商业 Workspace 分层**：[OpenBB 官方仓库 README](https://github.com/OpenBB-finance/OpenBB/blob/develop/README.md)说明 Open Data Platform（ODP）是开源工具集，把自有/持牌/公共数据接入下游；`pip install openbb`、`openbb-api` 在 `127.0.0.1:6900` 起本地 FastAPI 后端，可登录 Workspace 后在 Apps → Connect backend 填该本机 URL。ODP 是 Apache 2.0（[LICENSE](https://github.com/OpenBB-finance/OpenBB/blob/develop/LICENSE)）。README 也列 Workspace、AI agents 等；ODP 本身不等于完整团队协作 UI。
- **自托管与部署形态**（[Enterprise](https://docs.openbb.co/workspace/getting-started/enterprise)、[Data Control & Security](https://docs.openbb.co/workspace/getting-started/enterprise/data-control)）：Workspace Enterprise 可在客户自己的基础设施/数据中心部署，或私有云 AWS/Azure/GCP、混合架构；文档称无外部依赖、数据/AI/提示不出环境、可支持 air-gapped。Cloud 为 OpenBB SaaS；Enterprise 用户/资源不限、可私有大模型部署、按需售前实施。文档未明确把它称作开源可自由再发布的软件；不要由 ODP 的许可推断 Workspace 已同样开源（见下条）。
- **团队分享与 RBAC**（[Team Collaboration](https://docs.openbb.co/workspace/getting-started/enterprise/team-collaboration)、[Administration](https://docs.openbb.co/workspace/getting-started/enterprise/administration)）：私有 team workspace 各自保有仪表板、权限与访问控制。仪表板所有者可分享给指定成员/组；**View-only** 只能看不可改，**Interactive** 可改参数、探索数据但保持原仪表板结构，另有可修改共享内容的权限。标准角色含 Admin、Analyst（可创建并分享）、**Viewer（只读访问共享内容）**、Data Manager；自定义角色覆盖 app/widget/data source/AI feature 四层，且文档称同一权限约束 Excel 插件与 Copilot。支持 CSV 导入用户、SAML/OIDC SSO、目录服务、JIT；撤销离岗者访问立即生效并保留审计。
- **审计与导出**（[Team Collaboration](https://docs.openbb.co/workspace/getting-started/enterprise/team-collaboration)）：文档称记录分享、访问尝试、修改历史、授权/撤销权限事件，以及导出行为；可导出单数据集 CSV/Excel/PNG/JSON，仪表板 PDF/PNG，文件夹 ZIP；导出控制是所描述的能力。**未核实**：匿名非登录的公开链接、密码/链接过期、逐报告不可变版本、签名/哈希、行情许可决定能否随报表导出的产品规则；不要因为可导出就认定允许再分发第三方数据。
- **Workspace Lite**（[Workspace Lite 概览](https://docs.openbb.co/workspace/getting-started/lite)）：文档称面向约 1–20 人小团队的自托管包，团队已拥有至少一个数据源（数据库/数据 feed/内部 API），要共享仪表板、应用、agent 兼容分析。以 Docker 容器运行即可，不必 Kubernetes；用邮箱+密码，管理员在 UI 加用户并看到临时密码、首次登录要求修改；适合内部合规原因，不是为无数据基础设施团队设计。Apps Marketplace 标签需出站连接 OpenBB 市场，可隐藏。此页是产品文档叙事（访问日 2026-12-27）。
- **重要时点事实：整个产品套件宣布转为开源，但尚不能认定 Workspace 已发布**：官方产品页 [Workspace | OpenBB](https://openbb.co/products/workspace/) 含创始人 2026-08-25 公开信及 2026-10-01 编辑更新；信中说将与 OSS Capital 把整个产品套件（Workspace、ODP、Copilot、Excel）以宽松开源许可发布，同时称「随工作完成再分享发布顺序与时间」，并说明 OpenBB Workspace 代码库将由 FINOS（Linux Foundation）托管、OpenBQ 为 steward。访问日读到的是开源承诺/安排，**未核实 Workspace 代码已实际以 OSS 许可放出、版本、完整度或支持周期**；可确认许可见到的是 ODP 的 LICENSE。若决定依赖这份代码，须单独核对实际仓库 LICENSE/发布。

### 对 #143 的启发（推断）

- 对只读分享最成熟的参照是 **Viewer 只读角色 + 可分享给成员/组 + View-only/Interactive/修改三档 + 审计**；同时文档显示「只读查看」「可调参数探索」不是一种权限。匿名公开链接是另一类更低信任暴露，OpenBB 文档未证实提供，不应硬套。
- RBAC 跨四类资源（app/widget/data source/AI）与「撤销离岗即生效、保留审计、导出也留痕」可作为施工级验收的灵感；代价是用户/目录/SSO 的运维重量，不必把 enterprise 复杂度搬到个人本地插件（推断）。
- 先以可自托管 localhost 数据/API 后端提供能力，再由可选工作区 UI 消费，避免云依赖，是与本地优先相容的分层思路；但 Workspace 当前实际源码是否已可依赖需核实，不能把公告当交付。

## 12. 少量补充：Freqtrade

### 事实

- [官方仓库 README](https://github.com/freqtrade/freqtrade/blob/develop/README.md)称免费开源 Python 加密交易机器人，可控于 Telegram/webUI，包含 backtesting、plotting、参数优化（hyperopt）、FreqAI 等；CLI 含 `new-strategy`、`download-data`、`list-data`、`backtesting`、`backtesting-show`、`backtesting-analysis`、`hyperopt-list/show`、`webserver` 等。推荐 Docker，社区入口为 Discord；[LICENSE](https://github.com/freqtrade/freqtrade/blob/develop/LICENSE) 为 GPLv3。**本次一手未见**：用户间策略只读分享链接、角色/组织、云同步或带来源签名的报告服务。Jesse、Backtesting.py 等未继续核实，不纳入本轮结论。

### 对 #143 的启发（推断）

- 本地策略工具可以以 CLI 的「回测后可再次查看/分析历史结果」作为低配可追溯性，不必等同于云报告；若要复用 Freqtrade 代码则须评估 GPLv3 的传染义务，本票仅借鉴交互不涉及复制。

## 13. 横向对照（只填已核实；空白不是「没有」）

| 产品/项目 | 可分享或同步对象 | 可见性/角色（已核实） | 执行形态 | 复现/来源证明 | 数据再分发边界 |
|---|---|---|---|---|---|
| QuantConnect | 项目文件、回测结果链接/iframe、协作项目 | 公开链接（含代码，难撤回）；组织成员、Live Control、单编辑锁 | 本地 CLI Docker + 云；Private Cloud 本地网集中服务 | 有本地数据过期警告；未核实 hash/固定报告 | Download license 仅组织内 LEAN，不得再分发/转换；部分数据只在云 |
| JoinQuant | 策略可见性机制未核实 | 未核实；仅见私有文件空间与数据库加密 | 未见可核实自部署；JQData 本地 API | 未核实 | JQData：授权范围、不得未许可给第三方、加工结果也仅研究非商业 |
| RiceQuant/RQAlpha | Workspace 策略、模拟交易、已发布因子；本地 pickle/CSV 报告 | 成员三档：可回测不见码/可见码/可编辑；管理员与作者见因子码 | 在线平台；RQAlpha 本地 CLI；RQData 可咨询私有化 | 参数/结果落盘；未核实 hash/版本证明 | RQData 合同未核实；RQAlpha 许可证非纯开源商用 |
| WorldQuant BRAIN | 未核实 | 未核实 | 仅核实到在线平台；自托管未核实 | 未核实 | 平台条款未核实；网站条款不可误用 |
| BigQuant | Web 平台与公共社区的策略/想法；私有项目 | 自选私有（尽最大努力）；无已核实细粒度只读角色 | 在线平台；SDK/私有化未核实 | 未核实 | 公开帖永久可转授权的广泛许可；部分数据不得复制分发 |
| vn.py | 本地策略、数据、可自建 RPC/Web 服务 | 未核实内建成员权限 | 本地 Python 库/桌面/无界面，自选 DB | 未见签名/版本机制 | 数据由用户接入，第三方条款自负；MIT |
| Tushare | 数据 API，不是策略平台 | 账号不可分享/转让 | 托管数据 API | 不适用/未核实 | 个人、非商业、可撤销许可，仅个人查看；机构另约未核实 |
| Qlib | 实验/运行/参数/指标/artifacts；共享数据缓存服务 | 未核实协作角色/公开链接 | 本地 pip/Docker，离线默认，Qlib-Server 在线数据 | Recorder+MLflow；pickle 局限、trusted 为未发布源码默认 | 官方数据集因数据安全政策暂停；用户备自有数据 |
| RD-Agent | 运行 trace、日志；自托管 UI | 全 API token 必须；单一 operator 信任，非多角色 | Linux+Docker 本地/自托管 Flask+Web | trace 可查；无签名证据 | 无特定行情分发文档；安全指南强调最小数据/隔离 |
| TradingAgents | 本地会话、PDF/Markdown 导出；个人云副本 | Sync opt-in、自有账户；只读共享未核实 | 本地可执行文件（Linux/macOS）；模型可 self-host | 编号来源与日期是展示层；无签名证据 | 同步仅 Tauric 自有数据发全量，其余只传读到的文本 |
| OpenBB | 仪表板/分析/widget/app、数据连接 | Enterprise Viewer 只读、Share 给成员/组、RBAC、审计；Lite 邮箱密码 | ODP 本地 API；Workspace SaaS/自托管 Enterprise/Lite | 未核实回测 hash；有审计/导出留痕 | 导出是能力不等于行情许可；ODP Apache 2.0；Workspace 开源实际发布待核实 |
| Freqtrade | 本地回测历史和策略文件 | 未核实 | 本地 CLI/机器人/Docker/webUI | 可再看历史回测；无签名证据 | 未核实；GPLv3 |

## 14. 未核实清单与后续补证优先级

1. **JoinQuant**：策略公开/私有/克隆、报告可见性、组织/团队、匿名链接与撤回、本地自部署。需登录后的官方帮助或公开官方发布说明；本期只能核实 JQData 合同与隔离/私有空间描述。
2. **WorldQuant BRAIN**：simulation 分享/团队角色/链接权限、平台 API 与数据条款、结果复现与数据边界。公开页面只有营销/顾问介绍，平台学习和支持页不可匿名读；不建议在票里把未核实项写成结论。
3. **BigQuant**：SDK 本地/云双向同步、私有化部署、细粒度只读共享。第三方表述未计为证据；官方协议的全部内容已读到，但产品部署能力仍缺一手文档。
4. **RiceQuant/RQData**：私有化部署的架构/合同、本地数据的再分发边界、RQAlpha 是否有实验版本/签名机制。只核实到「可咨询私有化」与 RQAlpha 的非商业许可。
5. **所有产品的来源证明**：本期没有核实到上述任一产品为普通用户提供可验证的回测内容哈希、签名、数据集版本锁定与不可变报告 URL 的组合；这是「本次读到的公开文档未记载」，不是断言不存在。票 #143 若要求来源可信，应按自己的威胁模型定义，而非称「竞品已有」。
6. **OpenBB Workspace 的实际开源交付**：仅有官方公告与 FINOS/OpenBQ 安排；需另核实真实源码仓库、许可、版本与支持状态，不能据公告把 Workspace 或 Copilot 当已可自由自托管。
7. **覆盖范围限制**：Jesse、Backtesting.py 未进一步核；RD-Agent/TradingAgents 的仓库 README 可能随主线变动（读取的是访问日默认分支），未做发布版本对照；未登录 App、未实测任何产品的 UI。全部结论以该日文本为限。

## 15. 从竞品事实提炼的 #143 验收问题（推断，不替决策）

1. 分享对象能否分别选择「报告快照」「运行结果明细」「策略定义/代码」；固定报告是否与可变策略版本解耦？
2. 「只看」是否真为只读且不能触发新运行、改参数、写数据库或上传新附件？
3. 私有、指定人/组、匿名链接、公开发布是否明确分档；谁能创建、撤销、转移和删除？
4. 链接撤销后，已下载、已缓存/嵌入、镜像副本如何处理是否写清楚？过期、轮换、审计是否可验证？
5. 默认是否纯本地且同步 opt-in；关闭同步是否停止上传、是否删除既有副本、冲突是否暂停而非覆盖？
6. 同步的是策略文件、回测历史、日志还是原始行情；是否有大小/类型过滤与最小化内容策略？
7. 克隆/导入/导出/分享各保留哪些资产，回测历史、源数据引用、模型或附件是否会静默丢失？
8. 本地 agent 并发写入云端时是否有锁定、租约、冲突提示与人工恢复路径？
9. 分享或同步原始行情前是否检查数据供应商、券商、交易所或本地导入的许可；分享是否只带展示图和必要聚合指标？
10. 若允许外部重算，是否明示它会在发布者或接收者的机器上执行，以及会读取哪些本地数据、能产生哪些副作用？
11. 报告是否固定保存引擎/代码/参数/数据版本与来源，让接收者能区分「同一次运行」与「另一次重跑」？
12. 可移植格式是否优先使用非执行型数据；若支持 JSON/CSV/Markdown 以外的归档，是否默认拒绝 pickle/可执行上传？
13. 若提供自托管 Web 入口，是否本地回环默认、显式认证、精确 Origin、传输入口受限，并远离主机凭据和任意路径？
14. 代码许可证与行情许可是否分开核对：RQAlpha 的商业限制、OpenBB ODP 的 Apache 2.0 或 Freqtrade 的 GPLv3 都不是行情再分发许可？
15. 若参考 OpenBB Workspace 的 RBAC，是否判断了其开源公告的交付时点；个人本地插件是否真的需要 SSO、目录服务和多级管理员？
