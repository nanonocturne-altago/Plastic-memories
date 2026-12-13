# Plastic memories

**0.6.1 · Build 96** 支持按完整编号查找历史原文。输入 `ORD-2026-8841-v2` 时，精确匹配会排在近似结果之前。查看召回记录时，也可以核对当时实际使用的引文和修订版本。

**一个方便所有用户查看、整理和备份聊天记忆的控制台。** 当助手把一件事记反了，或把故事里的约定带进现实，你可以找到它记下的那一条，核对双方原话，修正内容，再查看下次对话召回了什么。

**本项目采用 MIT 许可证，个人与商业用途均可免费使用。** 原创代码自 Build 92 起统一按 [MIT](LICENSE) 授权，允许修改、再分发与私有部署，只需保留版权与许可声明。

项目早期使用 `fish-buddy-memory` 作为构建名称，后来更名为 **Plastic memories**。为兼容已有安装，记忆服务和 DSH 插件沿用历史包名 `fish-buddy-memory` 和 `dsh-fish-buddy-memory`。本项目与 Yuuyuko-uu 维护的同类项目相互独立。看到 `fish-buddy-memory.json` 时，请保留原文件名，宿主会按这个名称读取配置。

[下载 0.6.1 Build 96 预发布版](https://github.com/nanonocturne-altago/Plastic-memories/releases/tag/v0.6.1-build96) · [更新历史](UPDATE_HISTORY.md) · [安装](#安装) · [MCP 客户端接入](#mcp-客户端接入) · [第一次连接](#第一次连接) · [管理记忆](#管理记忆) · [备份与恢复](#备份与恢复) · [开发与测试](#开发与测试) · [引用与鸣谢](#引用与鸣谢)

![Build 90 网页控制台的记忆库，显示当前浏览范围、四个标签页、候选和长期记忆列表](docs/images/memories.png)

*Build 90 网页控制台实拍。植物园集合地点、天文馆经历和饮茶偏好均为合成示例。*

## 安装

从 [Build 96 下载页](https://github.com/nanonocturne-altago/Plastic-memories/releases/tag/v0.6.1-build96) 选择适合本机的安装包，并下载同页的 `SHA256SUMS.txt`。从旧版升级前请先[备份记忆和配置](#备份与恢复)，并同步更新服务和 DSH 插件。

| 使用环境 | 下载或准备 | 启动方式 |
| --- | --- | --- |
| Apple 芯片 Mac，macOS 13 或更新版本 | 名称含 `macos-arm64` 的 DMG | 复制 App 和「Plastic memories 服务」到本机，打开 App |
| Windows x64 · Electron 桌面版 | 名称含 `electron-portable` 的 ZIP | 全部解压，双击 `Plastic memories.exe` |
| Windows x64 · 网页版 | 名称含 `web-portable` 的 ZIP | 全部解压，双击 `Start Plastic memories.cmd`，在默认浏览器中使用 |
| 从源码运行 Windows 或 Linux 版 | Node.js 24+ 和 npm | 在项目目录启动浏览器控制台 |
| 使用 Docker Compose | Docker 与 Compose | 在控制台导出服务配置，用项目内的 Compose 文件启动。默认使用镜像 `qdrant/qdrant:v1.20.3` |

### 按池调整召回预算

打开「模型与召回 → 召回预算」，先选记忆池。角色扮演（RP）提供放宽、平衡、收敛和自定义四档，默认「放宽」。展开「高级 · 现实模式预算」可单独设置现实聊天。点击「保存预算」后，该池的下一轮聊天就会使用新设置。「恢复默认」会同时重置所选池的两种模式。

| 模式默认值 | 普通记忆 | 未完成约定 | 随记忆附带的原句证据 |
| --- | --- | --- | --- |
| 现实 | 6 条，共 800 字 | 3 条，共 200 字 | 共 640 字 |
| RP · 放宽 | 8 条，共 1500 字 | 5 条，共 600 字 | 共 1000 字 |

表中数值是每轮各项上限。日期、来源标签和显示转义计入相应额度，DSH 插件还会将自动召回的上下文截到 3600 字。升级已有安装时，请一并更新记忆服务和 DSH 插件。

### 低配置电脑如何使用记忆召回

「模型与召回」里的两项可以分别选择来源。**记忆嵌入（embedder）**把记忆和问题转成向量，用于找出意思相近的内容。**记忆重排（reranker）**在召回之后判断哪些候选更相关。两者都支持「本地 llama.cpp」和「外部 API」，也可以一个在本机跑、另一个用在线服务。

| 你的使用场景 | 建议从这里开始 |
| --- | --- |
| 先试用，或只需按词查找 | 选「仅关键词」并关闭「启用重排」。这一组合无需嵌入模型、重排模型或向量数据库。 |
| 本机资源有限，希望换个说法也能找到记忆 | 推荐「关键词 + 向量」和专用 Qdrant。嵌入选在线 embedding API。若聊天宿主能提供已授权的开发者 API 凭据，重排优先复用现有会话服务。也可以先关闭重排，之后按召回效果决定是否启用。 |
| 希望嵌入和重排都在本机完成 | 在两张卡片分别选「本地 llama.cpp」并加载对应的 GGUF。两个模型同时运行会占用更多内存或显存，也会和正在运行的聊天模型争用算力。建议先用一条示例记忆实测召回耗时，再决定是否常驻两个模型。 |

使用在线嵌入时，待索引的记忆文本和查询会发给嵌入服务商。使用在线重排时，问题和候选记忆会发给重排服务商。两种调用都可能产生 API 费用。拿不准该选哪种组合时，可以请有本机工具权限的 Agent 检查聊天期间的可用资源，结合隐私要求和 API 预算给出建议。[可复制的本机评估提示](docs/mcp-guide.md#让本地-agent-评估运行机器)

#### 配置在线嵌入

1. 填写兼容 OpenAI 嵌入接口的服务基地址和该提供商的 API Key。以硅基流动为例，基地址填 `https://api.siliconflow.cn/v1`。控制台会自动拼接 `/models` 和 `/embeddings`。[硅基流动接入文档](https://docs.siliconflow.cn/docs/userguide/quickstart)
2. 点击「读取模型」，选择提供商的**文本嵌入模型**。如果向量维度未知，点击「测试」，确认显示维度后点右下角「保存」。
3. 按所用平台的部署方式应用服务配置并重启记忆服务。「记忆重排」可独立选用 DeepSeek 等对话 API。[模型配置与生效方式](docs/technical-reference.md#2-选择嵌入和重排模型)

### 外部重排如何使用对话服务的 API Key

在「模型与召回 → 记忆重排 → 外部 API」选择「直接读取对话服务令牌」，可以沿用对话宿主明确提供的开发者 API Key 和模型。记忆服务把本次问题和候选记忆直接发送给该提供商，费用计入该 API 账户。界面显示服务商、模型和生效状态。使用其他地址、独立 Key 或专用重排模型时，选择「输入自定义」。已有自定义配置按原方式打开。

「直接读取」需要宿主或本机部署者在启动记忆服务时提供凭据。只登录聊天 App 的用户可以选用本地重排，或在「输入自定义」填写自己的开发者 API Key。接入变量和各平台说明见[宿主接入规范](dsh/HOST-COMPATIBILITY.md#外部重排的对话-api-授权)。

### macOS 桌面版

下载后可在终端计算 DMG 的 SHA-256，与 `SHA256SUMS.txt` 中同名文件的一行比对。

```sh
shasum -a 256 Plastic-memories-0.6.1-build96-macos-arm64-test.dmg
```

打开 DMG，把「Plastic memories」拖入「应用程序」，并将「Plastic memories 服务」复制到本机可写目录。本预发布版使用临时签名，尚未经过 Apple 公证。如果首次打开被拦截，请先确认文件来源与校验值。[Apple 的首次打开说明](https://support.apple.com/zh-cn/102445)

要让 Mac 托管记忆服务，在「服务与存储」选择本机 Node.js 或 Docker Compose，点击「保存并启动」。首次启动时选择已从 DMG 复制到本机可写位置的「Plastic memories 服务」目录。之后可在这一页查看日志、保存配置和关闭服务。

### Windows x64 免安装测试版

把所选 ZIP 全部解压到可写目录。两个版本都随包提供 Node.js 运行时。

- **Electron 桌面版**双击 `Plastic memories.exe`。关闭独立窗口即退出该副本的控制台和记忆服务。
- **网页版**双击 `Start Plastic memories.cmd`。命令窗口显示控制台地址和记忆服务地址。使用期间保持命令窗口打开，结束时输入 `Q` 并回车。

在 PowerShell 中执行 `Get-FileHash -Algorithm SHA256 "下载的 ZIP 文件名"`，即可与校验清单比对。

首次启动会生成独立令牌，使用 SQLite 和关键词召回。配置与记忆保存在解压目录的 `profile` 文件夹。迁移时先退出，再复制整个文件夹。[便携版使用说明](windows/使用说明.txt)

### 从源码运行 Windows 与 Linux 浏览器版

解压源码，在含 `package.json` 的目录运行下面的命令，并在浏览器打开终端打印的本机地址。Windows PowerShell 可使用 `npm.cmd`。

```sh
npm ci
npm run setup
```

这个命令打开配置入口。要启动记忆服务，先在「服务与存储」选择运行方式，再到「导出与备份」导出 `fish-memory.env`，放到项目根目录。另开一个终端，在同一目录执行对应命令。

```sh
# 本机 Node.js
node --env-file=fish-memory.env src/server.mjs

# 选用 Docker Compose 时
docker compose --env-file fish-memory.env up -d --build
```

服务的默认地址为 `http://127.0.0.1:8787`。首次试用可在「模型与召回」选关键词检索并关闭重排，先验证一条记忆的写入和召回。需要按意思找记忆时，再配置嵌入服务和专用 Qdrant。[环境变量示例](.env.example) · [Compose 配置](compose.yaml)

0.6.0 配合 Qdrant 1.20.3 可同时按语义和中文全文召回。默认会将有效记忆正文和现实会话的冷档切片写入所配置的 Qdrant，集合快照也包含这些文本。希望沿用 0.5.0 稠密索引的部署，可在首次启动新版前设置 `FISH_MEMORY_QDRANT_BM25=0`。纯 SQLite 部署沿用 FTS5。[升级、回退与验收](docs/qdrant-bm25.md)

从 Build 92 之后的源码启动时，同一台机器上的一个数据目录只能由一个记忆服务使用。如果启动提示目录被占用，可按提示的 PID 找到并停止旧实例，再重新启动。控制台从部署或配对配置回填凭据。仅在界面保存的密钥草稿可以在刷新页面后继续编辑，退出控制台前请应用或导出需要保留的配置。

## MCP 客户端接入

启动记忆服务后，在左侧选择「Agent 会话」，向下滚动到「DSH 事实提取」下方的 **「MCP 客户端接入」** 卡片。Claude Desktop、Cursor 和 Cherry Studio 选择 JSON，Codex 选择 TOML。选好记忆池和权限后，点「复制完整配置（含令牌）」，合并到客户端设置，重载 MCP 服务并调用 `memory_status` 核对当前池。分享配置时使用「复制脱敏示例」。[MCP 接入指南](docs/mcp-guide.md)

![Build 90 的 MCP 客户端接入卡片，显示 Codex TOML、默认记忆池、权限开关与脱敏预览](docs/images/mcp-build90.png)

*图中的路径和端口来自独立演示目录。实际配置由控制台按本机部署生成。*

## 整理认识页

在「记忆库」选好记忆池和现实／剧情范围，打开「认识页」，输入主题名称。选择「仅手动编辑」即可维护正文。选择「手动编辑并允许模型起草」并保存所选模型后，可按「帮我整理这页」索取一次草稿，也可以在已绑定的 DSH 聊天中发送“帮我整理主题名称的认识页”。

整理模型可以使用已连接的 DSH 模型、已有的对话判别 API，或服务端单独配置的本地模型。卡片显示实际连接。每次只发送该主题现行的事实及可编辑段落。模型离线时会提示失败并保留原有草稿。

逐段比较生效内容、拟改内容和引用的事实修订，可以修改后接受、丢弃或锁定。审核后的段落用于需要梳理该主题的提问。修改记录支持撤销；来源被更正后，对应段落立即退出后续项目页召回。事实对象不明的提取候选在「长期记忆 → 待核对的提取候选」中确认或丢弃。

## 第一次连接

1. **连接记忆服务。** 在「服务与存储 → 部署」复制本机服务令牌，将本机服务地址和令牌填入聊天宿主。「Agent 会话」默认跟随本机部署。要使用另一套服务，在「更改连接」选择「连接其他服务」，填写对应地址和令牌并保存。模型提供商的 API Key 在「模型与召回」单独配置。
2. **选择要共享记忆的会话。** 在「服务与存储」创建或选用记忆池。在「Agent 会话」点「读取本机会话」，按 `[DSH]`、`[Hermes]` 等前缀辨认宿主，在会话右侧选择要绑定的池。目录按最近更新时间排列。首次连接 DSH 时，如果目录尚未出现，可先在列表底部输入完整的会话 ID 进行绑定。Hermes 可先用适配脚本登记会话。[Hermes 会话目录脚本](scripts/publish-hermes-sessions.mjs)
3. **让宿主加载配置。** 在 Plastic memories 的「导出与备份」中导出「DSH 配置」，将文件按原名保存到宿主的 `DSH_HOME` 目录。在该宿主实际使用的 profile 安装插件后，重新打开聊天。其他宿主也可以直接调用 HTTP 接口或加载 Node.js 通用适配器。[插件与适配器说明](dsh/README.md)
4. **试存一条记忆。** 在绑定会话说「请记住，我喜欢桂花乌龙，茶汤淡一点」。保存后在「记忆库」中切到该池的现实范围，搜索「桂花乌龙」。再从同池的另一条绑定会话问「我喜欢喝什么茶」，到「召回记录」核对命中项。

在「Agent 会话 → 本机 DSH 插件」点「导出兼容指南」，可将 Markdown 交给宿主 Agent 排查第三方插件冲突。指南随插件安装，也可单独导出。维护时先核对实际 profile、工具和写入来源，再评估本地改动。[宿主插件兼容指南](dsh/HOST-COMPATIBILITY.md)

Mac 测试版可在「Agent 会话 → 本机 DSH 插件」选择宿主配置，点击安装或更新。安装完成后完全退出并重开对应的聊天宿主。角色记忆可从「记忆库 → 长期记忆 → 补记一条」选择「角色设定」添加。[角色直写与 L3 展示方案](docs/角色直写与L3展示方案.md)

在 Plastic memories 源码根目录运行以下命令，将插件装入聊天宿主使用的 DSH profile。把示例中的 `acp` 换成实际的 profile 名。此命令适用于 macOS、Linux 和 Windows PowerShell。

```sh
dsh plugin --profile acp add "$(npm run --silent build:dsh)"
```

## 管理记忆

在「记忆库 → 历史原文」查编号时，单独输入完整编号并保留大小写和分隔符。例如搜索 `ash-r42-upper`，原样出现的记录排在 `ash_r42_upper` 等近似结果前面。点开精确匹配可直接核对编号所在段落。同一编号的多条记录按时间从新到旧排列，判断哪次更正生效仍需看原文。

选择「归档文件」可查看会话卷。打开「保存文字副本」后，同一会话的回合持续写入同一份 Markdown。宿主能报告压缩范围时按实际压缩的完整回合分卷，其他宿主每满 100 轮封卷。日期筛选、覆盖范围和会话卷采用记忆服务所在系统的时区。日期旁仅显示 UTC 偏移，卷内各回合带有当时的偏移。列表和详情显示卷号、状态及轮数。现实和各剧情线分别归档。

从长期记忆详情展开「版本记录」可查看最近两版和原句证据，点「对比」能逐处查看改动。候选会标出提取时依据的版本。需要跨页比较时，先点「更早版本」。勾选「按日期分组」可按系统日期浏览当前查找结果，日期旁的计数说明已加载的范围。召回记录的「复制诊断摘要」只复制候选数、选中数和耗时三项。

在「模型与召回」选「仅关键词」并关闭重排后，可以开启「中文短查询（实验）」。保存模型设置，应用服务配置并重启后生效。它会略过「还没」这类缺少对象的短句，并允许像「猫」这样的独立单字命中当前范围内唯一一条匹配的有效事实。此项默认关闭，可以随时用同样的步骤关闭，无需重建索引。[12 道中文对照题](eval/chinese-short-queries.json)

| 你要做的事 | 在控制台里的操作 |
| --- | --- |
| 查清助手记住了什么 | 在「记忆库」选择池和范围，搜索关键词。打开条目可查看正文、修订记录和已有证据 |
| 补上一段漏记的经历 | 在「长期记忆」点「补记一条」，选择类型、填写内容，在「保存补记」旁核对记忆池和现实／剧情线 |
| 更正一条记反的约定 | 打开原条目，在详情核对说话者和原句，再保存更正。详情可以撤回上次更正，或撤回整条补记 |
| 排查为什么想起这件事 | 在「召回记录」选择一次查询，点「查看当时依据」核对当时版本、来源原句和现行正文。需要更正时点「打开现行记忆」 |
| 调整召回 | 在「模型与召回」设置关键词或混合检索。混合检索合并关键词和向量候选，可再由对话 API 或兼容的本地重排模型判别 |
| 记录共同经历和关系 | 在绑定会话启用自动提取。系统从双方发言中提取偏好、共同经历、约定和关系，保留核对过的引文及说话者 |
| 理解概览状态 | 悬停状态灯可查看原因。服务与向量库、会话绑定、事实提取分别检查。自动提取成功后会更新提取状态 |

在「模型与召回」里，「记忆重排」和「记忆嵌入」各有自己的模型来源。选择「本地 llama.cpp」可安装运行时、选择 GGUF 并启动模型。展开「运行设置」可选择 llama-server、端口和「仅用 CPU 和内存」。选择「外部 API」可填写地址和密钥，再点击本卡片的「读取模型」。两张卡片右下角均可「保存」，保存内容包括两张卡片和召回方式。

**现实与剧情。** 普通会话默认使用 `/real`。宿主通过接口提供世界、剧情线及可选角色标识，Plastic memories 按记忆池和范围读写。进入剧情、返回现实及续接沿用同一池。在记忆库补记、更正或恢复版本时，弹窗会列出目标池与现实／剧情范围。角色卡的来源、编辑和剧情线管理由用户与聊天宿主选择。DSH 接入方式见[宿主兼容指南](dsh/HOST-COMPATIBILITY.md)。

**数据位置。** SQLite 保存长期事实、证据与修订。身份摘要存为 Markdown，日期冷档可单独备份。启用向量检索时，Qdrant 为各池保存索引。整轮文字副本通过「保存文字副本」单独控制。使用外部 API 判别时，查询与当前范围的候选文本会发往所选提供商。[存储与召回技术参考](docs/technical-reference.md)

在「概览 → 记忆层」可按当前池和现实／剧情范围打开 L3a 原文档案和 L3b 认识页。L3a 分列文字副本、Markdown 归档和所选会话上报的两项权限。L3b 可分别查看已生效内容、待审核草稿和失效引用。审核、撤销或更正来源后，返回概览即可核对变化。聊天仅读取仍获授权且依据有效的生效段落。

## 备份与恢复

**0.6.1 升级说明**　从 0.6.0 Build 95 升级沿用 SQLite Schema 5。打开更早的低版本库时，各池先在 `migration-backups/` 中写入并校验快照，再升级到 Schema 5。回退到不支持 Schema 5 的旧程序前，请停服并恢复对应的升级前快照。快照不包含升级后的修改。

通过 HTTP、DSH 或 MCP 修改或遗忘已有记忆时，先核对当前内容，再提交同一记忆池和范围内的修订号 `expectedRevision`。新建可填 0 或省略。冲突后需要重新核对。[接口说明](docs/technical-reference.md)

在「导出与备份」可分别备份服务配置、DSH 配置、记忆数据库、Markdown 冷档和向量快照。「全量备份」把所有记忆池打进一个 ZIP。备份可能含会话内容和服务凭据，请保存在你控制的位置。

点击「恢复备份」并选择 ZIP。控制台校验清单、文件哈希和数据库，随后写入新目录。Mac 可以选择恢复位置，浏览器版使用项目下的 `restored-backups/`。要试运行恢复实例，给它分配单独的端口与 Qdrant，导入恢复目录里的向量快照，再将测试会话接到该实例。[恢复实现](src/restore-backup.mjs) · [跨实例备份恢复验收](tests/compose.integration.mjs)

## 开发与测试

旧版出版／评测规则已抽离为可选的 publishing domain pack，默认关闭，复现旧评测时请在记忆服务和 DSH 宿主的启动环境中设置 `FISH_MEMORY_PUBLISHING_COMPAT=1`。

```sh
npm ci
npm test                  # 服务、记忆范围、备份与恢复
node --test tests/chinese-short-queries.test.mjs  # 单独复现默认与实验召回的对照
npm run test:compose      # 需要 Docker，使用独立 Compose 项目和临时卷
npm run build:macos       # 需要 Mac 和 Xcode 命令行工具
python3 scripts/build-macos-test-dmg.py 0.6.1  # 按指定版本构建并校验 Mac 测试镜像
python3 scripts/build-windows-portable.py --edition web       # 默认浏览器 GUI，Windows x64
python3 scripts/build-windows-portable.py --edition electron  # 随包 Electron 窗口，Windows x64
```

0.4.1 的验收覆盖 Apple 芯片 Mac、Windows 11 ARM64 和 Ubuntu 26.04 ARM64。开发者可查阅服务接口表、记忆范围字段、召回参数、旧库迁移以及更多集成测试入口。[技术参考](docs/technical-reference.md) · [通用适配器](dsh/README.md) · [DSH 配对步骤与配置示例](docs/technical-reference.md#记忆池与会话归属)

## 引用与鸣谢

Plastic memories 原创代码采用 [MIT 许可证](LICENSE)，允许商用、修改、再分发与私有部署，只需在副本中保留版权与许可声明。第三方组件各自遵循原许可。在收费 Agent、托管服务或企业内部使用时，欢迎在 Issues 说明场景，但这不构成授权前提。

Build 90、91 与 Build 92 及以后均按 MIT 授权，先前按 MIT 发放的授权继续有效。第三方组件各自遵循原许可。 如果你在自己的项目、文章或视频里用到了 Plastic memories，欢迎提一句项目名，并附上[项目链接](https://github.com/nanonocturne-altago/Plastic-memories)。随包组件各自的许可和来源见[第三方来源与鸣谢](ACKNOWLEDGMENTS.md)。

引用当前版本可写为 **nanonocturne-altago (2026). Plastic memories (0.6.1, Build 96) [Software].** 复现实验时，请记录实际构建、宿主、模型及原文读取设置。[机器可读引用](CITATION.cff) · [Build 96 发行记录](https://github.com/nanonocturne-altago/Plastic-memories/releases/tag/v0.6.1-build96)

<details>
<summary>复制 BibTeX 引用</summary>

```bibtex
@software{plastic_memories_build96,
  author  = {{nanonocturne-altago}},
  title   = {{Plastic memories}},
  version = {0.6.1-build96},
  year    = {2026},
  url     = {https://github.com/nanonocturne-altago/Plastic-memories/releases/tag/v0.6.1-build96}
}
```

</details>

感谢 SQLite、Qdrant、Node.js 和 ZIP 工具的维护者为数据存储与恢复提供基础。感谢 DeepSeek Harness、Hermes Agent、FULASKA 与 Yuuyuko-uu 的宿主和记忆项目，以及 SillyTavern 和角色卡规范的贡献者。混合检索使用了 Cormack、Clarke 与 Buettcher 提出的倒数排名融合方法。[RRF 原论文](https://doi.org/10.1145/1571941.1572114)

0.5.0 的修订差异参考了 memoirs，按日浏览参考了星汐，可复制的诊断摘要参考了 memory-eternal。中文短查询实验沿用了与「鱼的记忆」同题对照的结果。12 月的联测致谢补录了 CREMATOR、full-life-memory、Mars 的分层记忆及其日记引擎来源 feiyu-memory，以及用于错误记忆实验的 SurfCore。[各项目的版本与具体用途](ACKNOWLEDGMENTS.md#同类项目实测与实现参考)
