# 更新历史

## 0.6.0 · 2026-12-07

- 温层和现实冷档支持 Qdrant 原生中文 BM25。召回记录展示 BM25 名次及分数，最终注入继续使用每池的现实或 RP 预算。
- 升级时从有效原文重建全文索引。需要沿用稠密集合时，可设置 `FISH_MEMORY_QDRANT_BM25=0` 后重启。[部署与数据范围](docs/qdrant-bm25.md)
- Docker Compose 的 Qdrant 镜像从 `v1.20.0` 更新并固定为 `v1.20.3`。使用外部 Qdrant 的部署仍由该实例管理版本。

## 0.5.0 · Build 94 · 2026-12-06

- 在「模型与召回 → 召回预算」中，可按池分别设置现实和 RP 的普通记忆、未完成约定及附带原句证据上限。RP 默认使用放宽档，也可选择平衡、收敛或自定义。设置保存在该池的 SQLite 数据库中，保存或恢复默认后，下一轮聊天立即生效。
- 自动召回按最终显示的正文和引文计数，包括来源标签与显示转义。现实模式插件也按整轮证据额度注入，避免多条引文累积超额。
- 合入 Build 93 之后的审计修复。容器重启复用 PID 时可回收遗留锁，只读配置下的删池操作可恢复；从备份恢复时会断开原 Qdrant 连接。MCP 支持常见的关闭写入取值，也可用 `FISH_MEMORY_LOCK_POOL=1` 将工具限定在配置的池中。
- 加强了存档原句的语境校验；修复中文短查询对「未来」的误判。认识页中的失效段落退出召回后，仍可在控制台查看原稿。

[Build 94 安装包及 SHA-256 清单](https://github.com/nanonocturne-altago/Plastic-memories/releases/tag/v0.5.0-build94)

## 0.5.0 · Build 93

本版从公开提交 `e138c23` 构建。[Build 93 发行页](https://github.com/nanonocturne-altago/Plastic-memories/releases/tag/v0.5.0-build93)

### 存储、召回与控制台修复

- **存储。** 服务在打开 SQLite 和启动向量同步前独占数据目录。第二个实例启动时会提示占用者的 PID，旧进程退出后可以自动回收残留锁。备份会排除运行时锁文件。SQLite 在切换 WAL 前先设置等待时限。新建记忆池时会拦截 `con`、`nul` 等 Windows 保留名称。
- **证据与召回。** 证据校验会去除不可见格式字符并执行 NFKC 规范化，证据仍按逐字原文定位和计算哈希。向量召回和重排降级只接受 0 到 1 之间的有限分值（含两端）。写入系统提示前会转义记忆正文、引文和身份摘要中的闭合标签。
- **控制台凭据。** 网页和 macOS 控制台保存偏好时，会从 `config/console-state.json` 剥离服务令牌和模型等服务的 API Key。已有文件可继续读取，下次保存时清理明文。已应用的凭据从部署或配对配置回填，尚未应用的密钥草稿仅保留在当前控制台进程中。
- **控制台请求。** 备份、恢复和删池可超过原先的 8 秒全局请求时限。普通 JSON 请求体仍有 8 秒读取时限。网页控制台的模型连接测试只允许本机、已配置的同源地址或明确允许的 HTTPS 服务商，并检查实际连接的 IP 地址、拒绝重定向。

本次审计修复的 GitHub Actions 在 Ubuntu 和 Node.js 24 上运行了 `npm ci` 和 `npm test`。155 项中通过 147 项，失败 0 项，另有 8 项因平台或本地 Qdrant、llama.cpp、GGUF 测试条件跳过。[修复提交](https://github.com/nanonocturne-altago/Plastic-memories/commit/ffd24d194867cb80e36db87a6679502d690f3eb8) · [CI 运行记录](https://github.com/nanonocturne-altago/Plastic-memories/actions/runs/47546927629)

### 此前合入的源码变更

- 记忆服务不可用或无法确认会话范围时，DSH 仍放行本轮对话，并提示本轮不注入记忆。回复核验保留模型原话，只在与已核实事实不一致时追加补充。
- 出版及旧评测专用规则已移入可选 domain pack，默认关闭。复现旧场景时，可在记忆服务和 DSH 宿主的启动环境中设置 `FISH_MEMORY_PUBLISHING_COMPAT=1`。
- GitHub Actions 在推送到 `main`、`experiment/0.5.0` 及提交拉取请求时运行测试。迁移测试按执行环境的本地日期断言，兼容 UTC 运行器。
