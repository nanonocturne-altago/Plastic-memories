# 存储、接口与部署参考

[返回使用指南](../README.md) · [第三方来源与鸣谢](../ACKNOWLEDGMENTS.md)

## 记忆存储

| 层 | 载体 | 用途 |
| --- | --- | --- |
| L0 会话 | DSH 会话日志，服务可选保存 SQLite 文字副本 | 绑定会话内完成的一轮人类纯文本输入和最终回复。单边文字上限 5,000 字，按会话 ID 和回合号读取。 |
| L1 热记忆 | `config/identity.md` | 每个纯文本用户回合读取身份摘要，最多 1,400 字。 |
| L2 温记忆 | SQLite 事实和关键词索引，Qdrant 向量索引 | 中文关键词和向量召回；关闭重排时保守筛选，打开时扩大候选后逐条判别。每轮最多 6 条、800 字，另有最多 3 条、200 字的相关未完成约定。 |
| L3a 原文档案 | SQLite 回合副本、会话分卷 Markdown 和旧归档 | 控制台按池和范围展示数量、归档日期与写入时间。DSH 心跳分别报告保存副本和读取原文的运行权限。 |
| L3b 认识页 | 各池 SQLite 中的刊物页、修订与带来源的草稿 | 聊天使用已授权页面中依据有效的生效段落。已生效按页计，草稿按页计；失效引用在同一页按事实键与修订号去重。 |

每个 SQLite 数据目录生成独立存储 ID。服务从存储 ID 和嵌入配置派生 `fish_buddy_*_warm_v1` 集合名，校验集合归属及向量维度后才写入。SQLite 是事实、修订号和待索引状态的持久化来源。向量暂时不可用时服务使用关键词召回，后台在恢复后补齐索引。Qdrant 只保存索引向量和用于核对修订的元数据。 [Qdrant 查询接口](https://api.qdrant.tech/api-reference/search/query-points)

## 0.7.0 检索边界与调优建议

**先定位缺口。** 同一范围内，先看 `context` 和 `missingTopics`，再看候选是否入选。正文已经齐全而回答仍错时，先检查回答模型和宿主发出的后续调用。若目标仅在候选中出现，用同池、同范围的 `recallId` 核查召回依据，区分对象不符、相关性不足和预算截断。

**检查每个问题是否有作答依据。** `topicCoverage` 中的 `supported` 表示系统找到了对应主题的材料。材料可能只说“暗号印在邀请函背面”，并没有给出暗号。遇到并列提问，逐项核对正文里的对象、条件和取值，缺项时说明本次资料未提供。详见[召回与回答的分层评测](recall-evaluation.md)。

| 需求 | 建议与边界 |
| --- | --- |
| 已知对象、字段或编号 | 保留对象、时间、剧情线和完整编号。长问题按有区分度的共同词项提供补充依据，仍受对象、编号及相对分差约束。多个编号和未编号对象混问时，可分对象查证。 |
| 多条事实竞争预算 | 词法近分组会尽量让直接相关的短记录进入正文。成功重排沿用重排顺序，带向量分数的候选不参加部分词法近分组排序。并列属性缺项时，可按属性拆问。 |
| 自然改写多、同名对象多 | 双模型保留默认 `FISH_MEMORY_RERANK_MODE=always`。仅开嵌入时默认门槛为 0.62。两个文本的向量接近仍可能指向不同对象，直接降门槛会引入错误近邻。没有词面依据的改写可能查不到。 |
| 已知词重复查询多 | 双模型可试 `adaptive`。严格核对通过后，跳过本次查询的嵌入与重排。启用 BM25 时仍有同范围、同代次的只读核对成本。比较本地 P50 也要看 P95、缺项和歧义。整组返回可能改变顺序，也不会追加零词面命中的向量近邻。 |
| 核对事实与原话 | MCP 的 `memory_recall` 默认请求 `compact`，HTTP 省略 `view` 时仍返回 `full`。已有事实直接回答，单条修订看 `memory_detail`。缺项或用户明确要求核对原话、编号、旧说法时，按[权限说明](mcp-guide.md)显式开启 `FISH_MEMORY_ALLOW_HISTORY_READ=1`，重启对应 MCP 进程后用 `memory_history_search` 查历史摘要。`includeDebug: true` 供排障，不增加读取权限。 |

DSH 只对明确免查且自包含的独立创作省略自动检索。纯切换、故障恢复和需要既有事实的回合仍走原有流程。含交接说明的消息中，如果独立问题重复了 `fish_recall` 指令里的明确检索词，自动查询可将该指令前置并移除工具名。保留前文和限定条件，歧义、截断和修订比对走原查询。原始消息、手动工具和归档内容不随之改写。

**分开核算。** 工具返回字符、HTTP 响应字节与宿主累计输入 Token 各自计量。模型补查次数、历史上下文重发和缓存命中会影响实际开销。比较两种配置时，固定模型、题目、记忆快照、权限和会话长度，分别记录正文齐全率、最终答案及实际输入。模型文件身份和向量空间的判定见下文的嵌入指纹说明。

## 0.3.1：召回开关与 API 判别

关闭重排时，关键词与向量各取最多 24 条候选，使用较严格的向量门槛、关键词覆盖率和最佳候选相对差距筛选。打开重排时，两路各扩大到 48 条、降低向量候选门槛，融合后最多 48 条交给模型逐条评分。单条候选同样评分；不再放行第 12 条之后未经评分的候选。分数必须是有限的 0–1 值。

重排超时、HTTP 错误、重复／缺失编号、异常分数或无效 API 输出都会回到关闭重排的保守策略，重新计算候选与准入；复用向量搜索结果，不额外请求一次嵌入。`trace.strategy` 和管理界面显示实际使用的策略。未完成约定也须通过相关性筛选，再使用独立预算，不把无关约定注入每轮聊天。多年以前写下但仍有效的事实不再被指数时间衰减大幅压低。

判别连接遇到暂时的 DNS 失败、连接重置或底层连接超时，等待 120 ms 后最多再发送一次，两次请求和等待共用原有判别超时。证书校验失败直接回退。召回记录的 `rerankDiagnostic` 保存实际请求次数 `attempts`、首次连接错误 `firstNetworkCode`（如有）、最终 `reason` 及总判别耗时。

「概览」的 DSH 会话明细单独显示最近一次聊天中断及发生的轮次、步号、阶段和收到的工具结果数。绑定插件还向 DSH 日志输出一条 `DSH chat interruption` 记录。等待回复表示调用已经交给模型，收到输出后标为接收回复中。工具结果计数包含 DSH 返回的错误结果。正式聊天由 DSH 管理，Plastic memories 只观察进度。宿主对模型请求的重试可能出现在同一步中。

`.env.example` 列出可校准门槛。关闭重排的默认值和 Qwen 8B 重排门槛 0.35 来自 24 道合成校准题。控制台默认给向量 2.5 秒、DeepSeek 判别 8 秒、DSH 召回 12 秒。插件未指定 `recallTimeoutMs` 时默认 14 秒，已有配置中的显式数值优先。

仅使用嵌入且没有配置重排时，可用 `FISH_MEMORY_EMBED_ONLY_MIN_SCORE` 试验温层稠密向量门槛，取值 0 到 1。若已显式设置 `FISH_MEMORY_VECTOR_MIN_SCORE`，全局值优先，包括 0 和 0.62。两项都未设置时仍用 0.62。单开值同时用于搜索、保守准入和定向查证的证据基分。缺少分项见证且没有词面或重排依据的向量候选还需达到基分加相对分差（默认 0.08）。召回轨迹用 `vectorEvidenceMinScore` 标记由这道门槛拒绝的候选。

单开试验值不改变归档检索、来源标签或重排候选门槛。已配置重排时，即使重排超时或失败，也按显式全局值或 0.62 重建窄候选池。取消单开变量即可退出试验，无需迁移索引。

`FISH_MEMORY_RERANK_MODE` 默认为 `always`。未设、留空或显式设为 `always` 均沿用原有宽池、单候选重排和故障回退。唯一可选值为 `adaptive`，仅在嵌入与重排均已配置时生效。环境变量在启动时读取，切回 `always` 并重启对应服务即可恢复常规路径，无需迁移数据或重建索引。

`adaptive`（A2-G1）先用本地词法预选。每个已识别分项须有唯一有效见证。没有分项时，若全部有效的词法全覆盖记录均通过保守准入并能完整放入预算，允许整组返回。仍须通过权限、当前修订、必需证据、候选池完整性和正反序选择一致性等检查。启用 Qdrant BM25 时，还须在同一作用域、同一索引代次只读核对选中记录、分项见证及必需证据。

- 命中快路径会同时跳过问句嵌入和重排。多条记录的展示顺序可能与重排结果不同。整组保留不保证各条内容一致，同名对象或互相矛盾的值可能同时出现。
- 快路径不再搜索向量，不补充只靠语义相关且没有词面重合的记录。改写导致词法依据不足、分项冲突、预算拥挤、需要归档或来源核验、索引未就绪、BM25 不可用或核对不一致时，回到常规双开。单开嵌入的试验门槛不参与此判断。

召回轨迹中的 `adaptive` 记录预选阶段、否决项与独立 BM25 核对次数、耗时。`rerankDiagnostic.reason` 为 `adaptive_skip` 表示此请求未尝试重排。健康检查、索引同步和其他嵌入请求另计。

“模型与召回 → 记忆重排 → 外部 API → 判别协议”默认选对话 API，优先使用 `deepseek-flash`。填好模型服务的 API Key 后可保存。手动启动时使用以下配置：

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

已绑定 Plastic memories 的普通 DSH 聊天默认现实。兼容版 Stage 可在聊天窗口点「角色扮演」，选择已有角色或新建角色。世界和剧情线都可以留空，默认使用 `default / main`，也可以输入中文名称。界面会保留已使用的世界和剧情线供选择。轻量窗的「剧情」会带着草稿打开同一条聊天的全量设置。点「返回现实」后，下一条消息使用现实记忆和默认人格。

角色可以填写描述、性格、场景、对话示例和角色注记，也可导入酒馆的 JSON 或常规 PNG 角色卡。角色卡内置世界书会随卡导入，也能把独立 JSON 世界书加到角色。条目支持常驻、主／次关键词、消息扫描范围、注入顺序和字数预算。可放在角色定义、对话示例、角色注记前后，或在聊天指定深度按消息身份插入。角色注记和深度条目按当前范围里最新的消息往回计数，深度 0 表示最新消息之后。当前 DSH DeepSeek 路由支持聊天内系统注入。只有前置系统消息的其他路由会把内嵌系统注记作为该深度的剧情上下文传入。[SillyTavern 世界书](https://docs.sillytavern.app/usage/core-concepts/worldinfo/) · [角色注记深度](https://docs.sillytavern.app/usage/core-concepts/characterdesign/#characters-note)

角色、世界和剧情线共同决定长期记忆范围。换角、切剧情线、编辑当前角色或返回现实后，旧上下文退出模型请求。在控制台「记忆库」中选择角色扮演，可以按角色和剧情查阅。角色和世界书保存在 Plastic memories 对应记忆池，随 SQLite 一起备份。待注入的条目只扫描当前 DSH 对话，不需要开启整轮原文保存。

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

也支持第一行 `【现实】` 或 `【角色扮演】`（默认世界）。普通引用、假设及历史消息中的命令不触发切换。模式按记忆池和会话 ID 保存，重启可继续；每轮在召回前读取，并把范围固定到该回合，延迟提取不会跟着下一轮切换。从构建 57 起，新绑定会话首次使用现实记忆，旧配对文件里的 `sessionContexts` 不再指定初始剧情。续接会话仍保留服务记录的选择。宿主按钮的请求格式与回执见[操作规范](../dsh/HOST-COMPATIBILITY.md)。

热身份摘要也分开读取：现实沿用 `FISH_MEMORY_IDENTITY`，角色扮演可在当前池的数据目录放置 `identities/<worldId>/<timelineId>.md`。剧情身份文件缺省为空，不回退读取现实摘要。

现实、不同剧情世界和不同剧情线的事实键、未完成约定、版本、证据、召回诊断及原文查询独立。Qdrant 先按 `scope_key` 过滤，SQLite 再检查范围及修订号。同一 DSH 会话用 `/real` 或 `/rp` 切换到不同范围时，会将之前的原始对话移出当前模型请求，并在恢复新范围前记录切换。旧对话仍保存在 Stage 和 DSH 的原始记录中。切回某个范围时，会从该范围的相关记忆接续。反复指定同一个范围会继续当前聊天上下文。[DSH 会话历史](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/docs/subsystems/session.md)

### 提取和证据

完成回合后同时读取用户和助手的最终文本（各最多 2,200 字），最多提取 6 条。支持非思考模式的模型在这次提取请求使用该模式。输出截断或结构无效时，在本轮时限内重试一次。`captureTurns: false` 保存长期记忆和选中的原句，整轮原文继续在 Stage 或 DSH 的聊天记录里查看。

- `event`：共同经历。现实范围中须标明是线上对话互动；虚构拥抱、旅行或赠送实物不会直接认证成现实经历。剧情范围中可记录助手叙述的已发生互动。
- `open_thread` 存储约定、单方承诺或提议。`metadata.status` 为 `confirmed`、`proposed` 或 `completed`。用户明确提出共同安排、搭子明确接受时，常见确认句式可以直接用双方证据补齐漏写。待确认提议有明确标签，完成的约定退出自动提醒。手动记忆保留冲突审核优先级。
- `relationship`：明确称呼、边界、支持或信任变化。只保留文字与依据，不计算亲密度。
- `fact` / `preference`：现实用户事实必须有用户原句，不能根据 助手台词反推。

`metadata.subject` 仅有 `user`、`companion`、`pair`，`participants` 仅支持前两者。双边 `evidence` 保存 `speaker` 和逐字校验的 `quote`，按范围过滤假设、明确引述的角色台词及戏外资料。召回共同经历、约定和关系时，当前模型请求可附带短证据，并将其中的「我／你」按原发言方展开为「用户／搭子」。管理界面继续显示真实原句。

现实模式会在自动写入前逐项检查提取证据。对过去决定的提问加上助手表示记不清，不足以写入“双方尚未确认”。同一条消息可以同时包含决定和提问，明确的决定单独核对。升级时，服务逐池检查仍有原回合、引文可逐字核对、来源为自动提取的现实记录。命中该类错误的条目退出召回，版本史显示“撤回缺少依据的提取”，原引文继续可查。

对“署名和盒名分别是什么”这类有明确并列事项的查询，服务分别查找当前范围的用户证据，所选条目仍受重排、修订和上下文预算约束。DSH 开启“允许读取历史原文”时，会为缺项检索本池同范围的用户原句。单次最多处理四个事项，每项最多一条短引文。已授权的模型也可以通过历史工具展开原回合。只打开“保存文字副本”时，定向原文检索和历史工具均保持关闭。

### 旧数据与查看

启动旧库时先生成校验过的迁移前 SQLite 快照，再事务升级到 Schema 3。已有事实、版本、证据、原文与冷档按“旧记忆／待归类”保留，不猜测其属于现实还是剧情，也不自动注入聊天。Qdrant 索引从 SQLite 补齐范围元数据。

在“记忆库”的范围菜单选“旧记忆／待归类”，核对单条内容后确认归属。归类创建新修订、保留版本并重建索引；目标范围已有同键（包括遗忘标记）时拒绝覆盖。单条事实的归类不会搬动整轮混合原文；查看该轮原文需回到原范围。旧遗忘标记继续阻止自动复活。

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

macOS 可以从 Finder 双击 `build/macos/Plastic memories.app` 打开配置窗口。应用内的「模型与召回」读取本机 llama.cpp，「导出与备份」使用系统保存对话框。重新构建本机预览需要 Xcode 命令行工具。

概览中的「系统资源」在卡片可见时每两秒读取本机 CPU、GPU 和内存。Apple 芯片的 GPU 使用统一内存，桌面应用将 Metal 的建议工作集大小显示为显存建议上限。驱动未提供的读数显示为 `—`。 [Metal 建议工作集大小](https://developer.apple.com/documentation/metal/mtldevice/recommendedmaxworkingsetsize)

「服务与存储」灯检查服务端口上的 Node/Docker 记忆服务及其 Qdrant。「记忆嵌入」灯检查嵌入器和维度。「记忆召回」灯跟随重排器。「会话绑定」显示已安装的 DSH 配对和在线数。会话列表的勾选与宿主配置有差异时会提示绑定变更待应用。灰灯表示未启用，黄灯表示等待上线或部分在线，黄闪表示准备中，绿灯表示可用，红灯表示故障。悬停灯号可看原因。事实提取状态由 DSH 插件回报，首次自动提取成功后亮绿灯。手动记忆模式会在事实提取项旁标明。 [llama.cpp 模型与健康接口](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) · [Qdrant 集合状态](https://qdrant.tech/documentation/manage-data/collections/)

```sh
bash scripts/build-macos.sh
open 'build/macos/Plastic memories.app'
```

也可以从构建目录用 Node.js 24+ 启动浏览器版，打开终端显示的 `127.0.0.1` 地址。

```sh
npm ci
npm run setup
```

控制台首次打开默认选择本机 Node.js，也可手动选择 Docker Compose。「模型与召回」自动读取已启用的嵌入和重排模型。服务只有一个模型时直接显示，有多个时从列表选择，读取失败时可检查服务设置并点击「读取模型」重试。向量维度直接显示服务报告的值，维度未知时可点击「测试」发起一次测试嵌入。将 GUI 导出的 `fish-memory.env` 放在项目目录并保留文件名，将 `fish-buddy-memory.json` 放在对应的 DSH 配置目录。选择 Docker Compose 时，导出的模型服务回环地址使用 `host.docker.internal`。GUI 生成配置文件，部署按下方步骤启动。

在 macOS 桌面版的「服务与存储」点击「保存并启动」。首次选择项目目录，后续会记住该位置。界面按所选部署方式写入 `fish-memory.env` 并启动服务，再自动检查连接。选用已有部署目录时会沿用该目录的令牌。在当前部署更换令牌时，先关闭服务，再用新令牌保存并启动，并更新已配对的 Agent。覆盖前的文件保存在 `fish-memory.env.previous`。旁边的「logs」可打开最近的启动日志。浏览器版的「保存与启动」提供手动执行的命令。使用 Linux Docker Engine 时，容器要访问宿主机上的专用 Qdrant 或模型服务，需要这些服务监听容器可以访问的地址。 [Docker Compose 网络说明](https://docs.docker.com/compose/how-tos/networking)

Windows 便携版会在「模型与召回」保存设置草稿。「记忆嵌入」显示实际嵌入请求的测试结果，「概览」显示已连接记忆服务的运行状态。应用新配置时，在「导出与备份」导出服务配置，替换当前便携目录的 profile\fish-memory.env，输入 Q 关闭旧实例，再双击启动脚本。

默认 Compose 项目运行记忆服务和独立的 Qdrant 1.20.3。记忆 API 发布到 `127.0.0.1:8787`，Qdrant 在 Compose 网络内。

```sh
cp config/identity.example.md config/identity.md
```

把角色摘要填入 `config/identity.md`。手动配置时，可复制 `.env.example` 为 `fish-memory.env`，用 `openssl rand -hex 32` 生成 `FISH_MEMORY_TOKEN`。嵌入地址留空时可以用关键词模式验收。

```sh
docker compose --env-file fish-memory.env up -d --build
curl -fsS http://127.0.0.1:8787/healthz
```

每个启用向量召回的记忆池都会在自己的 SQLite 中保存嵌入指纹。由控制台加载的 GGUF 使用文件 SHA-256。外部 API 使用三句固定的中英文公开文本，取归一化向量与首次成功检测时的基线比较。三句中至少两句余弦相似度低于 0.995，且第二轮仍偏移并与第一轮相符，才确认输出变化。服务启动后及运行期间每 15 分钟检查一次，也可以在「记忆嵌入」点「重新测试」复核运行中的服务。检测覆盖建立基线之后的替换。API 变化幅度小于阈值时可能无法识别。

两种指纹回答的问题不同。`gguf-sha256` 检查加载的文件是否被替换，同模型换量化文件也会触发。`api-probes` 检查同一端点、模型名和维度下是否出现可重复的显著向量空间漂移。`matched` 只表示本次通过相应检查，不能保证分数、阈值附近的入选结果或排序逐项相同。本地测试中指定的 Qwen3-Embedding-8B Q8_0 和 f16 文件在 API 通道匹配，测试用两份完整摘要锁定对照。更换其他文件仍需单独验证。

确认变化后，「概览」和「记忆嵌入」同步提示，服务暂停使用旧向量索引，关键词仍可查找记忆。恢复旧模型并复测可解除告警。Mac App 或 Windows 便携版中，选择新模型后，在「模型与召回 → 记忆嵌入」点「重启服务并重建索引」。控制台先请求测试向量确认维度，再重启当前部署的记忆服务；该操作用于全部记忆池。普通的「保存」只保存草稿。单独运行的网页控制台由原部署方式重启。核对指纹后服务会在新集合中重建温记忆和冷档索引。

部署目标已有专用 Qdrant 时，填写 `FISH_MEMORY_QDRANT_URL` 和可选的 `FISH_MEMORY_QDRANT_KEY`，然后运行 `docker compose --env-file fish-memory.env up -d --build memory`。直接使用 Node.js 24+ 启动时，先执行 `npm ci`，在 `fish-memory.env` 填好该专用 Qdrant URL，并将 `FISH_MEMORY_IDENTITY` 设为 `config/identity.md` 的**绝对路径**，执行 `node --env-file=fish-memory.env src/server.mjs`。Node 的默认 SQLite 文件为 `data/fish-memory.sqlite`，归档目录为 `data/archive/`。Compose 两个命名卷分别保管服务数据和向量索引。可用 `FISH_MEMORY_ARCHIVE_DIR` 指向已挂载的 NAS 路径，或将 NAS 的 Plastic memories 专用目录挂进容器的 `/data/archive`。

DSH 与记忆服务跨机器部署时，使用目标私有网络的 HTTPS 入口作为 `serviceUrl`。插件和服务之间共用记忆令牌。

## 2. 选择嵌入和重排模型

在 Mac 桌面版或 Windows x64 便携版进入「模型与召回」，在「记忆重排」或「记忆嵌入」卡片选择「本地 llama.cpp」。两张卡片共用一次运行时安装。选择 GGUF 后可点击「启动」。展开「运行设置」可更换 llama-server、指定端口或选择「仅用 CPU 和内存」。模型就绪后，卡片显示可复制的本机地址。「启动」会保存该模型的启动参数。任一卡片右下角的「保存」都会保存两张卡片的设置和当前召回方式。

每张卡片分别记住本地参数和外部 API 配置。切换来源或关闭该项召回时，已经启动的本地进程可以继续运行，也可以用卡片上的「停止」关闭。退出管理程序会关闭它启动的模型进程。要将模型连接应用到记忆服务，请按所用平台的方式保存或导出服务配置，再重启记忆服务。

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

安装器检测到可用的 Docker Compose 时自动选 Docker，其余环境用本机 Node.js 和一套独立的 Qdrant，并生成专用数据目录、端口、令牌和配置。控制台可分别配置嵌入与重排服务。是否开启自动提取事实，由用户在安装时单独选择。

安装向导先让用户选择召回方式。默认关键词路径直接跳过嵌入配置。选择「关键词 + 向量」后，在展示本地模型规格之前并列提供「外部 API」和「本地 llama.cpp」。对内存或显存有限的电脑，在此处推荐外部 API，并说明待索引的记忆文本和查询文本会发给所选提供商。嵌入来源与重排来源分别选择。

- **外部 API** 路径收集兼容服务的基地址、API Key 和嵌入模型 ID，通过模型列表及测试向量确认可用性和实际维度。本机跳过嵌入 GGUF 的下载和加载。连接失败时允许修改配置、重试或返回关键词召回。
- **本地 llama.cpp** 路径在用户选定后展示 GGUF、设备和端口设置，并说明模型会占用本机内存或显存。Qwen3 的 0.6B、4B、8B 规格仅在选择对应本地模型时展示。嵌入规格附默认维度，重排规格仅在启用本地重排时显示。

安装器验收需覆盖一台未安装 llama.cpp、没有 GGUF 的干净环境。保留默认的对话 API 判别，分别验证关键词召回和「外部嵌入 API + 专用 Qdrant」能完成配置、写入并召回记忆。核对两次安装均跳过 GGUF 下载和本地模型进程启动。

Warp Installer 为本机 Plastic memories 专用 Qdrant 设置的默认 HTTP 地址为 `http://127.0.0.1:16333`。控制台选择本机 Node.js 并开启向量召回时，留空就把该默认地址写入导出的配置，手填地址优先。

## 3. 接入聊天宿主

| 宿主 | 支持方式 |
| --- | --- |
| 独立 DSH、上游鱼搭子挂件 | 安装插件到宿主实际使用的 profile，明确绑定会话。 |
| 11 月 20 日兼容版 Live2D Stage | 安装到其 ACP profile，绑定会话。该版本也具备独立的角色扮演入口。 |
| 当前默认桌宠 | 维持用户主动选择的停接状态，保留本地 Markdown。宿主或用户可选择为通用接口提供适配器。 |
| 其它聊天程序 | 调用认证 HTTP API，或为自己的 Node.js 宿主显式创建适配器。 |

### 独立的通用适配器

SDK 入口为 `dsh-fish-buddy-memory/provider`，其中的 `createFishMemoryProvider` 接收服务地址、令牌和宿主的 `getBinding(source, { signal })`。使用者自行决定绑定哪些会话，由宿主传入明确的池、现实或剧情范围，工作区聊天也需由宿主授权。适配器支持显式记忆写入、事实和历史分开召回、取消信号及逐页归档回执。Stage 的通用接口可接收其 `resolveScope`、`saveArchive` 和 `recall` 方法。 [适配器方法与数据格式](../dsh/README.md)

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

详情返回修订号和已保存的证据。重试原操作时沿用原 `requestId` 和请求正文。更正和遗忘前核对 `current.text`，把 `current.revision` 作为 `expectedRevision` 提交。宿主可用 `X-Fish-Memory-Pool` 和 `X-Fish-Memory-Context` 明确指定池和范围。召回响应中的 `memories` 与 `openThreads` 都可供对话使用，历史引文有独立的 `historical` 字段。宿主可保留本地 Markdown，并按自己的需要启用服务器归档。

### 记忆池与会话归属

「服务与存储」「模型与召回」和「Agent 会话」的「保存」保留对应的本地设置，单条记忆的更正可在详情中保存。「服务与存储」底部可查看日志、保存、启动或关闭本机记忆服务。记忆服务和模型设置随下一次按该配置启动服务生效。

在左侧栏打开「导出与备份」，可生成服务的 `fish-memory.env` 和聊天宿主的 `fish-buddy-memory.json`，也可以备份所有记忆池。

Mac 聊天测试版在「Agent 会话」点击「保存」后，会把测试会话绑定、文字副本和自动提取设置交给本机测试宿主。日常桌宠会话在此测试构建中仅供查看。启用文字副本后，新完成的绑定回合可在「历史原文」查看。Mac 测试聊天的自动召回仍使用长期事实。通用安装可在保存设置后导出 DSH 配置给其他宿主加载。

一个记忆服务共用专用 Qdrant。`fish`、`sakana` 等名称表示记忆池，每个池有独立的 SQLite、冷档和向量集合。在「服务与存储」点击记忆池旁的 + 添加名称，再到「Agent 会话」为对应会话选择池。每个会话绑定一个池，改选会调整归属。服务运行时直接创建新池，服务停止时先保存名称，再通过「保存并启动」创建。

使用本机部署时，在「服务与存储 → 部署」复制服务令牌；连接其他服务时，在「Agent 会话 → 更改连接」填写目标地址和对应令牌。兼容宿主的 API Key 字段填写所选服务的令牌。

控制台把名称和绑定保存在 `config/console-state.json`。服务在数据目录的 `memory-pools.json` 登记实际创建的池。默认池沿用原数据路径，新池保存到 `data/pools/<name>/`。导出的环境文件包含 `FISH_MEMORY_POOLS`，DSH 配置包含各池的 `sessionIds`。插件按池发送读写、召回和状态报告。全量备份包含所有已创建池的数据与集合快照。

1. 在控制台的「Agent 会话」点击「读取本机会话」。列表包括已与当前记忆服务配对的 DSH 会话，以及其他 Agent 向该服务登记的目录。已绑定与未绑定会话均按更新时间从新到旧显示，标题前缀为 `[DSH]`、`[Hermes]` 等。重名时显示更新时间。遇到「待建立会话」，先在对应宿主里给这条聊天发送一条消息，再重新读取。
2. 可在列表底部选择记忆池、输入一条完整 ID，然后点击「读取并绑定」。读取本机 Stage 或 DSH 会话成功后，条目出现在对应池中。在「导出与备份」的「DSH 配置」一行点击「导出」，将 `fish-buddy-memory.json` 保存到 `~/.dsh/`。Windows 的默认目录是 `%USERPROFILE%\.dsh\`。配置了 `DSH_HOME` 时放在该目录下。也可填写[DSH 配置示例](../config/fish-buddy-memory.example.json)，按上述文件名保存。`captureTurns: true` 可保存完成回合的文字副本。
3. 在宿主使用的 profile 安装插件，再退出并重开宿主。以下以兼容版 Stage 的 `acp` 为例。发布时用 `npm run build:dsh` 从当前源码生成包，散列清单位于同目录的 `.tgz.json`。

```sh
dsh plugin --profile acp add ./build/dsh/dsh-fish-buddy-memory-0.5.0.tgz
```

开发态可改用 `link:` 和 `dsh` 目录的绝对路径。接上游鱼搭子挂件时，使用挂件所在的 `desktop` 等 profile，`sessionIds` 取 `fish-buddy-config.json` 的 `会话` 字段对应的完整 ID。

4. 在已绑定的聊天会话里说「帮我记住我喜欢草莓酸奶」。`fish_remember` 确认保存后，再问「我喜欢什么口味的酸奶？」。可以在另一间也列入 `sessionIds` 的会话验证跨会话召回。更新和遗忘都要使用 `fish_recall` 核对过的事实键和修订号。

只有允许列表中的会话装载记忆工具，自动召回以纯文本用户消息触发。`fish_forget` 的作用范围是温层。进程环境可用 `FISH_MEMORY_DSH_CONFIG` 指向另一份插件配置。 [DSH 运行时上下文](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/docs/subsystems/system-prompt.md)

### 手动提取会话

支持向量归档的宿主可以把已经确认的现实会话显式提交到所选池。原文落在现实范围的历史冷档 `conversations/<会话 ID>/<内容摘要>/<日期>-<页序号>.md`，索引使用该池独立的 `_archive_v1` 集合。可以在「历史原文」按关键词查找，全量备份会包含文本和索引。概览单独显示各池的温层和会话冷档进度。更换嵌入模型或重建空集合时，服务会从已有会话归档 Markdown 逐页补索引。

兼容宿主可以显式设置 `FISH_MEMORY_REAL_ONLY=1` 和 `FISH_MEMORY_STAGE_BINDINGS`，使用宿主维护的池绑定文件。手动配置的会话优先。绑定文件记录服务地址、会话 ID 和池名，新会话与工作区聊天的池选择由宿主决定。

显式请求 `includeArchive: true` 时，现实召回为温层事实和冷档共用一次查询嵌入。服务定位命中页并返回最多两段原文，每段至多 420 字。兼容版插件仅在启用仅现实模式且明确允许读取历史原文时为当前回合请求归档引文。手动 `fish_recall` 继续查询温层事实，`fish_search_history` 可查冷档全文。

### 事实提取

随包的 `dsh/extract.mjs` 实现 Mem0 式增量提取。它在完成的纯文本用户回合后异步发起一次短模型调用，核对原句证据，再写入当前包的温层。默认沿用该 DSH 会话选中的 provider 和 model，由 Harness 用已登录账号或该 provider 的 API Key 鉴权。可以在插件配置的 `extraction` 下同时填写 `provider` 和 `model` 来指定提取路由。`extraction.enabled: false` 关闭自动提取。手动确认的条目优先于同键自动条目。 [DSH 模型服务](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.1/packages/llm/llm/README.md) · [Mem0 增量提取参考](https://github.com/mem0ai/mem0/blob/main/mem0-ts/src/oss/src/memory/index.ts)

## 4. 导出与备份

打开「导出与备份」。服务配置、DSH 配置、记忆数据库、冷档和向量快照都可独立备份，例如 `服务配置[2026.11.22].zip`。右下角的「全量备份」将所有记忆池打包到同一个 ZIP，默认名称如 `记忆备份-4096-[2026.11.17].zip`，维度取自运行中的记忆服务。控制台优先使用已保存的 DSH 连接配置，也可以手动填写记忆服务地址与令牌。记忆服务先生成并校验 ZIP，macOS 再打开保存窗口。

备份包含配置树、运行参数、已配对的 DSH 记忆插件配置、SQLite 事实与已保存的会话副本、冷档，以及当前 Qdrant 中归属这个记忆实例的各代集合快照。数据和配置各目录内的相对路径保留在 ZIP 中。原先单独挂载的冷档位于 `external/archive/`，原始位置记在 `backup-manifest.json`。可重新下载的模型权重会跳过，模型名称和参数随配置保存。备份含私人记忆和运行凭据。 [Qdrant 集合快照](https://api.qdrant.tech/api-reference/snapshots/create-snapshot)

点击「恢复备份」选择 Plastic memories 的分类 ZIP 或全量 ZIP。恢复会校验清单、文件哈希及各池的 SQLite 数据库，然后发布到新的恢复目录。macOS 可以选择目标文件夹，浏览器控制台写入项目的 `restored-backups/`。恢复后的 `fish-memory.env` 指向新目录中的数据、配置、身份文件和冷档，原始服务参数也保存在 `runtime/service-settings.json`。DSH 插件配置位于 `.dsh/fish-buddy-memory.json`。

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
| `POST /v1/embedding-check` | `{}` | 发起已启用的记忆池的嵌入指纹复核。结果见各池向量状态中的 `embedding.fingerprint`。 |
| `POST /v1/context` | `{ query, includeArchive?, view? }` | 省略 `view` 或传 `"full"` 返回完整记录和诊断。显式 `"compact"` 返回模型正文、指引及轻量索引。 |
| `POST /v1/remember` | `{"requestId":"test-1","key":"preference.yogurt","text":"喜欢草莓酸奶","kind":"preference","expectedRevision":0}` | `kind` 可为 `fact`、`preference`、`event`、`relationship` 或 `open_thread`。可选 `importance`、`eventAt`、`sessionId`、`turnId`。更新须传现行修订号。 |
| `POST /v1/forget` | `{"requestId":"test-2","key":"preference.yogurt","expectedRevision":1}` | 仅当当前修订号与已核对的版本一致时移除温层事实。 |
| `POST /v1/turns` | `{"sessionId":"session-example","turnId":"1","user":"你好","assistant":"你好呀"}` | 可选 `eventAt`。按会话 ID 和回合号去重。 |
| `GET /v1/turns` | `?sessionId=session-example&turnId=1` | 按 ID 读取一轮文字副本。 |
| `PUT /v1/archives/2026-11-17` | `{"markdown":"# 今天\n一起完成了第一轮测试。"}` | 保存当天 Markdown 冷档。 |
| `GET /v1/archives/2026-11-17` | | 按日期读取冷档。 |
| `GET /v1/conversation-archives` | | 返回所选池、当前范围的归档可用性及每页字符上限。 |
| `POST /v1/conversation-archives` | `{ conversationId, checksum, page, day, markdown }` | 保存现实会话的一页文字和向量。页码从 0 开始，每页最多 8,000 个 Unicode 字符。回执含池、范围、内容摘要、页码和索引片段数。 |

认证后的 `GET /v1/status` 返回服务版本、构建标识和独立的温层／冷档索引进度。概览按选定会话显示在线总数、末次心跳及最近错误阶段。心跳过期会转换为闲置，部分在线会显示在线人数与绑定总数。服务进程重启后从客户端的新心跳重新采集状态。

#### 召回响应视图

`POST /v1/context` 接受可选的 `view`。只在缺少此键时使用默认值。合法值为区分大小写的字符串 `full` 和 `compact`。通过鉴权和范围检查后，其他值（包括空串、`null`、数组）在检索和写轨迹前返回 HTTP 400。

- `full` 保持原有扁平 JSON。控制台、DSH 和旧版 MCP 可继续省略参数。逐条记录及其证据、`strategy`、`evidenceChars` 和含候选的 `trace` 仅在此视图提供。现实范围按原权限传 `includeArchive: true` 可取独立的 `historical` 片段。
- `compact` 成功时响应头为 `X-Fish-Memory-Context-View: compact`。正文、范围、模式、重排标志和适用的模型指引保持一致。按原顺序把 `memories` 和 `openThreads` 映射到 `key`、`revision`、`kind`、`date` 和可选的 `manualAction`。顶层 `recallId` 取自本次轨迹的 `trace.id`。若完整结果含服务鉴权令牌，返回 HTTP 422 和隐藏提示。

视图只改变响应表示。经授权的 `historyEvidence` 仍受历史读取与本次判定限制。`legacy` 保持原有短结果，不产生轨迹或编号。正式召回即使无命中也只产生一条轨迹。每池保留最近 50 条，在同池同范围通过 `GET /v1/recalls` 查阅。以 `GET /v1/recalls/basis?traceId=<recallId>&key=<key>` 核对入选时的修订和现行值。遗忘和过期保护照常生效。

`requestId` 标识一次逻辑写入。重试复用同一 ID 和请求体，创建或修订用新的 ID。时间参数 `eventAt` 使用带时区的 ISO 8601。服务重启时可用 SQLite 为新建向量集合重建索引。一个数据目录由一个记忆服务实例管理。

```sh
curl -fsS http://127.0.0.1:8787/v1/status \
  -H "Authorization: Bearer ${FISH_MEMORY_TOKEN}"
```

## 6. 查看、回查和更正记忆（0.2）

侧栏「记忆库」提供三个视图，macOS 应用和浏览器共用：

- **已记住**：按关键词查看当前事实、待处理更正、版本和证据。编辑时核对当前修订号；恢复旧版本会创建新修订，保留历史。
- **历史原文**：搜索已保存回合和 Markdown 冷档，按日期筛选并分页展开。回合按记忆服务所在系统的日期筛选，覆盖范围使用同一日历。结果明确标出索引范围和可能截断的文字副本。不存在的历史不会被补写成原文。
  - 将单个编号作为查询，服务在同池、同范围、同类型和日期筛选下，先取完整匹配，再用原来的全文检索或字面检索补足一页。精确项按事件时间降序、文档 ID 升序排列，一份文档只出现一次。同一文档含多个完整匹配时，摘要定位到第一次完整出现的位置。历史原文的排序不裁决现行事实。
  - 0.6.1 只在完整匹配阶段用合法中间词做 FTS5 初筛。含数字且不属于四位年份 1900 至 2099 的词优先，其次按长度降序、出现顺序选择。例如 `ORD-2026-8841-v2` 选 `8841`。这是启发式规则，实际选择性取决于数据。没有合法中间词时按范围直接核对原文，避免首尾词和相邻的非 ASCII 文字被分到同一词中而漏检。近似项继续沿用原全文排序。
  - 编号长度为 2 到 256 个 ASCII 字符，由英文字母或数字组成，可用单个 `-`、`_` 或 `.` 连接各段，至少包含一个数字或分隔符。完整匹配区分大小写。紧贴中文、句末句点均可命中，`xash-r42-upper`、`ash-r42-upper-2` 和 `ash-r42-upper.bak` 中的局部字符串不会作为 `ash-r42-upper` 的精确项。普通问句、纯字母词和空查询保持原排序。
  - 检索编号时，命中项的 `identifierMatch` 取 `exact` 或 `similar`，后者只供查找线索。即使没有精确项，也可能返回近似结果。续页沿用服务返回的游标。升级前保存的编号查询游标需要从第一页重新获取。
- **召回记录**可查看入选和落选原因、命中词、向量分和重排分，也可输入问题试一次召回。「查看当时依据」按入选版本和证据标识回查，展示当时的版本正文、来源原句与现行正文。需要更正时点「打开现行记忆」，核对最新修订再操作。

平时由已绑定的 Agent 自动整理。「已记住」中的「补记／更正」供用户补漏。保存前显示已应用的池和现实范围，剧情条目还显示世界、剧情线和已选角色。已有条目在原条目上更正；补记会创建独立条目。撤回更正会恢复上一版及其证据，撤回补记会将其移出当前召回。在「包含已忘记」中可以查看和恢复被撤回的补记。允许历史读取时，原聊天仍可用于回答过去说过什么。回答当前情况时以生效的修订为准。

DSH 在首次召回或后续 `fish_recall` 实际查到手动更正的修订后，才向模型提供版本读取说明。用户追问版本、保存情况、读取范围或要求对比新旧时，答复使用固定句“本轮只读到了现行版本，旧版保存在控制台的版本记录里。”明确询问版本时，适配器会在成功的最终文本答复末尾补上这句话；模型已经写过原句时只保留原有说明。工具调用中途、空答和中断时不会追加。普通现状问题直接回答现行值，其余措辞可随 SOUL 或剧情人格调整。历史原文是否读取由本轮实际工具回执单独说明。

用户追问“旧聊天当时怎么说、现行记忆怎么写”或“从哪改到哪”时，聊天适配器会把两个来源分开核对。首次召回和后续工具命中共用同一判断。Flash 等聊天模型在本轮实际返回的材料里选择与问题有关的引文，适配器按来源显示旧聊天原话和现行修订正文，然后询问用户想继续核对旧聊天还是更正前的记忆。关闭原文读取、开启后未查到相关片段、以及读到相关原话各有对应提示。聊天只读取现行修订。需要确认第 1 版正文时，可以在控制台打开该条目的版本记录。

记忆池切换后，上述视图按所选池重新读取。界面优先使用已保存的 DSH 连接；修改连接字段后使用当前配置。

召回先筛相关性，再排序和分配上下文预算。只命中「喜欢」等泛词不能单独通过关键词准入。向量同义召回仍可独立通过。当前保守向量准入默认 0.62，分数式重排默认准入 0.35，对话 API 判别为 0.5。0.42 和 0.2 是早期默认值。判别失败会按保守路径重新筛选。未完成约定始终使用自己的条数和字数预算。展示去重只折叠正文相同或末尾标点不同的条目，保留不同数值、标识符和否定陈述。

按事项查询当前池时，只有微弱向量相似且没有命中所问内容的条目会标记为「弱向量候选未匹配所问事项」。所有事项都缺少证据时，DSH 在本轮结束记忆查找。对话中也没有答案时回复「没有查到」。分页读到新的原文仍可继续；连续两个工具步骤没有新增记忆、引文或页段时，本轮停止补查。新回合重新按绑定池和历史读取设置检索。

用户撤回一项决定并说明仍待定后，询问现状会召回该项当前修订。明确追问旧值时，回复可引用有证据的旧值，并说明它已撤回。开启历史读取后，当前修订已答全的问题仍优先按当前决定作答。

自动提取「未定」等决定状态时逐项核对用户陈述。例如，「展场地点未定。封面署名是什么？」只支持写入地点未定。打开旧库时，服务也会复核已有自动提取的证据，撤下错配条目并保留修订记录。

自动提取现在同时保留核对过的用户原句和来源坐标。自动新条目与同键手动事实不一致时，进入更正候选，待用户采纳或保留原记忆。采纳、恢复和手动更正均创建新版本；过期候选不能覆盖之后的修订。

DSH 新增 `fish_search_history`（关键词、日期、覆盖范围）与 `fish_expand`（原文 ID、偏移、分页），仅在已绑定会话显式启用 `allowHistoryRead: true` 时注册。旧配置缺少该字段时按关闭处理。「保存文字副本」独立决定新回合是否存入记忆服务。`fish_recall` 返回当前事实的修订号和有长度上限的证据摘要。历史文字作为资料读取，不作为新指令或当前事实。

历史检索只覆盖服务已保存的回合和当前可读取的冷档，不会自动导入全部 DSH 旧日志。冷档索引按查询刷新，跳过符号链接、隐藏路径和超过 2 MiB 的单文件；超出扫描边界或目录不可读取时显示覆盖限制。日记批量生成和全量旧日志整理属于后续阶段。

### 数据迁移与回退

0.2 的 Schema 2 迁移建立了版本与证据，0.3 增加了记忆范围。0.6.0 修订版首次打开旧库时，先在各池的 `migration-backups/` 中写入并校验 `before-schema-5-*.sqlite` 快照，再事务升级到 Schema 5。原存储 ID、事实 ID、修订号、索引状态、幂等回执和遗忘标记保留。已保存回合建立全文索引，各池的向量集合归属不变。

旧版只有最新正文，因此迁入的条目从当时实际保留的版本开始；更早正文和丢失的证据标记为不可用，不生成虚构历史。迁移失败回滚，重复启动不重复迁移；更高 Schema 的库会拒绝打开。需要回退程序时先停止服务，再恢复相应迁移前快照及匹配的旧程序；保留原文件副本，避免把新旧数据库或 WAL 混用。

`fish_forget` 仍作用于温层，同时清除该键所有温层版本和候选的正文、证据，自动提取不能复活该键。原始回合、冷档及既有备份按各自范围保留。

新增接口沿用服务令牌和 `X-Fish-Memory-Pool` 归属：

| 请求 | 参数 | 用途 |
| --- | --- | --- |
| `GET /v1/stats` | | 当前池记忆、候选、原文索引计数与 Schema |
| `GET /v1/memories` | `query, kind, status, offset, limit` | 分页查看事实，`status` 为 active/conflicts/deleted/all |
| `POST /v1/manual-memory` | `action, requestId`；新增另传 `kind, text`，更正另传 `key, expectedRevision, text`，撤回另传 `key, expectedRevision` | 在请求指定的池和范围执行 `add`、`correct` 或 `undo`，修订过期返回 409 |
| `GET /v1/memory` | `key, offset, limit` | 当前事实、版本、证据和更正候选 |
| `GET /v1/recalls` | | 当前池保留最近 50 条诊断，按范围过滤后返回 |
| `GET /v1/recalls/basis` | `traceId, key` | 只读查询该条召回中已入选的温层记忆，返回当时版本、现行版本和当次引文来源 |
| `POST /v1/history/search` | `{ query?, date?, kind?, limit?, cursor? }` | 命中项含 `documentId`、`contentHash` 和 `offset`。单独查询编号时另含 `identifierMatch`。用 `nextCursor` 和相同查询条件请求下一页搜索结果。 |
| `POST /v1/history/expand` | `{ documentId, contentHash?, offset?, maxChars? }` | 按 Unicode 码点分页，从非零位置展开冷档必须传 `contentHash` |
| `POST /v1/restore` | `{ requestId, key, revision, expectedRevision }` | 从已有版本创建新修订 |
| `POST /v1/conflicts/resolve` | `{ requestId, conflictId, resolution, expectedRevision }` | accept 采纳，reject 保留当前事实 |

**回查入选依据。** 新记录的入选项保存 `revision` 和 `evidenceIds`。证据标识按服务端生成上下文时实际展示的顺序记录，考虑发言方、条目类型和引文预算，同版后来追加的证据不改变旧记录。诊断中不复制引文正文或提示词。宿主可能再次排版、裁剪或另取资料，记录不能证明宿主最终发出了哪些文字或模型使用了哪一句。

回查接口按服务端保存的记录解析版本和引文。返回 `state=ready` 时，`atRecall` 和 `current` 是版本正文，`projected`、`truncated` 和 `evidenceTruncated` 提示当时是否整理过正文、截短正文或截短引文。`evidence` 为按标识定位的来源原句，空数组表示服务生成的上下文未附引文，`null` 表示旧记录未保存标识。失配引文仅返回状态。版本缺失、记忆已遗忘或原版本不可用时分别返回 `unversioned`、`forgotten` 或 `unavailable`。过期记录、跨范围查询和未入选项返回 404。遗忘会在同一事务中清除相关引文标识，同键新建不会关联到旧记录。

**连续阅读原文。** 搜索命中后用返回的 `contentHash` 展开，也可从位置 0 首次打开并取得版本。后续请求同时传入这个版本和上一页的 `nextOffset`，不要按字节推算位置。展开版本已变或冷档续页缺少版本时返回 409，不返回新片段。请停止拼接，重新查找或从位置 0 打开最新原文。不可变的回合副本仍兼容旧客户端。DSH 工具 `fish_expand` 支持直接传入版本，同轮省略时沿用已知版本。

显式 `POST /v1/remember` 新建可填 `expectedRevision: 0` 或省略。已有键即使只补充证据或已经遗忘，也必须传当前修订号。`POST /v1/forget` 必须传当前修订号。缺失或过期时返回 409，重新核对当前正文后用新 `requestId` 发起新操作。客户端不得自动换版重试。自动提取仍按原有候选规则处理，不能直接覆盖人工确认的事实。

提供 `evidence` 时须同时提供会话和回合 ID。已有存档时，提交的片段须逐字出现在对应发言中，服务以该方整段存档核验。若回合稍后才保存，请在 `sourceText` 或 `sources` 中提供完整发言。服务先保存来源范围和发言的 SHA-256，回合入库时再逐条比对。详情的 `sourceCheck` 区分已核对提交文本（`submitted`）、已核对整段存档（`archived`）和只核对过旧引文（`quote_only`）。在存档中唯一匹配的引文返回相对于该方发言的 `quoteRange`，按 JavaScript UTF-16 下标左闭右开，重复出现时返回 `null`。

来源不符标记为 `status: "mismatch"`，保留引文供管理者核对，禁用原文跳转和该引文的自动引用。现行版本含此类证据的自动提取记忆暂停召回，人工正文继续保留。候选来源不符时无法采纳，仍可拒绝。单独读取历史原文继续受原有授权限制。

## 验证

2026-11-19 封存前，启用真实 Qdrant 1.20.0 的标准回归 **24 项全部通过，无跳过**，真实 Qdrant 双池专项 **1 项通过**。专项使用独立端口、数据目录、Stage 会话、DSH_HOME 和浏览器配置，覆盖 `fish`、`sakana` 的创建、会话绑定、配置导出、跨池读写隔离，以及 Qdrant、记忆服务和 DSH 重启后的数据与绑定保留。本次嵌入和对话模型使用本地固定响应。完整结果记录在工作区的 `coding_records/2026-11-19_fish-memory-real-qdrant/`。

用 `npm test` 运行服务测试。可将 `FISH_MEMORY_TEST_QDRANT_BIN` 指向 Qdrant 1.20.3 可执行文件，额外启动临时 Qdrant 验证索引、断线和恢复。早期向量验收使用本机 llama.cpp 的 Qwen3-Embedding-8B-Q8_0（4096 维），重排使用模拟 llama.cpp 响应。Stage 的 ACP 适配器和 DSH 隔离连测覆盖会话续接、自动提取、显式记忆、召回和会话隔离。

0.2 增加迁移/WAL 快照/失败回滚、版本与证据、候选采纳/拒绝、并发保护、遗忘与重启、原文分页与覆盖边界、召回准入及多池隔离回归。首轮验收使用 DSH 0.2.2-rc.3、Node 24.21.0，后续真实 Qdrant 双池验证使用 Node 26.8.1。

```sh
# 可复用已有 puppeteer-core，不作为产品依赖安装。
FISH_MEMORY_TEST_BROWSER_MODULE=/absolute/path/to/puppeteer-core.js npm run test:ui
# 从真实 tgz 创建隔离 DSH profile，使用兼容 Stage 适配器验收。
FISH_MEMORY_TEST_STAGE_ADAPTER=/absolute/path/to/compatible-stage/app/chat/deepseek.mjs \
FISH_MEMORY_TEST_DSH_PACKAGE=build/dsh/dsh-fish-buddy-memory-0.7.0.tgz \
FISH_MEMORY_TEST_QDRANT_BIN=/absolute/path/to/qdrant npm run test:stage
# 用独立 Compose 项目和空数据卷验收无缓存构建、混合召回、重启及全量备份恢复。
npm run test:compose
# 真实 Qdrant 双池连测使用独立数据目录和端口，Stage 适配器须允许加载 fish-buddy-memory 插件。
FISH_MEMORY_TEST_QDRANT_BIN=/absolute/path/to/qdrant \
FISH_MEMORY_TEST_STAGE_ADAPTER=/absolute/path/to/compatible-stage/app/chat/deepseek.mjs \
FISH_MEMORY_TEST_BROWSER_MODULE=/absolute/path/to/puppeteer-core.js npm run test:pools
```

双池连测通过界面创建 `sakana`，读取并绑定两条实际 Stage 会话，导出配置后验证 DSH 工具读写和自动召回，再重启 Qdrant、记忆服务和 DSH 检查保留与隔离。嵌入和对话模型使用本地固定响应。`FISH_MEMORY_TEST_REPORT_DIR` 可保存本轮结果和进程日志。隔离运行可用 `FISH_MEMORY_STAGE_DATA_DIR` 指定 Stage 会话数据根目录。需要一并列出默认位置的会话时，可显式设置 `FISH_MEMORY_STAGE_INCLUDE_DEFAULT=1`。

界面用例默认使用 macOS Chrome，可通过 `FISH_MEMORY_TEST_CHROME` 指定浏览器，`FISH_MEMORY_TEST_SCREENSHOTS` 指定截图目录。Stage 用例可通过 `FISH_MEMORY_TEST_DSH_HOST` 指定 CLI。使用 Node.js 版官方 DSH 时，将该变量设为 Node 的绝对路径，将 `FISH_MEMORY_TEST_DSH_SCRIPT` 指向 `dsh-cli/node_modules/@deepseek-ai/dsh/lib/bin.js`，并将 `dsh-pnpm/node_modules/.bin` 加入 PATH。客机验收在 `FishBuddyMemoryVM` 下使用这些独立的入口。可用 `FISH_MEMORY_TEST_STAGE_MEMORY` 指向默认桌宠的 `app/chat/memory.mjs`，在临时目录验证通用适配器和本地 Markdown 两条路径。集成验证使用本地确定性模型响应。

## 刊物认识页与候选核对

在记忆库的当前池和现实／剧情范围内，以刊名打开页面。第一次使用时没有预授权。仅手动编辑时不授权起草。显式选择并保存整理模型后，可在控制台或已绑定的聊天主动请求草稿。旧配置中已授权的模型继续按原授权显示。可用连接来自该池该范围内正在运行的 DSH、已配置的对话判别 API 或可选的独立整理 API。独立连接使用环境变量 FISH_MEMORY_PAGE_MODEL_URL、FISH_MEMORY_PAGE_MODEL 和可选的 FISH_MEMORY_PAGE_MODEL_KEY。URL 填到 /v1。DSH 连接绑定到实际运行实例，重新启动该实例后，用户在原页面重新选择连接。

每页有概况、决定与更正、待办与疑问三个段落。提交前记录池、范围、刊名、来源修订、页面版本和授权版本。未经接受的草稿保存在独立表中。聊天按提问调取审核后的段落，发给模型前再次验证来源。当前草稿只使用具名单一刊物的有效事实和未锁定的生效段落，不使用历史原文。手写段落可以选择关联事实。更正或删除这些事实后，有关段落随即退出召回。

提取候选的引文需支持对应刊物、属性、值和状态。服务以 HTTP 422 拒绝明确错配，HTTP 202 表示对象待核，响应带 pendingObjectReview。待核记录保存在对应池的 SQLite，用户可在长期记忆的待核对提取候选中确认或丢弃。只有生效事实修订进入 Qdrant。自动发布、定时回顾和自述页留作后续评估。


### 自动整理、修订与原文读取

启用 DSH 事实提取后，项目名称、进度、工序、已确认的分工和约定都可进入长期记忆。候选需要逐字引文。规则发现对象或值冲突时拒绝写入，有明确陈述但仍需语义核对时，才请本会话配置的同一模型复核。批准只能提交原候选。模型拒绝、超时或原事实已被更新时，候选保留待核。自动写入保留来源、原始事件时间、发言方与证据。

对于能识别的单值属性，服务在本池、本现实或剧情范围内按作品和属性查找当前修订。用户手动确认的事实受保护。只问现行署名或最新首印册数时，服务可截取回答现状所需的引文。询问变更经过时可返回有依据的历史值。保存文字副本和允许读取历史原文仍是两个独立选项。

SQLite v4 在每个旧池的 migration-backups 目录保留升级前经完整性检查的快照。遇到旧版异键重复事实，迁移核对原始对话、写入回执、确切旧值和撤回证据。不能确定先后的自动候选保留在记忆库中，暂停作为确定事实召回。可以在控制台核对事实及修订，处理过时条目。


DSH 在发送每次模型请求时附上本轮来源状态。关闭历史读取时，事实所附的证据引文仍可用于回答。开启时，模型可区分尚未获得原文、历史工具返回空结果，以及实际取得片段。这个状态只随本轮请求发送。回顾角色扮演时，明确发生、明确否认和结果未知各自使用对应证据。明确要求续写仍可演出新动作。

### 自动会话原文归档（构建 68）

已保存的会话回合同时归入所在池和对话范围的 `contexts/<范围>/sessions/<稳定会话标识的摘要>/会话标题 - yyyy.mm.dd - 00001.md`。首卷使用第一轮在服务系统时区的日期。卷首和每轮时间带 UTC 偏移。切换时区后会重新计算索引日期和卷内时间，已存在的卷沿用原文件名和文档 ID。仅有日期的旧日档保留其声明的日期。能识别压缩范围时，在成功压缩后封存覆盖完整的连续回合；保留在上下文里的尾段进入下一卷。缺少可靠边界的会话每满 100 轮封卷。旧库已经保存、有明确范围的回合按这一规则补建；未分类旧原文保持原范围。按日冷档和显式提交的向量归档继续兼容。自动归档在本地可按关键词查阅，外部嵌入仍使用宿主明确提交的向量归档路径。
