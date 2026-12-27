# Strategy Lab `.slreport` / `.slpack` 传输与可复现性:一手标准调研(wayfinder #143 研究票)

- 调研日期:2026-12-27(Asia/Shanghai);调研人:sync-repro-package-refs(fresh context)
- 范围:为决策票 #143 提供可复现交换包、签名/加密、数据许可与确定性归档的**一手规范事实**。不写入生产代码、不做产品决策。
- 背景:#141 已定义只读 `.slreport`(确定性 ZIP 清单 + 冻结派生报告/静态图,离线 HTML 查看,不含 raw OHLCV)与本地完整 `.slpack`(含原始 bars,显式 LOCAL),manifest 有逐文件 SHA-256/根哈希/版本/指纹,且已明确「哈希不宣称作者签名;无账号/公开链接/权限撤销/到期」。
- 每节结构:事实 → 对我们的意义 → 局限/反例。所有访问日期均为 2026-12-27。

## 1. RO-Crate(研究数据打包规范)

### 事实

- 官方站点 [researchobject.org/ro-crate](https://www.researchobject.org/ro-crate/):RO-Crate 是「用轻量方法打包研究数据及其元数据」的社区规范。最新正式版本为 **RO-Crate 1.3**(Recommendation,发布于 2026-06-22,perma­link `https://w3id.org/ro/crate/1.3`);前一稳定版为 **1.2**(2025-06-04,`https://w3id.org/ro/crate/1.2`)。两版元数据文档均为 `ro-crate-metadata.json`(JSON-LD)加可选 `ro-crate-preview.html`([1.3 index](https://www.researchobject.org/ro-crate/specification/1.3/index.html))。
- 核心结构([1.3 structure](https://www.researchobject.org/ro-crate/specification/1.3/structure.html)):
  - **Attached RO-Crate Package**:目录(RO-Crate Root)内放 `ro-crate-metadata.json`,文件引用为相对 URI;可打包为 ZIP、BagIt、OCFL。
  - **Detached RO-Crate Package**:独立元数据文档,所有 Data Entity 均为绝对 URI(Web-based Data Entity),文件名建议 `${prefix}-ro-crate-metadata.json`。
- Root Data Entity 必填/建议字段([1.3 root-data-entity](https://www.researchobject.org/ro-crate/specification/1.3/root-data-entity.html)):`@type: Dataset`、`@id`(建议 `./` 或绝对 URI)、`name`、`description`、`datePublished`(ISO 8601,至少精确到日)、`license`(链接 CreativeWork 上下文实体,或文字说明)。
- **许可随对象传播**:Data Entity 若与 crate 根许可不同,**SHOULD** 自带 `license` 属性指向 CreativeWork;元数据文件许可可与数据许可分离(常见模式:metadata CC0、数据 CC-BY)([1.3 contextual-entities#licensing](https://www.researchobject.org/ro-crate/specification/1.3/contextual-entities.html))。
- **RO-Crate 本身不内置逐文件校验和清单**:规范明说元数据文档「**not necessarily an exhaustive manifest**」,而是设计为与「do have full inventories / manifest and integrity checks, e.g. by using checksums, such as BagIt and OCFL」的方案兼容([structure.md L205](https://github.com/ResearchObject/ro-crate/blob/main/docs/_specification/1.3/structure.md));其对完整性校验的标准答案是外挂 BagIt(RFC 8493)。
- 1.3 附录([implementation-notes](https://www.researchobject.org/ro-crate/specification/1.3/appendix/implementation-notes.html))给出 BagIt 组合的具体做法:
  - `bagit.txt` 固定两行(BagIt-Version: 1.0 / Tag-File-Character-Encoding: UTF-8);
  - `manifest-sha512.txt` 列出 `data/` 下**所有** payload 文件校验和(BagIt 1.0 要求支持 SHA-256/SHA-512,建议默认 SHA-512;[RFC 8493 §2.4](https://www.rfc-editor.org/rfc/rfc8493.html));
  - `tagmanifest-sha512.txt` 对 manifest 自身做校验和,RECOMMENDED;
  - 关键警告:**「BagIt manifest 检测 bit rot 与意外损坏,**不提供防蓄意篡改证明,因为恶意者可以一并更新校验和」**;防篡改需 `gpg --detach-sign` 等附加措施加安全密钥交换/信任网络。
- 检索约定(Signposting/content negotiation)只用于 crate 的发现与分发,与完整性无关。

### 对我们的意义

- `.slreport`/`.slpack` 的「manifest 逐文件 SHA-256 + 根哈希 + 版本 + 指纹」与 RO-Crate 生态的分层完全同构:描述层(JSON 元数据)+ 完整性层(BagIt 式 manifest)。#141 的定位与社区先例一致,不孤立。
- 「许可字段在 Root 与 Data Entity 两级各自声明、缺省不自动外发」正是 RO-Crate 的标准模式,可作为 `.slreport` 冻结派生报告附许可标记的参照。
- RO-Crate 证明了「清单哈希 ≠ 签名」是规范作者自己写明的事实,支持 #141 的表述。

### 局限/反例

- RO-Crate 无撤销/过期概念,与 #141 相同;其「可引用性」靠外部 DOI/Zenodo 等仓库机制,不是包格式能力。
- BagIt 建议 SHA-512 而我们用 SHA-256;两者均为 RFC 8493 允许的算法,但若要和 BagIt 工具链互操作需注意默认值差异。
- RO-Crate 的 JSON-LD 序列化未规定规范化;确定字节级可复现需自定规则(见 §6)。

## 2. Frictionless Data Package(v2)

### 事实

- 官方标准 [datapackage.org/standard/data-package/](https://datapackage.org/standard/data-package/)(页面标注 v2 current,2026-08-25 更新):
  - 包结构:目录 + `datapackage.json`(descriptor),数据文件本地打包或远程 URL 或内联 data;
  - descriptor `MUST` 有 `resources`(≥1),`SHOULD` 有 `name`、`id`、`licenses`、`profile`;
  - `id` 保留给全局唯一标识(示例给 UUID 与 DOI);规范层面无法验证全局唯一性,「consumers using the id property MUST ensure identifiers are globally unique」;
  - `version` SHOULD 符合 SemVer;`created` MUST 符合 RFC 3339。
- **许可字段定义**([data-package#licenses](https://datapackage.org/standard/data-package/)):数组,每项 MUST 有 `name`(Open Definition license ID)和/或 `path`(URL 或相对 POSIX 路径),MAY 有 `title`。规范原文明确:**「This property is not legally binding and does not guarantee the package is licensed under the terms defined in this property.」**
- **资源级校验和**([data-resource#hash](https://datapackage.org/standard/data-resource/)):`hash` 字段默认 MD5,其他算法用小写算法名前缀,例 `"sha256:..."`(官方示例只示范 sha1 前缀;文档未定义哈希字段的可信语义,仅作完整性校验)。
- **许可继承**:「If not specified the resource inherits from the data package」——资源未声明许可时继承包级许可;没有"unknown 默认不外发"的表述,这是与 RO-Crate 的差异点。
- v2 标准新增的 `sources`(原始来源)字段与 `contributors` 分离,`creator` 角色仅指"制作/维护包",不等于数据原作者。

### 对我们的意义

- `licenses`/`name`+`path`+`title` 三元组和「许可可按资源声明、未声明则继承包级」是现成的字段设计;可直接借鉴进 `.slreport`/`.slpack` 的 manifest 许可条目。
- 「licenses 属性不具法律约束力」的官方表述支持我们把许可当作**标签/路由信息**而非法律声明,同时在导出策略上采取比 Frictionless 更保守的「未知不外发」。
- 资源 `hash` 带 `algo:` 前缀的写法与我们的 `sha256:` 指纹格式一致,社区先例充分。

### 局限/反例

- Frictionless 的哈希默认 MD5、字段为 SHOULD 非 MUST,完整性强度弱于 #141(我们要求逐文件 SHA-256 MUST)。
- 其许可继承语义(缺省继承)与我们想要的「未知许可默认不外发」相反;只能取其字段结构,不能取其缺省策略。
- v2 生态工具链以表格数据(CSV/JSON)为中心,对二进制大文件与"冻结 HTML 报告"这种产物无现成 profile。

## 3. in-toto / DSSE(证明与分离签名)

### 事实

- in-toto Attestation Framework([github.com/in-toto/attestation](https://github.com/in-toto/attestation))三层结构:Statement(`_type: https://in-toto.io/Statement/v1`、`subject[]` 含 `name` + `digest {algorithm: hex}`、`predicateType`、`predicate`)([statement.md](https://github.com/in-toto/attestation/blob/main/spec/v1/statement.md))。
  - **subject 仅按 digest 匹配**("Subject artifacts are matched purely by digest");subjects 假定为 immutable。
  - README 声明「框架仍在开发中」,工具链成熟度有限。
- in-toto 1.0.0 规范([in-toto-spec.md](https://github.com/in-toto/specification/blob/master/in-toto-spec.md),2023-06-02):
  - Link metadata 含 `command`、`materials`(输入文件→hash dict)、`products`(输出文件→hash dict)、`byproducts`(stdout/stderr/return-value,**默认验证不检查**)、`environment`;
  - 哈希对象格式 `{"sha256": HASH, ...}`;artifacts 以 ARTIFACT_NAME(通常路径)为键;
  - **明确非目标**:「in-toto's artifact integrity guarantee is based on bit-for-bit equivalence of artifact contents. in-toto does not record or verify any accompanying artifact metadata such as file permissions and timestamps.」
  - **不防重放**:「in-toto inherently does not protect against attackers replaying older, as-yet unexpired layouts」,推荐 TUF 做信任引导;
  - 信任根:layout 由 project owner 的密钥签名;「Apart from the layout key, the client is never required to retrieve and provide keys for verification」。
- DSSE([github.com/secure-systems-lab/dsse](https://github.com/secure-systems-lab/dsse)):
  - 签名定义 `SIGNATURE = Sign(PAE(UTF8(PAYLOAD_TYPE), SERIALIZED_BODY))`,PAE(Pre-Authentication Encoding)= `"DSSEv1" + SP + LEN(type) + SP + type + SP + LEN(body) + SP + body`;
  - **签名只针对 SERIALIZED_BODY 字节,不重解析信封**(强制 same-bytes 验证以避免漏洞);
  - KEYID 是**未认证提示**,MUST NOT 用于安全决策;
  - 多签 `(t,n)`:至少 t 个唯一受信公钥通过验证才有效;
  - Sign() 算法不限定。

### 对我们的意义

- 「签名对摘要、不对文件」的标准做法是 DSSE:对**序列化后的声明字节**做 PAE 签名,而非对原始 ZIP 签名——这正好解耦「作者签名」与「包内容哈希」:#141 已把哈希当作内容指纹,未来若要加作者证明,可对 manifest/根哈希文件单独做 detached 签名,不动包格式。
- in-toto 的 materials/products 模型与 Strategy Lab 的「策略 spec(输入)→ 回测 run(过程)→ 报告(输出)」链路同构;`{"sha256": ...}` 哈希对象格式可直接复用。
- 「bit-for-bit 等价才算完整性、不验证文件元数据(权限/时间戳)」为 `.slreport` 的"确定性 ZIP"验收标准提供了精确表述:清单哈希只锁内容,不锁 ZIP 元数据。
- in-toto 官方承认不防 layout 重放,与我们「无撤销/过期」的现状一致——撤销要么引入外部信任基础设施,要么接受这个限制并明示。

### 局限/反例

- in-toto/DSSE 的信任模型需要**受信公钥分发**(TUF/信任根),这正是 #141 目前没有、#143 若要撤销/过期就必须补上的部分;没有它,签名只能证明「某私钥签过」,不能证明「该私钥属于谁、现在是否仍受信」。
- Statement subject 匹配"purely by digest, regardless of content type"意味着跨内容类型混淆需靠 predicate 层自律。
- in-toto 框架自身声明 under development,生产引入需自担工具链风险。

## 4. Ed25519 / minisign / age / OpenPGP(签名与加密工具)

### 事实

- **Ed25519 确定性**:RFC 8032 §8.2「**EdDSA signatures are deterministic. This protects against attacks arising from signing with bad randomness**」;签名算法(§5.1.6)中 nonce r = SHA-512(prefix || M),完全由私钥与消息决定,不依赖每次签名的新随机数;验证也确定性。§8.4 指出 Ed25519/Ed448 因校验 S < l 而**不可锻铸(non-malleable)**([RFC 8032](https://www.rfc-editor.org/rfc/rfc8032.html))。
- **minisign**(jedisct1/minisign,最新 release 2.0.1,2026-12-08):
  - 默认密钥改为 **SLH-DSA**(FIPS 205,抗量子),`-E` 生成 Ed25519 密钥对(`minisign.pub`/`minisign2.pub` 双文件共存);0.12 及更早版本不能验 SLH-DSA 签名([README](https://github.com/jedisct1/minisign))。
  - 签名文件四行:untrusted comment(可任意改)、base64 签名、**trusted comment(改动即验签失败,可承载文件名/时间戳/资源 ID/版本号以防降级)**、global signature。man page 原文:「Trusted comments are crucial for describing what has been signed, in addition to merely confirming that a signature exists.」([manpage.md](https://github.com/jedisct1/minisign/blob/master/src/manpage.md))
  - 源码确认默认对文件做 BLAKE2b(`crypto_generichash`)预哈希再签,即签名对象是摘要,不是全文件([src/minisign.c](https://github.com/jedisct1/minisign/blob/master/src/minisign.c));`-H` 要求验签时签名必须为预哈希格式。
  - 密钥模型:单公钥即信任根,无 PKI、无撤销、无到期;`-P pubkey` 直接内联公钥。
- **age**(FiloSottile/age,格式规范 [age-encryption.org/v1](https://age-encryption.org/v1)):
  - 是**加密**格式,不是签名格式:README 与规范全文无任何签名/发送方认证能力;「age files are binary and not malleable」指 AEAD 完整性,不是作者身份([README](https://github.com/FiloSottile/age))。
  - 规范要素:file key 16 字节 CSPRNG、header 含 recipient stanzas + HMAC-SHA-256 MAC、payload 用 ChaCha20-Poly1305 按 64KiB STREAM 分块;v1 已加入 ML-KEM768-X25519(X-Wing)后量子 recipient;SSH 公钥 recipient 为便利功能且**嵌入公钥标签、牺牲匿名性**;
  - 官方警告 SSH 密钥「might not be protected long-term, since they are revokable when used only for authentication」;
  - 密钥无撤销、无到期机制;age-inspect 可不解密查看 recipient 类型与 payload 大小。
- **OpenPGP**(RFC 9580,2024):
  - 有完整的 Key Revocation Signature(0x20)、Subkey Revocation(0x28)、Certification Revocation(0x30)与 Key Expiration Time 子包;有 0x40 Timestamp Signature 类型([RFC 9580](https://www.rfc-editor.org/rfc/rfc9580.html));
  - 信任模型仍由实现定义(web of trust / 直接信任),规范本身不强制;
  - 复杂度显著高于 minisign/age,密钥管理成本高。

### 对我们的意义

- **Ed25519 签名是确定性的**:#143 若做作者证明,同一私钥+同一摘要必然产生同一签名,可纳入确定性构建(哈希链/根哈希可复现),不会因重签而漂移。
- **minisign 的 trusted comment 是把"被签对象是什么"(策略 ID、run ID、时间、版本)绑定进签名的标准机制**,恰好补上「哈希不宣称作者签名」之外的语义层;detached `.minisig` 文件与包解耦,与 DSSE 思路一致。
- **多层签名/设备信任不需要 PKI**:minisign(单公钥指纹)与 DSSE 多签(t-of-n 公钥集合)都证明"信任可以是显式公钥清单"而非证书链。#141 的设备公钥指纹可复用为受信公钥集。
- **age 与签名彻底分离**:若 `.slpack` 要加密传输,age 是密钥/recipient 模型最小的选择;但其"recipient 能解密"不等于"接收方可验证来源",两者必须组合使用(age 加密 + minisign/DSSE 签名)。
- 签名≠身份认证、≠可信时间戳:OpenPGP 的 Timestamp Signature 与 RFC 3161 TSA 都能提供时间证据,但 #143 的本地/自托管场景引入 TSA 成本高且引入第三方信任根,与「无账号/无外部依赖」冲突,不推荐。

### 局限/反例

- minisign 2.x 默认 SLH-DSA 签名较大、验签慢;若生态对齐旧版工具需 `-E` Ed25519。
- Ed25519 不抗量子(minisign README 明示引入 SLH-DSA 的动机);age 的 X25519 recipient 同理,官方已建议迁移 PQ 密钥并警告旧密钥加密文件可能被追溯解密。
- age 加密大 `.slpack` 时按 64KiB 分块流式处理,内存友好但无随机访问验证语义(必须从头验证)。
- OpenPGP 的撤销/到期是**格式能力**,没有分发与策略执行仍形同虚设;引入它不自动解决 #143 的问题。

## 5. W3C PROV-O(来源与许可传播的最小模型)

### 事实

- [PROV-O](https://www.w3.org/TR/prov-o/)(W3C Recommendation,2013-04-30,稳定且广泛实现):
  - 起点三元组:`prov:Entity`、`prov:Activity`、`prov:Agent`;核心谓词 `prov:wasGeneratedBy`、`prov:wasDerivedFrom`、`prov:wasAttributedTo`、`prov:used`、`prov:wasAssociatedWith`;
  - 扩展层含 `prov:hadPrimarySource`、`prov:wasRevisionOf`、`prov:wasQuotedFrom`、`prov:specializationOf`/`prov:alternateOf`;
  - Bundle 可对"证明本身"做来源(provenance of provenance)。
- RO-Crate 的 provenance 章([1.3 provenance](https://www.researchobject.org/ro-crate/specification/1.3/provenance.html))**不用 PROV-O 词汇**,而用 schema.org 的 `CreateAction`/`UpdateAction` + `instrument`(软件/设备)+ `object`(输入)+ `result`(输出)+ `agent`(人/组织)建模;软件带 `version`(取自 `tool --version`)。
- PROV-O 本身**不含许可属性**;许可与权限传播在 RO-Crate 中由 schema.org `license`/`copyrightHolder` 承担(见 §1)。

### 对我们的意义

- 支撑「许可随对象传播、未知默认不外发」所需的最小模型其实很薄:每个对象需要(1)来源指针(`hadPrimarySource` 或 RO-Crate 的 `contentUrl`/`sources`),(2)许可声明(schema.org `license` 实体),(3)生成活动(`wasGeneratedBy`/CreateAction)用于把"谁在何时用哪个工具生成"绑定到对象。三者都不需要完整 PROV 闭包。
- `.slreport` 的冻结派生报告 = derivation + 生成动作 + 输入指纹,可用 3-4 个谓词讲清,无需引入 PROV-O 全集。

### 局限/反例

- PROV-O 是纯本体,RDF 序列化不利于人读与字节级可复现;若采用需固定为 JSON-LD 并自定规范化规则(见 §6)。
- "未知许可默认不外发"是**策略**而非任何上述规范的内在属性;RO-Crate/Frictionless 都只提供字段,不提供强制执行。

## 6. 确定性:RFC 8785 JCS 与 ZIP 规范化

### 事实

- **RFC 8785 JSON Canonicalization Scheme**([rfc-editor.org/rfc/rfc8785.html](https://www.rfc-editor.org/rfc/rfc8785.html),Informational,2020-06):
  - 输入 MUST 为 I-JSON(RFC 7493)子集:无重复属性名、字符串必须是合法 Unicode、数字必须是 IEEE 754 双精度可表示(超出者 RECOMMENDED 转字符串)、**NaN/Infinity 必须报错**;
  - 序列化规则:无空白;字面量小写;字符串转义按 ECMAScript(控制字符小写 `\u`,预设 `\b\t\n\f\r`,`\` `"` 转义,其余原样;**lone surrogate 必须报错**);数字按 ECMAScript `JSON.stringify`(Appendix B 提供边界值表);
  - 属性排序:递归按**属性名原始(未转义)形式**的 **UTF-16 code unit 序**排序(数组元素顺序不变);非 ASCII 键名按 UTF-8/UTF-32 排序会得到不同结果,规范明示这与 UTF-16 序不兼容,只有键全为 7-bit ASCII 时可互换;
  - 最终输出 UTF-8;JCS **不做 Unicode Normalization**("all components involved in a scheme depending on JCS MUST preserve Unicode string data 'as is'")。
- **ZIP 确定性**:
  - PKWARE APPNOTE 6.3.11(2026-11-06,PRELIMINARY)([APPNOTE.TXT](https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT)):local/central header 各含 `last mod file time`(2 字节)/`last mod file date`(2 字节)、`extra field length`、`file comment length`、`external file attributes`;**4.3.3 明确「Files MAY be stored in arbitrary order within a ZIP file」**;CRC-32 是强制完整性(4.1.5),但对蓄意篡改无防护;extra field 可携带 Unix 多重时间戳(创建/修改/访问)、UID/GID、扩展属性。
  - reproducible-builds.org 官方指导([docs/archives](https://reproducible-builds.org/docs/archives/)):
    - 时间戳:`touch --date="@${SOURCE_DATE_EPOCH}"` 后 `zip -r`;或 tar 用 `--mtime` + `--clamp-mtime`;
    - 排序:ZIP 无内建排序,须先 `find | LC_ALL=C sort` 再打包(tar 用 `--sort=name`);
    - **ZIP extra fields:官方推荐 `--no-extra`/`-X` 不写这些字段**,并建议解压时 `TZ=UTC`;
    - 权限与属主:统一固定值(tar `--owner=0 --group=0 --numeric-owner`);
    - 压缩:Deflate 输出字节稳定(固定级别),但不同 zlib 版本可能差异;`git archive` 官方确认不保证确定性输出。
  - **SOURCE_DATE_EPOCH 规范**(rev 1.2,2026-09-23,[spec](https://reproducible-builds.org/specs/source-date-epoch/)):UNIX 秒数、MUST 可复现且仅取决于源码、SHOULD 设为源最后修改时间、构建过程 MUST 用它替代"当前时间"、可作"确定性意图"的信号;Python `zipfile.writestr` 自 **3.14 起**尊重该变量(此前 `writestr` 对字符串名默认当前时间)([zipfile docs](https://docs.python.org/3/library/zipfile.html))。
  - Reproducible Builds 定义([docs/definition](https://reproducible-builds.org/docs/definition/)):「给定相同源码、构建环境与指令,**任何一方**能逐位重建全部指定 artifacts;验证即逐位比较,通常用密码学哈希」。
- in-toto/BagIt 均只校验内容哈希,不校验 ZIP 元数据(见 §1/§3)。

### 对我们的意义

- 若 `.slreport` 的 JSON 要字节级可复现(重打包同一 run 得同一 ZIP),**RFC 8785 是现成的规范化方案**:属性按 UTF-16 code unit 排序 + I-JSON 约束 + 无空白。注意 Strategy Lab 字段全为 ASCII 键时排序无歧义。
- ZIP 层的易错点清单(官方文档逐条给出):条目顺序(MUST 自行排序)、每个条目的 mod time(固定为 run 时间或 SOURCE_DATE_EPOCH)、extra fields(禁写)、external attributes(固定)、注释(禁用)、压缩级别(固定)。#141 若已做这些,与社区最佳实践对齐;若未全做,这是核对表。
- 「确定性」的验收定义就用 Reproducible Builds 的话:**任何人重打包得逐位相同文件**,比对用 SHA-256。`.slreport` 声称"确定性 ZIP"应满足此定义。
- Python zipfile 在 3.14 之前 `writestr` 默认写当前时间——若 Strategy Lab 用 Python 打包且未显式固定 `date_time`,这是最常见的不可复现来源。

### 局限/反例

- RFC 8785 是 Informational 而非 Standards Track,实现间在数字边缘值(1e21、-0)上仍需严格按 Appendix B 验证;
- 键名含非 ASCII(如中文列名)时,UTF-16 排序与直觉的码点排序不同,若 manifest 键可能本地化需统一规则并测试;
- JCS 不做 Unicode Normalization,若同一字符串有 NFC/NFD 两种形态,哈希不同——生成端必须固定单一形态;
- ZIP 的 Deflate 字节流跨 zlib 版本并非保证一致;若要跨机器复现同一 ZIP 字节,需固定压缩器版本或全部 `ZIP_STORED`(存而不压),后者体积换确定性;
- `strict_timestamps=False` 会把 1980 前时间戳钳到 1980-01-01,源头数据早于此日期会产生静默钳制。

## 7. 汇总对照表(决策要点)

| 关注点 | 社区先例 | 对 #143 的直接启示 |
| --- | --- | --- |
| 逐文件哈希清单 | BagIt(RFC 8493,SHA-512 默认)、Frictionless(`hash` SHOULD) | #141 的 MUST 逐文件 SHA-256 强于两者先例,站得住 |
| 哈希证明什么 | BagIt 明示「不防蓄意篡改」;in-toto 只做 bit-for-bit 内容等价 | 与 #141「哈希不宣称作者签名」表述一致,有规范背书 |
| 作者证明与内容哈希解耦 | DSSE 签 SERIALIZED_BODY;minisign 签预哈希 + trusted comment | 加签名时对 manifest/根哈希做 detached 签名,不改包格式 |
| 撤销/过期 | in-toto 明示不防重放;OpenPGP 有格式能力但需信任分发;age/minisign 无 | 无外部信任根则撤销/过期无法强制执行,只能显式放弃或引入 TUF/密钥清单 |
| 多层/设备信任 | DSSE t-of-n;minisign 公钥指纹;均无 PKI | 设备公钥指纹集 + t-of-n 是无 PKI 的可行方案 |
| 许可传播 | RO-Crate license 实体两级声明;Frictionless licenses+继承 | 字段结构可抄;缺省策略须自定义(未知不外发) |
| 加密与签名分离 | age(加密)、minisign(签名)正交 | `.slpack` 加密用 age 不解决来源,需与签名组合 |
| JSON 规范化 | RFC 8785(UTF-16 键排序、I-JSON、无空白) | manifest 若需字节级可复现,JCS 是标准答案 |
| ZIP 确定性 | reproducible-builds 检查表 + SOURCE_DATE_EPOCH | 排序/时间/extra/权限/压缩五项固定;Python zipfile ≥3.14 才自动遵守 |
| 时间戳/RFC 3161 | TSA 引入第三方信任根 | 本票场景成本高、与无账号定位冲突,不建议引入 |

## 8. 主要来源清单(全部于 2026-12-27 访问)

- RO-Crate 1.3 spec:<https://www.researchobject.org/ro-crate/specification/1.3/index.html>(及 structure/root-data-entity/contextual-entities/data-entities/provenance/appendix 各章;GitHub 源 <https://github.com/ResearchObject/ro-crate>)
- Frictionless Data Package v2 / Data Resource:<https://datapackage.org/standard/data-package/>、<https://datapackage.org/standard/data-resource/>
- in-toto Attestation v1 Statement:<https://github.com/in-toto/attestation/blob/main/spec/v1/statement.md>
- in-toto Specification 1.0.0:<https://github.com/in-toto/specification/blob/master/in-toto-spec.md>
- DSSE 协议:<https://github.com/secure-systems-lab/dsse/blob/master/protocol.md>
- RFC 8032(EdDSA):<https://www.rfc-editor.org/rfc/rfc8032.html>
- minisign(README / manpage / src/minisign.c,tag 2.0.1):<https://github.com/jedisct1/minisign>
- age v1 规范:<https://age-encryption.org/v1>;仓库 README:<https://github.com/FiloSottile/age>
- RFC 9580(OpenPGP):<https://www.rfc-editor.org/rfc/rfc9580.html>
- W3C PROV-O:<https://www.w3.org/TR/prov-o/>
- RFC 8785(JCS):<https://www.rfc-editor.org/rfc/rfc8785.html>
- PKWARE APPNOTE 6.3.11:<https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT>
- RFC 8493(BagIt 1.0):<https://www.rfc-editor.org/rfc/rfc8493.html>
- reproducible-builds.org:archives 指导 <https://reproducible-builds.org/docs/archives/>、definitions <https://reproducible-builds.org/docs/definition/>、SOURCE_DATE_EPOCH <https://reproducible-builds.org/specs/source-date-epoch/>
- Python zipfile 文档:<https://docs.python.org/3/library/zipfile.html>
- RFC 3161(TSP,仅作成本参照):<https://www.rfc-editor.org/rfc/rfc3161.html>

## 9. 未核实项(诚实清单)

- **RO-Crate 1.3 的「发布日期 2026-06-22」与部分细节**取自官网页面;1.3 相对 1.2 的实质变更(除 Bioschemas 命名空间迁移与 schema.org v30.0 升级外)未逐字比对全文,changelog 附录已读但未穷尽交叉验证。
- **minisign 2.0.1 的 SLH-DSA 具体参数集**(如 SLH-DSA-SHA2-128s 与否)未从源码确认;仅确认默认算法族为 FIPS 205 且 Ed25519 经 `-E` 可用。
- **minisign 签名文件第一行 base64 的精确字节布局**(keynum/algorithm 字节序)未逐字节核对格式文档;仅从 man page 与源码哈希调用确认「预哈希 + trusted comment 受签名保护」两事实。
- **age 生态工具对 ML-KEM recipient 的实际互操作覆盖**(rage/typage 对 `age1pq` 的支持版本)未逐一验证,仅采信规范与 README。
- **ACM Artifact Badging 各级别(available/evaluated/reproduced)的现行措辞**:ACM 官网对本自动化抓取返回 403,Wayback 亦被限流;未取得可引用原文,故正文未引用 ACM 任何定义。
- **NASEM《Reproducibility and Replicability in Science》(2019)报告正文**:NAP 站点被 reCAPTCHA 拦截,未能读到原文;「computational reproducibility = same data+code 得一致结果」的常见转述未做一手核实,故未作为依据写入正文。
- **Sigstore/Rekor**:overview 与 security model 页已读(ephemeral key + OIDC 身份 + transparency log + short-lived cert 免撤销),但因需要 OIDC 提供方与公共日志,与 #141 的本地/无账号前提冲突,正文未展开;其「不保证清单:OIDC/Fulcio 被攻破时的检测依赖第三方监控」已注明。
- **OCFL(Oxford Common File Layout)确定性细节**仅在 RO-Crate structure 中被提及为兼容方案,未读 OCFL 规范原文。
- **PKWARE APPNOTE 6.3.11 为 PRELIMINARY 状态**,其新加条目(如 0x9903 占位)与 6.3.10 的差异未逐条核对。
