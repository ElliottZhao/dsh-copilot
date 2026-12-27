# 长历史数据获取、配额与限流：一手事实取证

- 票：#138「Strategy Lab 广数据覆盖、多上游数据可靠性与长历史：施工级决策」（wayfinder 地图 #113）
- 所有来源访问日期：**2026-12-27（Asia/Shanghai）**；未修改仓库文件。
- 分支：`research/strategy-data`（基于 main `1b4f497`）；推分支、不合并、不开 PR。

## 1. 同花顺 Hithink：窗口、分页、错误码、限流与重试

- **历史 K 线参数与硬窗口。** `GET /api/a-share/prices/historical`：`thscode` 必填且只接受单只；`interval` 必填、当前仅 `1d`；`start`/`end` 必填，毫秒 Unix 时间戳，时区 `Asia/Shanghai`；`adjust=none|forward|backward`，默认 `forward`。原文：「每次请求仅一个 thscode，且 `[start,end]` 窗口跨度不超过 10 年」「`end - start` 超过 10 年返回 code=1003」。**窗口上限是接口层约束；该端点只有 thscode/interval/start/end/adjust，没有 limit/offset 或日期分页参数。** [官方价格文档](https://fuyao.aicubes.cn/docs/api-reference/prices/)
- **批量历史 K 线。** `GET /api/a-share/prices/historical-batch`：单次最多 10 个原始代码项（重复项也占额度）、`1d/1w/1mo`、窗口最长 10 个自然年；返回按首次出现顺序分组的 `{thscode,timestamp,item:[]}`，未知代码组省略，合法空组保留 `timestamp:null,item:[]`。**分页单位是代码组而非日期游标；空组是合法业务结果。** [同页 historical-batch](https://fuyao.aicubes.cn/docs/api-reference/prices/#historical-batch)
- **同花顺官方客户端的分段实现。** Node CLI `windowing.ts`：`TEN_YEARS_MS=floor(10*365.25*24*60*60*1000)`；闭区间循环 `[cursor, min(cursor+size,end)]`，下一片 `sliceEnd+1`（声称无重叠）；`remote-query.ts` 仅对非 `-batch` 且 `window==='ten-years'` 的端点切片、顺序请求，再 `mergeWindowData` 合并（代码注释说明按 key 的 Map 后值覆盖前值、升序排序）。**官方 SDK 已有单标的多年切窗的参考实现；批量端点不在此切片分支内。** [windowing.ts](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/hithink-finance-cli/src/infrastructure/fuyao/windowing.ts)、[remote-query.ts](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/hithink-finance-cli/src/application/use-cases/remote-query.ts)
- **官方错误码表。** `0` 成功；`1001` 缺少必填参数；`1002` 参数格式错误；`1003` 取值越界（枚举非法、`limit<=0`、历史窗口超上限）；`1004` 参数冲突；`2001` 未认证；`2003` 权限不足；`3001` 标的不存在；`3002` 数据未就绪；`3004` 类型不支持该能力；`4001` 限流；`5001` 服务内部错误；`5002` 上游超时；`5003` 数据源不可用。**检查必须同时看 HTTP 状态和信封 `code`。** [接口总览·错误码](https://fuyao.aicubes.cn/docs/api-reference/overview/)
- **官方 REST 契约对重试的分类。** README：「`1xxx` 和 `2xxx` 属于调用方可修复错误，不应无条件重试。网络错误和 `5xxx` 可在有界次数内退避重试。」`3002` 要保留 `request_id`、稍后再查；`3004` 不重试原请求；`5001/5002/5003` 退避重试。另列 `2004`「当前凭据未获该能力授权」。[docs/api/README.md](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/docs/api/README.md)
- **限流原文与两类 429。** 「账户触发秒限额或日限额时，REST API 返回 HTTP 429 和 `code=4001`。请读取 `message`：`rate_limited` 表示请求过快，请降低请求频率并退避重试；`daily_limited` 表示今日额度已达上限，请停止自动重试，明日再试。」即使 429 响应体无标准信封，也按限流处理。**同一业务码含两种恢复语义——秒限可退避，日限不是重试即可恢复。** [接口总览·调用频率与限流](https://fuyao.aicubes.cn/docs/api-reference/overview/)
- **具体秒/日额度数字、`Retry-After` 文档承诺与客户端超时规范：未核实。** 官方 Python 客户端代码自带默认值（不是服务端配额）：`fuyao_client.py`：`DEFAULT_TIMEOUT_SECONDS=30`、`MAX_RETRIES=3`、`RETRY_BASE_SECONDS=1.0`、`RETRY_CODES={4001,5001,5002,5003}`，非批量请求按 `base*2**attempt` 睡眠；批量请求 `attempts=1`，且不重试网络错误。[fuyao_client.py](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/python/toolkit/fuyao/scripts/fuyao_client.py)
- **官方 marketdb 的限速/退避代码。** `RestProvider` 默认 `timeout=15.0`、`max_retries=3`、`backoff_seconds=1.5`、`min_interval_seconds=0.2`（注释称 0.2 秒≈5 QPS 是 "safe default for the upstream A-share REST quota"）；睡眠为 `attempt*backoff` 加 ±20% 抖动；数字型 `Retry-After` 优先覆盖延迟；仅对 `4001/5001/5002/5003` 且非日限重试，其余业务码 fail fast。[providers/rest.py](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/python/marketdb/providers/rest.py)。**这些是实现默认，不是服务条款数字。**
- **官方全市场 Parquet 导出。** 三种 dump：约 10 年全市场日 K（不复权）；最近 10 交易日日 K（文档称适合高频增量同步）；全量复权因子事件。主键分别 `(thscode,date_ms)`、`(thscode,date_ms)`、`(thscode,ex_date_ms)`。预签名 S3 链接短时有效（通常 5 分钟），「不要持久化或缓存」，每次重新获取。[全市场数据导出](https://fuyao.aicubes.cn/docs/api-reference/market-dumps/)
- **官方导出页的校验示例。** 示例脚本读取 `manifest.json`：计算文件 SHA-256 与 manifest `sha256` 不符即失败；全量无过滤时把 Parquet 实际行数与 `manifest.row_count` 比较，不符退出；`--check-duplicates` 检查业务键重复；还检查 `adjusted=='none'`。**官方给出的完整性要素是文件哈希、清单行数、业务键唯一性三项，而非仅「下载成功」。** [同上·解读脚本示例](https://fuyao.aicubes.cn/docs/api-reference/market-dumps/)
- **官方 marketdb 增量边界。** `update_daily` 的 docstring：拉取一个小的近期日 K 窗口合并进 `raw_kline_daily`；"Stops with an error if local data lags the target by more than the configured threshold — the operator must then re-download the full parquet." **官方参考实现存在滞后阈值，超过即拒绝增量并要求全量重建。** [updaters/daily.py](https://github.com/Hithink-Tech-Org/Financial-API/blob/main/python/marketdb/updaters/daily.py)

## 2. Tushare Pro：积分频次表、单次条数、分页、复权、错误码

- **积分接口每日/每分钟上限表（原文数字）。** 120 分：50 次/分、每天 8000 次，仅非复权日线等；2000 分以上：200 次/分、100000 次/个 API/天；5000 分以上：500 次/分、常规数据无上限；10000 分以上：特色数据 300 次/分；15000 分以上：特色数据无总量限制。另有独立权限表：历史分钟每分钟 500 次、每次 8000 行等。[积分与频次权限对应表](https://tushare.pro/document/1?doc_id=290)
- **权限页补充。** 「目前只是一个分级门槛，并不消耗积分」；日线 `daily` 标「全部历史，交易日每日15点～17点之间更新」，最低 120 起；`pro_bar` 复权行情最低 2000。[关于权限](https://tushare.pro/document/1?doc_id=108)
- **单次返回条数。** `daily` 原文：「最低120积分可以免费试用，每分钟50频次。基础5000积分每分钟内可调取500次，每次6000条数据，一次请求相当于提取一个股票23年历史。」官方更新日志：20250109 SDK 1.4.46「增加 VIP 接口，支持单次提取 10000 条数据」。**6000 是普通每次上限，10000 是 VIP 单次上限。** [daily](https://tushare.pro/document/2?doc_id=27)、[更新日志](https://tushare.pro/document/1?doc_id=9)
- **日线最早年份：未核实。** `daily` 页只写「全部历史」、免费示例和「23年历史」。
- **`has_more`/`offset` 分页。** 官方《通过HTTP调取数据》：输出 `has_more`——"true 表示还有没提取完的，可以通过 offset 分页参数继续提取；false 表示没有更多数据了"。**官方文档明确存在 has_more+offset 续取机制；本次抓取页面未同时给出 `limit` 参数名/默认值或稳定排序定义。** [通过HTTP调取数据](https://tushare.pro/document/1?doc_id=130)
- **HTTP 错误码。** 同页：`0` 成功；`40101` 请求/参数错误（token 缺失或错误等）；`40203` 无权限/频率超限（「超过秒/分/时/天频次限制」）；`40204` IP 数量超限；`50101` 查询数据失败。[同上]
- **「抱歉，您每分钟最多访问该接口N次」原文模板：未核实。** 已核实的是 `40203` 的「无权限/频率超限」说明。
- **官方超时/重试说明。** FAQ：「由于 Tushare Pro API 加了频次限制，积分低的用户有时候会碰到超过最大限制调取或者 timeout」：建议增加 Pro 积分、在程序循环里增加重试机制、关闭网络代理/VPN。**官方把部分 timeout 归因于频控，重试是官方明示的处理方式。** [常见问题第5条](https://tushare.pro/document/1?doc_id=122)
- **复权锚点使分段值随终点变化。** `pro_bar`：`adj=None/qfq/hfq`，只支持日线，复权按设定 `end_date` 动态计算并采用分红再投。FAQ：前复权「以用户设定的 end_date 开始往前复权」，与行情软件从最新交易日起复权可能不同。**同一年份在不同 end_date 的请求中前复权值可以不同；跨段拼接不只是拼接相同数值。** [通用行情接口](https://tushare.pro/document/2?doc_id=109)、[常见问题第4条](https://tushare.pro/document/1?doc_id=122)
- **官方取数方式与访问机制变更。** `daily` 页：「建议提供循环日期来提取全市场数据，不要通过循环ts_code来拉取历史」；更新日志 20251103：「取消支持多个ts_code同时提取，调整为用trade_date一次提取全市场然后再本地过滤」；20251110：「每个账号不能多个IP同时在线提取数据」。**按日截面拉全市场是官方建议；账户存在 IP 并发限制。** [daily](https://tushare.pro/document/2?doc_id=27)、[更新日志](https://tushare.pro/document/1?doc_id=9)

## 3. AkShare：日线实现与上游限流官方提示

- **日线接口无内置分页/分段。** `stock_zh_a_hist_em` 函数只向东财 `push2his.eastmoney.com/api/qt/stock/kline/get` 发一次 GET，解析 `data.kline`，没有循环翻页、按年分段或重试。**该接口的 start/end 是单次请求过滤；超长区间处理不在该函数内。** [官方行情文档](https://akshare.akfamily.xyz/data/stock/stock_quote.html)、[官方源码 stock_hist_em.py](https://github.com/akfamily/akshare/blob/main/akshare/stock/quote/stock_hist_em.py)
- **对东财限流的原文。** FAQ：「东方财富 push2 行情服务器在短时间内收到较多请求时，会临时拒绝来自该 IP 的连接……首次限流一般约5分钟后恢复；恢复后如果马上又大量请求，会更快再次被限流，恢复时间也更长，实测超过15分钟仍未恢复」「等待期间不要重复调用…否则会延长限流」。AKShare 识别到限流后立即抛 `ak.RateLimitError`（同时是 `requests.ConnectionError` 子类），不再自动重试。**限制主要落在出口 IP，且惩罚随重复请求升级。** [常见问题·东方财富限流](https://akshare.akfamily.xyz/faq.html)
- **超时官方默认值。** 「所有接口默认连接超时10秒、读取超时60秒」；`ak.set_timeout(30)` 可全局设置。[常见问题·请求超时](https://akshare.akfamily.xyz/faq.html)
- **新浪日线是否内置分页、新浪专项限流数值：未核实。**

## 4. Baostock：最早日期与查询限制

- **日线最早日期。** 官网文档数据范围表：「日、周、月K线，时间范围：1990-12-19 至今」；分钟K线 2019-01-02 至今（「近5年数据」）。[Baostock pythonAPI 官方文档](https://www.baostock.com/mainContent?file=pythonAPI.md)
- **查询接口形态。** `query_history_k_data_plus(code, fields, start_date, end_date, frequency, adjustflag)` 支持日/周/月及分钟；示例逐行 `while (rs.error_code=='0') & rs.next(): get_row_data()`，是游标式结果集。**官方明示的单次条数/QPS/最大日期跨度/封禁阈值：未核实。** [同 docs](https://www.baostock.com/mainContent?file=pythonAPI.md)

## 5. 竞品的长历史数据组织（只列官方文档/源码结构）

- **QuantConnect LEAN：磁盘文件按频率分层，高分辨率按日期。** 官方仓库 `Data/readme.md`："LEAN reads financial data from flat files on disk"，压缩为 zip；Tick/Second/Minute：`/data/securityType/marketName/resolution/ticker/date_tradeType.zip`；Hour、Daily：`/data/securityType/marketName/resolution/ticker.zip`。**日是每标的单文件；秒/分钟/tick 才按日期。** [QuantConnect/Lean Data/readme.md](https://github.com/QuantConnect/Lean/blob/master/Data/readme.md)
- **Zipline：每次 ingest 是不可变时间版本。** ingest 写入 `$ZIPLINE_ROOT/data/<bundle>` 下「以当前日期命名的子目录」，旧 ingestions 可保留；`--bundle-timestamp` 取不晚于该时间戳的最近一次 ingestion；`zipline clean` 支持 `--before/--after/--keep-last`；ingest 中途失败不会写出不完整 bundle。当前分支命令为 `ingest`/`clean`；`clean-db` 与旧版「daily bundle 按年下载」未核实。[bundles.rst](https://github.com/stefan-jansen/zipline-reloaded/blob/main/docs/source/bundles.rst)
- **Zipline writer 的追加/替换语义。** `minute_bar_writer.write` 每次调用追加 bars 并保留已写数据；重叠抛 `BcolzMinuteOverlappingData`。`daily_bar_writer.write` 原文："Each call to the daily writer replaces the entire table. Supply all assets and dates that should remain available in one call; repeated calls do not append." **同一 bundle 中 minute 可增量追加，但 daily 是整表替换。** [同上](https://github.com/stefan-jansen/zipline-reloaded/blob/main/docs/source/bundles.rst)
- **Qlib：按 instrument 分目录，按字段分二进制文件。** `scripts/dump_bin.py`：根下 `calendars/day.txt`、`instruments/all.txt`（symbol、start_datetime、end_datetime）、`features/<instrument>/<field>.<freq>.bin`；数据以 numpy float32 小端写 `.bin`。**可按 instrument/field 读单文件，也有统一交易日历与证券生命周期表。** [dump_bin.py](https://github.com/microsoft/qlib/blob/main/scripts/dump_bin.py)、[Qlib 官方数据文档](https://qlib.readthedocs.io/en/latest/component/data.html)
- **Qlib：全量写入带日期索引，更新是二进制尾追加。** ALL_MODE 或文件不存在时写 `hstack([date_index, field])`；UPDATE_MODE 且文件已存在时以 `open("ab")` 仅追加字段值。**追加前如何处理重复日期/半写文件未核实，不能据此声称幂等或崩溃安全。** [dump_bin.py](https://github.com/microsoft/qlib/blob/main/scripts/dump_bin.py)
- **NautilusTrader：按类型/标识/时间跨度 Parquet 分文件。** `ParquetDataCatalog`：文件命名 `{start_timestamp}_{end_timestamp}.parquet`；一次 writer 调用的数据须属同一 identity 且按 `ts_init` 排序。**既有每个 instrument 的目录分区，也有该 instrument 内的起止时间区间文件分区。** [NautilusTrader Data Catalog](https://nautilustrader.io/docs/latest/concepts/data/catalog/)
- **NautilusTrader：重叠写与写回覆盖。** "By default, overlapping writes raise an `OSError` to maintain data integrity"；仅确认有意重叠时才用 `skip_disjoint_check=True`。写回 catalog 时失败和中间响应跳过；带 record limit、源 schema 或未注册 catalog 的请求拒绝。**catalog 是否内建文件哈希校验：未核实。** [同上](https://nautilustrader.io/docs/latest/concepts/data/catalog/)

## 6. 增量/幂等与对账：数据库事务、HTTP 条件请求、429、退避、幂等键

- **DuckDB 主键/唯一约束。** PK/UNIQUE 限定列集合在表内至多一行；重复插入抛 `Constraint Error: Duplicate key … violates primary key/unique constraint`。每个 PK/UNIQUE 自动建 ART 索引。[DuckDB 1.4 LTS Constraints](https://duckdb.org/docs/1.4/sql/constraints)
- **DuckDB upsert 原文。** `ON CONFLICT DO NOTHING` 忽略冲突、保留旧行；`INSERT OR IGNORE` 是等价短语法。`ON CONFLICT DO UPDATE SET …` 使 INSERT 变 UPDATE，`EXCLUDED` 指向待插入元组，可加 WHERE。`INSERT OR REPLACE INTO …` 是 `DO UPDATE SET c1=EXCLUDED.c1,…` 的短语法。**键幂等依赖显式 PK/UNIQUE 与冲突子句；「OR REPLACE」是更新冲突行，不是先删整表。** [DuckDB 1.4 INSERT](https://duckdb.org/docs/1.4/sql/statements/insert)
- **DuckDB 单写者/多读者。** 官方 Concurrency：两种模式——(1) 一个进程可读写；(2) 多进程可只读，但无进程可写。单进程内多写线程用 MVCC+乐观并发；追加永不冲突，不同行子集可并行更新；两线程同时改同一行，后者报冲突。多进程写「不是主要设计目标」，需应用级跨进程锁。DuckDB 为批量操作优化，"executing many small transactions is not a primary design goal"。[DuckDB 1.4 Concurrency](https://duckdb.org/docs/1.4/connect/concurrency)
- **DuckDB 事务/隔离。** 支持 ACID；隔离级别为快照隔离，"Transactions that violate this isolation level are aborted." [DuckDB 1.4 Transactions](https://duckdb.org/docs/1.4/sql/statements/transactions)
- **HTTP 条件请求原文。** RFC 9110 §8.8.3：ETag 是响应给出的当前所选表示的不透明 validator。§13.1.2 `If-None-Match` 使请求以「没有当前表示或 ETag 不匹配所列任一」为条件；比较 MUST 用弱比较；服务器匹配时 GET/HEAD 回 304，其他方法回 412。§13.1.3 `If-Modified-Since`；同时有 `If-None-Match` 时 MUST 忽略 `If-Modified-Since`。 [RFC 9110 §8.8.3](https://www.rfc-editor.org/rfc/rfc9110.html#section-8.8.3)、[§13.1.2](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.1.2)、[§13.1.3](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.1.3)
- **429 与 Retry-After 规范。** RFC 6585 §4：429 "indicates that the user has sent too many requests in a given amount of time"；响应表示 SHOULD 解释条件，MAY 带 Retry-After；429 响应 MUST NOT 被缓存。RFC 9110 §10.2.3：Retry-After 值可为 HTTP-date 或非负十进制整数秒。**429 本身不要求 Retry-After；未给出时必须按响应语义与本地退避处理。** [RFC 6585 §4](https://www.rfc-editor.org/rfc/rfc6585.html#section-4)、[RFC 9110 §10.2.3](https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3)
- **退避抖动文章是一手。** AWS 官方 Architecture Blog（Marc Brooker，2015-03-04；2023-05 更新称多数 AWS SDK 已把 exponential backoff and jitter 做进 retry behavior）。比较 "Full Jitter"、"Equal Jitter"、"Decorrelated Jitter"。**性质：官方工程博客/实现依据，不是 RFC 或合同规范。** [Exponential Backoff and Jitter｜AWS Architecture Blog](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/)
- **`Idempotency-Key` 现状。** IETF HTTPAPI WG Active Internet-Draft `draft-ietf-httpapi-idempotency-key-header-09`（2026-11-21 发布、2027-05-25 到期；IESG state "I-D Exists"），**不是 RFC**。定义：客户端生成唯一值以识别同一请求的后续重试；key MUST 唯一且 MUST NOT 用不同 payload 重用；文档明确一般客户端事先不能假定服务器会尊重 Idempotency-Key。[IETF Datatracker](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/)

## 7. 数据完整性、Parquet 校验、DuckDB WAL/恢复

- **Parquet 官方 checksum 范围。** 格式规范 README："Pages of all kinds can be individually checksummed… standard CRC32 algorithm… on the serialized binary representation of a page (not including the page header itself)"。**page checksum 是页级 CRC32、不覆盖 page header，也不等同整文件哈希。** [Apache Parquet Format README·Checksumming](https://github.com/apache/parquet-format/blob/master/README.md)
- **Parquet footer 与损坏边界。** 官方 "Error recovery"：File Metadata 损坏则文件丢失；Column Metadata 损坏则相应 column chunk 丢失；page header 损坏则该 chunk 剩余页丢失；更小 row groups 更有韧性。**未加密 Parquet 独立 footer CRC 字段未核实。** [同上](https://github.com/apache/parquet-format/blob/master/README.md)
- **DuckDB CHECKPOINT 与 WAL 原文。** "The `CHECKPOINT` statement synchronizes data in the write-ahead log (WAL) to the database data file"；自动 checkpoint 基于 WAL 大小（默认阈值 16.0 MiB）。**进程崩溃后 WAL 自动重放、部分页损坏恢复边界的逐字契约未核实；checkpoint 不等同备份。** [DuckDB 1.4 CHECKPOINT](https://duckdb.org/docs/1.4/sql/statements/checkpoint)、[DuckDB 1.4 Configuration](https://duckdb.org/docs/1.4/configuration/overview)
- **可用的官方文件级校验实例。** 同花顺 dump 示例按 manifest SHA-256、row_count、业务键唯一性、复权口径校验；Nautilus 文档明确重叠写默认报错与部分写入跳过规则、footer-only 读上限。

## 8. 可直接引用的规范与使用条款

- **Tushare 数据服务协议（非商业个人查看许可）。**「本服务…给予您一项个人的、不可转让的、非商业用途的、可撤销的、有期限及非排他性的许可…仅可为非商业目的使用，并仅可用作个人查看使用。」禁止转让/出租/借用/分享账号；不保证数据准确性、完备性、及时性。[Tushare数据服务协议](https://tushare.pro/document/1?doc_id=405)
- **同花顺仓库许可与数据再分发条款须分开。** 仓库 MIT 只覆盖软件；API 数据商业使用、缓存、再分发条款未核实；不能把 MIT 当然推出数据可再分发。[Financial-API README](https://github.com/Hithink-Tech-Org/Financial-API)
- **上交所官网法律声明：非商业浏览/下载；以出售牟利的使用须书面许可。**「未经…书面许可，任何机构或者个人不得以向他人出售牟利为目的，使用本网站的任何内容。」[上海证券交易所·法律声明](https://www.sse.com.cn/home/legal/)
- **交易所行情许可存在独立的展示/非展示分类。** 上证所信息网络 Level-2 行情页列「展示许可」「非展示许可」「许可公示」「产品价格」；具体许可合同原文未逐条取得。深交所许可页访问 404，授权主体与再分发边界原文未核实。[上证所信息网络·上证所Level-2行情](http://www.sseinfo.com/services/assortment/level2/)

### 未核实总清单

同花顺账户具体 RPS/日次数与 `Retry-After` 承诺；同花顺数据商业/再分发合同条款；Tushare 日线明确最早日历年、`limit` 默认值/稳定排序、限流提示字面模板；Tushare 服务协议逐字「不得再分发」条款；AkShare 新浪限流及新浪日线分段实现；Baostock 单次行数/QPS/封禁阈值；LEAN `SubscriptionDataConfig` 字段级行为与自动分片；Zipline `clean-db` 与原版按年下载；Qlib update 追加的重复/半写校验；Nautilus 文件哈希校验；Parquet 普通文件 footer CRC；DuckDB FORCE CHECKPOINT 实际行为与崩溃后 WAL 重放契约；深交所/上证所信息网络完整许可合同原文。
