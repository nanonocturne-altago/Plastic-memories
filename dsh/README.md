# Plastic memories DSH 插件与通用适配器

**个人非商业使用免费，商业用途须另行取得授权。** 本插件随 Build 92 发布，采用 PolyForm Noncommercial 1.0.0。[申请商业授权](https://github.com/nanonocturne-altago/Plastic-memories/issues/new?title=Commercial%20license%20inquiry) · [许可全文](LICENSE)

遇到其他记忆插件、自编适配器或角色卡注入冲突时，可把随包指南交给维护当前 profile 的 Agent。[宿主插件兼容指南](HOST-COMPATIBILITY.md)

| 宿主 | 接入方式 |
| --- | --- |
| 独立 DeepSeek Harness | 在实际使用的 DSH profile 安装插件，配置服务地址、令牌和允许的会话 ID。 |
| 兼容版 Live2D Stage | 在该宿主的 ACP profile 安装插件，并绑定需要接入的 DSH 会话。角色扮演控件由宿主提供。 |
| 默认桌宠及自有聊天程序 | 由宿主选择是否注入通用适配器，或直接调用 Plastic memories HTTP 接口。默认桌宠当前使用本地 Markdown。 |

新绑定会话默认使用本池现实记忆。兼容宿主的「角色扮演」按钮在同一池内选角色、世界和剧情线，「返回现实」在下一轮撤掉人格并恢复原池现实记忆。重开已绑定会话会续接已选范围。独立文字宿主可用首行 `/rp 世界ID 剧情线ID` 或 `/real` 切换；文字命令进入无角色卡的剧情。接入按钮的请求与验收步骤见[操作规范](HOST-COMPATIBILITY.md)。

「Agent 会话」中的「允许读取历史原文」对应 `allowHistoryRead`，默认关闭，已有配置缺少该字段时也关闭。启用后，绑定会话可在当前范围搜索、展开历史原文。仅现实模式还可随召回附上归档引文。「保存文字副本」对应 `captureTurns`，独立控制新回合的保存。独立 DSH 使用导出的配置并重启插件后生效。

Windows 用户可在「服务与存储 → 部署」选择「使用 Windows 系统证书」。导出的 DSH 配置会写入布尔值 `windowsSystemCa`，旧配置默认关闭。更新本版插件、替换配置并完全重启独立 DSH 后，聊天和插件请求都会使用该进程的信任库。开启时在 Node 原有信任库上加入 Windows 信任的证书，仍校验证书链和域名。便携版内置的 Node.js 支持此选项，独立 DSH 建议使用 Node.js 24.5 或更新的 24.x 版本。

Node.js 宿主可通过通用适配器连接 Plastic memories 0.4.1 或更新版本。插件保留原有的 npm 导入路径，宿主从 `dsh-fish-buddy-memory/provider` 导入 `createFishMemoryProvider`。令牌由宿主保管。传入 `getBinding(source, { signal })`，由宿主根据自己的会话权限决定返回 `{ pool, scope }` 或 `null`。范围是 `{ mode: 'real' }`，或包含 `worldId`、`timelineId` 及可选 `characterId` 的 `roleplay`。工作区聊天也由宿主单独授权绑定。

- `recall({ source, query, includeArchive }, { signal })` 返回 `{ facts, history }`。未绑定时不发网络请求。历史引文只有在现实范围并显式允许时才查询。
- `resolveScope(source, { signal })` 返回现实会话的向量归档目的地 `{ id, label }`。保存时传入同一个 `scopeId`，服务会逐页确认池、范围和内容校验和。
- `saveArchive({ source, day, checksum, markdown }, { scopeId, signal })` 接受原文的 SHA-256，返回 `{ scopeId, checksum, chunks }`。取消会停止提交后续页面，已确认的页面可随原文重试。同一页不会产生重复片段。
- `remember({ source, requestId, key, text, kind, ... }, { signal })` 对绑定会话执行显式写入。调用者为重试保留同一 `requestId`。
- `saveTurn({ source, turnId, user, assistant, eventAt, userTruncated, assistantTruncated }, { signal })` 为已绑定会话保存一个可在历史原文中查看的回合。调用者根据自己的文字副本开关调用，召回独立由 `recall` 的输入决定。
- `publishSessions({ agentId, agentName, sessions }, { signal })` 登记宿主的完整会话目录，供控制台读取。每条传原生 `sessionId`、`title` 和毫秒时间戳 `updatedAt`（未知时传 `null`）。每次提交替换该 `agentId` 的目录，宿主可在运行期间每 30 秒更新，目录在 90 秒未更新后过期。`dsh` 使用原有会话 ID，其他 Agent 在控制台的 ID 是 `agent:<agentId>:<sessionId>`，以区分同名或同 ID 的宿主。该方法只传会话元数据，池绑定继续由宿主管理。

支持这些方法的宿主可将适配器传给自己的归档和召回入口。归档来源包含宿主分配的 UUID `conversationId`、宿主的 `providerId` 与可选的 `sessionId`。未配置提供方的宿主可以继续独立保存本地 Markdown。启用适配器不会自动加载 DSH 插件，也不会打开整轮采集。

Hermes 可使用 `node scripts/publish-hermes-sessions.mjs --config <Plastic memories 配对 JSON> --db <Hermes profile 的 state.db> --watch` 将该 profile 的会话目录接到同一个 Plastic memories 服务。脚本以只读方式打开指定数据库，只发布 ID、标题和更新时间。多个 profile 可各自使用 `--agent-id` 指定不同的 ID。[Hermes 会话存储说明](https://hermes-agent.nousresearch.com/docs/user-guide/sessions)
