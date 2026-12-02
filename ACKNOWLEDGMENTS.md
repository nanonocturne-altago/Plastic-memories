# 第三方来源与鸣谢

本清单于 2026-11-30 按 **0.5.0 实验版（build 59）** 的工作树及本地测试包核对。DSH 插件清单列有八个 JavaScript 模块，并附有宿主兼容指南。[插件清单](dsh/package.json) · [服务锁文件](package-lock.json) · [部署配置](compose.yaml)

## 测试包随附的第三方组件

- **Node.js 24.22.3**。macOS arm64 测试 DMG 的 App 内有 Node 可执行文件和 `Node-LICENSE`，同一磁盘映像另附记忆服务。Windows x64 便携 ZIP 的 `runtime/` 内有 `node.exe` 和上游 `LICENSE`。两端的服务目录均带下表四个 npm 包和各自的许可文件。[Node.js 官方发行目录](https://nodejs.org/dist/v24.22.3/) · [macOS 运行时打包](scripts/prepare-mac-model-runtime.py) · [Windows 打包](scripts/build-windows-portable.py)
- **llama.cpp b12556、LLVM OpenMP**。两个平台的测试包均附有官方 llama.cpp 运行时归档，供本机启动 `llama-server` 生成嵌入或重排候选。安装前核验归档的 SHA-256，GGUF 模型由用户另选。macOS 归档含 llama.cpp 的 MIT 许可。Windows Vulkan x64 归档含 `libomp.dll` 与 `LICENSE-LLVM-OpenMP`（Apache-2.0 with LLVM Exceptions）。本清单文末也收录了该版本 llama.cpp 的许可原文。[llama.cpp b12556](https://github.com/ggml-org/llama.cpp/releases/tag/b12556) · [LLVM OpenMP](https://openmp.llvm.org/) · [运行时管理](src/local-llama.mjs)

## 服务依赖与外部接口

| 项目或作者 | 用在何处 | 来源 |
| --- | --- | --- |
| Josh Wolfe 的 yazl 3.3.1、yauzl 3.4.0 | 服务用 yazl 生成 ZIP，用 yauzl 回读校验备份并在恢复时解包。yazl 引入 Brian J. Brennan 的 buffer-crc32 1.0.0，yauzl 引入 Andrew Kelley 的 pend 1.2.0。四个包均为 MIT。 | [yazl](https://github.com/thejoshwolfe/yazl) · [yauzl](https://github.com/thejoshwolfe/yauzl) · [buffer-crc32](https://github.com/brianloveswords/buffer-crc32) · [pend](https://github.com/andrewrk/node-pend) · [恢复实现](src/restore-backup.mjs) |
| Node.js、SQLite、Docker Compose、Qdrant | 服务通过 Node.js 的 SQLite 接口保存事实、修订和证据，以 FTS5 检索关键词。Compose 使用 Node 24 基础镜像和 Qdrant 1.20.0；Qdrant 提供温层与会话冷档的向量索引、带范围的查询及备份快照。 | [Node.js SQLite](https://nodejs.org/api/sqlite.html) · [SQLite FTS5](https://sqlite.org/fts5.html) · [Compose](https://github.com/docker/compose) · [Qdrant](https://github.com/qdrant/qdrant) |
| DeepSeek Harness、DeepSeek API | DSH 插件使用会话事件、工具注册、上下文注入和模型路由。服务还可单独调用 DeepSeek 对话 API，以 JSON 选出与查询相关的候选记忆。 | [DSH 插件入口](dsh/index.mjs) · [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) · [API 文档](https://api-docs.deepseek.com/guides/json_mode/) |
| llama.cpp、Qwen 团队 | 通过 llama.cpp 调用 Qwen3-Embedding 生成向量，或调用 Qwen3-Reranker 对候选评分。0.6B 与 8B 重排器均已实际推理并完成留出集对照。 | [llama.cpp](https://github.com/ggml-org/llama.cpp) · [Qwen 模型系列](https://github.com/QwenLM/Qwen3-Embedding) |

## 格式、宿主与设计参考

| 项目或作者 | 具体贡献 | 来源 |
| --- | --- | --- |
| SillyTavern、Character Card V2 / V3 规范作者 | 兼容版 Stage 导入 JSON 和常规 PNG 卡（`chara`、`ccv3`）。记忆插件读取角色字段、内置世界书和角色注记，按关键词、顺序、预算及聊天深度注入相应内容。感谢 malfoyslastname、kwaroran 及规范贡献者。 | [V2](https://github.com/malfoyslastname/character-card-spec-v2) · [V3](https://github.com/kwaroran/character-card-spec-v3) · [世界书](https://docs.sillytavern.app/usage/core-concepts/worldinfo/) · [本项目实现](dsh/roleplay.mjs) |
| Nous Research 的 Hermes Agent | 会话目录适配脚本按 Hermes 的 SQLite 结构只读访问指定 profile，将原生会话 ID、标题和更新时间登记到控制台。 | [Hermes 会话存储](https://hermes-agent.nousresearch.com/docs/user-guide/sessions) · [适配脚本](scripts/publish-hermes-sessions.mjs) |
| FULASKA 的 Live2D Stage、Yuuyuko-uu 的鱼搭子挂件 | 虚拟机的角色扮演聊天宿主使用基于 FULASKA v1.1.0 的 Stage 派生版，沿用其 Electron 舞台底座。记忆插件通过 ACP 所在的 DSH 会话接入。Yuuyuko-uu 的独立挂件则提供了按其已绑定会话接入的兼容场景。 | [FULASKA v1.1.0](https://github.com/FULASKA/-live2d-/releases/tag/v1.1.0) · [鱼搭子挂件](https://github.com/Yuuyuko-uu/dsh-fish-buddy) |
| Mem0 | 从本轮对话提取事实、对照已有记忆并增量更新的流程参考。本版提取器处理双方发言，核对证据中的说话者和逐字引文，并按现实或剧情范围写入。 | [Mem0 实现](https://github.com/mem0ai/mem0/blob/main/mem0-ts/src/oss/src/memory/index.ts) · [本项目提取器](dsh/extract.mjs) |
| Yuuyuko-uu 的「鱼的记忆」与「星汐」 | 「鱼的记忆」为早期召回衰减策略提供参考，旧版的半衰期同为 `30 × (1 + 2 × 重要度)` 天。本版在候选准入分中加入最高 0.01、每 90 天减半的近期加分。「星汐」的身份档案、按日日记和原文回查是前期调研参考。 | [上游衰减实现](https://github.com/Yuuyuko-uu/dsh-fish-memory/blob/ab3a80ed5b7608887323f6cb19c976052d5c2e78/lib/index.js#L3104-L3124) · [当前排序实现](src/retrieval.mjs) · [星汐](https://github.com/Yuuyuko-uu/dsh-xingxi) |
| chenkezhen480 的 dsh-world、Anthropic 的 Claude | 本项目的《dsh-world 与 Claude 记忆架构对照》为 L3 页面设计提供了参考。方案将可按授权回查的对话原文（L3a）和经审核、可追溯到事实的认识页（L3b）分开呈现。 | [dsh-world](https://github.com/chenkezhen480/dsh-world) · [本项目设计记录](docs/角色直写与L3展示方案.md) |
| Cormack、Clarke、Buettcher | 关键词和向量两路的名次用倒数排名融合（RRF）合并，每路累加 `1 / (60 + 名次)`，名次从 1 起算。此项标注算法出处。 | [SIGIR 2009 原论文](https://doi.org/10.1145/1571941.1572114) · [本项目实现](src/retrieval.mjs) |

## 评测模型、模型转换与工具

- **Mapika Decider** 的 2B v12 Q4_K_M 权重用于 Windows 和 Ubuntu 虚拟机实测。评测适配器采用上游 Choice 提示结构，读取 A/B 两个选项的 logits，并使用上游温度 2.465 算出相关性，再通过本地 `/v1/rerank` 返回分数。[上游项目](https://github.com/Mapika/decider) · [模型卡](https://huggingface.co/Mapika/decider-2b-GGUF)
- **Qwen、Mungert、dengcao** 分别对应 8B 重排器的原模型、GGUF 内记录的量化者和实际下载仓库。本地转换保留主体张量，取 yes/no 两行组成分类头，并从已验证的 0.6B GGUF 复用重排模板、标签及 pooling 元数据。该 0.6B 文件与 ggml-org 公布的 SHA-256 一致，现存记录只确认文件身份。[Qwen 原模型版本](https://huggingface.co/Qwen/Qwen3-Reranker-8B/tree/6377d206a1e060785402dd3ada4e6f06a3f7fe12) · [8B 下载仓库](https://modelscope.cn/models/dengcao/Qwen3-Reranker-8B-GGUF) · [0.6B 文件指纹](https://huggingface.co/ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF/blob/main/qwen3-reranker-0.6b-q8_0.gguf)
- **TypeSafe 的 Jev 示例**为先检索候选、再逐条判别的实验设计提供参考；**zandy700/Jev-Assistant** 用于调研聊天候选回复的用途。报告中的真实判别结果分别归属实际调用的 DeepSeek、Qwen 或 Mapika Decider。**Puppeteer** 的 `puppeteer-core` 用于浏览器控制台验收。[TypeSafe 示例](https://docs.typesafe.ai/cookbooks/classifying_rag_passages) · [Jev-Assistant](https://github.com/zandy700/Jev-Assistant) · [Puppeteer](https://github.com/puppeteer/puppeteer) · [界面验收用例](tests/ui.integration.mjs)
- **DSH 分级对话评测**通过 Stage 会话适配器驱动 DeepSeek Harness。在线组调用 DeepSeek 的 Anthropic Messages 兼容接口，复测自动提取、召回和原文读取权限。[评测说明](eval/graded-dialogue/README.md) · [DeepSeek 接口文档](https://api-docs.deepseek.com/guides/anthropic_api/)

## 同类项目实测与实现参考

2026-11-26，我们编写对照用例，用合成数据在隔离环境中实测了以下八个项目。表中链接指向当时检出的提交。前三项影响了控制台的只读交互，第四项用于短查询实验。

| 作者与项目 | 参考了什么，以及本项目如何使用 |
| --- | --- |
| misaelzapata · [memoirs](https://github.com/misaelzapata/memoirs/tree/a4e17cb071af4c48ba84f9fa6279ffc207926564) | 冲突页并排展示两份事实和文字差异，核对时可追溯来源。我们用自己的事实版本和更正候选标出增删文字。 |
| Yuuyuko-uu · [星汐（dsh-xingxi）](https://github.com/Yuuyuko-uu/dsh-xingxi/tree/d05f40ca944d18421cd2af69022693f8456e09fc) | 参考按日期定位日记、在原会话范围回查的做法。控制台按上海日期分组当前范围已加载的事实，并显示已加载条数。 |
| EternalNight996 · [memory-eternal](https://github.com/EternalNight996/memory-eternal/tree/a8bdd75e9021e8ed80dc465c9c89960db5937472) | 实测 MCP 宿主发现和诊断包。可交给维护者的诊断信息启发了控制台的「复制诊断摘要」，输出候选数、选中数和耗时。 |
| Yuuyuko-uu · [鱼的记忆（dsh-fish-memory）](https://github.com/Yuuyuko-uu/dsh-fish-memory/tree/4ec4855d8733f34f1847356bdb225bc26ceaca0a) | 我们编写了 12 道中文查询，在两套实现上比较单字漏召回和泛词误召回。这组题进入回归测试，另设默认关闭的纯关键词短查询策略。 |
| Tkingxiao · [dsh-memu-memory](https://github.com/Tkingxiao/dsh-memu-memory/tree/9824f33f9f2dda9c377a46e285136c427705d209) | 比较单条事实的 `knownBy` 知情名单，实测同一剧情中不同角色在列表和召回中的可见性。 |
| KKL08 · [dsh-plastic-memory](https://github.com/KKL08/dsh-plastic-memory/tree/c4fa46841cb8b0f44494238f0024b36301779b38) | 用其变更集对照批量整理的设计，重点看逐项回执、跳过过时操作与单步撤销。 |
| MemTensor · [MemOS](https://github.com/MemTensor/MemOS/tree/3a16e5fe3048a209f722806f4123fa2e533588fd) | 参考其本地插件的 DSH 适配测试，比较召回超时、迟到结果和取消后下一轮能否继续工作。 |
| vectorize-io · [Hindsight](https://github.com/vectorize-io/hindsight/tree/00c9d19e2d9386a54d84a9a12b9fc385df7009e1) | 对照多路召回的名次记录、去重及小预算下如何保留完整事实，用于评估检索策略。 |

本版的修订差异、日期分组和诊断摘要由控制台读取本项目的数据生成。中文短查询测试按选中的完整事实 ID 列表判分。[控制台实现](setup/memories.js) · [中文对照题](eval/chinese-short-queries.json) · [短查询回归测试](tests/chinese-short-queries.test.mjs)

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
