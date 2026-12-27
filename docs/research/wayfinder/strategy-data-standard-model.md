# 金融数据标准模型：一手来源事实清单

- 票：#138「Strategy Lab 广数据覆盖、多上游数据可靠性与长历史：施工级决策」（wayfinder 地图 #113）
- 访问日期：下文所有 URL 的访问日期均为 **2026-12-27（Asia/Shanghai）**。仅列已核验的一手来源；「未核实」不作推断。
- 分支：`research/strategy-data`（基于 main `1b4f497`）；推分支、不合并、不开 PR。

## 1. Point-in-Time（PIT）与修订/重述

- **Qlib PIT 文件是四列，不是三列**：`date`＝公告日；`period`＝报表所属期；`value`＝值；`_next`＝下一版本在文件中的字节位置。年度 `period` 为整数年份；季度为 `<年><季序号>`。记录按 `date` 升序排列；同一 `period` 可有多个 `date`/值（官方示例 `201104` 同时出现于 `20120323` 与 `20120411`）。官方目的是在任意历史时间戳取得正确版本，避免最新数据泄漏到回测。[Qlib《Point-In-Time Database》](https://qlib.readthedocs.io/en/stable/advanced/PIT.html)
  **模型含义**：基本面主键不能仅是 `(证券, period)`；`date` 是已知时间而非报告期结束日；`_next` 是文件存储指针，不应当作经济含义时间。
- **Compustat**：S&P 官方产品页称北美历史数据可追溯至 1950 年，**PIT snapshots 始于 1987 年**；官方查询页标题为 "Returns All Changes To An Item Over Time In Compustat Point-In-Time"，说明可返回原值及后续变化。[S&P Compustat Financials](<https://www.marketplace.spglobal.com/en/datasets/compustat-financials-(8)>)、[S&P PIT 查询说明](<https://www.marketplace.spglobal.com/en/support/resource-library/query-(316)>)
- **Compustat 重述处理是产品相关的**：WRDS 公布的 S&P Q&A 写明：North America 若有 restatement，**重述后的季度利润表覆盖先前值，原始值只在 Snapshot 中可得**；International/Global 则**同时保留原始季度 `HIST_STD` 与重述后 `RST_STD`**。[WRDS/S&P Compustat Q&A PDF](https://wrds-www.wharton.upenn.edu/documents/2179/Selected_Questions_Final_-_Answered.pdf)
  **模型含义**：仅存一套值会丢失历史；PIT 事实需有原始/重述版本或至少在交付层保留 Snapshot 类历史切片，且需记录该数据集的 restatement 规则。
- **FRED/ALFRED 的 real-time period**：官方定义称其标记 "when facts were true or when information was known until it changed"；`realtime_start`/`realtime_end` 为 YYYY-MM-DD，缺省为今天，区间是闭区间；`vintage_dates` 可取得某历史日当时的数据版本；`output_type` 支持按 real-time、按 vintage 或仅新/修订观测返回。[FRED Real-Time Periods](https://fred.stlouisfed.org/docs/api/fred/realtime_period.html)、[FRED series observations](https://fred.stlouisfed.org/docs/api/fred/series_observations.html)
  **模型含义**：宏观观测至少分开 `observation_date` 与 `realtime_start/realtime_end`（或 vintage）；这两个边界回答「当时可知什么」。
- **未核实**：CRSP 官方文档对 PIT/restatement 的定义原文；Sharadar 官方 PIT 字段说明（仅确认 Nasdaq Data Link 的 [SF1 页面](https://data.nasdaq.com/databases/SF1) 存在）。

## 2. 双时态／有效期工程规范

- **OASIS 官方规范把两种时间分开**：OData Extension for Temporal Data v4.0 CS01 提出 "When did or will something happen?" 与 "When did we learn that it happened?"；定义 **Application Time**（亦称 business/effective/valid time）与 **System Time**（recording/audit/transaction time），要求用**两个独立 period** 记录，且这些时间期是记录的**逻辑键**的一部分；文档明确引用 SQL:2011。[OASIS OData Temporal Data v4.0 PDF](https://docs.oasis-open.org/odata/odata-temporal-ext/v4.0/cs01/odata-temporal-ext-v4.0-cs01.pdf)
  **模型含义**：业务有效期与系统记录期是两个维度。
- **XBRL 2.1 的 `context/period`**：官方 Recommendation 说明事实可报告为某一 **instant** 或某一 **duration**；它还定义 nil-valued item（见 §9）。[XBRL 2.1 Recommendation](https://www.xbrl.org/Specification/XBRL-2.1/REC-2003-12-31/XBRL-2.1-REC-2003-12-31+corrected-errata-2013-02-20.html)
  **模型含义**：报告期（instant/duration）不等于可知时间；XBRL 报表事实本身仍需申报/接受时间戳补充。
- **ISO 8601-1:2019** 是日期与时间表示规则（官方目录题名 *Date and time — Representations for information interchange — Part 1: Basic rules*），可作为时间字面/区间的语法基础；本次未取得的规范性原文不据此声称其定义了 bitemporal 语义。[ISO 8601-1:2019](https://www.iso.org/standard/70907.html)
- **未核实**：Data Vault 2.0 官方规范对 effectivity satellite / record-tracking satellite 的逐字定义；ISO/IEC 9075-2:2011 的 SQL:2011 application-time/system-versioned 条文原文（OASIS 规范引用其做法，但本次未取得免费官方全文）。

## 3. 交易日历、时段、时区与 MIC

- **上交所（2026 修订）**：交易日为每周一至周五；国家法定假日和本所公告的休市日休市。竞价交易：**9:15–9:25 开盘集合竞价；9:30–11:30、13:00–14:57 连续竞价；14:57–15:00 收盘集合竞价**。该规则自 2026-07-06 施行。[上交所《交易规则（2026年修订）》](http://www.sse.com.cn/lawandrules/sselawsrules2025/stocks/exchange/c/c_20260424_10816482.shtml)
- **深交所（2026 年修订）**：交易日规则相同；**9:15–9:25 开盘集合竞价；9:30–11:30、13:00–14:57 连续竞价；14:57–15:00 收盘集合竞价**（第 2.3.1、2.3.2 条）。[深交所《交易规则（2026年修订）》PDF](https://docs.static.szse.cn/www/lawrules/rule/trade/current/W020260424690713155663.pdf)
  **模型含义**：交易时段字段是按交易所/品种、按生效日期区分的时段表，不应只存一个「9:30–15:00」。
- **时区**：IANA Time Zone Database 是本地时间及夏令时规则的数据源；`Asia/Shanghai` 的 tzdata 源文件以固定 `+08:00` 为基准，`PRC` 历史夏令时规则止于 1991 年，现行数据无年度 DST 规则。[IANA Time Zones](https://www.iana.org/time-zones)、[tzdata `asia` 源文件](https://raw.githubusercontent.com/eggert/tz/main/asia)
  **模型含义**：交易日期应绑定交易所当地时间与 IANA 时区 ID；UTC 时间戳不能单独表达「交易日」。
- **MIC**：ISO 官方维护机构页列出 **ISO 10383:2012**（证券及相关金融工具——交易所和市场识别代码 MIC）。官方的 ISO 10383 列表站点 `https://www.iso10383.org/` 在访问日返回 SWIFT 站点离线/错误，故具体 MIC 映射未逐一核实。[ISO maintenance agencies](https://www.iso.org/maintenance_agencies.html)、[ISO 10383 站点（访问失败）](https://www.iso10383.org/)
- **日历数据来源**：汇整交易日历的一手依据是交易所年度休市通知及临时休市公告；交易所规则只规定「法定假日和本所公告的休市日休市」。本次未核实到交易所提供统一、前瞻、机器可读的全年「交易日历 API」。

## 4. 证券实体解析与代码

- **上交所股票代码分配指南**：发行人可采用**摇号选号或直接选号**，并明确「**股票代码确定后不可更改**」。主板大额发行（IPO ≥1.2 亿股）在 `601000–601999` 摇号，较小发行在 `603000–603999`，该段不足后启用 `605000–605999`；**科创板 `688000–688999`**；可用代码不足时交易所可按市场需要启用新代码段。直接选号涉及 `600000–600999`。[上交所《证券发行与承销业务指南第3号——股票代码管理》](https://www.sse.com.cn/ipo/rules/star/c/10797369/files/1751fc4f38ef42b7a7cf591c5edef11c.docx)
  **模型含义**：证券代码是交易所分配的标识，不等于永久不变的实体 ID；代码段随时间扩容，不能仅凭前缀跨全历史推断板块。
- **深交所股票代码分配指南**：同样规定发行人可采用摇号/直接选号，且「**股票代码确定后不可更改**」；规则适用于主板、创业板 IPO，存托凭证、转板及重新上市的代码管理参照适用。[深交所《股票发行与承销业务指南第3号——股票代码管理》PDF](https://docs.static.szse.cn/www/lawrules/service/share/W020210917798693892694.pdf)
- **ISIN**：ISO 官方条目为 **ISO 6166:2021**（Financial services — International securities identification number (ISIN)）；ANNA 官方 Identifiers 页自述为 ISIN（ISO 6166）等标准的 registration authority。[ISO 6166:2021](https://www.iso.org/standard/78502.html)、[ANNA Identifiers](https://anna-web.org/identifiers/)
  **模型含义**：交易所代码（带 MIC）与国家/地区 NSIN、ISIN 属不同标识层；实体解析须记录 code、issuer、venue、有效期与来源。
- **未核实**：北交所 `920` 号段启用/切换的官方通知；深交所主板/创业板当前完整号段表；公司改名、退市、重组、重新上市时代码沿用或复用的统一规则；是否存在证监会/中证登公开发布的完整「证券主数据」规范或 API。

## 5. 公司行动、除权参考价与复权

- **上交所**：上市证券发生权益分派、公积金转增股本、配股等，交易所在**权益登记日次一交易日**作除权除息处理（另有规定除外）。第 4.3.2 条公式：`除权（息）参考价格 = [（前收盘价格 − 现金红利）+ 配股价格 × 流通股份变动比例] /（1 + 流通股份变动比例）`。发行人可申请调整公式，交易所可批准并公布；除权（息）日前收盘价显示为参考价，并作为涨跌幅基准。[上交所《交易规则（2026年修订）》](http://www.sse.com.cn/lawandrules/sselawsrules2025/stocks/exchange/c/c_20260424_10816482.shtml)
- **深交所**：同样在权益登记日次一交易日除权除息；第 4.4.2 条：`除权（息）参考价 = [（前收盘价 − 现金红利）+ 配股价格 × 股份变动比例] /（1 + 股份变动比例）`；发行人可申请调整公式，经交易所同意后应向市场公布；除权除息日按参考价作为涨跌幅基准。[深交所《交易规则（2026年修订）》PDF](https://docs.static.szse.cn/www/lawrules/rule/trade/current/W020260424690713155663.pdf)
  **模型含义**：公司行动需存 `record_date`（权益登记日）、`ex_date`（次一交易日）、现金红利、配股价格、股份变动比例、参考价及「交易所批准的特殊公式」标记；参考价是交易所公式结果，不能自动等同于任意供应商的后复权价。
- **复权价的一手实现示例**：Qlib 官方文档称其价格经过 **adjusted**；不同数据源调整方法不同；Qlib 将每只股票**首个交易日价格归一化为 1**，并可用 `$factor` 取回原始交易价格（如 `$close / $factor`）。[Qlib Data Layer](https://qlib.readthedocs.io/en/stable/component/data.html#qlib-format-data)
  **模型含义**：调整价与原始价需成对定义；归一基准日、因子方向、复权时点属于数据源方法学字段；不能把「复权」当作无歧义的单一价格。
- **未核实**：沪深交易所规则中「前复权/后复权/不复权」的正式定义与统一复权因子算法——本次核到的交易所原文只定义除权除息参考价及处理日；前/后复权命名、时点滚动与因子计算为数据商/研究库方法学。

## 6. 信息披露时间语义、重述与更正公告

- **定期报告期限**：现行《上市公司信息披露管理办法》（证监会令第226号，2025-07-01 施行）第十三条：**年度报告应在会计年度结束之日起 4 个月内；中期报告应在半年度结束之日起 2 个月内编制完成并披露**。[CSRC 第226号令页面](https://www.csrc.gov.cn/csrc/c101953/c7547359/content.shtml)、[全文 PDF（上交所法规库）](https://www.sse.com.cn/lawandrules/regulations/csrcorder/c/10777296/files/e721d027441d4618a098421bab81bf48.pdf)
- **「及时」的量化**：该办法附则定义「及时，是指自起算日起或者触及披露时点的**两个交易日内**」；**临时重大事件**应在「最先发生」的以下任一时点及时披露：董事会形成决议、有关各方签署意向书/协议、董事/高级管理人员知悉或应当知悉时（第二十五条）。[CSRC 第226号令全文 PDF](https://www.sse.com.cn/lawandrules/regulations/csrcorder/c/10777296/files/e721d027441d4618a098421bab81bf48.pdf)
- **更正公告触发**：该办法把「因前期已披露的信息存在差错、未按规定披露或者虚假记载，被有关机关责令改正或者经董事会决定进行更正」列为应及时披露的重大事件之一；第二十四条另规定变更公司名称、股票简称、公司章程等应**立即披露**。[同上]
  **模型含义**：更正公告本身是新的披露事件；前期差错、更正公告日期、涉及的原报告期与原始公告日应可追溯关联，不能覆盖原披露历史。
- **未核实**：巨潮资讯网/交易所公告 API 的「公告日期/公告时间」字段官方定义、时区、精度及它究竟是上网时间、董事会审核通过时间还是登记时间；《公开发行证券的公司信息披露编报规则第19号——财务信息的更正及相关披露》等专门更正规则的现行原文。

## 7. 宏观数据发布日历与修订

- **国家统计局有年度前瞻发布日程**：官方《2026年国家统计局主要统计信息发布日程表》列出各项月度/季度统计信息的发布日期与时刻（例如多项月度报告在 10:00，部分在 9:30），并注明如 2 月不发布某些月度数据等安排。[国家统计局：2026年主要统计信息发布日程表](https://www.stats.gov.cn/xw/tjxw/tzgg/202512/t20251224_1962137.html)
- **国家统计局实际修订案例**：2024-12-27 官方公告依据 GDP 核算制度、第五次全国经济普查结果及居民自有住房服务核算方法改革，对 **2023 年 GDP 初步核算数**进行修订：初步数 1,260,582 亿元，修订数 1,294,272 亿元，增加 33,690 亿元（+2.7%）。[国家统计局：关于修订2023年国内生产总值数据的公告](https://www.stats.gov.cn/sj/zxfb/202412/t20241227_1957915.html)
  **模型含义**：宏观序列需要 `first_release`/原发布值、修订值、修订公告日、修订原因/制度版本（如普查、核算方法变更），并与 vintage 版本关联；仅有最终修订序列无法重建当时可见信息。
- **中国外汇交易中心/中国货币网**：官方页称交易中心根据中国人民银行授权，**每日计算和发布**人民币对美元等主要外汇币种汇率中间价；美元中间价为每日银行间外汇市场**开盘前**向做市商询价，去掉最高/最低报价后加权平均得到。[中国货币网：人民币汇率中间价](https://www.chinamoney.com.cn/chinese/bkccpr/)
- **未核实**：国家统计局更系统的「数据修订管理办法/修订制度」原文；中国货币网是否提供可下载的官方前瞻 release calendar 或修订历史版本。

## 8. 数据质量、血缘与许可元数据

- **W3C PROV-O（Recommendation 2013-04-30）**：`prov:Entity`＝具有某些固定方面的物理/数字/概念事物；`prov:Activity`＝在一段时间内发生并作用于实体的事物；`prov:Agent`＝对活动/实体存在承担责任者。可用 `prov:wasGeneratedBy`、`prov:used`、`prov:wasDerivedFrom`、`prov:generatedAtTime`、`prov:invalidatedAtTime`、`prov:wasRevisionOf` 等表达生成、使用、派生、失效及修订关系。[W3C PROV-O](https://www.w3.org/TR/prov-o/)
  **模型含义**：同一 PIT 观测的多个版本可用 `wasRevisionOf` 串联；数据集/加工活动/代理可独立建实体。
- **OpenLineage 开放规范**：定义 `RunEvent`（观察到的 Job Run 状态）、`Job`（消费/生产 datasets 的进程定义）、`Dataset`、`Run`（以 UUID 唯一标识）与 `Facet`（附加元数据）；输入/输出 facet 可携带 dataQualityMetrics、dataQualityAssertions、schema、dataSource、lifecycleStateChange、version 等。[OpenLineage 官方对象模型](https://openlineage.io/docs/spec/object-model/)、[OpenLineage spec README](https://github.com/OpenLineage/OpenLineage/blob/main/spec/OpenLineage.md)
  **模型含义**：数据质量指标与断言可以作为输入数据集的 facet；lineage 事件是运行时的 Job/Dataset 关系，不等同于财务事实的版本字段。
- **W3C DCAT 3（Recommendation 2024-08-22）**：DCAT 是用于 Web 数据目录互操作的 RDF 词汇；v3 新增 checksum（`spdx:checksum`）、versioning（`dcat:version`、`dcat:previousVersion`、`dcat:hasCurrentVersion`）、`dcat:DatasetSeries` 等；目录包含 Catalog、Dataset、Distribution、DataService、Relationship 以及资源/分发的 license、access rights、rights 等属性。[W3C DCAT 3](https://www.w3.org/TR/vocab-dcat-3/)
- **DataCite Metadata Schema 4.5**：官方发布页标注发布于 2024-01-22，是用于研究数据等成果的引用元数据 schema（含 resourceTypeGeneral、relations、publisherIdentifier 等字段更新）。[DataCite Metadata Schema 4.5](https://schema.datacite.org/meta/kernel-4.5/)
- **Creative Commons CC BY 4.0**：许可人授予全球、免版税、非独占、不可再许可、不可撤销的许可（第 2(a) 条），允许复制、分享和制作改编材；分享时应遵守第 3 条署名、链接许可、标注修改等条件；第 5 条为按现状免责声明。[CC BY 4.0 Legal Code](https://creativecommons.org/licenses/by/4.0/legalcode.en)
  **模型含义**：`license` 需允许是 URI/法域文本，附 `rights`、`accessRights`、署名要求、是否允许改编/再分发与获取日期。
- **未核实**：上海/深圳交易所公开数据许可协议的具体条款、是否允许缓存/再分发/商用及其官方可引用 URL；交易所行情/数据授权通常是单独签约为准。

## 9. 缺失、未知与未披露

- **XBRL / SEC EDGAR**：SEC《EDGAR XBRL Guide》说明某事实项可被要求必须存在或必须缺失；并写有 "attribute `xsi:nil = true` is the same as being absent unless otherwise specified"。[SEC EDGAR XBRL Guide（PDF）](https://www.sec.gov/files/edgar/filer-information/specifications/xbrl-guide.pdf)
  **模型含义**：XBRL 中显式 nil 在 EDGAR 校验语义下**通常等价于 absent**，而不是数值 0；标准模型若要把「已声明无值/不适用/收集缺失」分开，须另有状态字段，不能只靠 `xsi:nil`。
- **SDMX OBS_STATUS**：SDMX 官方维护 Observation Status code list（v2.2 澄清 **E "Estimated value"** 与 **I "Value imputed by a receiving agency"** 的区别），将观测质量/异常或缺失状态作为独立代码元数据。[SDMX CL_OBS_STATUS 新闻页](https://sdmx.org/news/new-version-of-code-list-for-observation-status-version-2-2/)、[CL_OBS_STATUS v2.2 DOCX](https://sdmx.org/wp-content/uploads/CL_OBS_STATUS_v2_2.docx)
  **模型含义**：`value`（可能为空）与 `OBS_STATUS` 分离；估计、预测、插补、缺失等不是同一个「null」。
- **WRDS/S&P Compustat Q&A**：官方平台文档建议用 missing-indicator 区分「未披露（non-disclosure）」与「真实零值（true zero）」；表明标准化基本面字段中的空值可能没有单一原因。[WRDS/S&P Compustat Q&A PDF](https://wrds-www.wharton.upenn.edu/documents/2179/Selected_Questions_Final_-_Answered.pdf)
  **模型含义**：数值空值应与原因码（未披露、不适用、未收集、被抑制、无法取得等）分开；不能用统一的 0 或统一 NULL 覆盖。
- **未核实**：CRSP 官方数据说明中 missing code 的具体代码与适用字段。

## 可引用的标准/规范清单

- Qlib **PIT Database**（开源项目规范，工程实现）：[官方文档](https://qlib.readthedocs.io/en/stable/advanced/PIT.html)
- **OASIS OData Extension for Temporal Data Version 4.0 CS01**（application time / system time）：[官方PDF](https://docs.oasis-open.org/odata/odata-temporal-ext/v4.0/cs01/odata-temporal-ext-v4.0-cs01.pdf)
- **ISO 8601-1:2019**（日期时间表示基础）：[ISO目录](https://www.iso.org/standard/70907.html)
- **XBRL 2.1 Recommendation**（事实 context/period、nil）：[官方规范](https://www.xbrl.org/Specification/XBRL-2.1/REC-2003-12-31/XBRL-2.1-REC-2003-12-31+corrected-errata-2013-02-20.html)
- **SDMX CL_OBS_STATUS v2.2**（观测状态/缺失/估算/插补）：[官方新闻](https://sdmx.org/news/new-version-of-code-list-for-observation-status-version-2-2/)；[代码表DOCX](https://sdmx.org/wp-content/uploads/CL_OBS_STATUS_v2_2.docx)
- **ISO 6166:2021**（ISIN）：[ISO目录](https://www.iso.org/standard/78502.html)；[ANNA Identifiers](https://anna-web.org/identifiers/)
- **ISO 10383:2012**（MIC）：[ISO维护机构页](https://www.iso.org/maintenance_agencies.html)
- **IANA Time Zone Database**（含 `Asia/Shanghai`）：[IANA Time Zones](https://www.iana.org/time-zones)
- **W3C PROV-O Recommendation（2013-04-30）**：[官方规范](https://www.w3.org/TR/prov-o/)
- **W3C DCAT 3 Recommendation（2024-08-22）**：[官方规范](https://www.w3.org/TR/vocab-dcat-3/)
- **DataCite Metadata Schema 4.5（2024-01-22）**：[官方Schema页](https://schema.datacite.org/meta/kernel-4.5/)
- **Creative Commons CC BY 4.0**：[法律文本](https://creativecommons.org/licenses/by/4.0/legalcode.en)
- **OpenLineage 开放规范**（运行/Job/Dataset/Facet；非ISO，事实标准）：[官方对象模型](https://openlineage.io/docs/spec/object-model/)；[GitHub spec](https://github.com/OpenLineage/OpenLineage/blob/main/spec/OpenLineage.md)
- 中国监管一手规则：[《上海证券交易所交易规则（2026年修订）》](http://www.sse.com.cn/lawandrules/sselawsrules2025/stocks/exchange/c/c_20260424_10816482.shtml)、[《深圳证券交易所交易规则（2026年修订）》](https://docs.static.szse.cn/www/lawrules/rule/trade/current/W020260424690713155663.pdf)、[《上市公司信息披露管理办法》全文](https://www.sse.com.cn/lawandrules/regulations/csrcorder/c/10777296/files/e721d027441d4618a098421bab81bf48.pdf)

## 未核实事项汇总

1. CRSP 官方 PIT/restatement 说明原文与 missing code 定义；Sharadar 官方 PIT 字段说明。
2. Data Vault 2.0 官方定义；ISO/IEC 9075-2:2011 原文；ISO 8601 interval/validity 条款。
3. 北交所代码号段及启用时间、深交所当前完整号段表、公司改名/退市/重组时的代码沿用或复用规则、官方统一证券主数据源。
4. 「前复权/后复权」的交易所正式定义及统一复权因子算法（交易所原文只有除权除息参考价公式；Qlib 为一种数据源实现方法）。
5. 巨潮资讯网/交易所公告时间戳字段的官方定义与精度；专门更正规则现行原文。
6. 国家统计局系统性修订办法原文；中国货币网官方前瞻 release calendar。
7. 沪深交易所具体数据许可协议条款与再分发权限。
8. ISO 10383 在线正式列表的具体 MIC 到交易所映射（访问日官方站点不可用）。
