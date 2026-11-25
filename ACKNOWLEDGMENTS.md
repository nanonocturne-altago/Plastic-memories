# 第三方来源与鸣谢

本清单对应 **0.5.0 实验版（macOS build 52）**。macOS 预发布 DMG 提供桌面控制台及其界面资源。DSH 插件包包含七个 JavaScript 模块、插件配置、包清单及说明。记忆服务从源码安装 npm 依赖，Compose 部署另取容器镜像，模型由所连接的推理服务提供。[服务锁文件](package-lock.json) · [插件清单](dsh/package.json) · [部署配置](compose.yaml)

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
| Mem0 | 从本轮对话提取事实、对照已有记忆并增量更新的流程参考。0.4.1 的提取器处理双方发言，核对证据中的说话者和逐字引文，并按现实或剧情范围写入。 | [Mem0 实现](https://github.com/mem0ai/mem0/blob/main/mem0-ts/src/oss/src/memory/index.ts) · [本项目提取器](dsh/extract.mjs) |
| Yuuyuko-uu 的「鱼的记忆」与「星汐」 | 「鱼的记忆」为早期召回衰减策略提供参考，旧版的半衰期同为 `30 × (1 + 2 × 重要度)` 天。0.4.1 仅在候选准入分中加入最高 0.01、每 90 天减半的近期加分。「星汐」的身份档案、按日日记和原文回查是前期调研参考。 | [上游衰减实现](https://github.com/Yuuyuko-uu/dsh-fish-memory/blob/ab3a80ed5b7608887323f6cb19c976052d5c2e78/lib/index.js#L3104-L3124) · [当前排序实现](src/retrieval.mjs) · [星汐](https://github.com/Yuuyuko-uu/dsh-xingxi) |
| Cormack、Clarke、Buettcher | 关键词和向量两路的名次用倒数排名融合（RRF）合并，每路累加 `1 / (60 + 名次)`，名次从 1 起算。此项标注算法出处。 | [SIGIR 2009 原论文](https://doi.org/10.1145/1571941.1572114) · [本项目实现](src/retrieval.mjs) |

## 评测模型、模型转换与工具

- **Mapika Decider** 的 2B v12 Q4_K_M 权重用于 Windows 和 Ubuntu 虚拟机实测。评测适配器采用上游 Choice 提示结构，读取 A/B 两个选项的 logits，并使用上游温度 2.465 算出相关性，再通过本地 `/v1/rerank` 返回分数。[上游项目](https://github.com/Mapika/decider) · [模型卡](https://huggingface.co/Mapika/decider-2b-GGUF)
- **Qwen、Mungert、dengcao** 分别对应 8B 重排器的原模型、GGUF 内记录的量化者和实际下载仓库。本地转换保留主体张量，取 yes/no 两行组成分类头，并从已验证的 0.6B GGUF 复用重排模板、标签及 pooling 元数据。该 0.6B 文件与 ggml-org 公布的 SHA-256 一致，现存记录只确认文件身份。[Qwen 原模型版本](https://huggingface.co/Qwen/Qwen3-Reranker-8B/tree/6377d206a1e060785402dd3ada4e6f06a3f7fe12) · [8B 下载仓库](https://modelscope.cn/models/dengcao/Qwen3-Reranker-8B-GGUF) · [0.6B 文件指纹](https://huggingface.co/ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF/blob/main/qwen3-reranker-0.6b-q8_0.gguf)
- **TypeSafe 的 Jev 示例**为先检索候选、再逐条判别的实验设计提供参考；**zandy700/Jev-Assistant** 用于调研聊天候选回复的用途。报告中的真实判别结果分别归属实际调用的 DeepSeek、Qwen 或 Mapika Decider。**Puppeteer** 的 `puppeteer-core` 用于浏览器控制台验收。[TypeSafe 示例](https://docs.typesafe.ai/cookbooks/classifying_rag_passages) · [Jev-Assistant](https://github.com/zandy700/Jev-Assistant) · [Puppeteer](https://github.com/puppeteer/puppeteer) · [界面验收用例](tests/ui.integration.mjs)

## 早期方案调研

0.5.0 的修订查阅、按日浏览和诊断摘要参考了同类项目中的交互方式。控制台使用本项目的版本、范围和召回记录自行实现。[memoirs 调研版本](https://github.com/misaelzapata/memoirs/tree/a4e17cb071af4c48ba84f9fa6279ffc207926564) · [memory-eternal 调研版本](https://github.com/EternalNight996/memory-eternal/tree/a8bdd75e9021e8ed80dc465c9c89960db5937472)

感谢 gardianofthedarkness 指出 novel-ontology-pi 的 v3 分支。其 Novel Console 从小说中梳理人物、地点和故事线，为我们比较剧情记忆的组织方式提供了参考。[novel-ontology-pi v3 调研版本](https://github.com/gardianofthedarkness/novel-ontology-pi/tree/33d62dd081dad6f12b903fd54a5942c4a950b347)

本地模型管理使用 llama.cpp 的 `llama-server`。测试包中的官方 b12556 运行时随上游许可分发，安装前核验 SHA-256。[llama.cpp b12556](https://github.com/ggml-org/llama.cpp/releases/tag/b12556) · [MIT 许可](https://github.com/ggml-org/llama.cpp/blob/b12556/LICENSE)
