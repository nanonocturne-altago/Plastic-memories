# 第三方来源与鸣谢

**Plastic memories 0.6.1 · Build 97** 于 2026 年 12 月 14 日发布为预发布版。[发行页](https://github.com/nanonocturne-altago/Plastic-memories/releases/tag/v0.6.1-build97) · [标签对应的源码](https://github.com/nanonocturne-altago/Plastic-memories/tree/v0.6.1-build97) · [引用示例与 BibTeX](README.md#引用与鸣谢) · [CITATION.cff](CITATION.cff)

要核对安装包里的代码和许可，请看[随包组件](#build-97-随包组件)和[服务依赖](#服务依赖与外部接口)。[设计参考](#格式宿主与设计参考)和[对照实验](#同类项目实测与实现参考)也收录了仅用于改进自有实现的项目。联测记录保留当时实际使用的构建号。

## Build 97 随包组件

三个公开安装包均包含 Node.js 24.22.3、llama.cpp b12556 运行时归档、记忆服务和同一份 DSH 插件。GGUF 模型权重由用户另选。安装包的 SHA-256 见[发行校验清单](https://github.com/nanonocturne-altago/Plastic-memories/releases/download/v0.6.1-build97/SHA256SUMS.txt)。

| 安装包 | 第三方组件与许可文件 |
| --- | --- |
| macOS arm64 DMG | App 的 `Contents/Resources/llama/` 下有 `Node-LICENSE` 和含 MIT 许可的 llama.cpp 归档。服务目录为「Plastic memories 服务」。[Node.js 24.22.3](https://nodejs.org/dist/v24.22.3/) · [Mac 打包脚本](scripts/prepare-mac-model-runtime.py) |
| Windows x64 网页版和 Electron 版 | `runtime/LICENSE` 随 Node.js 分发。`app/llama-runtime/` 中的 Vulkan 归档含 `libomp.dll` 和 `LICENSE-LLVM-OpenMP`（Apache-2.0 with LLVM Exceptions）。llama.cpp 的 MIT 许可全文见文末。[llama.cpp b12556](https://github.com/ggml-org/llama.cpp/releases/tag/b12556) · [LLVM OpenMP](https://openmp.llvm.org/) |
| Windows x64 Electron 版另附 | Electron 45.6.0 提供独立窗口。解压目录根部的 `LICENSE` 属于 Electron，`LICENSES.chromium.html` 列出 Chromium 及其组件的许可。Plastic memories 的许可位于 `app/LICENSE`。[Electron 45.6.0](https://github.com/electron/electron/releases/tag/v45.6.0) · [Windows 打包脚本](scripts/build-windows-portable.py) |

三个包的服务目录均附有下表四个 npm 依赖及各自的 `LICENSE`。本项目的 `dsh-fish-buddy-memory-0.6.1.tgz` 含 20 个 JavaScript 模块，压缩包 SHA-256 为 `94700d8620144c099b0443a36c079719d45a2d325eeaab4e51afef4e252d9930`。[项目许可](LICENSE) · [服务锁文件](package-lock.json) · [插件清单](dsh/package.json) · [问答证据规则](dsh/ANSWERING.md) · [宿主兼容指南](dsh/HOST-COMPATIBILITY.md)

## 服务依赖与外部接口

| 项目或作者 | 用在何处 | 来源 |
| --- | --- | --- |
| Josh Wolfe 的 yazl 3.3.1、yauzl 3.4.0 | 服务用 yazl 生成 ZIP，用 yauzl 回读校验备份并在恢复时解包。yazl 引入 Brian J. Brennan 的 buffer-crc32 1.0.0，yauzl 引入 Andrew Kelley 的 pend 1.2.0。四个包均为 MIT。 | [yazl](https://github.com/thejoshwolfe/yazl) · [yauzl](https://github.com/thejoshwolfe/yauzl) · [buffer-crc32](https://github.com/brianloveswords/buffer-crc32) · [pend](https://github.com/andrewrk/node-pend) · [恢复实现](src/restore-backup.mjs) |
| Node.js、SQLite、Docker Compose | 服务通过 `node:sqlite` 保存事实、修订和证据，以 FTS5 检索关键词。Compose 部署使用 Node 24 基础镜像，并单独启动 Qdrant。 | [Node.js SQLite](https://nodejs.org/api/sqlite.html) · [SQLite FTS5](https://sqlite.org/fts5.html) · [Compose](https://github.com/docker/compose) · [部署配置](compose.yaml) |
| Qdrant | Compose 固定使用 1.20.3。启用混合检索后，服务通过 HTTP 调用 Qdrant 的稠密向量检索和原生 BM25 全文检索，使用 `multilingual` 分词器索引有效记忆正文及现实会话归档切片。Qdrant 还提供按范围过滤和集合快照。 | [Qdrant 1.20 全文检索](https://qdrant.tech/blog/qdrant-1.20.x/) · [索引实现](src/vector.mjs) · [数据范围与回退](docs/qdrant-bm25.md) |
| DeepSeek Harness、DeepSeek API | DSH 插件使用会话事件、工具注册、上下文注入和模型路由。服务还可单独调用 DeepSeek 对话 API，以 JSON 选出与查询相关的候选记忆。 | [DSH 插件入口](dsh/index.mjs) · [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) · [API 文档](https://api-docs.deepseek.com/guides/json_mode/) |
| OpenAI、DeepSeek、Google Gemini、阿里云百炼（Qwen） | 可选的对话重排使用宿主提供的模型和凭据。服务用 Node.js 的 `fetch` 调用 Chat Completions 兼容端点，校验模型返回的候选编号。 | [判别请求](src/judgment.mjs) · [OpenAI](https://platform.openai.com/docs/api-reference/chat/create) · [DeepSeek](https://api-docs.deepseek.com/) · [Gemini](https://ai.google.dev/gemini-api/docs/openai) · [百炼](https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope) |
| llama.cpp、Qwen 团队 | 通过 llama.cpp 调用 Qwen3-Embedding 生成向量，或调用 Qwen3-Reranker 对候选评分。0.6B 与 8B 重排器均已实际推理并完成留出集对照。 | [llama.cpp](https://github.com/ggml-org/llama.cpp) · [Qwen 模型系列](https://github.com/QwenLM/Qwen3-Embedding) |

## 格式、宿主与设计参考

| 项目或作者 | 具体贡献 | 来源 |
| --- | --- | --- |
| Model Context Protocol（MCP）规范贡献者 | 本项目用 Node.js 实现 stdio 服务，通过 JSON-RPC 协商协议版本、列出工具并处理调用。支持 2025-03-26 与 2024-11-05 两版协议，按配置开放写入、遗忘和历史原文查询。 | [stdio 规范](https://modelcontextprotocol.io/specification/2025-03-26/basic/transports) · [协议实现](src/mcp-server.mjs) · [客户端接入](docs/mcp-guide.md) |
| SillyTavern、Character Card V2 / V3 规范作者 | 兼容版 Stage 导入 JSON 和常规 PNG 卡（`chara`、`ccv3`）。记忆插件读取角色字段、内置世界书和角色注记，按关键词、顺序、预算及聊天深度注入相应内容。感谢 malfoyslastname、kwaroran 及规范贡献者。 | [V2](https://github.com/malfoyslastname/character-card-spec-v2) · [V3](https://github.com/kwaroran/character-card-spec-v3) · [世界书](https://docs.sillytavern.app/usage/core-concepts/worldinfo/) · [本项目实现](dsh/roleplay.mjs) |
| Nous Research 的 Hermes Agent | 会话目录适配脚本按 Hermes 的 SQLite 结构只读访问指定 profile，将原生会话 ID、标题和更新时间登记到控制台。 | [Hermes 会话存储](https://hermes-agent.nousresearch.com/docs/user-guide/sessions) · [适配脚本](scripts/publish-hermes-sessions.mjs) |
| FULASKA 的 Live2D Stage、Yuuyuko-uu 的鱼搭子挂件 | 虚拟机的角色扮演聊天宿主使用基于 FULASKA v1.1.0 的 Stage 派生版，沿用其 Electron 舞台底座。记忆插件通过 ACP 所在的 DSH 会话接入。Yuuyuko-uu 的独立挂件则提供了按其已绑定会话接入的兼容场景。 | [FULASKA v1.1.0](https://github.com/FULASKA/-live2d-/releases/tag/v1.1.0) · [鱼搭子挂件](https://github.com/Yuuyuko-uu/dsh-fish-buddy) |
| Mem0 | 从本轮对话提取事实、对照已有记忆并增量更新的流程参考。本版提取器处理双方发言，核对证据中的说话者和逐字引文，并按现实或剧情范围写入。 | [Mem0 实现](https://github.com/mem0ai/mem0/blob/main/mem0-ts/src/oss/src/memory/index.ts) · [本项目提取器](dsh/extract.mjs) |
| Yuuyuko-uu 的「鱼的记忆」与「星汐」 | 「鱼的记忆」为早期召回衰减策略提供参考，旧版的半衰期同为 `30 × (1 + 2 × 重要度)` 天。本版在候选准入分中加入最高 0.01、每 90 天减半的近期加分。「星汐」的身份档案、按日日记和原文回查是前期调研参考。 | [上游衰减实现](https://github.com/Yuuyuko-uu/dsh-fish-memory/blob/ab3a80ed5b7608887323f6cb19c976052d5c2e78/lib/index.js#L3104-L3124) · [当前排序实现](src/retrieval.mjs) · [星汐](https://github.com/Yuuyuko-uu/dsh-xingxi) |
| chenkezhen480 的 dsh-world、Anthropic 的 Claude | 本项目的《dsh-world 与 Claude 记忆架构对照》为 L3 页面设计提供了参考。方案将可按授权回查的对话原文（L3a）和经审核、可追溯到事实的认识页（L3b）分开呈现。 | [dsh-world](https://github.com/chenkezhen480/dsh-world) · [本项目设计记录](docs/角色直写与L3展示方案.md) |
| Robertson、Zaragoza | 两位作者的综述介绍了 BM25 的概率相关性模型。中文全文检索的分词和 BM25 计分由 Qdrant 执行，本项目负责核对候选的范围、修订和原文。 | [BM25 综述](https://doi.org/10.1561/1500000019) · [中文召回验收](docs/qdrant-bm25-acceptance.md) |
| Cormack、Clarke、Buettcher | 倒数排名融合（RRF）按每路从 1 开始的名次累加 `1 / (60 + 名次)`。长期记忆合并关键词、稠密向量、可选词表扩展和 BM25 候选。现实会话归档合并稠密向量和 BM25 结果。 | [SIGIR 2009 原论文](https://doi.org/10.1145/1571941.1572114) · [长期记忆](src/retrieval.mjs) · [归档检索](src/history.mjs) |

## 评测模型、模型转换与工具

- **Mapika Decider** 的 2B v12 Q4_K_M 权重用于 Windows 和 Ubuntu 虚拟机实测。评测适配器采用上游 Choice 提示结构，读取 A/B 两个选项的 logits，并使用上游温度 2.465 算出相关性，再通过本地 `/v1/rerank` 返回分数。[上游项目](https://github.com/Mapika/decider) · [模型卡](https://huggingface.co/Mapika/decider-2b-GGUF)
- **Qwen、Mungert、dengcao** 分别对应 8B 重排器的原模型、GGUF 内记录的量化者和实际下载仓库。本地转换保留主体张量，取 yes/no 两行组成分类头，并从已验证的 0.6B GGUF 复用重排模板、标签及 pooling 元数据。该 0.6B 文件与 ggml-org 公布的 SHA-256 一致，现存记录只确认文件身份。[Qwen 原模型版本](https://huggingface.co/Qwen/Qwen3-Reranker-8B/tree/6377d206a1e060785402dd3ada4e6f06a3f7fe12) · [8B 下载仓库](https://modelscope.cn/models/dengcao/Qwen3-Reranker-8B-GGUF) · [0.6B 文件指纹](https://huggingface.co/ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF/blob/main/qwen3-reranker-0.6b-q8_0.gguf)
- **TypeSafe 的 Jev 示例**为先检索候选、再逐条判别的实验设计提供参考；**zandy700/Jev-Assistant** 用于调研聊天候选回复的用途。报告中的真实判别结果分别归属实际调用的 DeepSeek、Qwen 或 Mapika Decider。**Puppeteer** 的 `puppeteer-core` 用于浏览器控制台验收。[TypeSafe 示例](https://docs.typesafe.ai/cookbooks/classifying_rag_passages) · [Jev-Assistant](https://github.com/zandy700/Jev-Assistant) · [Puppeteer](https://github.com/puppeteer/puppeteer) · [界面验收用例](tests/ui.integration.mjs)
- **DSH 分级对话评测**通过 Stage 会话适配器驱动 DeepSeek Harness。在线组调用 DeepSeek 的 Anthropic Messages 兼容接口，复测自动提取、召回和原文读取权限。[评测说明](eval/graded-dialogue/README.md) · [DeepSeek 接口文档](https://api-docs.deepseek.com/guides/anthropic_api/)

## 同类项目实测与实现参考

### Basalt-Ledger-KV 与按编号回查原文

感谢 **bishikira 和 Basalt-Ledger-KV 的贡献者**。我们在 12 月 13 日运行了该项目的回读测试，并用合成对话验证了 `Archive.evidence()` 如何按编号选择原文。这个实验启发了两项改进。[实测提交 dadc380](https://github.com/bishikira/Basalt-Ledger-KV/tree/dadc380c114e686eeaad4530860c472accceff31) · [上游回读实现](https://github.com/bishikira/Basalt-Ledger-KV/blob/dadc380c114e686eeaad4530860c472accceff31/recall/restore.py) · [上游对 Ledger 和 Basalt 的署名](https://github.com/bishikira/Basalt-Ledger-KV/blob/dadc380c114e686eeaad4530860c472accceff31/NOTICE)

- **完整编号检索。** Build 96 在当前池和范围内用 SQLite 查找原文，在分页前核对大小写、分隔符与编号边界。完整匹配排在近似项之前，展开时定位到命中位置。[检索实现](src/history-store.mjs) · [编号与分页测试](tests/history-identifiers.test.mjs)
- **查看当时依据。** 在测试对话中，用户把集合地点从北门改到南门。按编号只取最后一行时，读到的是助手的反问「原来是北门吗？」。这个例子促使我们复查更正和引文的处理方式。Build 95 起，召回记录按当时选中的修订号和引文标识回查证据，可与现行正文并排核对。两次召回即使选中同一版事实，也可能各自引用不同原句。[服务端记录](src/context.mjs) · [依据回查](src/store.mjs) · [同版不同引文测试](tests/recall-basis.test.mjs)

本项目自行实现上述检索与修订逻辑。上游 Python 回读器用于对照实验，三个发行包均未集成 Basalt 推理引擎或 KV 缓存补丁。

### 12 月的宿主兼容性与错误记忆实验

12 月 1 日的共存实验使用 build 68、DeepSeek Harness 0.2.2-rc.3 和 Cordis 4.1.0。三个第三方插件分别安装在隔离的 DSH 环境中。Plastic memories 通过 DSH 的压缩事件记录被覆盖的消息序号，按会话和范围归档。原文回读和工具同名测试核查的是各插件一起运行时的表现。[DSH](https://github.com/deepseek-ai/deepseek-harness) · [Cordis](https://github.com/cordiverse/cordis) · [本项目归档实现](src/session-volumes.mjs)

| 项目与作者 | 实际使用及归属 |
| --- | --- |
| zman406986 · CREMATOR | 运行 `cremator-dsh` 和 `@cremator/core` 0.1.3，用其忘却工具和重复读取裁剪机制检查工具输出裁剪后能否按回执恢复原文。[上游项目](https://github.com/zman406986/Agent-Memory-CREMATOR) |
| tuhengyu（Toctsu）· dsh-full-life-memory | 测试 `@tuhengyu/dsh-full-life-memory` 0.8.0 的上下文折叠。另在上游测试副本中适配配置读取，分别触发宿主接受与拒绝替换，检查 Plastic memories 的归档何时封卷。build 72 的拒绝替换复测也用了该副本；此处的直接修改仅用于联测。[0.8.0 发行包](https://www.npmjs.com/package/@tuhengyu/dsh-full-life-memory/v/0.8.0) · [项目仓库](https://github.com/Toctsu/dsh-full-life-memory) |
| MarsStorm · dsh-hierarchical-fishmemory、空气凤梨 · feiyu-memory | 双库实验使用 Mars 1.41.1。我们在两个库中给同一件藏品写入不同编号，再核对绑定与未绑定会话中的同名 `fish_recall` 究竟读了哪个库。MarsStorm 在该版本的 README 中将日记引擎设计与大部分文档归功于空气凤梨的 feiyu-memory。[Mars 实测提交与署名](https://github.com/MarsStorm/dsh-hierarchical-fishmemory/blob/014e2cd3f456746900c512a0a656a7597dc09289/README.md) · [feiyu-memory](https://github.com/AirPineApplea/feiyu-memory) |
| Mieksido · SurfCore | 12 月 2 日用 build 79 的记忆 HTTP 接口与 SurfCore `v0.8.11-pre-release.1` 做隔离实验。实际调用其目标形成与下一步选择接口，对照“更正一条记忆”与“撤回依赖该记忆的提醒目标”。提醒是合成用例，实验只观察可选动作，没有对外发送提醒。SurfCore 用于验证两个系统的行为边界。[SurfCore 实测提交](https://github.com/Mieksido/surfcore/tree/c5a2db9f45c886a296effafc245b5fcb054ebaa7) |

**评测宿主与模型。** 共存实验的问答使用本地 Qwen3-1.7B Q8_0。build 68/69 的压缩后召回对照在 DSH/Stage 中使用 DeepSeek V4 Flash；另在 Hermes Agent 中用 Qwen 4 Max 与 DeepSeek V4 Flash 比较相同材料的回答。连续 20 轮的对照还使用了 Mac 版 Gemini App。SurfCore 实验使用本地记录的 `qwen3.8-27b-orig.gguf`，经 llama.cpp 直接调用或由 Hermes Agent 调用。这里列出的是实验环境和记录的模型名。[Qwen3-1.7B 模型卡](https://huggingface.co/Qwen/Qwen3-1.7B) · [Hermes Agent](https://github.com/NousResearch/hermes-agent)

### 11 月的八个对照项目

2026-11-26，我们编写对照用例，用合成数据在隔离环境中实测了以下八个项目。表中链接指向当时检出的提交。前三项影响了控制台的只读交互，第四项用于短查询实验。

| 作者与项目 | 参考了什么，以及本项目如何使用 |
| --- | --- |
| misaelzapata · [memoirs](https://github.com/misaelzapata/memoirs/tree/a4e17cb071af4c48ba84f9fa6279ffc207926564) | 冲突页并排展示两份事实和文字差异，核对时可追溯来源。我们用自己的事实版本和更正候选标出增删文字。 |
| Yuuyuko-uu · [星汐（dsh-xingxi）](https://github.com/Yuuyuko-uu/dsh-xingxi/tree/d05f40ca944d18421cd2af69022693f8456e09fc) | 参考按日期定位日记、在原会话范围回查的做法。控制台按本机系统日期分组当前范围已加载的事实，并显示已加载条数。 |
| EternalNight996 · [memory-eternal](https://github.com/EternalNight996/memory-eternal/tree/a8bdd75e9021e8ed80dc465c9c89960db5937472) | 实测 MCP 宿主发现和诊断包。可交给维护者的诊断信息启发了控制台的「复制诊断摘要」，输出候选数、选中数和耗时。 |
| Yuuyuko-uu · [鱼的记忆（dsh-fish-memory）](https://github.com/Yuuyuko-uu/dsh-fish-memory/tree/4ec4855d8733f34f1847356bdb225bc26ceaca0a) | 我们编写了 12 道中文查询，在两套实现上比较单字漏召回和泛词误召回。这组题进入回归测试，另设默认关闭的纯关键词短查询策略。 |
| Tkingxiao · [dsh-memu-memory](https://github.com/Tkingxiao/dsh-memu-memory/tree/9824f33f9f2dda9c377a46e285136c427705d209) | 比较单条事实的 `knownBy` 知情名单，实测同一剧情中不同角色在列表和召回中的可见性。 |
| KKL08 · [dsh-plastic-memory](https://github.com/KKL08/dsh-plastic-memory/tree/c4fa46841cb8b0f44494238f0024b36301779b38) | 用其变更集对照批量整理的设计，重点看逐项回执、跳过过时操作与单步撤销。 |
| MemTensor · [MemOS](https://github.com/MemTensor/MemOS/tree/3a16e5fe3048a209f722806f4123fa2e533588fd) | 参考其本地插件的 DSH 适配测试，比较召回超时、迟到结果和取消后下一轮能否继续工作。 |
| vectorize-io · [Hindsight](https://github.com/vectorize-io/hindsight/tree/00c9d19e2d9386a54d84a9a12b9fc385df7009e1) | 对照多路召回的名次记录、去重及小预算下如何保留完整事实，用于评估检索策略。 |

控制台从本项目的事实修订和召回记录生成上述视图。中文短查询测试按选中的完整事实 ID 列表判分。[差异展示](setup/memories-dialog.js) · [日期分组](setup/memories-facts.js) · [诊断摘要](setup/memories-history.js) · [中文对照题](eval/chinese-short-queries.json) · [短查询回归测试](tests/chinese-short-queries.test.mjs)

## 早期方案调研

感谢 gardianofthedarkness 指出 novel-ontology-pi 的 v3 分支。其 Novel Console 从小说中梳理人物、地点和故事线，为我们比较剧情记忆的组织方式提供了参考。[novel-ontology-pi v3 调研版本](https://github.com/gardianofthedarkness/novel-ontology-pi/tree/33d62dd081dad6f12b903fd54a5942c4a950b347)

## llama.cpp b12556 许可原文

以下内容取自该版本官方 macOS 归档中的 `LICENSE`，同样适用于同一发行版本的 Windows llama.cpp 运行时。[上游许可](https://github.com/ggml-org/llama.cpp/blob/b12556/LICENSE)

```text
MIT License

Copyright (c) 2023-2026 The ggml authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
