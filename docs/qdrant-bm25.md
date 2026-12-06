# Qdrant 中文全文召回

配置嵌入服务并连接支持原生 TextQuery 的 Qdrant 后，0.6.0 默认使用三路候选：SQLite FTS5、稠密向量和多语言 BM25。正文词频和稠密相似度分别记录，在召回记录里可查看 BM25 名次、分数和向量分。按池设置的现实和 RP 预算继续约束最终注入。

## 升级和回退

启用后，当前有效记忆的正文及已授权写入的现实会话冷档切片会复制到所配置的 Qdrant。使用远程 Qdrant 的部署也受此设置影响。池的向量备份会包含这些集合的快照。

从 0.5.0 启动后，服务从 SQLite 及可核验的归档原文分批建立新集合。新旧集合并存，需预留磁盘空间及重新计算嵌入的时间。可在状态接口查看 `vector.collection`、`vector.pending`、`vector.bm25` 以及各池 `archiveIndex` 的集合、待处理数和 BM25 状态。重启会继续未完成的批次。冷档首次有可索引的现实会话页后才创建对应集合。

在服务环境或 Compose 环境文件中设置 `FISH_MEMORY_QDRANT_BM25=0` 并重新启动，即使用原稠密集合和 SQLite FTS5。此模式写入的点仅包含原有元数据。已生成的集合和已导出的快照仍可能留存正文。备份和删池流程均按池归属识别两代集合。

BM25 索引或查询遇到不支持的协议响应时，该集合继续提供稠密检索。临时连接故障后服务会重试。已就绪并通过指纹核验的集合，即使当轮嵌入请求超时，仍可提供全文命中。Qdrant 离线时，SQLite 仍能提供关键词召回。冷档引文会重新读取并验证本地原稿。

## 复现验收

设置 `FISH_MEMORY_TEST_QDRANT_BIN` 指向 Qdrant 1.20.3 二进制后，运行 `npm test`。其中 `tests/bm25.test.mjs` 使用临时数据及独立端口。真实双池专项另需配置允许加载记忆插件的 Stage 适配器和浏览器模块，见[技术参考](technical-reference.md)。

`node eval/rp-relaxed-benchmark.mjs` 使用相同的五阶段 RP 语料，通过所选版本的生产检索入口运行。用 `PM_BENCH_REPO` 分别指定冻结版及新版源码目录，用 `PM_BENCH_REPORT` 指定不同的 JSON 结果路径。两轮使用相同的嵌入和重排服务，可通过 `PM_BENCH_EMBED_URL`、`PM_BENCH_EMBED_MODEL`、`PM_BENCH_DIMENSIONS`、`PM_BENCH_EMBED_KEY_FILE`、`PM_BENCH_RERANK_URL` 和 `PM_BENCH_RERANK_MODEL` 配置。每轮自建临时 Qdrant 实例与 SQLite。
