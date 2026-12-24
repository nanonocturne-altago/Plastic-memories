# 从 MCP 客户端连接 Plastic memories

1. **启动记忆服务。** macOS 将 DMG 中的 App 和「Plastic memories 服务」分别复制到本机，在控制台「服务与存储」选择服务目录并启动。Windows 解压便携包，双击 `Start Plastic memories.cmd` 并保持窗口打开。复制「服务与存储 → 部署」里的令牌，记下实际的记忆服务端口（默认 8787）。
2. **配置 stdio 服务。** Claude Desktop 或 Cursor 可将 `config/mcp-client.example.json` 中的条目合并到客户端的 `mcpServers`。Cherry Studio 可添加 STDIO 类型的 MCP 服务器，在命令、参数和环境变量栏填入相同内容。把令牌占位符替换为实际令牌，并按下表填写两个绝对路径。路径含空格时仍作为一个参数。
3. **重载客户端并验证。** 让客户端调用 `memory_status` 查看当前池，再用 `memory_recall` 查询一条已知记忆。控制台「记忆库 → 召回记录」可核对这次查询命中了什么。客户端会自行启动 MCP 子进程。

| 安装方式 | command | args 中唯一的脚本路径示例 |
| --- | --- | --- |
| macOS 随包 Node | `/Applications/Plastic memories.app/Contents/MacOS/node` | `/Users/你的用户名/Plastic memories 服务/src/mcp-server.mjs` |
| 源码与系统 Node 24+ | `command -v node` 输出的绝对路径 | 项目目录下 `src/mcp-server.mjs` 的绝对路径 |
| Windows 便携包 | `C:/Plastic memories/runtime/node.exe` | `C:/Plastic memories/app/src/mcp-server.mjs` |

Windows 示例假设解压后的程序目录是 `C:/Plastic memories`。配置示例位于便携包的 `app/config` 或 Mac 服务目录的 `config`。在源码目录手工测试 stdio 时，可先设置环境变量再运行 `npm run --silent mcp`。

**Codex** 使用 `~/.codex/config.toml`。例如在 macOS 上加入下列配置，再替换路径、端口和令牌。

```toml
[mcp_servers.plastic-memories]
command = "/Applications/Plastic memories.app/Contents/MacOS/node"
args = ["/Users/你的用户名/Plastic memories 服务/src/mcp-server.mjs"]

[mcp_servers.plastic-memories.env]
FISH_MEMORY_URL = "http://127.0.0.1:8787"
FISH_MEMORY_TOKEN = "替换为本机记忆服务令牌"
```

**池和范围。** `FISH_MEMORY_POOL` 指定默认池，每次调用可用 `pool` 选择其他已创建的池。省略两者时使用服务默认池，原默认池已删除时需显式选池。`scope` 默认为 `{"mode":"real"}`，剧情示例为 `{"mode":"roleplay","worldId":"garden","timelineId":"main"}`，可另加 `characterId`。服务按选定的池和范围读写。

**读写与原文。** 默认允许写入和遗忘，设置 `FISH_MEMORY_ALLOW_WRITE=0` 可切为只读。`memory_remember` 新建时可省略 `expectedRevision`。更新或使用 `memory_forget` 前，先在 `memory_detail` 核对正文，将 `current.revision` 作为 `expectedRevision` 提交。原请求重试复用相同的 `requestId` 和参数。遇到 409 时重新核对内容，确认后用新请求 ID 操作。普通召回读取长期记忆及其可用证据。单独搜索历史原文需显式设置 `FISH_MEMORY_ALLOW_HISTORY_READ=1`。认识页工具只返回当前生效段落。修改这些环境变量后重启客户端的 MCP 服务。

**何时补查原文。** 一般事实先用 `memory_recall`。正文已覆盖就直接回答，只对缺项调用 `memory_history_search`。用户明确要求逐字核对原话、精确编号或旧版说法时，可以直接查当前范围内的历史原文摘要。查编号时单独传入原样编号，`identifierMatch` 为 `exact` 才表示完整命中，`similar` 只能作为线索。核对单条记忆的修订历史优先用 `memory_detail`。摘要未覆盖所需原话时，应明确说明无法核实。

日常仅需长期记忆时，省略 `FISH_MEMORY_ALLOW_HISTORY_READ` 或设为 `0`。需要核查原文时，仅在相应客户端设为 `1`。切换后重启该 MCP 进程，关闭时工具从列表隐藏且直接调用也会被拒绝。

## 读取召回结果

查单项时可直接给出对象名和属性，例如“北展厅借用时段”。有编号时保留完整编号和分隔符。汇总多条记录时，保留对象名和所需的各项字段，例如“北展厅的布展日期、进场时段、值班负责人”。涉及不同项目、剧情线或新旧版本时保留对应限定，避免把不同对象合在一起。

调用 `memory_recall` 时通常只要传查询，例如 `{"query":"春游住宿地点"}`。默认从 `context` 读取正文、来源和更正提示。`memories` 与 `openThreads` 是按正文顺序排列的索引，每条包含 `key`、`revision`、`kind`、`date`，人工更正等操作还会带 `manualAction`。核对单条记忆用同池、同范围的 `memory_detail`。缺项请结合 `topicCoverage`、`missingTopics`、`lookupStatus` 和决定指引判断。

需要排障时，用 `recallId` 在同池、同范围的召回记录中核对本次检索。旧程序若依赖 `trace`、逐条 `text` 或 `evidence`，可在原请求中加入布尔参数，例如 `{"query":"春游住宿地点","includeDebug":true}`。此时返回完整服务对象，召回编号位于 `trace.id`。再次调用会产生新的召回编号。调试参数不改变读写、范围或历史原文权限。

各工具的成功结果均使用紧凑 JSON。请解析 `content[0].text`，避免依赖换行和缩进。HTTP 客户端和 DSH 继续使用原有的服务接口。

### 双视图版本的升级与退回

先升级记忆服务，确认 `POST /v1/context` 对 `{"query":"春游住宿地点","view":"compact"}` 返回响应头 `X-Fish-Memory-Context-View: compact`，再换 MCP。退回时先恢复配套的 T1b 适配器，再退服务。无须迁移数据。

`memory_recall` 每次只请求一次。省略 `includeDebug` 或给布尔值 `false` 会请求服务端精简视图。只有显式 `true` 才请求完整视图。请勿向工具传 `view`、`includeArchive` 或 `allowHistoryEvidence`。它们不能用来更改权限。

Build 97 等旧服务可能忽略视图参数并返回 HTTP 200。新适配器在精简响应缺少确认头、结构异常或范围不符时安全报错，不会自动重查或转入调试。显式调试仍须通过完整结果、范围与令牌检查。若默认调用提示升级，请检查服务版本以及代理是否保留确认头。

## 让本地 Agent 评估运行机器

如果还没决定模型怎么配，可以把下面这段话交给能读取本机系统信息的 Agent。请在实际运行记忆服务的机器上评估，最好保持平时使用的聊天程序打开。

> 请为这台机器推荐 Plastic memories 的召回配置。先只读查看系统、CPU、总内存和当前可用内存、GPU 与显存（Apple 芯片请看统一内存和内存压力），以及可用磁盘空间。把同时运行的聊天模型、记忆服务和向量库也算进去。若你无法读取某项，请告诉我该从哪里查看。
>
> 请问我是否需要按意思查找、是否接受把记忆文本发给在线服务、已有哪类开发者 API，以及可接受的费用和等待时间。只需确认 API 是否可用，我自己填写密钥。
>
> 请分别给出「召回方式」「记忆嵌入」「记忆重排」的推荐设置、理由和一个更省资源的备选方案。资源紧张且可以联网时，优先考虑在线 embedding API 加专用 Qdrant，以及用已授权的会话 API 做重排。只需按词查找时考虑「仅关键词」并关闭重排。若要两项全本地运行，请说明两个模型同时加载后的资源余量。最后给我一个用虚构记忆核对召回效果和耗时的小测试。本次只需评估与建议。
