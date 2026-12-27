# dsh-copilot-strategy 本地优先同步 / 设备身份 / E2EE / 自托管：一手事实参考

- 票号：wayfinder #143（研究输入，不是产品决策）
- 访问日期：**2026-12-27（Asia/Shanghai）**，全部链接均为当日抓取
- 方法：只取一手来源（厂商官方文档、规范正文、官方仓库 README/源码文档）。凡抓取失败、页面为占位符、或只看到搜索摘要的，在正文标注「未核实」并列入第 9 节。
- 本文只记录**事实 → 可借鉴机制 → 边界/不照搬处**，不写 Rust 代码、不建议换数据库、不改生产代码。

---

## 0. 与本仓库现状的接口（先声明假设，避免误读）

以下是本票的既有前提（来自任务描述，不来自外部来源）：本地优先；Rust 领域内核 + 本机 DuckDB 为权威存储；不可变策略版本与回测报告；可选同步、只读分享、自托管入口。

外部事实只用于回答「这些机制在真实产品里怎么落地、代价是什么」，不反过来规定我们的架构。

---

## 1. 内容寻址的不可变对象 + 可移动引用（Git 对象模型）

### 事实

- Git 对象以其内容寻址：对象 = `type + 空格 + 字节长度 + NUL + 内容`，对该串取 SHA-1 得到对象名；落盘路径是 `.git/objects/<前2字符>/<后38字符>`，内容 zlib 压缩。三种主对象是 blob（文件内容）、tree（目录快照，条目含 mode/type/hash/name）、commit（指向顶层 tree、父提交、作者/提交者与消息）。—— <https://git-scm.com/book/en/v2/Git-Internals-Git-Objects>
- 引用（refs）是**可变的**简单指针，文件里存一个 commit 的 SHA-1；分支即「指向某条工作线头部的引用」，官方推荐用 `git update-ref` 而不是直接改文件。`HEAD` 通常是对分支的**符号引用**（`ref: refs/heads/master`），detached HEAD 时才直接存对象名。—— <https://git-scm.com/book/en/v2/Git-Internals-Git-References>
- annotated tag 是第四种对象：包含 tagger、日期、消息，指向某个 commit，「像分支引用但永不移动」。`refs/remotes/*` 是只读书签，记录「上次通信时远端分支在哪」。—— 同上
- 设计后果（可推导、非文档原文）：对象一旦写入即不可变，历史只能追加；「当前状态」由可变的 ref 表达；对象图按指针可达性遍历，共享未变更子树自动去重。

### 可借鉴机制

1. **两层分离**：不可变内容层（内容哈希命名、纯追加、只读）与可变指针层（"当前版本是哪个"）。策略版本、回测报告作为不可变记录时，只需要「记录 id → 内容哈希」的映射表，不需要在记录内部做冲突合并。
2. **内容哈希 = 完整性校验**：读取时重算哈希比对，能同时覆盖「磁盘损坏」与「同步对端给了错内容」两种故障，不需要额外签名体系即可做本地自检。
3. **tag 式冻结**：给某次回测/某个策略版本一个永不移动的名字，正好对应「审计引用」。

### 边界 / 不照搬处

- Git 的 SHA-1 只为兼容而保留；新系统应用 SHA-256（Syncthing 已用 SHA-256，见 2.1）。不要为了「像 Git」而选弱哈希。
- Git 的 ref 更新依赖「最后写入者赢 + 必要时人工 merge」；它**不保证**多端并发时 ref 自动收敛。若我们允许多设备同时推进「当前版本」，就要自己定义裁决规则（见第 3 节 CRDT 的代价）。
- Git 的对象库需要 GC/repack 才有空间效率；只抄「append-only」而抄不到 repack，长期会无限增长。

---

## 2. Syncthing：设备身份、配对、选择性同步、加密不受信设备

Syncthing 是「设备直连、无中心账号」的成熟参考，且官方文档把设计取舍写得很直白。

### 2.1 设备身份与连接建立

- 设备 ID 是**证书 DER 的 SHA-256**，base32 编码（52 字符 → 补齐到 280 bit 再截断），去掉 `=` 填充后每 4 个字符组加校验位，最终以 8 组短横线展示（如 `MFZWI3D-BONSGYC-...`）。即「device ID 就是 key ID」。—— <https://docs.syncthing.net/dev/device-ids.html>
- 密钥：当前为 **256 bit Ed25519**（v2.0.0 起；此前 384 bit ECDSA、更早 3072 bit RSA）。私钥 `key.pem` + 自签证书 `cert.pem`；自签不提供额外安全性，只是让密钥能用于标准 TLS 握手。—— 同上；配置文件位置与 `cert.pem`/`key.pem` 说明见 <https://docs.syncthing.net/users/config.html>
- 握手后**必须**依次校验：① 由对端证书重算 device ID；② 排除「自己」或「已有活跃连接」的重复；③ device ID 必须出现在本机配置中，否则断开；④ 证书 `CommonName` 默认必须是 `syncthing`（自定义证书时可改）；⑤ 全通过才接受连接。—— <https://docs.syncthing.net/dev/device-ids.html>
- **配对是双向的**：官方原文「Two devices will only connect and talk to each other if they are both configured with each other's device ID. Since the configuration must be mutual for a connection to happen, device IDs don't need to be kept secret.」—— <https://docs.syncthing.net/intro/getting-started.html>
- 传输保护：「All device to device traffic is protected by TLS」，且「the certificate fingerprint of each device is compared to a preset list of acceptable devices at connection establishment」；同步连接基于 **TLS 1.2 或 TLS 1.3**。—— <https://docs.syncthing.net/users/security.html>
- 已知泄漏面（官方自述）：global discovery 默认开启，每 30 分钟上报 device ID + 外部端口，运维方能把 device ID 映射到 IP、推断谁和谁相连；local discovery 默认开启，局域网内可旁路获知 device ID；relay 会知道两端 device ID（但数据仍加密）；Web GUI 默认只监听本机。—— 同上
- 私钥/配置被拿走即可冒充该设备并访问已同步文件；官方建议丢失设备后立刻在其他设备上撤销其访问。—— 同上

**可借鉴**：把「设备身份」定义为长期公钥的指纹并**在连接建立时双向强制校验**，而不是靠一次性 token 或服务器会话；配对码/ID 可以公开（它不是秘密），秘密只有私钥。

**边界**：Syncthing 的 local discovery 无加密保护，可被同网段伪造公告（官方在 "Problems and Vulnerabilities" 里承认 discovery spoofing，只是后续 TLS 校验会挡住实际连接）。不要用「发现即信任」的模型。

### 2.2 选择性同步（"只同步一部分"到底怎么做）

- Syncthing 没有「按需拉取」的通用选择性同步；等价能力是 **ignore 模式**：`.stignore` 放在共享文件夹根目录，模式相对根路径；**第一个匹配的模式决定去留**；`.stignore` 本身永不同步；文件必须 UTF-8；支持 `*`、`**`、`?`、`[]`、`{}`、`/`（仅根）、`!`（否定）、`(?i)` 大小写不敏感、`(?d)` 允许为删除父目录而删除该文件、`#include` 引入其他模式文件；`#escape=\` 可切换转义字符（Windows 用 `|`）。—— <https://docs.syncthing.net/users/ignoring.rst>
- 目录模式结尾带 `/` 只匹配目录内容、不匹配目录本身。—— 同上
- 文件夹类型三态：`sendreceive`（默认）、`sendonly`（忽略来自其他设备的变更，可 "Override Changes" 强制覆盖集群）、`receiveonly`（应用并再分发集群变更，但本地改动不外传；本地改动后会出现 "Revert Local Changes"；本地改动再被集群改动时冲突以**集群版本**胜出，且冲突副本不外传）。—— <https://docs.syncthing.net/users/foldertypes.rst>
- `device.autoAcceptFolders`：为 true 时，对端分享的文件夹自动在默认路径创建并同步（标签冲突则用 folder ID，再冲突才提示手工接受）。`device.untrusted`：标记为不受信设备，**禁止**与其共享任何未加密数据。`configuration.remoteIgnoredDevice`：被忽略设备的连接尝试只写日志、永不出现在 GUI。`folder.ignoreDelete`：让本机假装看不到删除指令——官方标注 "highly discouraged - use at your own risk"。`folder.maxConflicts` 默认 `10`，`-1` 无限，`0` 完全关闭冲突副本。—— <https://docs.syncthing.net/users/config.html>

**可借鉴**：选择性同步在产品上要么做成「对端永不下发」的白/黑名单（对称契约），要么做成「本地不落盘」；Syncthing 选了前者并明确「第一个匹配即定」，这样规则是确定性的、不需要两端协商。Obsidian 的对应做法见 4.3。

**边界**：`ignoreDelete` 这类「假删除」会让两端模型永久分歧，Syncthing 自己都警告。我们的不可变记录不需要删除语义，正好绕开这个坑；但**一旦引入「隐藏/归档」状态**，就会重新遇到同一问题。

### 2.3 冲突与版本保留

- 冲突检测：同一文件在两台设备被修改且内容确实不同时，一方被重命名为 `<filename>.sync-conflict-<date>-<time>-<modifiedBy>.<ext>`；**修改时间较旧的一方被标记为冲突副本**；修改时间相同则「device ID 前 63 bit 较大的一方」被标为冲突副本；修改 vs 删除的冲突若删除胜出，也会生成冲突副本。冲突副本之后被当普通文件处理并继续传播。—— <https://docs.syncthing.net/users/syncing.html>
- 版本控制有四种策略：`trashcan`（移入 `.stversions`，同名覆盖）、`simple`（保留 N 个时间戳版本）、`staggered`（1 小时内每 30 秒留最旧一个、1 天内每小时、30 天内每天、之后每周，直到 `maxAge` 天，`0` 表示永久）、`external`（调用外部命令，`%FOLDER_PATH%`/`%FILE_PATH%` 作为独立参数传入，禁止 `sh -c` 包裹）。默认**不保留**任何旧版本。**关键限制：版本控制只对「从其他设备收到的变更」生效；本机自己修改不会也不能归档旧版本。**—— <https://docs.syncthing.net/users/versioning.html>

**可借鉴**：「冲突副本」而不是静默覆盖——把不可自动裁决的情况变成用户可见的**新文件**，且副本本身参与同步（官方解释：冲突在一台设备上被发现并解决，但对其他设备同样是冲突，无法判断哪个更"好"）。我们的不可变记录天然免疫此类冲突（同 id 同内容），只有当「同一策略的两个不同父版本被同时推进」时才有等价问题。

**边界**：`.stversions` 必须与数据同分区（跨分区 move 会失败）；`cleanupIntervalS` 上限一年。备份/版本目录若放网络盘，Syncthing 的做法不 cover 一致性。

### 2.4 加密不受信设备（"服务器/中转不可读"的落地范式）

官方标注 **beta / testing only**，但技术构造写得很完整，是「端到端加密 + 不可信中转」的最佳一手样本。

- 威胁模型：不受信设备**不能**看到文件数据、文件/目录/symlink 名与目标、mtime/权限/修改历史（version vector）；**能看到**文件大小（精确到 1 KB 左右）、以及「哪些块何时被改」（同步机制必需）。并且不受信设备**不能**在未被检测的情况下修改/删除/引入数据。—— <https://docs.syncthing.net/specs/untrusted.html>
- 密钥派生与加密（摘自规范）：
  - 用户输入 = folder ID（短字符串）+ password；`folderKey = scrypt.Key(password, "syncthing" + folderID)`，32 字节。
  - 文件名：`encryptedFilename = AES-SIV(filename, folderKey)`（32 字节 key → AES-128/"AES-SIV-256"），base32 后按位置插入斜杠变成合法路径。
  - 文件密钥：`fileKey = HKDF(SHA256, folderKey+filename, salt: "syncthing", info: nil)`。
  - 块哈希：`AES-SIV(blockHash, fileKey)`；数据块：`nonce + AEAD.Seal(block, nonce, fileKey)`（该页 AEAD 名称在抓取结果中显示为占位符，见第 9 节）。
  - 原始 `FileInfo`（protobuf）加密后附在假 `FileInfo` 上；不受信端收到元数据时**总是解密并使用原件**，解不开即视为协议错误、断开连接——因此只有可信设备创建的元数据会被接受。
  - 口令一致性校验：`passwordToken = AES-SIV("syncthing" + folderID, folderKey)` 放进 Cluster Config；不受信端只比较 token 即可确认所有对端使用同一口令，而它自己不知道口令。
- 目录结构：不受信端不复制明文层级；加密文件名整体编码后再切成多层目录（首/三段字符后插斜杠，之后每 200 字符），以避免单目录文件过多。—— <https://docs.syncthing.net/users/untrusted.html>
- 工程取舍（官方 Caveats）：为防止跨文件比较，**块不能跨文件复用**；重命名文件在不端信设备上会退化为「删除旧文件 + 重传新文件」；大文件局部改动仍只传变化的块。块最小请求 1024 字节（末块不足则随机填充）。—— 同上
- 恢复路径：`syncthing decrypt --to <dest> --password <pw> <encrypted-folder>`，只能在可信设备上执行。—— 同上

**可借鉴（对「可选同步 + 自托管入口」最直接）**：

1. **口令 → folder key → 逐文件 key → 逐块 nonce** 的两级派生，让「一个共享口令」既能加密全部内容，又能让每个文件独立换 key；口令本身永不离开客户端。
2. **passwordToken 技巧**：中转方只需验证「大家用同一口令」，不需要知道口令。这是"服务端只做路由"的最小可行证明。
3. **明确写死泄漏面**（大小、变更时机），而不是宣称「全隐藏」。这是可审计的产品声明方式。
4. **恢复必须能在离线状态下进行**（加密的原始元数据随文件走），否则「服务端丢了 = 数据没了」。

**边界 / 不照搬**：

- 该功能是 beta；块不可跨文件复用的代价（重命名/复制放大流量）在「大量小报告文件」场景会很明显。
- 它保护的是「不受信存储节点」，**不保护**「不受信客户端」：能连上并持有口令的客户端就是可信端。
- 文件大小与变更时机泄漏无法消除；若我们的回测报告大小本身敏感，需要在产品文案里承认。

---

## 3. CRDT 的代价：为什么不可变记录不需要全量 CRDT

三条官方材料足以界定「什么时候必须上 CRDT、什么时候不该上」。

### 3.1 Automerge

- 并发修改列表/文本：保留所有插入与删除；同位置并发插入在所有节点上顺序一致。
- **唯一无法自动裁决的情形**：并发更新同一对象上的同一属性（或同一 list 索引）。此时 Automerge 选一个「赢家」，并保证**所有节点选同一个**；其他值不丢失，被放进 conflicts 对象，可用 `Automerge.getConflicts(doc, 'x')` 读出（含赢家与输家，键是操作内部 ID）。
- 语义是 **LWW + multi-value register 的组合**：默认读 `doc.foo` 得 LWW 语义，`getConflicts` 得 multi-value 语义；再次赋值即视为冲突已解决、冲突消失。
- **"last writer wins" 依据的是操作内部 ID（counter + actorId），不是墙上时钟**；冲突按 counter 排序，counter 相同才用 actorId 破平。—— <https://automerge.org/docs/reference/documents/conflicts/>

### 3.2 Yjs

- 文档变更编码为二进制 update；官方原文：**"Document updates are commutative, associative, and idempotent. This means that you can apply them in any order and multiple times."**
- 状态向量（state vector）记录「每个客户端下一个期望的 clock」，等价于「各客户端已产生多少修改」；同步时可整包交换，也可用对端 state vector 只算差量（`encodeStateAsUpdate(doc, targetStateVector)`）；`diffUpdate` 可在不加载文档的情况下算差量。
- 代价：`mergeUpdates` **"only merges document updates and doesn't garbage-collect deleted content. You still need to load the document to a Y.Doc to reduce the document size."**—— <https://docs.yjs.dev/api/document-updates>

### 3.3 cr-sqlite

- 定位是「SQLite 的多主复制」：v1 走 **history-free CRDT**——「Keeps no history / only keeps the current state」「Automatically handles merge conflicts. **No options for manual merging**」；表是 grow-only set 或 observe-remove set 变体，行是「列名 → 列 CRDT」的 map，列可为 counter / fractional index / last-write-wins。
- 现状（README 自述）：LWW、fractional index、observe-remove set 可用；**multi-value register、RGA 仍未实现**（列为 future iterations）；counter 与富文本 CRDT「still being implemented」。
- Approach 2（causal event log，可自定义冲突策略、可 fork 数据）**"To be implemented in v2"**，且「much more write heavy and much more space intensive」。
- 性能自述：写入 CRR 比普通 SQLite 表慢 **2.5x**，读同速。—— <https://github.com/vlcn-io/cr-sqlite>（README，main 分支）

### 可借鉴机制（结论性事实组合）

1. **不可变、按 id 寻址的记录不需要 CRDT**：CRDT 存在的理由是「同一逻辑单元被并发改写」。策略版本/回测报告一旦「同 id ⇒ 同内容」，多端合并退化为集合并集（幂等 + 交换），这正是 Yjs 说的 commutative/associative/idempotent，但不需要任何 CRDT 运行时。
2. **需要 CRDT 的只有可变的"设置类"元数据**（当前选中的策略、通知偏好、分享链接配置）。这一层用 LWW 寄存器通常够用，但必须像 Automerge 一样明确：**平局靠确定性 tie-break（actorId/设备 ID），而不是时钟**。
3. **保留"输家"**：Automerge 把被覆盖值留在 conflicts 里，而不是丢弃。对可审计产品，这是「不静默丢用户输入」的最低要求。
4. **history-free 的代价要提前认账**：cr-sqlite v1 明确没有历史、没有手工合并；这对审计型产品是硬伤。若需要「谁在什么时候改了什么」，就不能选 history-free 模型。

### 边界 / 不照搬

- 不要因为「本地优先」就默认引入 CRDT 库：cr-sqlite 写入 2.5x 变慢、Approach 2 尚未实现、multi-value register 缺失，都是现成反例。
- Yjs 的 update 日志不 GC；长期运行的本地库必须自己定义 compact/快照策略。
- Automerge 的 LWW 基于 op ID（counter + actorId），**不是**「最后同步到服务器的人赢」。任何"以服务器时钟为准"的实现都是另一个模型。

---

## 4. Obsidian Sync：E2EE 的可用性边界、设备与密钥、分享与撤销

选它是因为：官方文档罕见地**主动列出自己的加密取舍**，且产品形态（本地优先 + 可选托管同步 + 分享）与目标产品最接近。

### 4.1 两种加密模式与密钥归属

- 新建 remote vault 时二选一：**End-to-end encryption（默认）**——需要用户自己保存加密口令，「no one — not even the Obsidian team — can access your notes」；**Standard encryption**——密钥由 Obsidian 管理，用于传输与服务器静态保护。
- 明确写出：口令丢失 ⇒ 数据「remains encrypted and unusable forever」，官方无法恢复，也无法帮忙解任何加密数据；补救办法是**全量重建**（先在主设备做完整备份 → 各设备 Disconnect → 新建 remote vault → 再逐台连接）。
- **本地 vault 不被加密**（用户自己的选择只影响 remote vault）。—— <https://github.com/obsidianmd/obsidian-help/blob/master/en/Obsidian%20Sync/Security%20and%20privacy.md>（渲染页 <https://obsidian.md/help/sync/security>）
- 加密套件自述：KDF = **scrypt with salt**；算法 = **AES-256-GCM**。—— 同上

### 4.2 官方承认的三个取舍（对"E2EE 到底保护什么"最有价值）

1. **确定性文件哈希加密**：相同内容 + 相同 key + 相同 salt ⇒ 服务器上得到相同加密哈希，用于去重与省流量。代价：若服务器被攻破、且攻击者另有办法诱导用户上传特定文件，就能做「确认攻击」（判断某文件是否曾上传过）。—— 同上
2. **路径与内容之间没有密码学绑定**：部分元数据**不是** E2EE——哪个设备上传/删除、何时上传、以及「加密路径 ↔ 加密内容」的映射对服务器可读（它靠这些路由变更、算版本历史、保持设备同步）。若服务器被攻破，攻击者可以篡改映射，使某段密文被投递到另一个路径；明文不会泄露，但**完整性/位置绑定不成立**。—— 同上
3. 由此可推出（非原文）：E2EE 保护的是**机密性**，不等于保护**完整性语义**；要防「投递错位」必须自己做 AAD 绑定（age 的 header MAC 与逐块 nonce 属同类机制，见 6.1）。

### 4.3 选择性同步（与 Syncthing 的对称契约不同）

- 默认开启 selective sync 的仅四类：Images / Audio / Videos / PDFs；其他类型需手动打开 `Sync all other types`。可按文件夹排除（Excluded folders）。
- **已同步过的文件被加入排除列表，不会从 remote vault 移除**（官方原文 "Excluded files remain in remote vault"）——即「排除」只影响后续，不做回收。
- 永远不同步：以 `.` 开头的隐藏文件/目录（例外：`.obsidian` 配置目录会同步）；File recovery 快照（存放于 global settings）。
- **Sync 设置本身不同步**：设备专属，每台设备单独配置；conflict resolution 也是设备专属，官方用醒目框写 "This setting must be configured separately on each device."—— <https://github.com/obsidianmd/obsidian-help/blob/master/en/Obsidian%20Sync/Sync%20settings%20and%20selective%20syncing.md>（<https://obsidian.md/help/sync/settings>）

### 4.4 冲突处理

- 两档策略（Obsidian 1.9.7 起）：**Automatically merge（默认）**——把多设备改动合并进同一文件，「saves all edits, but it may sometimes create duplicate text or formatting problems. You will need to fix these manually」；**Create conflict file**——生成 `original-note-name (Conflicted copy device-name YYYYMMDDHHMM).md`，冲突文件保留「检测到冲突那台设备」的改动，原文件保留远端版本。
- 设置与插件 JSON 的冲突则**按 key 合并**：本地 JSON 的键覆盖在远端 JSON 之上。
- 离线越久冲突越多；Sync log 可过滤 "Merge Conflicts"。—— <https://github.com/obsidianmd/obsidian-help/blob/master/en/Obsidian%20Sync/Troubleshoot%20Obsidian%20Sync.md>

### 4.5 版本历史与保留期

- 版本历史保留期随套餐：Standard **1 个月**、Plus **12 个月**；附件旧版本只保留 **两周**。
- 能力面：单文件「Open version history」查看/还原；**已删除或重命名**的文件也有历史（Sync 设置里 Deleted files → View → Restore，恢复到原路径）；支持批量还原。
- 另有**设置版本历史**（vault configuration 的 View/Restore），改完需重载或重启生效。
- 与远端存储的关系：版本历史与附件**计入**账户总存储；超限时 Sync 停止同步并提示 prune；「目前没有直接删除 remote vault 中特定文件的快速方法」，因为附件在版本历史里保留最多两周。—— <https://github.com/obsidianmd/obsidian-help/blob/master/en/Obsidian%20Sync/Version%20history.md>、<https://github.com/obsidianmd/obsidian-help/blob/master/en/Obsidian%20Sync/Plans%20and%20storage%20limits.md>

### 4.6 分享与撤销（关键边界）

- shared vault：所有协作者**必须持有有效 Sync 订阅**；若 vault 是 E2EE，协作者设置时必须输入加密口令。
- 成员管理只有两件事：**Invite user（按邮箱）**与 **Remove user**。
- 权限：「Fine-grained permissions are not supported yet. All collaborators receive the same permissions as the vault owner, with one exception: only the vault owner can invite collaborators.」
- 不支持同一文件的实时协同编辑（无光标共享，改动同步后才可见）；共享 vault 上限 **20 人**。—— <https://github.com/obsidianmd/obsidian-help/blob/master/en/Obsidian%20Sync/Collaborate%20on%20a%20shared%20vault.md>（<https://obsidian.md/help/sync/collaborate>）

**可借鉴**：

1. 「E2EE 用**共享口令**做成员资格」的简单模型（谁有口令谁能解），代价是**无法真正撤销已下载的副本**——Remove user 只能停掉后续访问。这与第 8 节的撤销边界一致，应在产品文案中写清。
2. 版本历史按**时间**而非按**数量**保留，且附件更短；这是可运营的默认值。
3. 「排除 ≠ 删除」必须显式告知，否则用户会以为内容已从远端消失。

**边界 / 不照搬**：

- 全协作者同权限 + 仅 owner 可邀请：对「团队自托管」够用，但不满足只读分享的差异化诉求（我们若要「只读分享」就必须自己做权限层）。
- 共享口令模型与「按成员换 key」不兼容：真撤销要做 key rotation + 重新封装（见 8）。
- Obsidian 未公开其密钥封装/恢复的完整细节（只有算法声明与"可验证"博客），**不要**把它的实现当成规范照抄。

---

## 5. 设备配对与"人可验证"：Noise、SAS、设备 ID 的关系

### 5.1 Noise Protocol Framework（Revision 34）

- `XX` 模式（3 条消息）：
  ```
  XX:
    -> e
    <- e, ee, s, es
    -> s, se
  ```
- 官方评价：「The **XX** pattern is the most generically useful, since it supports **mutual authentication** and transmission of static public keys.」
- 握手哈希 `h` 覆盖全部握手数据；库可在握手完成后通过 `GetHandshakeHash()` 暴露给应用，用于「签名握手哈希，或与口令一起哈希，得到带 channel binding 的认证 token（token 不能被接收方用于另一个会话）」。
- 安全注意：channel binding 应使用握手哈希 `h` 而**不是** `ck`；prologue / `h` 的哈希碰撞会导致 transcript collision 攻击，必须用抗碰撞哈希。
- **Noise 规范全文没有 SAS/短认证字符串的定义**（全文 grep `SAS` / `short authentication string` 均为 0 命中）。—— <https://noiseprotocol.org/noise.html>

**可借鉴**：`XX` 提供「双方静态公钥互认 + 前向保密」，但**不提供人可验证性**。要防中间人，必须在应用层加一步用户参与的比较（SAS 或指纹），这一步不能指望 Noise 给。

**边界**：`XX` 的第一条消息只带 `e`（发起方身份尚未认证），故第一条消息的 payload 只能得到「弱前向保密」语义（规范 7.5/7.7 对 payload 安全属性有分级）。不要把首包当可信数据。

### 5.2 Matrix 的 SAS（spec 正文，可直接当协议模板）

- 前提：验证**必须有带外信道**，否则只能信任 homeserver 管理员。验证可用于「同用户不同设备」（to-device 消息）与「不同用户」（房间消息）。
- 核心是 ZRTP 式**哈希承诺**：先发起 DH 的一方先发自己 DH 份额的哈希，**收到对方份额后才发自己的**份额，因此攻击者只有一次尝试机会；「if we verify n bits, then an attacker has a 1 in 2^n chance of success」——40 bit ≈ 1/10^12。
- 流程（关键步骤逐条）：`m.key.verification.request` → `ready` → `start`（声明 method `m.sas.v1`）→ 应答方创建临时 Curve25519 密钥对并回 `accept`（内含其公钥的哈希承诺）→ 请求方存下承诺，创建自己的临时密钥对并发 `m.key.verification.key`（只发公钥）→ 应答方回自己的 `m.key.verification.key` → 请求方**校验承诺**是否匹配 → 双方 ECDH → 各自派生并显示 SAS（`decimal`：3 个 0–8191 的数；`emoji`：按官方 emoji 表）→ 用户互相比较并确认一致 → 双方对「要验证的密钥」与「按字典序排序的 key ID 列表」计算 MAC（`hkdf-hmac-sha256.v2`，HKDF info 含 `MATRIX_KEY_VERIFICATION_MAC` + 双方 user/device ID）并互发 `m.key.verification.mac` → 比对通过后互发 `m.key.verification.done`。
- 失败原因码显式区分：`m.mismatched_commitment`（承诺不匹配）、`m.mismatched_sas`（用户说 SAS 不一致）。—— <https://github.com/matrix-org/matrix-spec/blob/main/content/client-server-api/modules/end_to_end_encryption.md>（渲染页 <https://spec.matrix.org>）

**可借鉴**：承诺随机数 + 只验 40 bit + 用户比较，是「低成本抗 MITM」的标准解；错误码要区分「协议失败」与「用户说不一样」，否则无法审计。

**边界**：SAS 只证明「两台设备间这条通道没有被中间人」；不证明「这台设备现在仍属于那个人」。长期信任需要另外的签名/交叉签名层。

### 5.3 设备 ID 的可读性（Syncthing 自述的 UX 难题）

- 「Long Device IDs are Painful」：52 字符 base32 需要电话/短信传递，而且**两边都要输一次**。
- 官方列出的改进方向：短 ID + 全 ID 确认（"You entered MFZWI3; I found and connected to a device with the ID …, please confirm"）；或「短 ID + 带外一次性 PIN，双方在首次连接时验证对方知道正确 PIN 才接受」。—— <https://docs.syncthing.net/dev/device-ids.html>

**可借鉴**：配对 UX 的标准配方 = 短码（人可读）+ 全指纹（可核对）+ 首次连接时双向确认；不要只给一串长哈希。

---

## 6. 加密文件格式与传输：age v1、TLS 1.3 / rustls

### 6.1 age v1（C2SP 规范，稳定性最好、最适合做"备份文件"）

- 结构：文本头（version 行 + 一个或多个 recipient stanza + `--- ` 后的 header MAC）+ 二进制 payload。
- **file key**：128 bit（16 字节）CSPRNG，**每文件必须新生成、绝不复用**。
- **header MAC**：`HMAC-SHA-256`，覆盖 `---` 之前的整个 header；MAC key = `HKDF-SHA-256(ikm = file key, salt = empty, info = "header")`；输出 43 个 base64 字符。
- **payload**：16 字节 CSPRNG nonce；`payload key = HKDF-SHA-256(ikm = file key, salt = nonce, info = "payload")`；按 **64 KiB** 分块，每块 ChaCha20-Poly1305，12 字节 nonce = 11 字节大端块计数器 + 末字节 `0x01`（最后一块）/`0x00`（其余）；最后一块可短但**不得为空**（除非整体为空）。
- 流式解密**必须**在 EOF 时未成功解出 final chunk 就报错；可按块 seek，但「相对文件尾 seek」必须先解密并验证最后一块；**payload 不得在不重新加密为新文件（新 nonce）的情况下被修改**。
- **X25519 recipient**：identity = 32 字节 CSPRNG；每 stanza/每文件新的 ephemeral secret；`salt = ephemeral share || recipient`，`info = "age-encryption.org/v1/X25519"`，`wrap key = HKDF-SHA-256(shared secret, salt, info)`，`body = ChaCha20-Poly1305(wrap key, file key)`，**nonce 固定为 12 个 0x00**。校验要求：只处理首参数为 `X25519` 的 stanza；参数数必须为 2；第二参数必须是 32 字节的**规范 base64**；解密前必须检查 body 长度恰为 32（防 partitioning oracle）；共享密钥全 0x00 必须中止。
- **scrypt recipient**（口令模式）：3 个参数（`scrypt` / 16 字节 base64 salt / 以 10 为底的工作因子指数，必须是 `^[1-9][0-9]*$` 无前导零的十进制）；`wrap key = scrypt(N = work factor, r = 8, p = 1, dkLen = 32, S = "age-encryption.org/v1/scrypt" || salt, P = passphrase)`；body 必须恰 32 字节；实现应对工作因子设上限；**scrypt stanza 若存在，必须是 header 中唯一的 stanza**（不得与其他 scrypt 或其他类型混用），否则必须拒绝。
- 规范现已含 PQ 类型（`mlkem768x25519`，HPKE SealBase + HKDF-SHA256 + ChaCha20Poly1305），并明确「同一文件 SHOULD NOT 同时加密给 PQ 与非 PQ 收件人」。—— <https://github.com/C2SP/C2SP/blob/main/age.md>（<https://age-encryption.org/v1>、<https://c2sp.org/age>）

**可借鉴（加密备份格式）**：

1. 明文唯一秘密 = `file key`；收件人只负责**封装/解封 file key**，因此「多收件人」= 多个 stanza，各自独立封装同一个 key——加人不需要重加密内容。
2. 流式 + 逐块认证 + 显式"最后一块"标记：能在不可信存储上检测截断（truncation），这比"整文件一个 MAC"强。
3. 明确的拒绝规则（参数个数、规范 base64、body 长度、全 0 共享密钥）是防降级/防 oracle 的最小集合，值得照抄成校验清单。
4. `age` 文件可只读分享：拿到文件的人不需要任何服务账号。

**边界**：age 是**文件级**格式，不含文件名/元数据加密（文件名不在保护范围），也不含"多文件目录"语义——目录级加密要自己设计（Syncthing 2.4 是现成参考）。scrypt stanza 独占 header 的规则意味着「口令 + 公钥双模式」在同一文件里不可行。

### 6.2 TLS 1.3 与 rustls

- rustls 官方 README：`Rustls implements TLS1.2 and TLS1.3 for both clients and servers`；设计取向是「requires no configuration to achieve that security, and provides no unsafe features or obsolete cryptography by default」；自 0.24 起构造 `ClientConfig`/`ServerConfig` **必须显式提供** `crypto::CryptoProvider`（一等公民 provider 为 `rustls-aws-lc-rs` 与 `rustls-ring`，前者含 PQ 算法，后者更易构建、不含 PQ）。—— <https://github.com/rustls/rustls>
- rustls.dev 自述：所有协议处理在 100% memory-safe Rust 中；性能在 aws-lc-rs 下优于 OpenSSL/BoringSSL。—— <https://rustls.dev/>
- TLS 1.3 的规范是 **RFC 8446（2018 年 8 月）**；其对前向保密有专门定义段落（"Forward secret with respect to long-term keys"）。—— <https://www.rfc-editor.org/rfc/rfc8446.txt>

**可借鉴**：设备间/客户端到自托管入口的传输层用 TLS 1.3 + 现代 provider 即可，不需要自研传输加密；把"自定义加密"预算全部留给**静态数据与备份**（age 那一层）。

**边界**：TLS 只保护「连接的两端此刻」，不保护「存在服务器上的副本」，也不提供长期可验证的设备身份（需要 pinning/指纹，如 Syncthing 做法）。rustls 0.24+ 忘记传 provider 会直接编译/运行失败，升级时要注意。

---

## 7. DuckDB：单写者、持久化文件、CHECKPOINT/EXPORT 与网络盘

本机 DuckDB 是权威存储，所以这一节只记「会影响正确性的硬约束」。

### 7.1 并发模型（决定"谁能写"）

- **单进程内**两种模式：读写模式（一个进程可读可写）与只读模式（**多个进程可读，任何进程都不可写**，`access_mode = 'READ_ONLY'`）。
- 读写模式下支持多写线程，靠 **MVCC + 乐观并发控制（OCC）**，但都发生在**同一个写进程内**。
- 进程内规则：无写冲突时并发写可成功；**append 永不冲突（即使同表）**；不同表/同表不同子集可并发更新；两线程同时 update/delete 同一行时，**后到的那个失败**，报 `Transaction conflict: cannot update a table that has been altered!`；官方建议直接重跑事务。
- **多进程写原生格式**：只能通过 **Quack 远程协议**（DuckDB 2.0 起为成熟版本，1.5.3 首见）让 DuckDB 变成 client-server；或改用 DuckLake + PostgreSQL catalog 做集中协调。—— <https://duckdb.org/docs/2.0/connect/concurrency.html>
- 文件锁：DuckDB 用文件锁处理并发访问；官方明确警告「Exercise extra caution when accessing a DuckDB database file in a shared directory (e.g., from different operating systems using different file systems or on network attached storage).」—— 同上

**可借鉴**：worker 是唯一写者、且生命周期内独占打开，是与官方模型一致的唯一安全做法；「多设备同时写同一个 .duckdb 文件」不存在受支持路径。

**边界**：只读多进程是受支持的，因此「只读分享/只读打开一份快照」在协议层可行，但前提是**同一份文件**且无写者；跨机器共享目录（NAS/SMB）不在安全承诺内。

### 7.2 磁盘上的文件

- 持久化库产生：`<db 文件名>`、`<db 文件名>.wal`、`<db 文件名>.tmp/`（临时目录，磁盘模式下相对数据库文件）；内存模式则用 `.tmp/`。
- **WAL 语义**：正常退出时 WAL 文件被删除；**崩溃时 WAL 是恢复数据所必需**。—— <https://duckdb.org/docs/2.0/operations_manual/footprint_of_duckdb/files_created_by_duckdb.html>
- 存储格式：自 v0.10 起**向后兼容**（新版本能读旧文件）；**DuckDB 2.0 之前无法读 2.0 格式文件**（v1.0–1.5 写 version 64，2.0 默认写 version 69）；可用 `storage_compatibility_version` 显式指定序列化版本，或走 `EXPORT`/`IMPORT` 迁移。—— <https://duckdb.org/docs/2.0/internals/storage.html>、<https://duckdb.org/docs/2.0/configuration/overview.html>

### 7.3 CHECKPOINT

- `CHECKPOINT` 把 WAL 中的数据同步进数据文件；`CHECKPOINT file_db` 指定库；`FORCE CHECKPOINT` 会**等待**拿到 checkpoint 锁（v1.4 起；v1.4 之前是**中止**进行中的事务）。
- 默认 `CHECKPOINT` 若有任何运行中的事务就**失败**。
- 自动 checkpoint 由 WAL 大小触发；`checkpoint_threshold`（别名 `wal_autocheckpoint`）默认 **16.0 MiB**；`auto_checkpoint_skip_wal_threshold` 默认 **100000**（超过则跳过写 WAL、仅 checkpoint，此时并发提交会被阻塞）。
- 空间回收：checkpoint 只**部分**回收已删行，需相邻 row group 中约 **25%** 行被删；`VACUUM` **不会**触发 delete 的 vacuum，因而不回收空间。—— <https://duckdb.org/docs/2.0/sql/statements/checkpoint.html>、<https://duckdb.org/docs/2.0/configuration/overview.html>

**可借鉴**：把「发布一份可备份/可分享的库」定义为一个显式动作 = `CHECKPOINT`（或 `EXPORT DATABASE`）→ 拷贝 → 校验；不要依赖"进程退出时自然一致"（崩溃路径下 WAL 必须一起带走，否则数据不全）。

**边界**：`CHECKPOINT` 失败于"有运行中事务"是**特性不是 bug**——备份流程必须先让写者空闲或使用 `FORCE`（并接受它等待锁的延迟）。

### 7.4 EXPORT / IMPORT DATABASE（逻辑备份）

- `EXPORT DATABASE 'dir'` 把**全部内容**（含 schema、表、视图、sequence）导出到目录：`schema.sql`、`load.sql`、`t_1.csv … t_n.csv`；可选 `(FORMAT parquet)`、`(FORMAT csv, DELIMITER '|')`、`COMPRESSION zstd`、`ROW_GROUP_SIZE`。
- `IMPORT DATABASE 'dir'`（或 `PRAGMA import_database('dir')`）读回；**必须导入到空库**：`schema.sql` 用的是裸 `CREATE`（无 `OR REPLACE`/`IF NOT EXISTS`），目标库已有同名对象会报 "already exists"。
- 已知缺口：DuckDB 2.0.0 的 export **不包含 trigger**，`COPY FROM DATABASE` 也不复制，需要手工重建。—— <https://duckdb.org/docs/2.0/sql/statements/export.html>

**可借鉴**：`EXPORT DATABASE` 是"跨版本、可读、可 diff"的备份格式；配合 `(FORMAT parquet)` 还能被外部工具直接校验。

**边界**：逻辑导出≠物理一致快照（导出期间若有写入，各表可能来自不同时刻）；且 trigger 会丢。若要"逐字节可复现"，应走 checkpoint + 文件拷贝，或导出一份只读快照。

### 7.5 「BACKUP 命令」现状

- 在官方 docs 仓库中按 `docs/{1.2,1.3,1.4,1.5,2.0}/sql/statements/backup.md`、`connect/backup.md`、`operations_manual/backup.md` 逐一探测，**全部 404**；官方文档里能查到的 `backup` 页面只有 "Backup Extension Repositories"（扩展仓库备份，与数据库备份无关）。—— 探测记录见第 9 节
- 因此「DuckDB 是否有 `BACKUP` 语法」在本次调研范围内**未核实**。可确证的是：官方给出的迁移/保全手段是 `EXPORT`/`IMPORT` 与文件级拷贝 + `CHECKPOINT`。
- 旁证而非可照搬能力：SQLite 官方提供 online backup API（`sqlite3_backup_init/step/finish`），支持在数据库仍在使用时复制内容；DuckDB 文档未见等价的通用在线备份 API（未核实），不能由 SQLite 的能力外推。—— <https://www.sqlite.org/backup.html>

---

## 8. 撤销的真实边界（E2EE 下"移除成员"能做什么）

综合第 2、4、6 节的一手事实，可写出可执行的边界声明：

**能做（停后续访问）**

- 服务端撤销授权：Obsidian 的 Remove user（<https://obsidian.md/help/sync/collaborate>）；Syncthing 的「把设备从配置中删掉/标记忽略」（连接建立时对端 ID 不在预设列表即断开，<https://docs.syncthing.net/dev/device-ids.html>）；Tailscale 的删除设备/暂停用户（删除后该用户无法连接 tailnet、无法加设备、API key 与 auth key 失效，<https://tailscale.com/docs/features/sharing/how-to/offboard>）。
- 过期/时效控制：Tailscale 节点 key **默认 180 天**过期（新 domain），过期后「connections to/from the given endpoint will stop working」，可在 1–180 天范围自定义，也可对单设备关闭过期，tagged 设备默认关闭（<https://tailscale.com/docs/features/access-control/key-expiry>）。Immich 公共链接支持**随机 URL 作为秘密**、过期时间、口令、动作限制（<https://docs.immich.app/features/sharing>）。
- 只读分享的载体：Immich 公开链接（无需账号）；age 文件（谁拿到谁能解，无需服务）；Obsidian shared vault（需订阅 + 口令）。

**不能做（必须承认）**

- **无法收回已下载的副本**：E2EE 下客户端一旦解密落盘，撤销只影响"之后能不能再取"。Obsidian 用共享口令做成员资格，Remove user 之后该用户手上已有明文与口令（<https://obsidian.md/help/sync/collaborate> 只描述"移除访问"，未声称可远程擦除）。
- **无法阻止已持有密钥者对旧密文解密**：除非做 key rotation 并重新封装（age 的"多 recipient stanza 共享同一 file key"意味着**加/减 recipient 必须重写 header、重新封装 file key**，<https://age-encryption.org/v1>）。
- **删除不等于从存储消失**：Obsidian 明确"排除的文件仍留在 remote vault"；附件在版本历史里保留最多两周，官方说"目前没有直接删除 remote vault 中特定文件的快速方法"（<https://obsidian.md/help/sync/settings>、<https://obsidian.md/help/sync/plans>）。
- **服务器可重定向密文**：Obsidian 自述路径与内容之间无密码学绑定，被攻破的服务器可把某段密文投到另一路径（明文不泄，但位置不可信）（<https://obsidian.md/help/sync/security>）。

**建议的落地断言（可作为产品文案/验收项）**

1. 撤销 = 停后续访问 + 记录撤销事件；文案不得写"远程删除"。
2. 需要真撤销（例如成员退出团队）⇒ 生成新 key epoch，新数据用新 key 封装，旧数据标记为旧 epoch；接受"旧 epoch 仍可被原成员解密"的事实，并在 UI 说明。
3. 只读分享用**短期 token + 显式过期时间 + 可选口令**（Immich 范式），并且服务端记录每次访问。

### 8.1 团队身份层：OIDC / OAuth 2.0 的适用位置（可选）

- **事实**：OpenID Connect 1.0 是在 OAuth 2.0 之上的身份层，使客户端能基于 Authorization Server 的认证验证 End-User 身份；ID Token 是携带认证 claims 的安全令牌，客户端校验规则见 OIDC Core §3.1.3.7（含 issuer、audience、过期时间等）。—— <https://openid.net/specs/openid-connect-core-1_0.html>
- **事实**：OAuth 2.0 Security BCP（RFC 9700）要求 public clients 使用 PKCE，authorization servers 必须支持 PKCE。—— <https://www.rfc-editor.org/rfc/rfc9700.txt>
- **可借鉴**：把「团队成员的登录 / SSO / 成员管理」交给 OIDC，把服务端授权（谁能同步哪个团队、什么角色）留在自己的 ACL 层；OIDC 的 `sub` 只作为用户标识，不进入数据加密密钥。
- **边界 / 不照搬**：OIDC 登录态不是设备身份，也不是 E2EE 密钥；撤销 IdP 会话只能阻止「之后通过服务端取数」，不能撤回已下载内容。是否采用 delegated OIDC / 具体出现点属于后续决策，本次未评估 Matrix homeserver 的 delegated OIDC 方案。

---

## 9. 未核实 / 只见到二手摘要的事项

1. **DuckDB 的 `BACKUP` 语法**：官方 docs 仓库多版本路径全部 404（见 7.5）；搜索只出现 "Backup Extension Repositories"。→ 未核实是否存在数据库级 BACKUP 命令。
2. **Syncthing 不受信设备的数据块 AEAD 具体算法**：spec 页该处渲染为占位符（`{{SECRET_…}}`），只能确证 "nonce + AEAD.Seal(block, nonce, fileKey)" 结构与随机 nonce；算法名未核实。
3. **Signal 的链接设备/安全号文档**：`support.signal.org` 返回 **403**（Cloudflare），未能读到正文；仅有搜索摘要。→ 本文不引用其细节。
4. **Immich 删除分享链接的 API 细节**：`api.immich.app/endpoints/shared-links/removeSharedLink` 页面无可读正文；仅从搜索结果看到 `DELETE /shared-links/{id}` 与权限 `sharedLink.delete`。→ 视为"部分核实"。
5. **Tailscale 删除用户后设备的确切处置**（"Machines for deleted users are deleted"）只见搜索摘要，未取到正文段落。→ 部分核实。
6. **Obsidian Sync 的密钥封装/口令验证的具体构造**（除 scrypt + AES-256-GCM 声明外）：官方仅给出算法声明与"可验证"博客链接，未公开格式。→ 未核实，不应照抄。
7. **cr-sqlite 的当前发布状态/成熟度**：只读到 README 自述（main 分支，含 "To be implemented in v2"、写入 2.5x 慢）。未核实其最近 release 时间与生产使用情况。
8. **DuckDB 在网络文件系统上的具体失败模式**：官方只有"exercise extra caution"的定性警告，没有给出 NFS/SMB 下的具体错误或一致性结论。→ 未核实细节。
9. **Noise 的 SAS**：规范全文无 SAS 定义（已核实为"没有"），因此任何"Noise 自带 SAS"的说法都不成立；SAS 必须由应用层实现（Matrix 是现成模板）。

---

## 10. 来源清单（全部为 2026-12-27 抓取）

| # | 主题 | 一手来源 |
|---|---|---|
| 1 | Git 对象模型 / 不可变对象 | <https://git-scm.com/book/en/v2/Git-Internals-Git-Objects> |
| 2 | Git 引用 / 可变指针 | <https://git-scm.com/book/en/v2/Git-Internals-Git-References> |
| 3 | Syncthing 设备 ID / 握手校验 | <https://docs.syncthing.net/dev/device-ids.html> |
| 4 | Syncthing 安全原则 / TLS 1.2–1.3 / 泄漏面 | <https://docs.syncthing.net/users/security.html> |
| 5 | Syncthing 双向配对要求 | <https://docs.syncthing.net/intro/getting-started.html> |
| 6 | Syncthing 冲突处理 / 块校验 / 扫描 | <https://docs.syncthing.net/users/syncing.html> |
| 7 | Syncthing 版本控制策略 | <https://docs.syncthing.net/users/versioning.html> |
| 8 | Syncthing ignore 模式语义 | <https://docs.syncthing.net/users/ignoring.rst>（渲染 <https://docs.syncthing.net/users/ignoring.html>） |
| 9 | Syncthing 文件夹类型 | <https://docs.syncthing.net/users/foldertypes.html> |
| 10 | Syncthing 配置项（autoAcceptFolders/remoteIgnoredDevice/ignoreDelete/maxConflicts/untrusted） | <https://docs.syncthing.net/users/config.html> |
| 11 | Syncthing 不受信设备威胁模型与构造 | <https://docs.syncthing.net/specs/untrusted.html> |
| 12 | Syncthing 不受信设备使用与 caveats | <https://docs.syncthing.net/users/untrusted.html> |
| 13 | Automerge 冲突语义（LWW + multi-value） | <https://automerge.org/docs/reference/documents/conflicts/> |
| 14 | Yjs update 代数性质与 state vector | <https://docs.yjs.dev/api/document-updates> |
| 15 | cr-sqlite history-free CRDT 与现状 | <https://github.com/vlcn-io/cr-sqlite> |
| 16 | Obsidian Sync 加密模式与三个取舍 | <https://github.com/obsidianmd/obsidian-help/blob/master/en/Obsidian%20Sync/Security%20and%20privacy.md>（<https://obsidian.md/help/sync/security>） |
| 17 | Obsidian Sync 选择性同步 / 设备专属设置 | <https://github.com/obsidianmd/obsidian-help/blob/master/en/Obsidian%20Sync/Sync%20settings%20and%20selective%20syncing.md>（<https://obsidian.md/help/sync/settings>） |
| 18 | Obsidian 版本历史保留期 | <https://github.com/obsidianmd/obsidian-help/blob/master/en/Obsidian%20Sync/Version%20history.md> |
| 19 | Obsidian 套餐/存储/不能快速删远端文件 | <https://github.com/obsidianmd/obsidian-help/blob/master/en/Obsidian%20Sync/Plans%20and%20storage%20limits.md> |
| 20 | Obsidian 共享 vault / Remove user / 无细粒度权限 | <https://github.com/obsidianmd/obsidian-help/blob/master/en/Obsidian%20Sync/Collaborate%20on%20a%20shared%20vault.md>（<https://obsidian.md/help/sync/collaborate>） |
| 21 | Obsidian 冲突处理策略与冲突文件命名 | <https://github.com/obsidianmd/obsidian-help/blob/master/en/Obsidian%20Sync/Troubleshoot%20Obsidian%20Sync.md> |
| 22 | age v1 格式（file key/header MAC/payload/X25519/scrypt） | <https://github.com/C2SP/C2SP/blob/main/age.md>（<https://age-encryption.org/v1>） |
| 23 | Noise Protocol（Revision 34，XX 模式） | <https://noiseprotocol.org/noise.html> |
| 24 | Matrix SAS 验证（承诺/emoji/decimal/MAC） | <https://github.com/matrix-org/matrix-spec/blob/main/content/client-server-api/modules/end_to_end_encryption.md> |
| 25 | rustls 支持 TLS1.2/1.3 与 provider 要求 | <https://github.com/rustls/rustls> |
| 26 | rustls 项目声明（100% memory-safe） | <https://rustls.dev/> |
| 27 | TLS 1.3 规范 | <https://www.rfc-editor.org/rfc/rfc8446.txt> |
| 28 | DuckDB 并发与文件锁 | <https://duckdb.org/docs/2.0/connect/concurrency.html> |
| 29 | DuckDB CHECKPOINT | <https://duckdb.org/docs/2.0/sql/statements/checkpoint.html> |
| 30 | DuckDB EXPORT/IMPORT DATABASE | <https://duckdb.org/docs/2.0/sql/statements/export.html> |
| 31 | DuckDB 创建的文件 / WAL 语义 | <https://duckdb.org/docs/2.0/operations_manual/footprint_of_duckdb/files_created_by_duckdb.html> |
| 32 | DuckDB 存储格式兼容与迁移 | <https://duckdb.org/docs/2.0/internals/storage.html> |
| 33 | DuckDB 配置项（checkpoint_threshold 等） | <https://duckdb.org/docs/2.0/configuration/overview.html> |
| 34 | Immich 分享（随机 URL/过期/口令/权限） | <https://docs.immich.app/features/sharing> |
| 35 | Tailscale key 过期 | <https://tailscale.com/docs/features/access-control/key-expiry> |
| 36 | Tailscale 用户 offboarding | <https://tailscale.com/docs/features/sharing/how-to/offboard> |
| 37 | SQLite 在线备份 API（类比参考） | <https://www.sqlite.org/backup.html> |
| 38 | OpenID Connect Core（ID Token 校验） | <https://openid.net/specs/openid-connect-core-1_0.html> |
| 39 | OAuth 2.0 安全最佳实践（PKCE 强制） | <https://www.rfc-editor.org/rfc/rfc9700.txt> |

> 备注：Obsidian 官方帮助的规范入口是 `obsidian.md/help/...`，但该站点在本次抓取中多数页面返回空文本（前端渲染）；上表为能取到完整正文的 GitHub 源文件（`obsidianmd/obsidian-help`，`master` 分支），渲染 URL 一并列出以便人工核对。
