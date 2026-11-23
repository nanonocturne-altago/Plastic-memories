# Agent -buddy

项目目标是为所有 Agent 提供统一的外层记忆服务。通用接入仍在实现中，目前可通过 HTTP 接口或 DSH 插件接入。

[第三方来源与致谢](#第三方来源与致谢)

当前版本为 **0.4.1**（Schema 3，macOS 构建 48）。控制台默认使用关键词＋向量检索和 DeepSeek 判别。[角色扮演实聊复测](../coding_records/2026-11-20_fish-roleplay/REPORT.md) · [关闭整轮原文的实聊复测](../coding_records/2026-11-20_fish-memory-no-transcript/REPORT.md) · [封存说明](ARCHIVE.md) · [后续测试待办](TODO.md)

Agent -buddy 提供独立 HTTP 服务和可选的 DeepSeek Harness 插件。插件在绑定会话中召回记忆、从完成的回合提取有证据的事实、共同经历、约定和关系，并提供记住、回忆和忘记工具。其它聊天宿主可以直接调用 HTTP 服务，或显式加载通用适配器。[各宿主的接入方式](#3-接入聊天宿主) · [DSH 会话接口](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/core/agent/README.md)

| 层 | 载体 | 用途 |
| --- | --- | --- |
| L0 会话 | DSH 会话日志，服务可选保存 SQLite 文字副本 | 绑定会话内完成的一轮人类纯文本输入和最终回复。单边文字上限 5,000 字，按会话 ID 和回合号读取。 |
| L1 热记忆 | `config/identity.md` | 每个纯文本用户回合读取身份摘要，最多 1,400 字。 |
| L2 温记忆 | SQLite 事实和关键词索引，Qdrant 向量索引 | 中文关键词和向量召回；关闭重排时保守筛选，打开时扩大候选后逐条判别。每轮最多 6 条、800 字，另有最多 3 条、200 字的相关未完成约定。 |
| L3 冷档 | 按日期存放的 Markdown | 通过日期读取或写入里程碑和日记，目录可映射到 NAS。 |

每个 SQLite 数据目录生成独立存储 ID。服务从存储 ID 和嵌入配置派生 `fish_buddy_*_warm_v1` 集合名，校验集合归属及向量维度后才写入。SQLite 是事实、修订号和待索引状态的持久化来源。向量暂时不可用时服务使用关键词召回，后台在恢复后补齐索引。Qdrant 只保存索引向量和用于核对修订的元数据。 [Qdrant 查询接口](https://api.qdrant.tech/api-reference/search/query-points)

## 0.3.1：召回开关与 API 判别

关闭重排时，关键词与向量各取最多 24 条候选，使用较严格的向量门槛、关键词覆盖率和最佳候选相对差距筛选。打开重排时，两路各扩大到 48 条、降低向量候选门槛，融合后最多 48 条交给模型逐条评分。单条候选同样评分；不再放行第 12 条之后未经评分的候选。分数必须是有限的 0–1 值。

重排超时、HTTP 错误、重复／缺失编号、异常分数或无效 API 输出都会回到关闭重排的保守策略，重新计算候选与准入；复用向量搜索结果，不额外请求一次嵌入。`trace.strategy` 和管理界面显示实际使用的策略。未完成约定也须通过相关性筛选，再使用独立预算，不把无关约定注入每轮聊天。多年以前写下但仍有效的事实不再被指数时间衰减大幅压低。

`.env.example` 列出可校准门槛。关闭重排的默认值和 Qwen 8B 重排门槛 0.35 来自 24 道合成校准题。控制台默认给向量 2.5 秒、DeepSeek 判别 8 秒、DSH 召回 12 秒。Hypermode 给向量 2.5 秒、重排 10 秒、DSH 召回 14 秒。插件未指定 `recallTimeoutMs` 时默认 14 秒，已有配置中的显式数值优先。

“模型与召回 → 判别服务”默认选对话 API，优先使用 `deepseek-flash`。填好模型服务的 API Key 后可保存。手动启动时使用以下配置：

```dotenv
FISH_MEMORY_RERANK_PROTOCOL=chat
FISH_MEMORY_RERANK_URL=https://api.deepseek.com
FISH_MEMORY_RERANK_MODEL=deepseek-flash
FISH_MEMORY_RERANK_KEY=填写自己的密钥
FISH_MEMORY_RERANK_TIMEOUT_MS=8000
```

API 用 JSON 返回候选编号，0／1 代表拒绝／选中，固定以 0.5 过滤。DeepSeek 使用非思考模式。判别请求携带本轮查询和当前范围内的候选文本，由设置好的 API Key 鉴权。[DeepSeek JSON 输出](https://api-docs.deepseek.com/guides/json_mode/)

`eval/retrieval-fixtures.mjs` 固定了 76 条合成记忆、24 道校准题和 96 道留出题。`scripts/evaluate-retrieval.mjs` 使用真实嵌入、隔离的临时 Qdrant 和可选真实判别服务，分别报告查准率、查全率、完整集合匹配、空答案、范围串线和候选召回上限。比较覆盖双方经历、关系、约定、否定、数值、同义表达及现实／剧情隔离。API 请求只使用合成数据；商业 Jev、开源 Decider 和 DeepSeek 的成绩必须分别标识。结果及复跑说明见工作区 `coding_records/2026-11-19_fish-memory-retrieval-eval/`。本测试直接写入预先固定的参考记忆，不衡量自动提取质量。样本和标签由本轮助手编写，未经独立人员复核；严格最小集合指标也会扣除某些有帮助的补充背景，不能直接等同于最终回答准确率。已有环境文件中的显式门槛会继续生效，不会被新默认值覆盖。

## 0.3：双方记忆与记忆范围

本轮仅支持一个用户和一个对话助手，不实现多角色群聊、群体关系推理或剧情模拟引擎。`scope`、`subject`、`participants`、`relation` 作为后续扩展的基础字段。

### 聊天中切换范围

已绑定 Agent -buddy 的普通 DSH 聊天默认现实。兼容版 Stage 可在聊天窗口点「角色扮演」，选择已有角色或新建角色。世界和剧情线都可以留空，默认使用 `default / main`，也可以输入中文名称。界面会保留已使用的世界和剧情线供选择。轻量窗的「剧情」会带着草稿打开同一条聊天的全量设置。点「返回现实」后，下一条消息使用现实记忆和默认人格。

角色可以填写描述、性格、场景、对话示例和角色注记，也可导入酒馆的 JSON 或常规 PNG 角色卡。角色卡内置世界书会随卡导入，也能把独立 JSON 世界书加到角色。条目支持常驻、主／次关键词、消息扫描范围、注入顺序和字数预算。可放在角色定义、对话示例、角色注记前后，或在聊天指定深度按消息身份插入。角色注记和深度条目按当前范围里最新的消息往回计数，深度 0 表示最新消息之后。当前 DSH DeepSeek 路由支持聊天内系统注入。只有前置系统消息的其他路由会把内嵌系统注记作为该深度的剧情上下文传入。[SillyTavern 世界书](https://docs.sillytavern.app/usage/core-concepts/worldinfo/) · [角色注记深度](https://docs.sillytavern.app/usage/core-concepts/characterdesign/#characters-note)

角色、世界和剧情线共同决定长期记忆范围。换角、切剧情线、编辑当前角色或返回现实后，旧上下文退出模型请求。在控制台「记忆」中选择角色扮演，可以按角色和剧情查阅。角色和世界书保存在 Agent -buddy 对应记忆池，随 SQLite 一起备份。待注入的条目只扫描当前 DSH 对话，不需要开启整轮原文保存。

新会话默认使用 `/real` 的现实／线上对话模式，可以直接聊天。要进入剧情，在消息第一行写命令，下一行可接本轮内容。

```text
/rp seaside main
我推开灯塔的门。
```

`seaside` 是世界 ID，`main` 是剧情线 ID；只支持 1–48 个英文字母、数字、下划线或连字符。`/rp` 不带参数使用 `default / main`。返回现实：

```text
/real
我现实里喜欢草莓酸奶。
```

也支持第一行 `【现实】` 或 `【角色扮演】`（默认世界）。普通引用、假设及历史消息中的命令不触发切换。模式按记忆池和会话 ID 保存，重启可继续；每轮在召回前读取，并把范围固定到该回合，延迟提取不会跟着下一轮切换。外部启动配置可选 `sessionContexts` 为会话指定初始范围，之后以服务保存的模式和显式切换为准：

```json
{"sessionContexts":{"your-session-id":{"mode":"roleplay","worldId":"seaside","timelineId":"main"}}}
```

热身份摘要也分开读取：现实沿用 `FISH_MEMORY_IDENTITY`，角色扮演可在当前池的数据目录放置 `identities/<worldId>/<timelineId>.md`。剧情身份文件缺省为空，不回退读取现实摘要。

现实、不同剧情世界和不同剧情线的事实键、未完成约定、版本、证据、召回诊断及原文查询独立。Qdrant 先按 `scope_key` 过滤，SQLite 再检查范围及修订号。同一 DSH 会话用 `/real` 或 `/rp` 切换到不同范围时，会将之前的原始对话移出当前模型请求，并在恢复新范围前记录切换。旧对话仍保存在 Stage 和 DSH 的原始记录中。切回某个范围时，会从该范围的相关记忆接续。反复指定同一个范围会继续当前聊天上下文。[DSH 会话历史](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/docs/subsystems/session.md)

### 提取和证据

完成回合后同时读取用户和助手的最终文本（各最多 2,200 字），最多提取 6 条。支持非思考模式的模型在这次提取请求使用该模式。输出截断或结构无效时，在本轮时限内重试一次。`captureTurns: false` 保存长期记忆和选中的原句，整轮原文继续在 Stage 或 DSH 的聊天记录里查看。

- `event`：共同经历。现实范围中须标明是线上对话互动；虚构拥抱、旅行或赠送实物不会直接认证成现实经历。剧情范围中可记录助手叙述的已发生互动。
- `open_thread` 存储约定、单方承诺或提议。`metadata.status` 为 `confirmed`、`proposed` 或 `completed`。用户明确提出共同安排、搭子明确接受时，常见确认句式可以直接用双方证据补齐漏写。待确认提议有明确标签，完成的约定退出自动提醒。手动记忆保留冲突审核优先级。
- `relationship`：明确称呼、边界、支持或信任变化。只保留文字与依据，不计算亲密度。
- `fact` / `preference`：现实用户事实必须有用户原句，不能根据 助手台词反推。

`metadata.subject` 仅有 `user`、`companion`、`pair`，`participants` 仅支持前两者。双边 `evidence` 保存 `speaker` 和逐字校验的 `quote`，按范围过滤假设、明确引述的角色台词及戏外资料。召回共同经历、约定和关系时，当前模型请求可附带短证据，并将其中的「我／你」按原发言方展开为「用户／搭子」。管理界面继续显示真实原句。

### 旧数据与查看

启动旧库时先生成校验过的迁移前 SQLite 快照，再事务升级到 Schema 3。已有事实、版本、证据、原文与冷档按“旧记忆／待归类”保留，不猜测其属于现实还是剧情，也不自动注入聊天。Qdrant 索引从 SQLite 补齐范围元数据。

在“记忆”的范围菜单选“旧记忆／待归类”，核对单条内容后确认归属。归类创建新修订、保留版本并重建索引；目标范围已有同键（包括遗忘标记）时拒绝覆盖。单条事实的归类不会搬动整轮混合原文；查看该轮原文需回到原范围。旧遗忘标记继续阻止自动复活。

原有冷档目录中的文件视为待归类；新冷档写入 `archive/contexts/real/` 或对应剧情范围目录。原目录不被移动。管理界面按同一范围过滤事实、历史及召回记录，用户与助手的证据分别标记。

### 接口与对照

现有 API 默认现实范围。指定范围使用请求头（仅 ASCII ID）：

```text
X-Fish-Memory-Context: {"mode":"roleplay","worldId":"seaside","timelineId":"main"}
```

管理旧资料使用 `{"mode":"legacy"}`。新增 `GET /v1/contexts`、`POST /v1/session-context`（`sessionId`，可选 `context` 或 `initial`），以及仅供待归类视图使用的 `POST /v1/classify`（`requestId,key,expectedRevision,targetScope`）。`POST /v1/remember` 支持 `relationship`、`metadata`、双边 `evidence` 与 `sources: {user,assistant}`。旧式用户单句证据继续兼容。新客户端的自动事件键由会话、回合及提取键生成，避免后续经历覆盖前一次事件。

`eval/dialogue-memory.json` 是人工定义的合成样本。`scripts/compare-dialogue-memory.mjs` 使用同一真实模型与 650 token 输出预算，对照封存版和新版提取器；`scripts/compare-scoped-recall.mjs` 用相同的固定事实、临时 Qdrant 和本机嵌入，单独检查召回隔离。二者都要求 `FISH_MEMORY_BASELINE_DIR` 指向从封存 ZIP 提取的旧版源码；后者还需 `FISH_MEMORY_TEST_QDRANT_BIN`。模型端点通过 `FISH_MEMORY_EVAL_MODEL_URL` / `FISH_MEMORY_EVAL_EMBED_URL` 指定，嵌入鉴权使用可选环境变量 `FISH_MEMORY_EVAL_EMBED_KEY`。不读取生产记忆。

本轮报告在工作区 `coding_records/2026-11-19_fish-memory-dialogue-context/`。合成小样本不能证明一般聊天的记忆准确率；本机 0.6B 模型仍有较多漏记，应使用实际 DSH 提取模型进一步验证后，再决定家庭 mem0 系统是否采用相同改造。

## 1. 在部署目标启动服务

macOS 可以从 Finder 双击 `build/macos/Agent -buddy.app` 打开配置窗口。应用内的「模型与召回」读取本机 llama.cpp，「导出与备份」使用系统保存对话框。重新构建本机预览需要 Xcode 命令行工具。

概览中的「系统资源」在卡片可见时每两秒读取本机 CPU、GPU 和内存。Apple 芯片的 GPU 使用统一内存，桌面应用将 Metal 的建议工作集大小显示为显存建议上限。驱动未提供的读数显示为 `—`。 [Metal 建议工作集大小](https://developer.apple.com/documentation/metal/mtldevice/recommendedmaxworkingsetsize)

「记忆服务」灯检查服务端口上的 Node/Docker 记忆服务及其 Qdrant。「记忆嵌入」灯检查嵌入器和维度。「记忆召回」灯跟随重排器。「会话绑定」显示已安装的 DSH 配对和在线数。会话列表的勾选与宿主配置有差异时会提示绑定变更待应用。灰灯表示未启用，黄灯表示等待上线或部分在线，黄闪表示准备中，绿灯表示可用，红灯表示故障。悬停灯号可看原因。事实提取状态由 DSH 插件回报，首次自动提取成功后亮绿灯。手动记忆模式会在事实提取项旁标明。 [llama.cpp 模型与健康接口](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) · [Qdrant 集合状态](https://qdrant.tech/documentation/manage-data/collections/)

```sh
bash scripts/build-macos.sh
open 'build/macos/Agent -buddy.app'
```

也可以从构建目录用 Node.js 24+ 启动浏览器版，打开终端显示的 `127.0.0.1` 地址。

```sh
npm ci
npm run setup
```

控制台首次打开默认选择本机 Node.js，也可手动选择 Docker Compose。「模型与召回」自动读取已启用的嵌入和重排模型。服务只有一个模型时直接显示，有多个时从列表选择，读取失败时可检查服务设置并点击「读取模型」重试。向量维度直接显示服务报告的值，维度未知时可点击「测试」发起一次测试嵌入。将 GUI 导出的 `fish-memory.env` 放在项目目录并保留文件名，将 `fish-buddy-memory.json` 放在对应的 DSH 配置目录。选择 Docker Compose 时，导出的模型服务回环地址使用 `host.docker.internal`。GUI 生成配置文件，部署按下方步骤启动。

在 macOS 桌面版的「记忆服务」点击「保存并启动」。首次选择项目目录，后续会记住该位置。界面按所选部署方式写入 `fish-memory.env` 并启动服务，再自动检查连接。已有配置的令牌会被沿用，覆盖前的文件保存在 `fish-memory.env.previous`。旁边的「logs」可打开最近的启动日志。浏览器版的「保存与启动」提供手动执行的命令。使用 Linux Docker Engine 时，容器要访问宿主机上的专用 Qdrant 或模型服务，需要这些服务监听容器可以访问的地址。 [Docker Compose 网络说明](https://docs.docker.com/compose/how-tos/networking)

默认 Compose 项目运行记忆服务和独立的 Qdrant 1.20.0。记忆 API 发布到 `127.0.0.1:8787`，Qdrant 在 Compose 网络内。

```sh
cp config/identity.example.md config/identity.md
```

把角色摘要填入 `config/identity.md`。手动配置时，可复制 `.env.example` 为 `fish-memory.env`，用 `openssl rand -hex 32` 生成 `FISH_MEMORY_TOKEN`。嵌入地址留空时可以用关键词模式验收。

```sh
docker compose --env-file fish-memory.env up -d --build
curl -fsS http://127.0.0.1:8787/healthz
```

部署目标已有专用 Qdrant 时，填写 `FISH_MEMORY_QDRANT_URL` 和可选的 `FISH_MEMORY_QDRANT_KEY`，然后运行 `docker compose --env-file fish-memory.env up -d --build memory`。直接使用 Node.js 24+ 启动时，先执行 `npm ci`，在 `fish-memory.env` 填好该专用 Qdrant URL，并将 `FISH_MEMORY_IDENTITY` 设为 `config/identity.md` 的**绝对路径**，执行 `node --env-file=fish-memory.env src/server.mjs`。Node 的默认 SQLite 文件为 `data/fish-memory.sqlite`，归档目录为 `data/archive/`。Compose 两个命名卷分别保管服务数据和向量索引。可用 `FISH_MEMORY_ARCHIVE_DIR` 指向已挂载的 NAS 路径，或将 NAS 的 Agent -buddy 专用目录挂进容器的 `/data/archive`。

DSH 与记忆服务跨机器部署时，使用目标私有网络的 HTTPS 入口作为 `serviceUrl`。插件和服务之间共用记忆令牌。

## 2. 选择嵌入和重排模型

首次打开「模型与召回」时默认选择关键词＋向量、Qwen3-Embedding-8B 和 DeepSeek 判别。可以选择以下本地预设，再微调字段。「自动提取事实」在「DSH 会话」中单独设置。

| 预设 | 向量嵌入 | 召回重排 |
| --- | --- | --- |
| Hypermode | Qwen3-Embedding-8B，4096 维 | Qwen3-Reranker-8B |
| Lightweight | Qwen3-Embedding-0.6B，1024 维 | 关闭 |

预设优先选择服务提供的对应档位，实际可选模型由 `llama.cpp` 或所配置的模型服务提供。

嵌入和重排可从各自的服务模型列表选择 Qwen3 的 0.6B、4B、8B 或其他兼容模型。嵌入向量维度以模型实际返回为准。`FISH_MEMORY_EMBED_MODEL` 和 `FISH_MEMORY_RERANK_MODEL` 填各自服务的模型 ID 或 `--alias`。 [Qwen3 模型规格](https://github.com/QwenLM/Qwen3-Embedding#qwen3-embedding-series-model-list)

| 参数量 | Qwen3-Embedding 默认维度 | Qwen3-Reranker |
| --- | ---: | --- |
| 0.6B | 1024 | Qwen3-Reranker-0.6B |
| 4B | 2560 | Qwen3-Reranker-4B |
| 8B | 4096 | Qwen3-Reranker-8B |

**llama.cpp 本机模式**使用 Node 直跑时可直接填 `localhost`。已运行嵌入服务时，从 `/v1/models` 获取模型 ID，填入 `.env`。服务配置了密钥时填写 `FISH_MEMORY_EMBED_KEY`。另起重排服务时使用另一个端口，模型要支持 rerank/`rank` pooling。 [llama.cpp 服务配置](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)

```dotenv
FISH_MEMORY_EMBED_URL=http://127.0.0.1:18435/v1
FISH_MEMORY_EMBED_MODEL=qwen3-embedding-8b
FISH_MEMORY_EMBED_DIM=4096
FISH_MEMORY_RERANK_URL=http://127.0.0.1:18436/v1
FISH_MEMORY_RERANK_MODEL=qwen3-reranker-8b
FISH_MEMORY_RERANK_PROTOCOL=rerank
```

控制台的默认嵌入地址为 `http://127.0.0.1:18435/v1`，对话判别为 `https://api.deepseek.com`，本地重排模型为 `http://127.0.0.1:18436/v1`。手填地址优先。关闭重排时使用保守召回。Compose 中两个地址都从记忆容器访问，可按部署网络改用 `host.docker.internal` 或内网地址。嵌入请求 `/v1/embeddings`。重排协议请求 `/rerank`，对话判别协议请求 `/chat/completions`，均接在配置的基地址后。调大向量或重排超时时间时，同时将插件的 `recallTimeoutMs` 设为两段超时之和以上。切换嵌入模型或维度会派生新集合，由 SQLite 事实重新建索引。

### 后续 Warp Installer

安装器处于方案设计阶段。

新安装默认使用「关键词召回＋对话 API 判别」。判别提供商预选 DeepSeek，用户也可以选择其他兼容的对话 API 提供商，并填写服务地址、模型和凭据。向量混合召回和本地重排作为可选设置。整轮原文兜底默认关闭。

安装器检测到可用的 Docker Compose 时自动选 Docker，其余环境用本机 Node.js 和一套独立的 Qdrant，并生成专用数据目录、端口、令牌和配置。Hypermode 和 Lightweight 可用于调整资源选型，控制台用于查看和手动调整结果。是否开启自动提取事实，由用户在安装时单独选择。

安装器为嵌入和重排各提供一个模型规格下拉菜单，标明 0.6B「轻量，资源开销低」、4B「兼顾资源与质量」、8B「优先质量，占用更多资源」。重排开启后显示重排规格。选择嵌入规格时同时展示对应的默认维度。

Warp Installer 为本机 Agent -buddy 专用 Qdrant 设置的默认 HTTP 地址为 `http://127.0.0.1:16333`。控制台选择本机 Node.js 并开启向量召回时，留空就把该默认地址写入导出的配置，手填地址优先。

## 3. 接入聊天宿主

| 宿主 | 支持方式 |
| --- | --- |
| 独立 DSH、上游鱼搭子挂件 | 安装插件到宿主实际使用的 profile，明确绑定会话。 |
| 11 月 20 日兼容版 Live2D Stage | 安装到其 ACP profile，绑定会话。该版本也具备独立的角色扮演入口。 |
| 当前默认桌宠 | 维持用户主动选择的停接状态，保留本地 Markdown。宿主或用户可选择为通用接口提供适配器。 |
| 其它聊天程序 | 调用认证 HTTP API，或为自己的 Node.js 宿主显式创建适配器。 |

### 独立的通用适配器

SDK 入口为 `dsh-fish-buddy-memory/provider`，其中的 `createFishMemoryProvider` 接收服务地址、令牌和宿主的 `getBinding(source, { signal })`。使用者自行决定绑定哪些会话，由宿主传入明确的池、现实或剧情范围，工作区聊天也需由宿主授权。适配器支持显式记忆写入、事实和历史分开召回、取消信号及逐页归档回执。Stage 的通用接口可接收其 `resolveScope`、`saveArchive` 和 `recall` 方法。 [适配器方法与数据格式](dsh/README.md)

```js
import { createFishMemoryProvider } from 'dsh-fish-buddy-memory/provider';

const memory = createFishMemoryProvider({
  serviceUrl: settings.memoryUrl,
  token: settings.memoryToken,
  getBinding: ({ conversationId }) => allowedConversations.get(conversationId) ?? null,
});
```

示例中的 `settings` 和 `allowedConversations` 由宿主管理。每条允许记录包含 `pool` 与 `scope`，宿主把 `memory` 注入自己的记忆接口即可。

### 通过 HTTP 写入和召回

将 `FISH_MEMORY_TOKEN` 设为当前服务的令牌，以下请求使用默认记忆池及现实范围。

```sh
base=http://127.0.0.1:8787
curl -fsS "$base/v1/remember" -H "Authorization: Bearer $FISH_MEMORY_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"requestId":"first-ink-note","key":"preference.ink","kind":"preference","text":"用户喜欢蓝黑墨水。"}'
curl -fsS "$base/v1/context" -H "Authorization: Bearer $FISH_MEMORY_TOKEN" \
  -H 'Content-Type: application/json' -d '{"query":"蓝黑墨水"}'
curl -fsS "$base/v1/memory?key=preference.ink" -H "Authorization: Bearer $FISH_MEMORY_TOKEN"
```

详情返回修订号和已保存的证据。重试写入时沿用原 `requestId` 和请求正文，更正时传入详情中的 `expectedRevision`。宿主可用 `X-Fish-Memory-Pool` 和 `X-Fish-Memory-Context` 明确指定池和范围。召回响应中的 `memories` 与 `openThreads` 都可供对话使用，历史引文有独立的 `historical` 字段。宿主可保留本地 Markdown，并按自己的需要启用服务器归档。

### 记忆池与会话归属

「记忆服务」「模型与召回」和「Agent 会话」的「保存」保留对应的本地设置，单条记忆的更正可在详情中保存。「记忆服务」底部可查看日志、保存、启动或关闭本机记忆服务。记忆服务和模型设置随下一次按该配置启动服务生效。

在左侧栏打开「导出与备份」，可生成服务的 `fish-memory.env` 和聊天宿主的 `fish-buddy-memory.json`，也可以备份所有记忆池。

Mac 聊天测试版在「Agent 会话」点击「保存」后，会把测试会话绑定、文字副本和自动提取设置交给本机测试宿主。日常桌宠会话在此测试构建中仅供查看。启用文字副本后，新完成的绑定回合可在「历史原文」查看。Mac 测试聊天的自动召回仍使用长期事实。通用安装可在保存设置后导出 DSH 配置给其他宿主加载。

一个记忆服务共用专用 Qdrant。`fish`、`sakana` 等名称表示记忆池，每个池有独立的 SQLite、冷档和向量集合。在「记忆服务」点击记忆池旁的 + 添加名称，再到「Agent 会话」展开对应池勾选会话。每个会话绑定一个池，改选会调整归属。服务运行时直接创建新池，服务停止时先保存名称，再通过「保存并启动」创建。

「Agent 会话 → 记忆服务连接」中的令牌旁有复制图标。兼容宿主的 API Key 字段填写同一个记忆服务令牌。

控制台把名称和绑定保存在 `config/console-state.json`。服务在数据目录的 `memory-pools.json` 登记实际创建的池。默认池沿用原数据路径，新池保存到 `data/pools/<name>/`。导出的环境文件包含 `FISH_MEMORY_POOLS`，DSH 配置包含各池的 `sessionIds`。插件按池发送读写、召回和状态报告。全量备份包含所有已创建池的数据与集合快照。

1. 在控制台的「Agent 会话」点击「读取本机会话」。列表包括已与当前记忆服务配对的 DSH 会话，以及其他 Agent 向该服务登记的目录。已绑定与未绑定会话均按更新时间从新到旧显示，标题前缀为 `[DSH]`、`[Hermes]` 等。重名时显示更新时间。遇到「待建立会话」，先在对应宿主里给这条聊天发送一条消息，再重新读取。
2. 可在列表底部选择记忆池、输入一条完整 ID，然后点击「读取并绑定」。读取本机 Stage 或 DSH 会话成功后，条目出现在对应池中。在「导出与备份」点击「导出 DSH 配置…」，将 `fish-buddy-memory.json` 保存到 `~/.dsh/`。Windows 的默认目录是 `%USERPROFILE%\.dsh\`。配置了 `DSH_HOME` 时放在该目录下。也可从 `config/fish-buddy-memory.example.json` 手动生成配置。`captureTurns: true` 可保存完成回合的文字副本。
3. 在宿主使用的 profile 安装插件，再退出并重开宿主。以下以兼容版 Stage 的 `acp` 为例。发布时用 `npm run build:dsh` 从当前源码生成包，散列清单位于同目录的 `.tgz.json`。

```sh
dsh plugin --profile acp add ./build/dsh/dsh-fish-buddy-memory-0.4.1.tgz
```

开发态可改用 `link:` 和 `dsh` 目录的绝对路径。接上游鱼搭子挂件时，使用挂件所在的 `desktop` 等 profile，`sessionIds` 取 `fish-buddy-config.json` 的 `会话` 字段对应的完整 ID。

4. 在已绑定的聊天会话里说「帮我记住我喜欢草莓酸奶」。`fish_remember` 确认保存后，再问「我喜欢什么口味的酸奶？」。可以在另一间也列入 `sessionIds` 的会话验证跨会话召回。修订同一个事实应沿用原键。

只有允许列表中的会话装载记忆工具，自动召回以纯文本用户消息触发。`fish_forget` 的作用范围是温层。进程环境可用 `FISH_MEMORY_DSH_CONFIG` 指向另一份插件配置。 [DSH 运行时上下文](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/docs/subsystems/system-prompt.md)

### 手动提取会话

支持向量归档的宿主可以把已经确认的现实会话显式提交到所选池。原文落在现实范围的历史冷档 `conversations/<会话 ID>/<内容摘要>/<日期>-<页序号>.md`，索引使用该池独立的 `_archive_v1` 集合。可以在「历史原文」按关键词查找，全量备份会包含文本和索引。概览单独显示各池的温层和会话冷档进度。更换嵌入模型或重建空集合时，服务会从已有会话归档 Markdown 逐页补索引。

兼容宿主可以显式设置 `FISH_MEMORY_REAL_ONLY=1` 和 `FISH_MEMORY_STAGE_BINDINGS`，使用宿主维护的池绑定文件。手动配置的会话优先。绑定文件记录服务地址、会话 ID 和池名，新会话与工作区聊天的池选择由宿主决定。

显式请求 `includeArchive: true` 时，现实召回为温层事实和冷档共用一次查询嵌入。服务定位命中页并返回最多两段原文，每段至多 420 字。兼容版插件在启用仅现实模式时会为当前回合请求归档引文。手动 `fish_recall` 继续查询温层事实，`fish_search_history` 可查冷档全文。

### 事实提取

随包的 `dsh/extract.mjs` 实现 Mem0 式增量提取。它在完成的纯文本用户回合后异步发起一次短模型调用，核对原句证据，再写入当前包的温层。默认沿用该 DSH 会话选中的 provider 和 model，由 Harness 用已登录账号或该 provider 的 API Key 鉴权。可以在插件配置的 `extraction` 下同时填写 `provider` 和 `model` 来指定提取路由。`extraction.enabled: false` 关闭自动提取。手动确认的条目优先于同键自动条目。 [DSH 模型服务](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/llm/llm/README.md) · [Mem0 增量提取参考](https://github.com/mem0ai/mem0/blob/main/mem0-ts/src/oss/src/memory/index.ts)

## 4. 导出与备份

打开「导出与备份」。服务配置、DSH 配置、记忆数据库、冷档和向量快照都可独立备份，例如 `服务配置[2026.11.22].zip`。右下角的「全量备份」将所有记忆池打包到同一个 ZIP，默认名称如 `记忆备份-4096-[2026.11.17].zip`，维度取自运行中的记忆服务。控制台优先使用已保存的 DSH 连接配置，也可以手动填写记忆服务地址与令牌。记忆服务先生成并校验 ZIP，macOS 再打开保存窗口。

备份包含配置树、运行参数、已配对的 DSH 记忆插件配置、SQLite 事实与已保存的会话副本、冷档，以及当前 Qdrant 中归属这个记忆实例的各代集合快照。数据和配置各目录内的相对路径保留在 ZIP 中。原先单独挂载的冷档位于 `external/archive/`，原始位置记在 `backup-manifest.json`。可重新下载的模型权重会跳过，模型名称和参数随配置保存。备份含私人记忆和运行凭据。 [Qdrant 集合快照](https://api.qdrant.tech/api-reference/snapshots/create-snapshot)

点击「恢复备份」选择 Agent -buddy 的分类 ZIP 或全量 ZIP。恢复会校验清单、文件哈希及各池的 SQLite 数据库，然后发布到新的恢复目录。macOS 可以选择目标文件夹，浏览器控制台写入项目的 `restored-backups/`。恢复后的 `fish-memory.env` 指向新目录中的数据、配置、身份文件和冷档，原始服务参数也保存在 `runtime/service-settings.json`。DSH 插件配置位于 `.dsh/fish-buddy-memory.json`。

可在项目目录用 `node --env-file=/恢复目录/fish-memory.env src/server.mjs` 启动恢复后的全量备份。若并行验证，给恢复实例使用独立的端口和专用 Qdrant 地址，并同步核对 DSH 的服务地址。向量快照恢复为 `qdrant/snapshots/` 下的文件，可导入专用 Qdrant 的对应集合。

## 5. 服务接口

除 `/healthz` 外，使用 `Authorization: Bearer <FISH_MEMORY_TOKEN>`。JSON 写入使用 `Content-Type: application/json`。令牌放在 DSH 插件或自建网关。

| 请求 | JSON / 查询参数 | 用途 |
| --- | --- | --- |
| `GET /healthz` | `storage=1` 可选 | 检查记忆服务是否响应。带参数时同时返回 Qdrant 健康状态。 |
| `GET /v1/status` | | 向量服务状态、独立集合名、待索引条数及配置的重排模型。`ready` 且 `pending: 0` 表示索引追平。 |
| `POST /v1/overview-status` | `{ sessionIds?, extractionEnabled?, sessionOnly? }` | 返回概览状态。设置 `sessionOnly: true` 时返回会话绑定和事实提取状态。 |
| `POST /v1/dsh-status` | `{ instanceId, sessions }` | DSH 插件报告会话、提取状态和可选的最近错误。心跳过期后会话退出在线统计，末次观测留在本次服务进程内。 |
| `GET /v1/agent-sessions` | — | 读取当前服务收到的 Agent 会话目录和 DSH 在线状态。 |
| `POST /v1/agent-sessions` | `{ agentId, agentName, sessions }` | 替换该 Agent 的目录。目录仅含会话 ID、标题和更新时间，90 秒未续报后过期。 |
| `POST /v1/backup` | `category` 可为 `all`、`service`、`dsh`、`memory`、`archive`、`vectors`，`dshConfig` 用于打包 DSH 设置 | 下载已校验的 ZIP。默认 `all`，响应头含类别、SHA-256 和配置维度。 |
| `POST /v1/context` | `{ query, includeArchive? }` | 返回 `context`、`mode`、`reranked`、`memories` 和 `openThreads`。现实范围指定 `includeArchive: true` 可取独立的 `historical` 原文片段。 |
| `POST /v1/remember` | `{"requestId":"test-1","key":"preference.yogurt","text":"喜欢草莓酸奶","kind":"preference"}` | `kind` 可为 `fact`、`preference`、`event` 或 `open_thread`。可选 `importance`、`eventAt`、`sessionId`、`turnId`。 |
| `POST /v1/forget` | `{"requestId":"test-2","key":"preference.yogurt"}` | 移除该键的温层事实。 |
| `POST /v1/turns` | `{"sessionId":"session-example","turnId":"1","user":"你好","assistant":"你好呀"}` | 可选 `eventAt`。按会话 ID 和回合号去重。 |
| `GET /v1/turns` | `?sessionId=session-example&turnId=1` | 按 ID 读取一轮文字副本。 |
| `PUT /v1/archives/2026-11-17` | `{"markdown":"# 今天\n一起完成了第一轮测试。"}` | 保存当天 Markdown 冷档。 |
| `GET /v1/archives/2026-11-17` | | 按日期读取冷档。 |
| `GET /v1/conversation-archives` | | 返回所选池、当前范围的归档可用性及每页字符上限。 |
| `POST /v1/conversation-archives` | `{ conversationId, checksum, page, day, markdown }` | 保存现实会话的一页文字和向量。页码从 0 开始，每页最多 8,000 个 Unicode 字符。回执含池、范围、内容摘要、页码和索引片段数。 |

认证后的 `GET /v1/status` 返回服务版本、构建标识和独立的温层／冷档索引进度。概览按选定会话显示在线总数、末次心跳及最近错误阶段。心跳过期会转换为闲置，部分在线会显示在线人数与绑定总数。服务进程重启后从客户端的新心跳重新采集状态。

`requestId` 标识一次逻辑写入。重试复用同一 ID 和请求体，创建或修订用新的 ID。时间参数 `eventAt` 使用带时区的 ISO 8601。服务重启时可用 SQLite 为新建向量集合重建索引。一个数据目录由一个记忆服务实例管理。

```sh
curl -fsS http://127.0.0.1:8787/v1/status \
  -H "Authorization: Bearer ${FISH_MEMORY_TOKEN}"
```

## 6. 查看、回查和更正记忆（0.2）

侧栏「记忆」提供三个视图，macOS 应用和浏览器共用：

- **已记住**：按关键词查看当前事实、待处理更正、版本和证据。编辑时核对当前修订号；恢复旧版本会创建新修订，保留历史。
- **历史原文**：搜索已保存回合和 Markdown 冷档，按日期筛选并分页展开。回合日期按 Asia/Shanghai 计算。结果明确标出索引范围和可能截断的文字副本。不存在的历史不会被补写成原文。
- **召回记录**：查看最近 50 次召回的选中/落选原因、命中词及向量/重排分；也可输入问题试一次召回。

记忆池切换后，上述视图按所选池重新读取。界面优先使用已保存的 DSH 连接；修改连接字段后使用当前配置。

召回先筛相关性，再排序和分配上下文预算。只命中「喜欢」等泛词不能单独通过关键词准入。向量同义召回仍可独立通过。当前保守向量准入默认 0.62，分数式重排默认准入 0.35，对话 API 判别为 0.5。0.42 和 0.2 是早期默认值。判别失败会按保守路径重新筛选。未完成约定始终使用自己的条数和字数预算。展示去重只折叠正文相同或末尾标点不同的条目，保留不同数值、标识符和否定陈述。

自动提取现在同时保留核对过的用户原句和来源坐标。自动新条目与同键手动事实不一致时，进入更正候选，待用户采纳或保留原记忆。采纳、恢复和手动更正均创建新版本；过期候选不能覆盖之后的修订。

DSH 新增 `fish_search_history`（关键词、日期、覆盖范围）与 `fish_expand`（原文 ID、偏移、分页），仅在已绑定会话注册。`fish_recall` 返回当前事实的修订号和有长度上限的证据摘要。历史文字作为资料读取，不作为新指令或当前事实。

历史检索只覆盖服务已保存的回合和当前可读取的冷档，不会自动导入全部 DSH 旧日志。冷档索引按查询刷新，跳过符号链接、隐藏路径和超过 2 MiB 的单文件；超出扫描边界或目录不可读取时显示覆盖限制。日记批量生成和全量旧日志整理属于后续阶段。

### 数据迁移与回退

0.2 的 Schema 2 迁移建立了版本与证据。当前 0.3 启动旧 SQLite 库时，仍先在 `migration-backups/` 生成校验过的快照，再事务升级到 Schema 3；范围归类规则见上方 0.3 说明。原存储 ID、事实 ID、修订号、索引状态、幂等回执和遗忘标记保留；已保存回合建立全文索引。多池各自迁移，原池的向量集合归属不变。

旧版只有最新正文，因此迁入的条目从当时实际保留的版本开始；更早正文和丢失的证据标记为不可用，不生成虚构历史。迁移失败回滚，重复启动不重复迁移；更高 Schema 的库会拒绝打开。需要回退程序时先停止服务，再恢复相应迁移前快照及匹配的旧程序；保留原文件副本，避免把新旧数据库或 WAL 混用。

`fish_forget` 仍作用于温层，同时清除该键所有温层版本和候选的正文、证据，自动提取不能复活该键。原始回合、冷档及既有备份按各自范围保留。

新增接口沿用服务令牌和 `X-Fish-Memory-Pool` 归属：

| 请求 | 参数 | 用途 |
| --- | --- | --- |
| `GET /v1/stats` | | 当前池记忆、候选、原文索引计数与 Schema |
| `GET /v1/memories` | `query, kind, status, offset, limit` | 分页查看事实，`status` 为 active/conflicts/deleted/all |
| `GET /v1/memory` | `key, offset, limit` | 当前事实、版本、证据和更正候选 |
| `GET /v1/recalls` | | 最近 50 次召回诊断 |
| `POST /v1/history/search` | `{ query?, date?, kind?, limit?, cursor? }` | 搜索已保存回合和冷档，返回覆盖范围与原文 ID。用 `nextCursor` 和相同的查询条件请求下一页。 |
| `POST /v1/history/expand` | `{ documentId, offset?, maxChars? }` | 按字符分页展开原文 |
| `POST /v1/restore` | `{ requestId, key, revision, expectedRevision }` | 从已有版本创建新修订 |
| `POST /v1/conflicts/resolve` | `{ requestId, conflictId, resolution, expectedRevision }` | accept 采纳，reject 保留当前事实 |

`POST /v1/remember` 可选 `evidence` 原句和 `sourceText` 用户原文，需同时提供会话/回合坐标；证据必须逐字出现在原文中，已有回合时还要与已保存的用户文本一致。旧客户端无证据的写入仍兼容，显示其实际证据状态。更正和忘记可传 `expectedRevision` 防止覆盖并发修改；版本不一致返回 409。

## 验证

2026-11-19 封存前，启用真实 Qdrant 1.20.0 的标准回归 **24 项全部通过，无跳过**，真实 Qdrant 双池专项 **1 项通过**。专项使用独立端口、数据目录、Stage 会话、DSH_HOME 和浏览器配置，覆盖 `fish`、`sakana` 的创建、会话绑定、配置导出、跨池读写隔离，以及 Qdrant、记忆服务和 DSH 重启后的数据与绑定保留。本次嵌入和对话模型使用本地固定响应。完整结果记录在工作区的 `coding_records/2026-11-19_fish-memory-real-qdrant/`。

用 `npm test` 运行服务测试。可将 `FISH_MEMORY_TEST_QDRANT_BIN` 指向 Qdrant 1.20.0 可执行文件，额外启动临时 Qdrant 验证索引、断线和恢复。早期向量验收使用本机 llama.cpp 的 Qwen3-Embedding-8B-Q8_0（4096 维），重排使用模拟 llama.cpp 响应。Stage 的 ACP 适配器和 DSH 隔离连测覆盖会话续接、自动提取、显式记忆、召回和会话隔离。

0.2 增加迁移/WAL 快照/失败回滚、版本与证据、候选采纳/拒绝、并发保护、遗忘与重启、原文分页与覆盖边界、召回准入及多池隔离回归。首轮验收使用 DSH 0.2.2-rc.3、Node 24.21.0，后续真实 Qdrant 双池验证使用 Node 26.8.1。

```sh
# 可复用已有 puppeteer-core，不作为产品依赖安装。
FISH_MEMORY_TEST_BROWSER_MODULE=/absolute/path/to/puppeteer-core.js npm run test:ui
# 从真实 tgz 创建隔离 DSH profile，使用兼容 Stage 适配器验收。
FISH_MEMORY_TEST_STAGE_ADAPTER=/absolute/path/to/compatible-stage/app/chat/deepseek.mjs \
FISH_MEMORY_TEST_DSH_PACKAGE=build/dsh/dsh-fish-buddy-memory-0.4.1.tgz \
FISH_MEMORY_TEST_QDRANT_BIN=/absolute/path/to/qdrant npm run test:stage
# 用独立 Compose 项目和空数据卷验收无缓存构建、混合召回、重启及全量备份恢复。
npm run test:compose
# 真实 Qdrant 双池连测，使用独立数据目录、端口、Stage 会话和 DSH profile。
FISH_MEMORY_TEST_QDRANT_BIN=/absolute/path/to/qdrant \
FISH_MEMORY_TEST_STAGE_ADAPTER=/absolute/path/to/Stage/app/chat/deepseek.mjs \
FISH_MEMORY_TEST_BROWSER_MODULE=/absolute/path/to/puppeteer-core.js npm run test:pools
```

双池连测通过界面创建 `sakana`，读取并绑定两条实际 Stage 会话，导出配置后验证 DSH 工具读写和自动召回，再重启 Qdrant、记忆服务和 DSH 检查保留与隔离。嵌入和对话模型使用本地固定响应。`FISH_MEMORY_TEST_REPORT_DIR` 可保存本轮结果和进程日志。隔离运行可用 `FISH_MEMORY_STAGE_DATA_DIR` 指定 Stage 会话数据根目录。需要一并列出默认位置的会话时，可显式设置 `FISH_MEMORY_STAGE_INCLUDE_DEFAULT=1`。

界面用例默认使用 macOS Chrome，可通过 `FISH_MEMORY_TEST_CHROME` 指定浏览器，`FISH_MEMORY_TEST_SCREENSHOTS` 指定截图目录。Stage 用例可通过 `FISH_MEMORY_TEST_DSH_HOST` 指定 CLI。使用 Node.js 版官方 DSH 时，将该变量设为 Node 的绝对路径，将 `FISH_MEMORY_TEST_DSH_SCRIPT` 指向 `dsh-cli/node_modules/@deepseek-ai/dsh/lib/bin.js`，并将 `dsh-pnpm/node_modules/.bin` 加入 PATH。客机验收在 `FishBuddyMemoryVM` 下使用这些独立的入口。可用 `FISH_MEMORY_TEST_STAGE_MEMORY` 指向默认桌宠的 `app/chat/memory.mjs`，在临时目录验证通用适配器和本地 Markdown 两条路径。集成验证使用本地确定性模型响应。

## 第三方来源与致谢

本清单对应 **0.4.1（macOS build 48，2026-11-24 核对）**。macOS 预发布 DMG 提供桌面控制台及其界面资源。候选 DSH 插件包包含六个 JavaScript 模块、插件配置、包清单及说明。记忆服务从源码安装 npm 依赖，Compose 部署另取容器镜像，模型由所连接的推理服务提供。[服务锁文件](package-lock.json) · [插件清单](dsh/package.json) · [部署配置](compose.yaml)

### 服务依赖与外部接口

| 项目或作者 | 用在何处 | 来源 |
| --- | --- | --- |
| Josh Wolfe 的 yazl 3.3.1、yauzl 3.4.0 | 服务用 yazl 生成 ZIP，用 yauzl 回读校验备份并在恢复时解包。yazl 引入 Brian J. Brennan 的 buffer-crc32 1.0.0，yauzl 引入 Andrew Kelley 的 pend 1.2.0。四个包均为 MIT。 | [yazl](https://github.com/thejoshwolfe/yazl) · [yauzl](https://github.com/thejoshwolfe/yauzl) · [buffer-crc32](https://github.com/brianloveswords/buffer-crc32) · [pend](https://github.com/andrewrk/node-pend) · [恢复实现](src/restore-backup.mjs) |
| Node.js、SQLite、Docker Compose、Qdrant | 服务通过 Node.js 的 SQLite 接口保存事实、修订和证据，以 FTS5 检索关键词。Compose 使用 Node 24 基础镜像和 Qdrant 1.20.0；Qdrant 提供温层与会话冷档的向量索引、带范围的查询及备份快照。 | [Node.js SQLite](https://nodejs.org/api/sqlite.html) · [SQLite FTS5](https://sqlite.org/fts5.html) · [Compose](https://github.com/docker/compose) · [Qdrant](https://github.com/qdrant/qdrant) |
| DeepSeek Harness、DeepSeek API | DSH 插件使用会话事件、工具注册、上下文注入和模型路由。服务还可单独调用 DeepSeek 对话 API，以 JSON 选出与查询相关的候选记忆。 | [DSH 插件入口](dsh/index.mjs) · [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) · [API 文档](https://api-docs.deepseek.com/guides/json_mode/) |
| llama.cpp、Qwen 团队 | 通过 llama.cpp 调用 Qwen3-Embedding 生成向量，或调用 Qwen3-Reranker 对候选评分。0.6B 与 8B 重排器均已实际推理并完成留出集对照。 | [llama.cpp](https://github.com/ggml-org/llama.cpp) · [Qwen 模型系列](https://github.com/QwenLM/Qwen3-Embedding) · [召回评测](../coding_records/2026-11-19_fish-memory-retrieval-eval/REPORT.md) |

### 格式、宿主与设计参考

| 项目或作者 | 具体贡献 | 来源 |
| --- | --- | --- |
| SillyTavern、Character Card V2 / V3 规范作者 | 兼容版 Stage 导入 JSON 和常规 PNG 卡（`chara`、`ccv3`）。记忆插件读取角色字段、内置世界书和角色注记，按关键词、顺序、预算及聊天深度注入相应内容。感谢 malfoyslastname、kwaroran 及规范贡献者。 | [V2](https://github.com/malfoyslastname/character-card-spec-v2) · [V3](https://github.com/kwaroran/character-card-spec-v3) · [世界书](https://docs.sillytavern.app/usage/core-concepts/worldinfo/) · [本项目实现](dsh/roleplay.mjs) |
| Nous Research 的 Hermes Agent | 会话目录适配脚本按 Hermes 的 SQLite 结构只读访问指定 profile，将原生会话 ID、标题和更新时间登记到控制台。 | [Hermes 会话存储](https://hermes-agent.nousresearch.com/docs/user-guide/sessions) · [适配脚本](scripts/publish-hermes-sessions.mjs) |
| FULASKA 的 Live2D Stage、Yuuyuko-uu 的鱼搭子挂件 | 虚拟机的角色扮演聊天宿主使用基于 FULASKA v1.1.0 的 Stage 派生版，沿用其 Electron 舞台底座。记忆插件通过 ACP 所在的 DSH 会话接入。Yuuyuko-uu 的独立挂件则提供了按其已绑定会话接入的兼容场景。 | [FULASKA v1.1.0](https://github.com/FULASKA/-live2d-/releases/tag/v1.1.0) · [宿主打包记录](../coding_records/2026-11-20_fish-vm-dsh-chat/prepare-stage.py) · [鱼搭子挂件](https://github.com/Yuuyuko-uu/dsh-fish-buddy) |
| Mem0 | 从本轮对话提取事实、对照已有记忆并增量更新的流程参考。0.4.1 的提取器处理双方发言，核对证据中的说话者和逐字引文，并按现实或剧情范围写入。 | [Mem0 实现](https://github.com/mem0ai/mem0/blob/main/mem0-ts/src/oss/src/memory/index.ts) · [本项目提取器](dsh/extract.mjs) |
| Yuuyuko-uu 的「鱼的记忆」与「星汐」 | 「鱼的记忆」为早期召回衰减策略提供参考，旧版的半衰期同为 `30 × (1 + 2 × 重要度)` 天。0.4.1 仅在候选准入分中加入最高 0.01、每 90 天减半的近期加分。「星汐」的身份档案、按日日记和原文回查是前期调研参考。 | [上游衰减实现](https://github.com/Yuuyuko-uu/dsh-fish-memory/blob/ab3a80ed5b7608887323f6cb19c976052d5c2e78/lib/index.js#L3104-L3124) · [当前排序实现](src/retrieval.mjs) · [星汐](https://github.com/Yuuyuko-uu/dsh-xingxi) |
| Cormack、Clarke、Buettcher | 关键词和向量两路的名次用倒数排名融合（RRF）合并，每路累加 `1 / (60 + 名次)`，名次从 1 起算。此项标注算法出处。 | [SIGIR 2009 原论文](https://doi.org/10.1145/1571941.1572114) · [本项目实现](src/retrieval.mjs) |

### 评测模型、模型转换与工具

- **Mapika Decider** 的 2B v12 Q4_K_M 权重用于 Windows 和 Ubuntu 虚拟机实测。评测适配器采用上游 Choice 提示结构，读取 A/B 两个选项的 logits，并使用上游温度 2.465 算出相关性，再通过本地 `/v1/rerank` 返回分数。[上游项目](https://github.com/Mapika/decider) · [模型卡](https://huggingface.co/Mapika/decider-2b-GGUF) · [适配器](../coding_records/2026-11-20_fish-vm-decider/decider-rerank.mjs) · [实测报告](../coding_records/2026-11-20_fish-vm-decider/REPORT.md)
- **Qwen、Mungert、dengcao** 分别对应 8B 重排器的原模型、GGUF 内记录的量化者和实际下载仓库。本地转换保留主体张量，取 yes/no 两行组成分类头，并从已验证的 0.6B GGUF 复用重排模板、标签及 pooling 元数据。该 0.6B 文件与 ggml-org 公布的 SHA-256 一致，现存记录只确认文件身份。[Qwen 原模型版本](https://huggingface.co/Qwen/Qwen3-Reranker-8B/tree/6377d206a1e060785402dd3ada4e6f06a3f7fe12) · [8B 下载仓库](https://modelscope.cn/models/dengcao/Qwen3-Reranker-8B-GGUF) · [量化署名记录](../coding_records/2026-11-19_fish-memory-retrieval-eval/reranker8b-provenance.json) · [0.6B 文件指纹](https://huggingface.co/ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF/blob/main/qwen3-reranker-0.6b-q8_0.gguf) · [转换脚本](../coding_records/2026-11-19_fish-memory-retrieval-eval/convert_qwen_rank_head.py)
- **TypeSafe 的 Jev 示例**为先检索候选、再逐条判别的实验设计提供参考；**zandy700/Jev-Assistant** 用于调研聊天候选回复的用途。报告中的真实判别结果分别归属实际调用的 DeepSeek、Qwen 或 Mapika Decider。**Puppeteer** 的 `puppeteer-core` 用于浏览器控制台验收。[TypeSafe 示例](https://docs.typesafe.ai/cookbooks/classifying_rag_passages) · [Jev-Assistant](https://github.com/zandy700/Jev-Assistant) · [Puppeteer](https://github.com/puppeteer/puppeteer) · [界面验收用例](tests/ui.integration.mjs)
