# DeepSeek Harness 副驾驶（dsh-copilot）

**DeepSeek Harness 副驾驶** 是一个 DeepSeek Harness 插件，将我在日常工作中使用的全部辅助插件汇集在一起。

> 根入口保持薄 facade；独立的 `dsh-copilot-memory` 与 `dsh-copilot-media` 子插件通过根 bundle 的依赖声明与 Cordis patch 暴露。

## 仓库结构

| 路径 | 用途 |
| --- | --- |
| [`AGENTS.md`](AGENTS.md) | 给 agent 的约定：issue tracker、triage 标签、领域文档。 |
| [`docs/agents/`](docs/agents/) | Matt Pocock 工程技能读取的仓库级配置。 |
| [`.agents/skills/`](.agents/skills/) | 已安装的 agent 技能。 |
| [`package.json`](package.json) | pnpm 包清单，也是 Cordis bundle 清单。 |
| [`src/`](src/) | 根 bundle 的薄 facade 入口（不承载记忆实现）。 |
| [`packages/memory/`](packages/memory/) | 独立的 `dsh-copilot-memory` 子包（Host 插件、浏览器页、测试与文档）。 |
| [`packages/media/`](packages/media/) | 独立的 `dsh-copilot-media` 子包（媒体资产/证据/覆盖、按需本地转写与全文检索、匿名说话人轮次/独立对齐与按说话人过滤、五个媒体工具、硬件自适应模型管理与原生 Settings 配置页、测试与文档）。 |
| [`cordis.patch.yml`](cordis.patch.yml) | Cordis bundle 的 patch，插入 `dsh-copilot` 插件行。 |
| [`locale/`](locale/) | 插件管理器显示的标题与描述（en / zh）。 |
| [`icon.svg`](icon.svg) | 插件图标。 |
| [`pnpm-workspace.yaml`](pnpm-workspace.yaml) | pnpm workspace 配置，纳管 `packages/*`。 |

## 事项跟踪

Issue 与 spec 统一记录在 GitHub Issues 中，agent 遵循的约定见 [`docs/agents/issue-tracker.md`](docs/agents/issue-tracker.md)。

Triage 角色与同名标签一一对应：`needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix`，详见 [`docs/agents/triage-labels.md`](docs/agents/triage-labels.md)。

## 领域文档

本仓库采用单上下文（single-context）布局：领域术语存放在根目录的 `GLOSSARY.md`，架构决策存放在 `docs/adr/`。两者都会在首批术语或决策确定时按需创建，消费规则见 [`docs/agents/domain.md`](docs/agents/domain.md)。

## 插件入口

根目录的 [`package.json`](package.json) 是这个仓库的 Cordis bundle 清单：`dsh.bundle.patch` 指向 [`cordis.patch.yml`](cordis.patch.yml)，其中的 `insert` 行以 `id` 和 `name` 均为 `dsh-copilot` 的插件注册本包。

- 运行时入口：`exports["."]` → `dist/index.js`（先运行 `pnpm build`）；源码入口是 [`src/index.ts`](src/index.ts)，目前 `apply()` 为空实现，只保证插件可以加载。
- 显示信息：[`locale/en.json`](locale/en.json) 与 [`locale/zh.json`](locale/zh.json) 提供 `meta.title` / `meta.description`，图标为 [`icon.svg`](icon.svg)。
- 兼容版本：`engines.dsh` 为 `^0.3.0-rc.4`，对应创建时本机运行的 DSH `0.3.0-rc.4`。
- 根 bundle 通过 `cordis.patch.yml` 暴露独立 `dsh-copilot-memory` 与 `dsh-copilot-media` 插件行（依赖声明于根 `package.json`）。先在仓库根运行 `pnpm install && pnpm build`，再在 DSH 的 **Plugins** 页面用 **Add plugin** 选择本目录安装。
- 独立记忆包实现说明、宿主接缝与实测记录见 [`docs/implementation/ticket-2-host-integration.md`](docs/implementation/ticket-2-host-integration.md)。
- 媒体子插件基础接线与干净 profile 验收见 [`docs/implementation/media/ticket-19-host-tracer.md`](docs/implementation/media/ticket-19-host-tracer.md)；模型配置页与运行时/模型管理（#26）见 [`docs/implementation/media/ticket-26-model-settings.md`](docs/implementation/media/ticket-26-model-settings.md)；按需本地 Whisper 转写、后台任务、不可变转写证据与 `media_read`（#20）见 [`docs/implementation/media/ticket-20-asr-read.md`](docs/implementation/media/ticket-20-asr-read.md)；可重建的转写全文索引、带覆盖说明的有界命中与 `media_search`（#21）见 [`docs/implementation/media/ticket-21-fts-search.md`](docs/implementation/media/ticket-21-fts-search.md)；帧采样、裁剪/缩放、采样计划、请求—交付与图像能力门控（#22）见 [`docs/implementation/media/ticket-22-media-inspect.md`](docs/implementation/media/ticket-22-media-inspect.md)；本地声音/音乐标签、采样计划覆盖、标签过滤检索与音乐作品/录音/媒体资产契约（#24）见 [`docs/implementation/media/ticket-24-sound-music-labels.md`](docs/implementation/media/ticket-24-sound-music-labels.md)。目前五个固定工具 `media_open`/`media_overview`/`media_search`/`media_read`/`media_inspect` 均已实现并提供真实宿主验收记录。模型下载与配置管理本身不等于已实现语音识别；语音识别与声音/音乐标签需本地分析器可用（已安装的固定制品/受控运行时与模型快照）后才启用；全文/标签检索覆盖已索引的转写与窗口级声音/音乐标签证据；说话人/向量检索尚未实现，自动标签只属于具体媒体片段而非音乐作品属性，不写 memory。抽帧用 ffmpeg/ffprobe 且仅当当前会话模型路由报告支持图像时返回宿主图像块。
- 媒体子插件基础接线与干净 profile 验收见 [`docs/implementation/media/ticket-19-host-tracer.md`](docs/implementation/media/ticket-19-host-tracer.md)；模型配置页与运行时/模型管理（#26）见 [`docs/implementation/media/ticket-26-model-settings.md`](docs/implementation/media/ticket-26-model-settings.md)；按需本地 Whisper 转写、后台任务、不可变转写证据与 `media_read`（#20）见 [`docs/implementation/media/ticket-20-asr-read.md`](docs/implementation/media/ticket-20-asr-read.md)；可重建的转写全文索引、带覆盖说明的有界命中与 `media_search`（#21）见 [`docs/implementation/media/ticket-21-fts-search.md`](docs/implementation/media/ticket-21-fts-search.md)；帧采样、裁剪/缩放、采样计划、请求—交付与图像能力门控（#22）见 [`docs/implementation/media/ticket-22-media-inspect.md`](docs/implementation/media/ticket-22-media-inspect.md)；匿名说话人轮次、独立时间重叠对齐与按说话人过滤（#23）见 [`docs/implementation/media/ticket-23-speakers-alignment.md`](docs/implementation/media/ticket-23-speakers-alignment.md)。目前五个 `media_*` 工具均已实现并提供真实宿主验收记录。语音识别需本地分析器可用（已安装的固定 Whisper 制品或受控配置）后才启用；全文检索只覆盖已索引的转写证据；#23 的本地匿名说话人分离需要操作员外部提供 `sherpa-onnx-node` 运行时（不随包下载；缺省诚实降级，不影响转写/检索）；抽帧用 ffmpeg/ffprobe 且仅当当前会话模型路由报告支持图像时返回宿主图像块；声音标签/向量检索尚未实现。

## 开发

使用 pnpm workspace 管理仓库，工具链是 TypeScript + Node.js 原生 TypeScript 支持（Node.js >= 22.18，pnpm 12）。

```sh
pnpm install     # 安装依赖
pnpm dev         # 监听并运行 src/index.ts
pnpm typecheck   # 用 tsc 做类型检查（根 + memory + media）
pnpm build       # 编译根 src/，并构建 packages/memory 与 packages/media
pnpm test        # 运行 packages/memory 与 packages/media 的 node:test 契约/集成测试
node packages/media/eval/real-dsh.mjs --report docs/implementation/media/ticket-19-host-tracer-evidence.json # 媒体真实 DSH 干净 profile 验收 #19（手动）
node packages/media/eval/ticket-26-dsh.mjs --report docs/implementation/media/ticket-26-model-settings-evidence.json # 模型配置真实下载/取消/清理验收（手动，访问网络）
node packages/media/eval/ticket-20-asr-read.mjs --report docs/implementation/media/ticket-20-asr-read-evidence.json # #20 真实 Whisper 转写/读取验收（手动；需阶段 0A artifacts）
node packages/media/eval/ticket-23-speakers-alignment.mjs --speech real --report docs/implementation/media/ticket-23-speakers-alignment-evidence.json # #23 真实 sherpa 分离器 + Whisper 固定样本验收（手动；需阶段 0A artifacts）
node packages/media/eval/ticket-22-media-inspect.mjs --report docs/implementation/media/ticket-22-media-inspect-evidence.json # #22 真实宿主图像路由门控与真实 ffmpeg 抽帧验收（手动）
pnpm eval:memory # 运行固定离线记忆评测夹具（不访问网络/真实模型）
pnpm bench:memory # 运行多轮自动召回/主动深查离线基准（不访问真实网络）
pnpm bench:memory:storage # 大账本存储/重建/导出导入/冷重开基准（默认 2000 条、1024 维、6000 关系）
pnpm eval:memory:real # 真实 DSH 两臂对比 harness：默认 preflight；--run 需隔离真实凭据
pnpm start       # 运行编译后的 dist/index.js（需先 build）
```

- 评测与预算标定（工单 #15）：固定离线夹具、多轮离线基准（默认保留可配置 800ms/3000ms fail-open 预算）。`eval/real-dsh.mjs` / `eval/benchmark-real.mjs` 在没有隔离凭据时默认 preflight/blocked、不伪造结果；follow-up 已在隔离真实 DSH/Magpie 上用单模型完成 4 个固定任务 × 3 trials × 2 arms 的 24-run 对比（memory 12/12、baseline 0/12、recall 注入 12/12）和 120 样本/操作的合成网络延迟基准（全部成功）；这些是构建 `fe3c324` 的样本内结果（最终 `b94bdb9` 仅补 2-run smoke + memory_get probe），`generalNetBenefitEstablished=false`，不能外推为最终修订或通用净收益承诺。数据、限制与后续修订映射见 [docs/implementation/ticket-15-eval-calibration.md](docs/implementation/ticket-15-eval-calibration.md) 及 [docs/implementation/ticket-15-eval-build-map.json](docs/implementation/ticket-15-eval-build-map.json)。

- 存储加固与规模证据（`followup-storage-hardening`）：`secure_delete=ON` + 512 页 WAL 自动 checkpoint、硬删除/保留期后的有界 checkpoint（250 ms 忙等待）、显式 `runStorageMaintenance({compact:true})` VACUUM、真实多进程/锁竞争测试、Windows `vec0.dll` 加载/升级锁探针、可选 `better-sqlite3` 运行时后备，以及 2000 承诺/1024 维向量/6000 关系的规模报告；设计、数字与限制见 [docs/implementation/followup-storage-hardening.md](docs/implementation/followup-storage-hardening.md)。

- 入口源码在 [`src/index.ts`](src/index.ts)，目前是空实现的 Cordis 插件入口；`pnpm build` 后安装或运行。
- 独立插件包放在 `packages/<name>/`，pnpm 会自动纳入 workspace；记忆子包为 `packages/memory`（包名 `dsh-copilot-memory`）。
- [`tsconfig.json`](tsconfig.json) 开启了 `strict` 和 `erasableSyntaxOnly`：源码不使用 enum、namespace 等需要额外转换的语法，因此 Node 可以直接运行，`tsc` 也可以编译。
