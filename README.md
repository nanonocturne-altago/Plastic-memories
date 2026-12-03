# Plastic memories

**一个方便所有用户查看、整理和备份聊天记忆的控制台。** 当助手把一件事记反了，或把故事里的约定带进现实，你可以找到它记下的那一条，核对双方原话，修正内容，再查看下次对话召回了什么。

**个人非商业使用免费，商业用途须另行取得授权。** Build 92 起，Plastic memories 原创代码采用 PolyForm Noncommercial 1.0.0。[申请商业授权](https://github.com/nanonocturne-altago/Plastic-memories/issues/new?title=Commercial%20license%20inquiry) · [许可全文](https://github.com/nanonocturne-altago/Plastic-memories/blob/v0.5.0-build92/LICENSE)

项目早期使用 `fish-buddy-memory` 作为构建名称，后来更名为 **Plastic memories**。为兼容已有安装，DSH 插件包名和配对文件名仍沿用旧名。看到 `fish-buddy-memory.json` 时，请保留原文件名，宿主会按这个名称读取配置。

## 当前预发布版 · 0.5.0 Build 92

Build 92 提供 Apple 芯片 Mac 的 DMG，以及 Windows x64 的 Electron 桌面版和默认浏览器版。校验清单与三个安装包在同一下载页。[下载 Build 92](https://github.com/nanonocturne-altago/Plastic-memories/releases/tag/v0.5.0-build92)

![Build 90 网页控制台的记忆库，显示浏览范围、长期记忆、历史原文、认识页和召回记录](docs/images/memories.png)

*截图来自 Build 90 实际控制台，列表使用合成示例数据。*

Windows 桌面版解压后双击 `Plastic memories.exe`，网页版双击 `Start Plastic memories.cmd`。macOS 用户请将 DMG 中的 App 和「Plastic memories 服务」复制到本机。接入 MCP 客户端时，在「Agent 会话 → MCP 客户端接入」选择 JSON 或 TOML 并复制配置。[Build 92 完整使用说明](https://github.com/nanonocturne-altago/Plastic-memories/blob/v0.5.0-build92/README.md) · [MCP 配置卡片截图与步骤](https://github.com/nanonocturne-altago/Plastic-memories/blob/v0.5.0-build92/README.md#mcp-客户端接入)

**模型怎么选？** 记忆嵌入和重排都可以在本机运行，也可以分别接在线服务。两种模型同时在本机运行会占用更多内存和算力。如果机器资源有限、需要语义检索且接受在线处理，推荐用在线 embedding API 加专用 Qdrant，并用宿主已授权的会话 API 做重排。只需按词查找时，可选「仅关键词」并关闭重排。你也可以请本地 Agent 查看日常聊天时的硬件余量，再按隐私需求和预算推荐配置。[本地 Agent 评估提示](https://github.com/nanonocturne-altago/Plastic-memories/blob/v0.5.0-build92/docs/mcp-guide.md#让本地-agent-评估运行机器)

以下为 `main` 分支 0.4.1 源码的使用说明。[安装](#安装) · [第一次连接](#第一次连接) · [管理记忆](#管理记忆) · [备份与恢复](#备份与恢复) · [开发与测试](#开发与测试) · [引用与鸣谢](#引用与鸣谢)

## 安装

0.4.1 是预发布版。Mac 提供桌面控制台，Windows 和 Linux 使用浏览器控制台。两种界面都可以连接同一个记忆服务。[版本与下载](https://github.com/nanonocturne-altago/Plastic-memories/releases)

| 使用环境 | 从哪里开始 | 需要准备 |
| --- | --- | --- |
| Apple 芯片 Mac，macOS 13 或更新版本 | 从 Release 下载 DMG，拖入「应用程序」 | 如需在本机启动服务，再准备同版本源码和 Node.js 24+ |
| Windows 或 Linux | 下载源码，在项目目录启动浏览器控制台 | Node.js 24+ 和 npm |
| 希望用容器运行服务 | 在控制台选择 Docker Compose，导出服务配置 | Docker 与 Compose，项目内含独立 Qdrant 配置 |

### macOS 桌面版

下载同一版本的 DMG 和同名的 `.sha256` 文件，放在同一目录。可用下面的命令核对下载内容。

```sh
shasum -a 256 -c Plastic-memories-0.4.1-macos-arm64.dmg.sha256
```

双击 DMG，把「Plastic memories」拖入「应用程序」，再从那里打开。本预发布版使用临时签名，尚未经过 Apple 公证。如果首次打开被拦截，请确认文件来源与校验值，关闭提醒，再到「系统设置 → 隐私与安全性」找到 Plastic memories，点「仍要打开」并确认。[Apple 的首次打开说明](https://support.apple.com/zh-cn/102445)

要让 Mac 托管记忆服务，在「记忆服务」选择本机 Node.js 或 Docker Compose，点击「保存并启动」。首次启动时选择同版本源码中含 `package.json` 和 `compose.yaml` 的目录。之后可在这一页查看日志、保存配置和关闭服务。

### Windows 与 Linux 浏览器版

解压源码，在含 `package.json` 的目录运行下面的命令，并在浏览器打开终端打印的本机地址。Windows PowerShell 可使用 `npm.cmd`。

```sh
npm ci
npm run setup
```

这个命令打开配置入口。要启动记忆服务，先在「记忆服务」选择运行方式，再到「导出与备份」导出 `fish-memory.env`，放到项目根目录。另开一个终端，在同一目录执行对应命令。

```sh
# 本机 Node.js
node --env-file=fish-memory.env src/server.mjs

# 选用 Docker Compose 时
docker compose --env-file fish-memory.env up -d --build
```

服务的默认地址为 `http://127.0.0.1:8787`。首次试用可在「模型与召回」选关键词检索并关闭重排，先验证一条记忆的写入和召回。需要按意思找记忆时，再配置嵌入服务和专用 Qdrant。[环境变量示例](.env.example) · [Compose 配置](compose.yaml)

## 第一次连接

1. **复制服务令牌。** 打开「Agent 会话 → 记忆服务连接」。把服务地址填入聊天宿主的记忆服务地址栏，用令牌旁的复制图标填写宿主的 API Key 栏。模型提供商的 API Key 在「模型与召回」单独配置。
2. **选择要共享记忆的会话。** 在「记忆服务」创建或选用记忆池。在「Agent 会话」点「读取本机会话」，按 `[DSH]`、`[Hermes]` 等前缀辨认宿主，勾选会话、指定池并保存。目录按最近更新时间排列。首次连接 DSH 时，如果目录尚未出现，可先在列表底部输入完整的会话 ID 进行绑定。Hermes 可先用适配脚本登记会话。[Hermes 会话目录脚本](scripts/publish-hermes-sessions.mjs)
3. **让宿主加载配置。** 在 Plastic memories 的「导出与备份」中导出「DSH 配置」，将文件按原名保存到宿主的 `DSH_HOME` 目录。在该宿主实际使用的 profile 安装插件后，重新打开聊天。其他宿主也可以直接调用 HTTP 接口或加载 Node.js 通用适配器。[插件与适配器说明](dsh/README.md)
4. **试存一条记忆。** 在绑定会话说「请记住，我喜欢桂花乌龙，茶汤淡一点」。保存后在「记忆」中切到该池的现实范围，搜索「桂花乌龙」。再从同池的另一条绑定会话问「我喜欢喝什么茶」，到「召回记录」核对命中项。

在 Plastic memories 源码根目录运行以下命令，将插件装入聊天宿主使用的 DSH profile。把示例中的 `acp` 换成实际的 profile 名。此命令适用于 macOS、Linux 和 Windows PowerShell。

```sh
dsh plugin --profile acp add "$(npm run --silent build:dsh)"
```

## 管理记忆

| 你要做的事 | 在控制台里的操作 |
| --- | --- |
| 查清助手记住了什么 | 在「记忆」选择池和范围，搜索关键词。打开条目可查看正文、修订记录和已有证据 |
| 更正一条记反的约定 | 在详情核对说话者和原句，手动更正，或处理自动提取产生的更正候选。更正会生成新修订 |
| 排查为什么想起这件事 | 在「召回记录」查看本次查询的命中项与实际使用的策略。在「历史原文」按关键词或日期回查已保存的文本 |
| 调整召回 | 在「模型与召回」设置关键词或混合检索。混合检索合并关键词和向量候选，可再由对话 API 或兼容的本地重排模型判别 |
| 记录共同经历和关系 | 在绑定会话启用自动提取。系统从双方发言中提取偏好、共同经历、约定和关系，保留核对过的引文及说话者 |
| 理解概览状态 | 悬停状态灯可查看原因。服务与向量库、会话绑定、事实提取分别检查。自动提取成功后会更新提取状态 |

**现实与剧情。** 普通会话默认使用 `/real`。在支持该功能的 Stage 聊天宿主中，可用「角色扮演」选择角色、世界和剧情线，退出时点「返回现实」。DSH 也支持在消息首行写 `/rp seaside main` 进入指定剧情。角色人格与世界书的注入由兼容宿主完成，控制台可以按范围查看和核对记忆。[角色扮演实现](dsh/roleplay.mjs)

**数据位置。** SQLite 保存长期事实、证据与修订。身份摘要存为 Markdown，日期冷档可单独备份。启用向量检索时，Qdrant 为各池保存索引。整轮文字副本通过「保存文字副本」单独控制。使用外部 API 判别时，查询与当前范围的候选文本会发往所选提供商。[存储与召回技术参考](docs/technical-reference.md)

## 备份与恢复

在「导出与备份」可分别备份服务配置、DSH 配置、记忆数据库、Markdown 冷档和向量快照。「全量备份」把所有记忆池打进一个 ZIP。备份可能含会话内容和服务凭据，请保存在你控制的位置。

点击「恢复备份」并选择 ZIP。控制台校验清单、文件哈希和数据库，随后写入新目录。Mac 可以选择恢复位置，浏览器版使用项目下的 `restored-backups/`。要试运行恢复实例，给它分配单独的端口与 Qdrant，导入恢复目录里的向量快照，再将测试会话接到该实例。[恢复实现](src/restore-backup.mjs) · [跨实例备份恢复验收](tests/compose.integration.mjs)

## 开发与测试

```sh
npm ci
npm test                  # 服务、记忆范围、备份与恢复
npm run test:compose      # 需要 Docker，使用独立 Compose 项目和临时卷
npm run build:macos       # 需要 Mac 和 Xcode 命令行工具
```

0.4.1 的验收覆盖 Apple 芯片 Mac、Windows 11 ARM64 和 Ubuntu 26.04 ARM64。开发者可查阅服务接口表、记忆范围字段、召回参数、旧库迁移以及更多集成测试入口。[技术参考](docs/technical-reference.md) · [通用适配器](dsh/README.md) · [DSH 配对步骤与配置示例](docs/technical-reference.md#记忆池与会话归属)

## 引用与鸣谢

例如，将本项目接入收费 Agent、向客户提供托管记忆服务，或用于企业内部生产业务，请先联系维护者 nanonocturne-altago。可在项目 Issues 发起授权咨询，说明用途即可。[申请商业授权](https://github.com/nanonocturne-altago/Plastic-memories/issues/new?title=Commercial%20license%20inquiry)

Build 90 和 91 已按 MIT 发放的授权继续有效。第三方组件各自遵循原许可。 如果你在自己的项目、文章或视频里用到了 Plastic memories，欢迎提一句项目名，并附上[项目链接](https://github.com/nanonocturne-altago/Plastic-memories)。随包组件各自的许可和来源见[第三方来源与鸣谢](ACKNOWLEDGMENTS.md)。

引用 Build 92 可写为 **nanonocturne-altago (2026). Plastic memories (0.5.0, Build 92) [Software].** 这一引用适用于 macOS 和两个 Windows 发行包。复现实验时，请记录实际构建、宿主、模型及原文读取设置。[机器可读引用](CITATION.cff) · [Build 92 发行记录](https://github.com/nanonocturne-altago/Plastic-memories/releases/tag/v0.5.0-build92)

如果使用本分支的 0.4.1 源码，请引用实际版本及提交。[0.4.1 引用文件](https://github.com/nanonocturne-altago/Plastic-memories/blob/463805256c7e3a3c3ff7b06e9fe71eda72a50f5e/CITATION.cff)

<details>
<summary>复制 BibTeX 引用</summary>

```bibtex
@software{plastic_memories_build92,
  author  = {{nanonocturne-altago}},
  title   = {{Plastic memories}},
  version = {0.5.0-build92},
  year    = {2026},
  url     = {https://github.com/nanonocturne-altago/Plastic-memories/releases/tag/v0.5.0-build92}
}
```

</details>

感谢 SQLite、Qdrant、Node.js 和 ZIP 工具的维护者为数据存储与恢复提供基础。感谢 DeepSeek Harness、Hermes Agent、FULASKA 与 Yuuyuko-uu 的宿主和记忆项目，以及 SillyTavern 和角色卡规范的贡献者。混合检索使用了 Cormack、Clarke 与 Buettcher 提出的倒数排名融合方法。[RRF 原论文](https://doi.org/10.1145/1571941.1572114)

完整鸣谢逐项列出了项目用途、研究参考和模型来源，涵盖 Mem0、novel-ontology-pi v3、Qwen、Mapika Decider 以及量化与评测工具的贡献者。[第三方来源与鸣谢](ACKNOWLEDGMENTS.md)
