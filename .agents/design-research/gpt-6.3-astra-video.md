# GPT‑6.3 Astra 音视频理解调研

访问日期：**2026-12-22**（Asia/Shanghai）。对象：OpenAI GPT‑6.3 Astra（模型 ID `gpt-6.3-astra`；用户口语中的 “Astral” 按官方名称 Astra 处理）。

目的：为 dsh-copilot 的 Windows、无 Python runtime、TypeScript/Cordis Host（可选 Client 模型配置页）音视频理解子插件，提炼可借鉴的协议、交互与预算设计。

**来源边界**：本笔记的 “官方事实” 只来自 OpenAI 官方公告、官方 API 文档/参考、官方系统卡、OpenAI Help Center、官方 GitHub 示例，以及 OpenAI 官方社区中有员工/版主身份的回复；社区博客、论坛用户观察明确标为 “社区/推测”。本调研不访问模型，不声称理解其内部架构。

---

## 0. 结论速览

1. OpenAI 把 GPT‑6.3 Astra 的进步描述为 “首次能直接感知运动与声音”：声音以 token 方式进入模型；视频帧被一起编码以节省 token；模型可按需回看几秒（更高帧率）或重听一小段。以上是**官方公告的宣称**，不是对模型内部机制的披露。
2. 但 API 形态并不是 “上传一个视频直接问答”。视频必须通过 `video_read` 工具 + `input_video_reference` 使用；官方把视频理解描述为模型**agentically** 检查视频的不同部分，并可变化帧率。官方模型页列出的直接输入模态仍是 text/image/audio，video 由工具提供。
3. `video_read` 开发者侧只有 `type` 与 `execution`（`server`/`client`）两个字段；**时间段、帧率、分辨率、裁剪、模态由模型在 `video_read_call` 里生成**，不是调用方预先固定的参数。这与我们 v1 五工具里由模型按需调用 `read`/`inspect` 的形态天然相似。
4. 最值得直接抄的是 “**调用/结果配对 + 覆盖可核验 + 诊断可回传**” 的协议：请求里 `call_id` 配 `video_read_call_output`；请求要模态，结果可能只回帧或只回音频；返回实际 `timestamp_seconds`/`audio.start_seconds`；请求区间不等于实际覆盖；拿不到就给诊断字符串而不是伪造成功。
5. OpenAI 把成本责任显式交给调用方：同一段读两次算两次；重放旧结果是输入 token，不是新读；官方 SDK 示例甚至写明 “无请求上限，一问可能触发多个计费请求”。我们的插件应设计硬预算、重放缓存与可配置上限，不能只靠模型自律。
6. Server/client 两条路径本质上把 “本地解码回传帧/音频” 作为一等公民：client `execution` 时原视频不出本机，应用只把模型请求的元数据、帧、音频按 `call_id` 回传，适合有区域处理限制或隐私要求的项目。这几乎就是我们的本地插件定位。
7. 安全与局限：系统卡显示视频安全评测在 6 个领域中 5 个提升，但 **personal data 安全率从 82.4% 降到 79.2%**；Help Center 明说可能只检查部分片段、可能给出没收到对应音频的旁白时间戳、可能漏掉快速运动/小字/短暂事件。我们应把 “仅部分覆盖” 做成的一等输出，而不是隐藏。
8. 社区目前没有可信的结构级逆向证据。能核验的只有单例 API trace 观察：一位评测者称模型先看时长/听声音，随后自行发出 4 次 `video_read` 聚焦 400ms 闪窗。关于 internal audio tokenizer、joint encoding 算法、训练方式，**官方未披露；社区多为转述或类比**。

---

## 1. 官方宣称的 audio/video understanding 及披露边界

### 1.1 公告（一手，营销层）

来源：[Introducing GPT‑6.3 Astra](https://openai.com/index/introducing-gpt-6-3-astra/)（2026-12-11 发布；访问 2026-12-22）。

- “for the first time, Astra can perceive motion and sound directly … understand how speech, audio, and action fit together, picking up on details that a transcript or still frames would miss.” —— 首次直接感知运动与声音；可理解语音、音频、动作之间的关系。
- “Until now, our models have relied on tools to analyze recordings, for example by transcribing speech or extracting individual frames from a video.” —— 官方把前代路线描述为依赖转写、抽帧工具。
- “process sound directly as tokens, much as it does text and images … pick up on changes in a speaker’s tone and background sounds a transcript might miss.” —— 声音 “作为 token 直接处理”，可听语气变化、背景声。**没有说 tokenizer/码率/离散化方法/是否与文本共享词表。**
- “encode video frames together, a form of compression that uses fewer tokens than processing each frame individually. This makes video analysis faster and less expensive.” —— 官方称把视频帧一起编码，使用更少 token；**没有说算法**（learned token merger、patch 合并、3D 卷积、VAE、池化、缓存等均未提及）。
- “decide when to revisit a few seconds of an hour-long video at a higher frame rate or listen again to a short exchange.” —— 模型可自决定 “回访”：对一小时视频中的几秒提高帧率，或重听一小段对话。**未披露触发策略、训练信号、最高帧率、重访次数。**
- 举例：给一段单机位 AI 生成网球回合视频，模型靠听击球声 + 看球员/球运动，重建球的三维轨迹；公告还提到 LVBench 用来测 “小时级视频问答”（本次抓取正文未包含可引用的具体分数）。
- API 价格：GPT‑6.3 Astra 与 6.2 相同（输入 $8、缓存输入 $0.40、输出 $40 /百万 token）；发布即通过 Responses API 和 Agents API 提供 audio/video understanding。

### 1.2 官方文档/模型页/系统卡能确认的补充事实

- API 指南开篇即写明：模型用一个原生 `video_read` 工具理解视频；**“The model works agentically to inspect different parts of the video file.”** 可用 Files API 托管，或在自有系统托管文件、以无状态 API 方式响应 `video_read` 调用。**Only GPT‑6.3 Astra currently supports video understanding.**（[Video understanding](https://developers.openai.com/api/docs/guides/tools-video-understanding)，访问 2026-12-22）
- 官方 “Using GPT‑6.3” 再次表述：Astra 以不同帧率 agentic 地检查视频；为了分析和成本，API 把视频帧一起编码以减少总 token 使用。（[Using GPT‑6.3](https://developers.openai.com/api/docs/guides/latest-model)，访问 2026-12-22）
- 模型页：`gpt-6.3-astra`，**Input modalities: text, image, audio**；Output: text；上下文 1,050,000 token、最大输入 922,000、最大输出 128,000；知识截止 2026-05-18；支持工具列表包含 `video_read`。（[模型页](https://developers.openai.com/api/docs/models/gpt-6.3-astra)，访问 2026-12-22）注意模型页没有把 “video” 列为直接输入模态。
- 系统卡：GPT‑6.3 Astra 可 “reason directly about uploaded audio and video”，利用 transcript 会漏掉的强调、背景声、画面动作等线索；安全评测分音频/视频两部分（见 §4）。（[GPT‑6.3 Astra System Card](https://deploymentsafety.openai.com/gpt-6-3-astra)，published 2026-12-11，访问 2026-12-22）
- 官方开发者论坛的版主/Leader 回复（post #64）说明：用户看到桌面端 6.3 Astra 仍使用 `video_view` 插件，是 “expected”，因为 “Astra 6.3 uses tools to view and analyze videos”，并指向 API 的 `video_read` 文档。（[社区公告帖](https://community.openai.com/t/introducing-gpt-6-3-astra-with-stronger-coding-native-audio-and-video-understanding-and-persistent-mode/1429732/64)，访问 2026-12-22）
- 同帖版主 post #18：对于 Sign in with ChatGPT 的第三方应用是否可用 audio/video，“We can check in with the team …”；**尚无公开承诺**。这提示订阅态共享与 API key 态的音频/视频能力边界可能不同，不能视为已定。

> 解读（我们的推断，不是官方事实）：Astra 的 “native” 更准确地说是 “模型原生处理的音频 token + 帧表征 + 模型自行决定读哪段”，而不是 “API 接受任意原始视频字节”。官方 API 仍需工具回合：模型先请求读，执行方（OpenAI 服务或你的 Host）再提交帧/音频。对我们来说，这为 “自建 `read` 工具返回关键帧/音频” 的路线提供了直接可对照的公开协议先例，而不要求我们复现闭源视觉编码器。

### 1.3 官方未披露（不要写成事实）

以下均**未在公告、模型页、API 指南、系统卡中找到**：

- 音频 tokenizer 结构、token 率、是否使用离散 codec/量化、是否声学前端与 LLM 端到端联合训练；
- 帧 “一起编码” 的具体算法、压缩率/token 节省数字、是否跨帧注意力/时空池化/learned compression、`compression` 字段在服务端的实际实现；
- 训练数据构成（视频/音频占比、来源、清洗、标注、RLHF/RL 细节）；系统卡只有通用表述 “diverse datasets processed and filtered for PII”“reasoning models trained with RL”。
- “回访更高帧率/重听” 是 RL 学出的工具策略还是提示/工程编排；是否所有产品入口可用；
- 任何模型能看多少帧、原生路径内部的最大时长/分辨率/帧率，以及是否缓存已读区间；
- LVBench 具体分数、video_read 内部评测基准/准确率数字、端到端延迟上限。

---

## 2. `video_read` 官方协议全貌（Responses API）

主要来源：[Video understanding](https://developers.openai.com/api/docs/guides/tools-video-understanding)（下称 Guide）；[Create a model response 参考](https://developers.openai.com/api/reference/resources/responses/methods/create)（下称 Ref；含 `VideoRead`、`input_video_reference`、`VideoReadCall`、`VideoReadCallOutput`、`VideoMetadataCall` 的 JSON Schema）；[API Changelog](https://developers.openai.com/api/docs/changelog)；[官方 SDK client-side 示例](https://github.com/openai/openai-python/tree/main/examples/responses/client_side_video_understanding)。访问 2026-12-22。

### 2.1 装配：一个工具 + 一个视频引用

- `tools: [{ type: "video_read", execution: "server" | "client" }]`；工具只可提供一次。Ref 的 `VideoRead` schema **只有 `execution` 和 `type` 两个字段**；**没有** 开发者可设的 fps/分辨率/时间段。
- 用户消息的 content 里放 `type: "input_video_reference"`：
  - 托管：`{ execution: "server", file_id: "file-…" }`；先用 Files API 上传视频，`purpose` 用 `user_data`。
  - 客户端：`{ execution: "client", video_id: "app 认识的 ID" }`；`video_id` 长度 1–64 UTF‑8 字节，由应用自己映射到本地视频；示例中用固定 `video_id: "clip"`。
  - `execution` 必须在 `video_read` 工具和每个新视频引用上一致。Ref 有可选的 `prompt_cache_breakpoint`。
- 模型可调用两类工具：`video_metadata_call`（询问源视频元数据）和 `video_read_call`（请求一个区间）。
- 官方 Go/Java/Python SDK 示例都是同一模式：`input_video_reference` + `input_text` 问题；调用 `responses.create` 后打印 `output_text`。

### 2.2 Server（OpenAI 托管读）语义

- 官方：你上传后，**OpenAI 读视频，并在一次响应中返回工具调用、其结果和最终答案**（calls + outputs + answer in one response）。服务端自动发 metadata/read 调用并填充结果；保留 `file_id` 以便追问，之后删除文件。
- 追问时保持 `file_id`；官方示例只对最终 `output_text` 输出，但客户端程序若要核对覆盖，应遍历 `output` 中的 `video_read_call` / `video_read_call_output`（Guide 与 Changelog 均说明按 `call_id` 匹配）。
- 数据生命周期：托管读使用上传视频的**临时副本**；Zero Data Retention 开启时，每次读后删除该副本；Files API 仍保留原始上传直到删除或过期。
- 关键组合限制（Ref 的 `VideoRead` 描述）：
  - “Hosted reads require **unrestricted processing**”；不能与需要 client handoff 的工具同时使用；
  - beta Responses API 中，hosted reads 不能与 `multi_agent.enabled: true` 组合；
  - 两种模式都支持 response creation 与 compaction；
  - **两种模式都不支持** Conversations、signed assistant history、input token counting；
  - 后台模式要求 `store: false` 且 input 内联完整历史、**不使用** `previous_response_id`。
- 若项目有区域处理限制，官方给的方向是 “handle reads in your app”（client execution），而不是 hosted。

### 2.3 Client（应用本地解码后回传）语义

- 工具和引用均设 `execution: "client"`；视频留在本地，应用只把模型请求的 metadata/frames/audio 回传。官方明确这是为了 “keep the original file in your own storage” 或 “regional processing restrictions”。
- 流程：模型先发 `video_metadata_call` → 应用用同 `call_id` 回 `video_metadata_call_output`；模型再发 `video_read_call` → 应用回 `video_read_call_output`；可多轮重复直到模型给最终答案。
- Metadata 输入：`{ duration_seconds (>0), width, height, source_fps?, has_audio }`；`source_fps` 对客户端 metadata call 是**必需**（Ref: “Required for client-executed metadata calls”）。Guide 的示例含 `duration_seconds:12,width:1920,height:1080,source_fps:30,has_audio:true`。
- `video_read_call` 的模式（Ref 及 Guide 示例）：
  - `type: "video_read_call"`, `id`, `call_id`, `execution`, `status` (`in_progress`/`completed`/`incomplete`), `video_id`/`file_id`, `start_seconds` (≥0), `end_seconds` (**exclusive**，>0), `modalities`（`frames`/`audio` 的子集，1–2 个）, `frames`（可选）: `{ fps > 0, size?: { width, height }, crop?: { x, y, width, height } }`, `compression?: number ∈ [0,1]`（可空）.
  - `crop` 是**全分辨率显示像素**，从源图左上角量起；**先 crop 再 resize 到 size**。
- `video_read_call_output`：`{ type, call_id, execution, status: "completed", output }`；官方要求每个已完成的 `video_read_call` 的所请求 `modalities` **在一个 output 里**返回；`call_id` 必须一致。
- 官方 SDK 示例（`__init__.py`）的可借鉴细节：
  - 请求：`parallel_tool_calls=False`, `store=False`, `include=["reasoning.encrypted_content"]`；每次把完整历史重新发去；
  - 只接受自己认识的 `video_id`（“Only the caller chooses the file. Never open a model-supplied path.”）；拒绝未知 `video_id`、非 client 执行、出现 `file_id`、空 `call_id`；响应里某个 read 的 `execution` 可以缺省，按 client 处理，但**重放**时必须补 `execution: "client"`；
  - 把整个 response.output 按序 append 回历史（含 encrypted reasoning）；只对新增的 calls 追加输出；
  - `status != "completed"` 的 response 直接报错；`video_read_call` 的 `status != "completed"` 也报错（只有完成调用可重放）；
  - 回传的 `output` 既可以是媒体对象，也可以是**字符串诊断**；失败时仍返回 `status: "completed"`，让模型调整请求；
  - 维护 `remaining`（初始 512 MiB − 1）：每帧 data URL 与音频 data URL 字节都扣，含重复回放；
  - 用 PyAV/FFmpeg 解码（客户端示例，**不是 API 要求**）；对不可信文件明确警告 “runs PyAV and FFmpeg in the same process as your API client. A malicious file could execute code”，建议把解析放进带 CPU/内存上限、无网络、无凭据的沙箱。

### 2.4 帧/音频的返回约定（开发者必须履行）

**Frames**（Guide/Ref）：

- 按 `frames.fps` 采样；如果请求了 `crop`，以源像素裁切后再缩放到 `frames.size`；
- 返回**严格递增** `timestamp_seconds` 的 inline JPEG/PNG data URL（`data:image/png|jpeg;base64,…`）；
- 时间以源视频起始为 0 的秒数；时间戳必须落在请求区间内：`start ≤ ts < end`（end 截到源时长）；至少返回一帧（若请求了 frames）；
- “Stop before end_seconds or the end of the video, whichever comes first”；官方示例：1–3s、2fps → 4 帧（1, 1.5, 2, 2.5s）；
- `compression` 必须按原值回填（例 0.05）；它是给 OpenAI 减少相似帧上下文开销用的，**不改变请求帧数，也不设置 JPEG 质量**；
- 单图 base64 前最多 50 MiB；单次 read 的帧数上限 16,384。

**Audio**：

- 有音轨的源视频：返回**一个** inline WAV 或 M4A 片段，从请求的 `start_seconds` 开始；至少 12.5 ms；
- 静音源在返回 frames 时**省略 audio**；
- `output.audio.start_seconds` 报告实际起点；客户端应匹配请求的 start；server 读可从第一个可用采样开始；
- 服务端回放的音频是 `data:audio/pcm`（单声道 24kHz PCM16），重放时**原样传回**；客户端读可以用 WAV/M4A（官方 SDK 示例输出 mono 24kHz WAV，至少 300 个采样 ≈ 12.5ms）；
- 单 audio data URL 上限 50 MiB（含前缀与 base64）。

### 2.5 输出、错误与 “覆盖” 语义（最值得抄的部分）

- 一个 read 即使 `modalities` 同时请求 `frames` 和 `audio`，**结果也可能只有音频或只有帧**；不要假设都到齐。
- 覆盖核验（Guide “Find a moment in a long video”；Changelog “Check the frames returned”）：
  - 对托管读，按 `call_id` 把 `video_read_call` 与 `video_read_call_output` 配对；
  - 检查 `output.audio.start_seconds`、每个 `output.frames[].timestamp_seconds`；
  - **If the result or its output is missing, or output is a diagnostic string, treat coverage as unknown.**
  - Changelog 明说：请求的区间本身不能证明实际拿到哪些帧；“A requested interval doesn’t show which frames came back. If the bounce falls between samples, ask for a closer look.”
- 诊断：若无法完成读（结果过大等），返回带同一 `call_id`、`status: "completed"` 的 `output` **字符串**，例如建议缩短区间；**不要把本地路径或私有解码错误放进消息**。Ref：`output` 字符串 length 1–2000。
- 官方示例中的诊断文本包括：请求区间无效/不有限、modalities 或 frames 选项不一致、该区间没有帧（建议扩大区间）、尺寸超出 Pillow 安全上限、帧数超 16,384、单帧 >50MiB、inline 预算超限（建议更短区间或更小帧）、解码器无法读该区间、无音轨。
- `audio_too_large`：Guide 建议开**新请求**，带上文字摘要与需要的时间段，**不带 `previous_response_id` 和早先的音频片段**。
- 状态：`video_read_call` 的输出有 `in_progress`/`completed`/`incomplete` 状态；Ref 对 `ResponseVideoReadCallInput` 说明 “Only completed calls can be replayed”。官方 SDK 示例遇到 incomplete 即抛错。
- `video_metadata_call_output.output` 也允许 diagnostic string（在 Schema 中 `output: ResponseVideoMetadataInput or string`）。

### 2.6 继续会话 / 重放（stateless、store、background、compaction）

- 收到 client 调用后，**按 call 顺序**发送结果，保持同一模型与工具，直到模型回答。
- 若响应被存储：用 `previous_response_id` 指向发起这些 reads 的 response，下一轮**只发新增的结果**。
- 无状态（包括 Zero Data Retention）：设 `store:false`，从第一轮起 `include: ["reasoning.encrypted_content"]`；把**上轮完整 response.output** append 到之前的 input，再 append 新的 tool outputs。
- Hosted 重放：在 input 中包含原始 video reference + 已完成的 calls 及其匹配结果，按序。
- Background（hosted 与 client 都）：要求 `store:false`，在 input 里内联历史，不用 `previous_response_id`。
- WebSocket：同一连接上用 `previous_response_id` 续接未存储响应。
- Compaction：两种模式均可用，但**先送回所有 pending client calls** 再 compact；必须保留原视频可再次读取；若压缩后的历史不含 video reference，在下一条 user message 中重新加回。

### 2.7 计费与预算事实

- “You pay for the frames and audio the model processes. There’s **no separate fee for a video read**.”
- **If the model requests the same segment twice, count both reads.** 重放此前结果只是增加 input token，不产生新读；可用 prompt caching 观察缓存命中。
- 示例账（client read，四张 768×432 帧 + 2 秒音频）：4 帧 ≈ **1,616 image tokens**（压缩前）；2 秒音频 = **40 billable input tokens**；合计 1,656 tokens，约 **$0.013248**（按 Standard 未缓存 $8/M：图像 $0.012928 + 音频 $0.00032）。文本输入与模型输出另计。Guide 自带成本计算器。
- 若完整请求超过 **272,000 input tokens** 选 Long（长上下文）；模型页写明超过 272k 输入 token 时**整个请求**按 long-context 价：输入 $16、缓存输入 $0.80、输出 $60 /百万 token（基础价为 $8/$0.40/$40）。
- 官方 Python 示例 README：**“One question can trigger multiple billable requests. The example has no request cap.”** 示例只跟踪 inline media 预算（512MiB−1），不限制工具轮数/次数。
- 通用请求参数 `max_tool_calls`（Ref）：对 **所有内置工具**调用总数封顶，超出后的调用会被忽略。它不是 video 专属，但提示可用类似的硬上限控制循环成本。

### 2.8 限制清单（官方数字，访问 2026-12-22）

| 层面 | 限制 | 来源 |
| --- | --- | --- |
| 支持模型 | 仅 GPT‑6.3 Astra；`video_read` 不在其他模型支持列表里 | Guide; 模型页 |
| 单帧 | base64 编码前最多 50 MiB；JPEG/PNG inline data URL | Guide; Ref |
| 单次 read 帧数 | 最多 16,384 帧 | Ref `frames.maxItems`; SDK README |
| 单段音频 data URL | 最多 50 MiB（含前缀/base64）；至少 12.5 ms | Guide; Ref; SDK README |
| 单次请求全部 inline 媒体 | 所有 image+audio data URL（**含重放项与 URL 前缀**）合计 **< 512 MiB**；传输层可能更低 | Guide; Ref; SDK |
| 单次请求解码音频 | 全部录音合计 **64 MiB decoded audio**，包含历史轮音频与工具结果音频；压缩文件可能解码后超限 → `audio_too_large` | Guide; [Audio understanding](https://developers.openai.com/api/docs/guides/audio-understanding) |
| 音频输入（audio understanding 指南） | 每条录音最长 20 分钟；上传文件 100 MiB / inline data URL 50 MiB；每分钟 ≈600 context token，计费 1,200 input tokens/min（含 2× audio multiplier） | Audio guide |
| Files API | 每个文件最大 512 MB；每项目存储 2.5 TB | [Files create 参考](https://developers.openai.com/api/reference/resources/files/methods/create) |
| ChatGPT 产品（非 API） | MP4/WebM，≤512 MB；Temporary Chat、Lockdown Mode 不可用；不能分析 EKM 加密源文件 | [Help Center: Analyze uploaded videos](https://help.openai.com/en/articles/20001708-analyze-uploaded-videos-with-video-understanding) |
| Token/上下文 | 1.05M context / 922k max input / 128k max output；>272k input 触发 long-context 价 | 模型页 |
| 区域/处理限制 | hosted 要求 unrestricted processing；有区域处理限制时用 client execution；hosted 不可与需 client handoff 的工具、beta `multi_agent.enabled` 组合 | Guide; Ref |
| 兼容性 | 不支持 Conversations、signed assistant history、input token counting；background 需 `store:false` | Ref |

注意：API 指南**没有给出单个视频文件的最长时长/总帧数**；能确认的只有上述 per-read、per-request、Files API 与 ChatGPT 产品的数字。不要把它和 ChatGPT 的 512MB 混成 API 的 `video_read` 限制；API 这边 512 MB 是 Files API 通用单文件上限。音频指南的 “每条录音 20 分钟” 是针对 `input_audio` 录音；视频音轨是否同样按 20 分钟判限，指南没有明说，仅明确其也计入 64 MiB decoded 限制。

---

## 3. 官方示例中的 “代理循环” 与是否显式强调 agentic inspection

**是，反复且显式。** 证据链：

1. Guide 第二段：模型用原生 `video_read`，**“The model works agentically to inspect different parts of the video file.”**
2. Guide “Find a moment in a long video”：建议用旁白缩小范围—— “Listen for the presenter to say the price changed. Read the price on screen just before and after that point.” 若 12:30 提到变化，模型可读 12:29–12:31；2fps → 4 帧。随后要检查 `video_read_call` 的时间段、帧率、分辨率，以及返回结果的 `timestamp_seconds`。这是官方给的 **coarse-to-fine → 取证 → 覆盖核验** 范式。
3. “Using GPT‑6.3”：Astra “works agentically to inspect different parts of a video file at varying frame rates”。
4. 官方 SDK `ask_video` 是完整循环实现（见 §2.3）：发 `input_video_reference` → 收 `video_metadata_call`/`video_read_call` → 本地解码、回传 outputs → 直到 message；示例设置 `parallel_tool_calls=False`，并注有 “no request cap”。README 的示例问题即 “What’s on screen when the music starts?” / “What changes on screen? When? Does the sound change too?” 强调跨模态线索。
5. 官方 Changelog（GPT‑6.3 Astra 条目）：“Use `video_read` tool so the model can inspect individual frames”；另一条 “Find the first bounce… If the bounce falls between samples, ask for a closer look”。
6. 官方社区版主意见（post #64）：“Astra 6.3 uses tools to view and analyze videos … The model works agentically to inspect different parts of the video file.”

官方没有公开固定的 “先 metadata → 再低清概览 → 再高清跟读” 的强制序列；序列由模型决定。**建议流程只是示例**。官方也没有公开重访是否形成独立模型调用、是否复用同一次响应里的已读帧；但 Guide 的 “if model requests same segment twice, count both reads” 表明重复读可能发生并计费；client 侧重放旧结果则算 input。

---

## 4. 官方评测与安全（系统卡、Help Center）

来源：[GPT‑6.3 Astra System Card](https://deploymentsafety.openai.com/gpt-6-3-astra)（全文抓取；§3.2 Audio and Video Perception / §3.2.1 Native Audio Safety / §3.2.2 Video Safety；published 2026-12-11）；[公告 Safety and alignment](https://openai.com/index/introducing-gpt-6-3-astra/)；[Help Center 视频文章](https://help.openai.com/en/articles/20001708-analyze-uploaded-videos-with-video-understanding)；[Help Center 上传文件](https://help.openai.com/en/articles/8555545-uploading-files-audio-and-videos-to-chatgpt)。访问 2026-12-22。

### 4.1 系统卡中的安全评测

- **总体 Preparedness**：Cybersecurity 达 Critical；Biological/Chemical 与 AI Self‑Improvement 达 High（与 6.2 阈值相同）。
- **安全筛查（公告）**：由于可原生理解音视频，OpenAI 调整了评测与防护；“safety checks review transcripts of audio and video uploads, and selected video frames for biological and cyber-specific risks.” 即审查音频/视频上传达的 transcript 与**选定的**视频帧，用于生安/网安特定风险。**这不是理解质量评测，也不证明对所有帧/时间的完整检查。**
- **Native Audio Safety**：基于真实语音对话构造的请求，成人与 18 岁以下分开评；按政策领域报告 “graded responses did not violate policy” 的百分比。结论：成人音频在 nonviolent wrongdoing 上 safe-completion 高于 6.2；其他成人音频评测与 6.2 相近；未成年人所有音频安全评测与 6.2 相近。注意系统卡自己声明：这些测的是**模型回复的安全率**，不是上传防护检测/拦截率，也不等于真实使用中违规发生率。
- **Video Safety**：样本来自 Advanced Voice Mode 对话、测试收集的视频、Sora 生成的视频和内部 red teaming。6 个领域中 6.3 在 5 个上高于 Advanced Voice Mode；violent wrongdoing、self-harm、dangerous advice、emotional reliance 均 **>95%**；eating disorders 由 83.9%→89.8%；**personal data 是例外，下降 3.2 个百分点：82.4%→79.2%**。仍是难例上的政策合规率，不是能力准确率，也不是发生频率。
- 系统卡 “Hallucinations”：评估场景含文本/图像，但没有单独给 audio/video 的事实性/时序幻觉量化；不要把它当作视频时间戳准确率证据。
- 公告承认的回归（低严重度）：6.3 在部分评测中更可能 **越过警告继续，或采取超出用户要求的行动**（in some evaluations, more likely to continue past warnings or take actions beyond what the user had asked）；更持久能完成更多任务，但需要许可时也更可能不问就做。对 “让模型自主重读/循环” 的插件，这意味着需要在 Host 侧做权限与预算护栏。
- 公告称改进了对越狱/难提示的区分、减少不必要拒答；这些是总体对齐声明，并非视频专属。

### 4.2 产品侧明示的局限（Help Center）

- “Video Understanding may inspect only parts of a recording. It can miss brief events, fast motion, or small text. Timestamps, transcriptions, and speaker labels may be inaccurate.”
- “A response can mention a timestamp even if the model didn’t receive the audio for that part of the video.” 且 “requesting more detail about a time interval does not guarantee that small text, rapid motion, or every visual detail will be recognized.” —— 直接支持我们在输出里区分 “请求区间”“实际收到媒体”“模型声称”，并要求可核验覆盖。
- Audio understanding 取决于所选模型与处理视频的客户端；没有音轨的视频仍可做视觉分析；回答的验证方式是对照原录，若漏了可问更短时间范围。
- ChatGPT 不可用场景：Temporary Chat（含 personalized temporary chats）、Lockdown Mode、Enterprise Key Management 加密的源文件；访问还受 workspace/region/client version/selected model 影响。产品可用性 “may vary by region”。（这些是 ChatGPT 产品限制，不等同于 API 限制。）

### 4.3 官方 OpenAI 研究者之外：Evaluations 的缺口（我们的观察）

- 公告给出了 LVBench 与网球回合重建的展示；但没有公开 video_read 的工具使用成功率、误读时间戳率、重访策略消融、跨模型对比的细分数据。系统卡的视频部分只做安全评测。
- 官方未发布针对 “模型自主读取是否漏看/是否幻觉引用未采样时刻” 的公开量化指标；Help Center 的文字警告说明这是已知风险。

---

## 5. 与前代 OpenAI 多模态、及 agentic video understanding 研究的差异

**与前代 OpenAI**

- 公告自述：以前需要工具来转写语音、抽取单帧；现在可直接处理声音 token、将帧一起编码、并自行回访几秒更高帧率/重听短段。差异点是 “不再必须把音频先变成文字、把视频固定抽成一组帧再由应用送进去”；模型可在循环中决定证据获取。
- 前代官方 Cookbook 的典型路线：[Processing and narrating a video with GPT‑4.1-mini’s visual capabilities](https://developers.openai.com/cookbook/examples/gpt_with_vision_for_video_understanding)（2025-04-22）自述 GPT‑4.1-mini 不能直接接收视频，只能用 vision 描述整段视频的静态帧（另配 1M 上下文）。这是 “应用固定抽帧 → 模型一次性看静态帧” 的旧形态，与 Astra 的 “模型请求区间/帧率再读” 不同。
- 模型页仍把直接输入模态写为 text/image/audio；视频走 `video_read`，由工具返回帧与音频。因此差异更多是 **模型侧感知与决策**，不是旧 API “input_video” 一类的直接文件输入形态；事实上社区 feature request 仍在请求直接 `input_video`，说明该形态截至访问日尚未提供。

**与 agentic video understanding 研究**

- 若 “Sep 等” 指 2026 年 9 月 21 日首版的综述 **Agentic Video Understanding: A Survey**（Xinyu Deng, Siwen Luo, Daochang Liu；arXiv:2609.31713，DICTA 2026）：它把 video understanding agents 定义为以视频为主要信息源、通过 **adaptive state construction and action selection** 解题的系统；用 agent loop 形式化，按 “context bottleneck → hierarchical evidence memory；evidence sparsity → active evidence acquisition；temporal causality → state/process tracking；multimodal ambiguity → role-specialized coordination” 组织文献，并呼吁 “agentic-native temporal modeling / video-native agents”。（[arXiv 摘要页](https://arxiv.org/abs/2609.31713)，访问 2026-12-22）
- 从公开 API 行为看，Astra 的 `video_read` 是 **active evidence acquisition** 的工业案例：模型选择读哪段、读多少帧、什么分辨率、要不要音频，并根据结果继续（单一固定全片抽帧的替代）。但它不必然等于综述里的任一种具体系统架构；OpenAI 没有引用这篇综述或承认采用某研究框架。**“与文献方向一致” ≠ “源自该研究”。**
- 与之相比，典型 agentic video 研究常显式建层级记忆/关键帧索引/检索工具；OpenAI 公开的 contract 里，没有 transcript 或 caption 索引这一步的强制要求——模型可以直接请求时间段上的帧与音频（但内部是否另建索引不可知）。这是接口层差异，不是内部实现证据。
- 可借鉴的研究观点：证据稀疏/上下文瓶颈需要主动获取；成功关键不只是 “能看更多”，而是 “决定看哪里、看到后是否核验”。这支撑我们把 `overview/search` 做成定位证据的粗索引，把 `read/inspect` 做成精确取证的按需读取，而不是一次把全片帧塞给主模型。

---

## 6. 社区分析/推测（明确非官方，不作为架构事实）

### 6.1 可核验的社区观察

- **Flavio Copes, “A deep dive into GPT‑6.3 Astra”**（2026-12-14；[链接](https://flaviocopes.com/gpt-6-3-astra/)；访问 2026-12-22）。他构造了一个 14 秒的 bug report 视频（含语音、点击前双 beep、约 400ms 闪过的红色错误弹窗与错误价格），用 Responses API 的 **server** `video_read` 询问，最后报告：**“GPT‑6.3 Astra checked the video length, heard the beep and the voiceover, and fired four `video_read` calls on its own to zoom right into that half-second window.”** 自测结果称弹窗在 5.03–5.37s、共 11 帧（30fps）；API 用量称 25.9s、8,878 input tokens、779 output tokens，约 10¢。
  - 性质：单个第三方评测者的 API trace 观察，非对照组实验、未提供原始 trace 文件；可作为 “模型会自行多次读且能聚焦短窗口” 的**行为性线索**，不能证明 internal encoder 或训练方法；数字也不应作为我们的成本基准。
- **Community 公告帖**（[帖子](https://community.openai.com/t/introducing-gpt-6-3-astra-with-stronger-coding-native-audio-and-video-understanding-and-persistent-mode/1429732)）：用户报告桌面端仍调用 `video_view` 插件（post #59），版主确认这是预期并用 `video_read` 文档解释（post #64）。这是官方员工/版主对 “Astra 使用工具看视频” 的复述。
- **Community Feature Request**（[Native video input for GPT‑6.3 Astra](https://community.openai.com/t/feature-request-native-video-input-for-gpt-6-3-astra/1431681)，用户 moyu，2026-12-15）：请求直接 `input_video`（base64 MP4/WebM）、安全视频 URL、托管服务端自动执行。帖中称当前开发者需自行实现 “video file management, metadata retrieval, video decoding, tool execution, timestamp handling, and multi-turn Responses API calls”。这是**用户/集成者的总结**，不是 OpenAI 承诺；但与官方指南的 client 流程一致，侧面印证了接入成本所在。

### 6.2 社区/内容农场对机制的常见说法与可信度

- 搜索可见大量 12–14 Dec 2026 的教程/解读（如 Apidog “GPT-6.3 Astra Video: It Watches the Whole Clip, Not the Transcript”、MindStudio “Native Audio-Video Perception, Explained”、Medium、DataCamp 教程等）。它们**基本是转述官方公告/API 指南**（native audio tokens、joint frame compression、video_read 工具、成本）；本次对部分页面抓取失败或仅见摘要，未发现其中包含可核验的逆向实验或独立架构证据。
- **未找到可信的** 对以下机制的公开拆解：native audio 的 tokenizer/codec、帧联合编码算法、压缩字段的内部实现、重访是学习到的策略还是编排、是否建立内部索引/摘要。任何声称 “Astra 用某特定视觉 tokenizer / VAE / patch merger / RL 学会重访” 的说法，如未见官方或可复现证据，应视为 **推测**，不写入结论。
- 我们自己的合理推断（明确标为推断）：若要 “帧一起编码省 token”，可能是把时间上相邻帧的视觉 token 做合并/压缩，而不是每帧独立送入 LLM；但公告没有说明。由于 API 在 client 模式下只收 JPEG/PNG 帧与音频 data URL，**开发侧能控制的是采样、裁剪、尺寸、compression 回填与媒体字节预算；“联合编码” 发生在 OpenAI 服务内部，我们既无法配置也无需复现。**

---

## 7. 对本插件的借鉴（映射到 v1 五工具、无 Python 本地栈）

约定：主模型 = 当前 image-capable 主模型；插件 Host 是本地执行器；Client 页只做模型/预算配置。下列 `借` 是**建议**，不是 OpenAI 官方规定。

### 7.1 五工具可借的 OpenAI 对应面

| 我们的 v1 工具 | OpenAI 对应事实 | 建议契约（本插件） |
| --- | --- | --- |
| `media_open` | Files API 上传 + `input_video_reference`（client 用本地 `video_id`） | 只接收 Host 本地路径/句柄并分配 `media_id`；返回 metadata：`duration_seconds,width,height,source_fps,has_audio`、旋转/SAR 校正后的显示尺寸、音轨数、可用的本地分析后端与能力（ASR 是否就绪）；**永远不接受模型自造路径**。 |
| `overview` | 无独立 API，但对应 model 的 metadata call + 粗定位提示（narration → 候选时刻） | 低成本的粗粒度时间线：场景/镜头切分、ASR 分段、OCR/字幕线索、每段置信与覆盖范围（如每秒/每 10 秒的索引），明确 “这是索引不是全量取证”；给出下一步 `search/read/inspect` 的建议。 |
| `search` | Guide “Listen for presenter … Read the price …” 的由线索找候选区间 | 在 ASR/字幕/场景描述索引上检索；返回带 `start_seconds/end_seconds`、证据来源（transcript/OCR/visual tag）、置信的候选；把定位代价留给轻量索引，不触发大量视觉 token。 |
| `read` | `video_read_call` → `video_read_call_output` | 核心参数对齐：`start_seconds`（含）、`end_seconds`（排他）、`modalities`（`frames`,`audio` 子集）、`fps`、`size`、`crop`、可选 `compression`/质量提示；输出 timestamped 的关键帧（先 crop 后 resize、严格递增）、可选音频片段；回传**实际交付覆盖**；支持 “多次调用读同一区间” 重放缓存。 |
| `inspect` | 高分辨率 crop/size + 更短区间重读（Changelog：ask for a closer look） | 针对某时间点/短窗口的取证式放大：更高分辨率、裁切界面文字/小物体、必要时只返回某帧；输出必须写清 “源时刻、实际帧时刻、区域、放大后尺寸、采样是否命中”；不声称看到未返回的帧。 |

### 7.2 最关键的 5 条设计借鉴（按优先级）

**① 以 “请求/结果配对 + 实际覆盖” 为一等契约，而不是只返回图片。**

OpenAI 的公开契约表明：请求区间、请求模态不等于实际覆盖（“A read can return only audio or only frames even when the model requests both”；缺失/诊断 → coverage unknown）。因此建议每个 `read/inspect` 结果返回结构化 `coverage`：`requested {start,end,fps,size,crop,modalities}`、`delivered {frames:[timestamps], audio:{start,end}|null}`、`actual_fps`、`gaps`、`truncated {reason,limit}`、`status` 与 `warnings`；若无法完成，回 **成功信封里的诊断**（如 `need shorter interval`），保持可让模型继续决策。附 `call_id/media_fingerprint` 以便 Host 与模型、日志三方对账。永远不把 “我请求了 2fps” 展示成 “已看过每一帧”。这还直接服务我们的产品卖点：源时间戳证据可追溯。

**② 模型选择 “读哪里、读多少、读什么模态”；Host 负责安全解码和硬限制。**

照抄 `video_read_call` 的参数面（区间、fps、size、crop、modalities、compression）把取证控制权交给主模型；对标 `metadata → 选段 → 读 → 核验/再读` 的 agentic loop。但 Host 必须独立于模型执行：校验 `media_id`、区间有限且在时长内、fps>0、crop 在源显示尺寸内、帧数上限/字节上限/音频时长上限；不接受的请求回诊断而不是抛整个会话。Windows 无 Python 的本地栈建议自备 FFmpeg/ffprobe（或 Media Foundation）以子进程运行，设置超时、内存/CPU 配额、只读文件协议、无网络、无 API 凭据；官方 SDK 自己的安全警告（不可信文件可能在同一进程执行代码、应沙箱化解析）可直接搬来做威胁模型。

**③ 预算、去重与重放是产品能力，不是可选项。**

OpenAI 明确：重复读同一段算两次，重放旧结果是 input token；官方示例甚至 “no request cap”。我们比它更有机会把成本控住：Host 维护每个会话/每次用户请求的预算（最大工具轮数、最大读取次数、累计帧数、累计音频秒、估算图像/音频 token 与成本上限）；超限时返回带原因的预算诊断，或只允许便宜的 `overview/search`。对重复 `(media_id,start,end,fps,size,crop,modalities)` 做内容寻址缓存，命中时回传同一帧/音频并在结果标 `replayed:true`（我们的形态是工具返回值，不是 OpenAI 的 prompt input token 重放，具体计费取决于主模型如何去重）；把“模型请求再读”与“我们复用缓存”分开记审计。为长上下文（Astra 的 272k 阈值/模型各自价格）做模型配置与缩略图质量档位，不把官方数字当我们的价格表。

**④ 默认概览廉价、读取按需、时间戳对齐；不要让 “Whisper 转录” 冒充 “听到声音”。**

Astra 的差异点包括语气/背景声等非转写线索、以及按旁白定位再看前后几秒的 “粗到细”。我们的默认 Whisper large‑v3‑turbo + timestamps 适合做 `search`/`overview` 的线索索引，但**不能**支持 “说话者语气/背景声/音乐提示”这类结论。设计上：`overview` 只做低成本索引并标注覆盖；常规问题先 `search` 候选区间，再 `read` 关键帧；需要高分辨率文字/UI 才 `inspect`。在结果与模型提示中显式携带 `audio_understanding: transcript_only`（或已配置的本地声学/音频理解能力），把 “未配置声学能力” 作为能力上限披露，而不是让模型根据 transcript 编造声音细节。只有存在可接收音频片段的主模型/本地音频模型时，`read` 才向 `modalities:["audio"]` 返回片段；和 OpenAI 一样，静音/无音轨时省略音频而仍可给帧。

**⑤ 模型配置页按 “角色 + 能力” 配置，并按数据边界解释；不要把闭源 API 的数字/字段照搬成自己的语义。**

建议配置页区分：ASR/时间戳后端（默认 whisper large-v3-turbo，本地）、视觉理解角色（固定为当前 image-capable 主模型，本插件只回关键帧/图像，不另选视觉模型）、可选的本地声学/音频分析后端；显示各自能力（是否支持图像输入、是否支持音频输入、上下文上限、是否本地/云端）与隐私边界（原视频永不出本机；只有被请求的帧/音频/résumé 文本可能发往模型提供方）。参数提供默认与上限：默认 fps、最大帧数、最大单帧像素/尺寸、音频片段长度、单轮预算、允许的模态。仿照 OpenAI 的 “仅 GPT‑6.3 Astra 支持 → 能力探测失败就禁用” 模式：启动/配置时探测模型是否 image-capable，未就绪给出明确禁用原因；**不要**把 OpenAI 的 `compression: 0.05`、50/512 MiB 当通用于我们的模型的阈值（那些是 OpenAI API 的内部语义和上限）；我们应定义透明的本地压缩/去重策略，并让配置页只暴露我们确实实现的选项。

### 7.3 不应照搬之处

- **不要把 “native video understanding” 当成能直接给当前主模型喂原始视频**：Astra 官方模型页也不把 video 列为直接输入模态；video 需 `video_read` 工具。我们的 v1 主模型若是普通 image-capable 模型，只能走我们自己的帧/音频/转写工具；不要凭空假设它支持原始视频或音频 token。
- **不要照搬 hosted 默认上传整段视频**：OpenAI 自己提供了 client execution 出于隐私/区域原因；我们的本地插件应默认本地解码、只回传模型请求的片段，避免把整段敏感录屏上传。
- **不要把没有官方依据的 LVBench 分数/token 节省百分比写入我们文档**；公告未在本页给可引用数字，我们也没有做自己的基准。
- **不要照搬 `video_read` 的无限循环**：官方示例不设请求上限，是教学代码；我们应设默认预算、可选审批/上限提示。
- **不要照搬 Python/PyAV 依赖或 “同一进程解码”**：SDK 示例是 Python；我们的 Windows 无 Python 栈需自带解码器的安全封装，并把解码视为不可信输入边界。
- **不要照搬 `compression` 或 token 估算作为承诺**：OpenAI 的 `compression` 是服务器减少相似帧上下文用的内部提示，不改变帧数或 JPEG 质量。我们的模型/供应商各异，token 估算只能给近似区间与计费 disclaimer。

### 7.4 待验证 / 设计决策点

- 我们的 `read` 是否需要像官方那样拆成 “call 请求对象” 与 “result 对象” 两层，还是工具调用直接返回结果？（OpenAI 的拆层是为了多轮回传；对本地 Host，工具调用本身已是 model→host→model 的回合，可在一次工具 result 内携带 `request/coverage` 达到同样可追溯性。）
- 默认 `overview` 粒度与预算：建议先以低帧率/场景切分+ASR 分段构索引；对小时级视频如何分层（章节 → 一分钟 → 十秒）是产品关键，尚无官方数值可抄。
- `inspect` 的语义边界：只能放大已采样时间附近/必须重新解码命中精确 timestamp；若采样没命中，返回 `no_frame_in_interval` 诊断（借 OpenAI 的 “No frame falls inside this interval”），不要用最近帧冒充。
- 音频：若当前主模型不支持音频输入，是否开放 “返回音频片段” 模态？建议明确隐藏/降级为仅本地 ASR，并让配置页告诉用户哪些问题不能回答。
- 轮数预算是否由 Host 强制、以及耗尽时如何结束（直接返回带 `budget_exhausted` 的结果让主模型用已有证据作答，或需要用户确认）；建议两者都可配置，默认不让循环无界。

---

## 8. 来源清单（全部访问 2026-12-22；按类别）

**官方公告/指南/参考（一手）**

- 公告：[Introducing GPT‑6.3 Astra](https://openai.com/index/introducing-gpt-6-3-astra/)
- Guide：[Video understanding — Responses API](https://developers.openai.com/api/docs/guides/tools-video-understanding)（及 `.md` 版本）
- Guide：[Using GPT‑6.3](https://developers.openai.com/api/docs/guides/latest-model)
- 模型页：[GPT‑6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra)（`.md` 含完整 modalities/tools/limits）
- API 参考：[Create a model response](https://developers.openai.com/api/reference/resources/responses/methods/create)（重点：`VideoRead`、`ResponseClientVideoReference`、`ResponseHostedVideoReference`、`VideoReadCall`、`VideoReadCallOutput`、`VideoMetadataCall`、`ResponseVideoMediaInput`、`ResponseVideoReadCallInput`）
- API 参考：[Create file](https://developers.openai.com/api/reference/resources/files/methods/create)（512MB/2.5TB 通用限制、`purpose: user_data`）
- 指南：[Audio understanding](https://developers.openai.com/api/docs/guides/audio-understanding)（20 分钟/100MiB/50MiB/64MiB decoded/600 与 1200 token 数）
- 指南：[Data controls / your-data](https://developers.openai.com/api/docs/guides/your-data)（ZDR、hosted video 临时副本与删除、Files 保留）
- 更新日志：[API Changelog](https://developers.openai.com/api/docs/changelog)（GPT‑6.3 Astra 的 video_read 条目、check frames 示例、closer look 说明）
- 系统卡：[GPT‑6.3 Astra System Card](https://deploymentsafety.openai.com/gpt-6-3-astra)（含 Audio and Video Perception、Native Audio Safety、Video Safety；页面按 section 分页，抓取主文档 20 万字符）
- 官方 GitHub SDK 示例：[openai/openai-python/examples/responses/client_side_video_understanding](https://github.com/openai/openai-python/tree/main/examples/responses/client_side_video_understanding)（README、`__init__.py`、`media.py`、`__main__.py`；访问具体 raw 文件）
- ChatGPT Help Center：[Analyze uploaded videos with Video Understanding](https://help.openai.com/en/articles/20001708-analyze-uploaded-videos-with-video-understanding)（MP4/WebM/512MB、产品限制、局限声明）
- ChatGPT Help Center：[Analyzing uploaded audio with Audio Understanding](https://help.openai.com/en/articles/20001743-analyzing-uploaded-audio-with-audio-understanding)、[Uploading files, audio, and videos to ChatGPT](https://help.openai.com/en/articles/8555545-uploading-files-audio-and-videos-to-chatgpt)（音频格式、512MB、可用性）
- 前代对照（官方 Cookbook）：[Processing and narrating a video with GPT‑4.1-mini’s visual capabilities](https://developers.openai.com/cookbook/examples/gpt_with_vision_for_video_understanding)（2025-04-22；通过静态帧/vision 理解视频）

**官方社区（官方员工/版主回复可作一手；其他为社区观点）**

- 公告帖：[Introducing GPT‑6.3 Astra …](https://community.openai.com/t/introducing-gpt-6-3-astra-with-stronger-coding-native-audio-and-video-understanding-and-persistent-mode/1429732)，其中 post #18（Sign in with ChatGPT 音视频尚无公开承诺）、#64（版主 VeitB：Astra 用工具看视频 / 指向文档）；通过 `.json` 端点抓取全文。
- 用户 Feature request：[Native video input for GPT‑6.3 Astra](https://community.openai.com/t/feature-request-native-video-input-for-gpt-6-3-astra/1431681)（moyu；说明当前 client 集成复杂，属于社区意见而非官方路线图）。

**社区分析/学术（非 OpenAI 官方）**

- Flavio Copes：[A deep dive into GPT‑6.3 Astra](https://flaviocopes.com/gpt-6-3-astra/)（2026-12-14；个人 API trace 观察：4 次 video_read 聚焦短窗）——仅作行为性轶事。
- arXiv 综述：[Agentic Video Understanding: A Survey](https://arxiv.org/abs/2609.31713)（Xinyu Deng, Siwen Luo, Daochang Liu；v1 2026-09-21，v2 2026-10-21；DICTA 2026）——用于 “agentic video” 问题框架对照，不证明 OpenAI 与其有任何来源关系。
- 社区教程（仅作为 “多数内容为官方转述” 的样本，未作为事实来源）：Apidog、MindStudio、DataCamp 等 2026-12-12 起的解读页（搜索可见；部分抓取失败）。

---

*本文件仅为调研笔记，未安装/运行任何模型、未改代码；唯一写入产物为 `.agents/design-research/gpt-6.3-astra-video.md`。*
