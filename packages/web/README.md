# @starhive/web

【域15–17】`starhive-web-shell`（注入布局、hash 路由、顶栏）+ `starhive-web-icons`（图标单一入口），合包发布为 `@starhive/web`（`docs/12-插件拆分.md` §1.1；v3 运行时见 `docs/21-插件与模块机制.md` §1.3）。

状态：**v3 常驻壳**。布局是「56px rail │ 25% 对话列 │ 四视图工作区」：ToDo（默认）/ Scenario / Flow / Device。对话列是**本机主 agent 原生直达**（docs/21 §4.4）：会话选择、composer、流式回复、approval/user-question、停止、草稿与命名全部走 stock 原生会话，不经 control 任务管线；ToDo/Flow/工具派单/agent 消息仍走 control。Device 视图的终端在已批准且业务 active 时可用（见下文）。

## 客户端产物：默认一个 bundle，终端独立可选

DSH 的 client bundle 以**包名**寻址（一个包一个 `exports["./client"]` 产物）。`build.client.mjs` 默认产出一个 `lib/client.js`，内部依次注册两个模块：

| module id | 内容 | 依赖 |
|---|---|---|
| `@starhive/web-icons` | `src/client-icons.ts` → `Icon` 入口 | 仅 React + shell primitives，零业务依赖 |
| `@starhive/web` | `src/client.tsx` → keyed main=starhive / 路由 / 原生直达对话列 | `@starhive/web-icons`、stock `slots`/`layout`/`sessions`/`workspaces`/`uiWorkspace` 服务 |

- shell 模块 id 必须等于包名（boot graph 行以包名寻址）。
- shell 在 `apply` 中 `require('@starhive/web-icons')` 并把 icons 模块作为**子插件** `ctx.plugin(icons)` 挂载；icons 工厂由同一脚本先行注册，因此 materialize 不依赖额外请求。
- **xterm 不在默认主 bundle**：`node build.client.mjs --term`（`pnpm -F @starhive/web build:term`）单独产出 `lib/client.term.js`（module id `@starhive/web-term-xterm`），只有终端视图恢复时才需要接入。`BUNDLED_MODULES` 仍声明 `@xterm/*`，`scripts/check-web-externals.mjs`（D-4）据此检查。
- 构建：esbuild 分别编译入口（`format: cjs`，React / `@deepseek-ai/*` / 同 bundle 模块 external），再拼进 `window.__ModuleLoader__.load({ id, factory })` 外壳；source map 为 indexed sections。

## 原生直达对话列（docs/21 §4.4）

对话列不注册平台 Conversation，也不调用 `conversations/*`、`tasks/submit`、`transcript/read`。接线完整复刻 `@deepseek-ai/dsh-client-ui-subagent` 的 embedded chat 链：

1. keyed `main=starhive` 注册声明自有子槽 `starhive.chat.content`（single / session scope）。因为声明了 session 子槽，renderer 把 `SessionProvider` 与 `renderSlot` 作为 kit prop 交给 root seat。
2. 对话列从 `ctx.sessions.list` 派生**原生当前选择**：`retainedBy.mainView > 0` 的那一行（`uiWorkspace.openSession` 的 retain 是唯一导航权威），不再保存平台 `selectedConversationId`。
3. 选中行用 `sessions.retain(id, { source: 'starhiveChatColumn' })` 取 reference；Provider 内渲染 `starhive.chat.content`，子槽以 `useSession`/`useConversation` 计算 phase，再 `renderFactorySlot('conversation.content', { variant:'embedded', phase, hero }, { slots:{ views: stock chat } })`。
4. **retain 生命周期只跟 `[sessions 服务代次, 选中 ID, 有效性]`**：效果依赖是原始布尔/字符串，绝不依赖整个 sessionList 快照——retain 会写 `retainedBy` 并发布新快照，依赖快照会形成 retain/release 环。Provider 只在 reference 与当前选择一致时渲染，避免已 release 的 reference 被重新订阅。
5. 历史点击 = `uiWorkspace.openSession(id)`，同步操作末尾 `layout.selectPanel('starhive')`。「+」用同步 in-flight guard（防连点）：确保 workspace（当前会话所属 → `workspaces.initializeDefault()`）→ `sessions.create({ workspaceId })`（不传 `sessionId`、不自造 UUID/会话 id）→ 成功且未被后续导航取代时选中新会话。rail 上「+」下方的魔杖按钮走同一流程，但向 `sessions.create` 传 `agentPreset: 'cordis'`（创造模式）：嵌入式对话列固定 `hero: false`，stock hero 行里的模式选择器不会渲染，stock 侧栏/设置也被隐藏，因此这是本壳内唯一的创造模式入口；创造模式会话在 header 副标题显示「创造模式」。
6. `session/workspace-attach-failed`（`rpcError.details.sessionId`）→ 刷新会话目录并给出「打开已创建的会话 / 刷新会话列表」恢复入口；**不自动重创、不自动删除**。
7. 命名跟随原生：header 显示原生 `title`/`displayTitle`（无标题的空白会话显示「新会话」）；铅笔调用 `reference.binding.session.rename(title)` 并检查 `RemoteResult.ok`；自动标题由 stock `session-title` provider 负责，手动改名会 pin 住标题。
8. 监听 `layout.panelInfo`：stock 导航会把中央面板选成 `null`（Conversation），只在**真实变化**时纠正回 `starhive`，不轮询、不抢焦点。
9. 草稿、空白会话复用语义归 stock（`dsh.conversation.<sessionId>` 本地持久化；`startSession` 会复用空白会话，因此 starhive 只用 `sessions.create`，避免双建）。
10. **空白会话自动清理**：完全为空的会话（原生 `blank`、`running=false`、且 `dsh.conversation.<sessionId>` 无未发送草稿）在用户切换离开时被 Workspace archive 出活动列表——历史选择切走后异步清理，不在切换路径上等待；「+」在新会话创建并选中后才清理旧空会话。DSH 没有 Session 删除 verb，`workspaces.archiveSession` 是公开的最强移除（移出分组面并阻止唤醒，日志仍可恢复），因此对话列同时过滤 `archivedSessionIds`。有消息、running、有草稿的会话永不清理；初始化/刷新**不做**批量清理（其他端口/窗口的空白会话可能属于别人），失败只 `console.warn`、不影响交互。

## 路由

对话不是路由：对话列常驻，右侧工作区只有四个视图。

| tab | hash | 内容 |
|---|---|---|
| ToDo（默认） | `#/todo` | `TodoView`：七组 chips、roadmap 默认、决策/派发/任务事实 |
| Scenario | `#/scenario` | `DomainPlaceholder`（待与用户讨论） |
| Flow | `#/flow` | `DomainPlaceholder`（待与用户讨论） |
| Device | `#/device` | `DomainPlaceholder`（待与用户讨论） |

点 tab 改 hash；`hashchange` 回到同一 store，再驱动 tab 高亮与 `selectPanel('starhive')`。旧书签（`#/`、`#/conv`、`#/scn`、`#/admin`、`#/arch`）归一到 v3 表面；空/未知 hash 用 `history.replaceState` 归一到 `#/todo`。

## 顶层注册（不替换 stock root）

- **不注册 `root`**，不声明 stock 子槽。stock `ui-layout` 继续拥有 `sidebar/main/rightbar/shell.bottom/shell.overlay/shell.leading` 与 `ctx.layout`。
- keyed `main` 注册：`{ name: 'main', key: 'starhive', children: { 'starhive.chat.content': { kind:'single', scope:'session' } } }`；`starhive.chat.content` 随后单独注册。
- stock sidebar 通过 `layout.toggleSidebar()` 折叠并由 CSS 隐藏（注册项保持存活）。
- 每个注入区域自带可见 error boundary；错误卡片 `data-starhive-error="render"`，stock root 仍存活。

## 插件中心 / 插件管理（`src/shell/plugins.tsx`）

stock 侧栏隐藏后，stock 插件页（`dsh-client-ui-plugin-manager` 的 keyed `main=plugins`）没有入口，因此 rail 在「会话/项目/归档」下方加了两个按钮：

| 按钮 | 行为 |
|---|---|
| 插件管理（拼图） | `pluginNavigation.openList()`：切到 `main=plugins`，「已安装」标签，列表视图 |
| 插件中心（商店袋） | 同上，再点击页头 id 以 `-discover` 结尾的 tab（`dsh-client-ui-plugin-market` 贡献的「发现」）；插件页没有公开的切标签 API |

- 「发现」标签来自 profile 里启用的 `@deepseek-ai/dsh-experimental-plugin-market-bundle`；未启用时插件中心只停在「已安装」并 `console.warn`。
- 面板守护（`panelInfo` 订阅）对 `plugins` 放行；stock 导航选 `null` 时仍纠正回 `starhive`。
- `main=plugins` 在前台时 starhive 面板（含 rail）不在场：`shell.overlay` 注册 `starhive-plugins-rail` 浮动副 rail（返回工作台 / 插件中心 / 插件管理），`html[data-starhive-plugins]` 让 stock 网格左列让出 56px。
- 当前连接无 `pluginManager/listBundles` 权限时 `main=plugins` 不存在，按钮弹出「插件页不可用」。

## control API（ToDo 等剩余视图）

### DSH 客户端服务机制取证

DSH 0.2.2-alpha.2 没有「服务端注册客户端可调方法 + 客户端自动 proxy」的通用形态；可用的公开机制是 Connection 的 **RPC 通道 / Fetch 路由**：

| 事实 | 源码 path:line |
|---|---|
| Host 通用 RPC 通道注册 `ctx.connection.rpc.handle(channel, handler)` | `@deepseek-ai/dsh-client-connection/lib/types/rpc.d.ts` `HostConnectionRpc.handle` |
| Host 共享 `/api` 通道上的精确 Fetch 路由 `ctx.connection.fetch.register(route)` | 同文件 `HostConnectionFetch.register` |
| 路由只允许 owner Peer（浏览器即 owner） | `dsh-client-connection/lib/index.js:824-836`（`peer.principal.kind !== "owner"` → 403） |
| Client 调用 `ctx.connection.rpc.call(channel, endpoint, payload)` | `dsh-client-connection/lib/types/rpc.d.ts` `ClientConnectionRpc.call` |
| 线上信封 `{type:'client-request',rpcId,method,payload}` / `{type:'server-response',rpcId,result}` | 同文件 `ClientRequest` / `ServerResponse` |
| Browser Peer 只有 `{kind:'owner'}`，无 per-user 凭证 | `dsh-typert-protocol/lib/types/types.d.ts:363-391` |

**实际采用**：control 的 `@starhive/control/api` 用 `HostConnectionFetch.register` 在 `/api/starhive` 注册精确 POST 路由；浏览器通过 `ctx.connection.rpc.call('/api', 'starhive', { endpoint, payload })` 调用。客户端不 import 服务端包，服务端参数用 contracts zod 校验。

**为什么不用 `rpc.handle`**：DSH 6.4.4 的 `handle()` 在注册物理路由时通过**提供服务的 fiber** 解析 `webServer`（`ctx[symbols.shadow]` 锚点，`dsh-client-connection/lib/index.js:855-871`），外部插件即使自己 inject `webServer` 也会抛 `cannot get property "webServer" without inject`（M1 实测）。`fetch.register` 是同一 Connection 的公开兄弟机制，且不访问 `webServer`。

**principal**：Connection 的浏览器 Peer 不携带 web 用户凭证，`starhive-api` 在 apply 时解析单个配置用户：配置 `webUserToken` 时走 `policy.authenticate('web_user', { token })`，否则直接使用 `webUserId`。多用户凭证不在当前范围。

### 保留的 Web facade

`src/api/client.ts` 只保留剩余视图实际使用的命令面：设备 v2 读取/审批/撤销、`deployments/*`（get/retry/upgrade/rollback/uninstall）、`devices/manifests`、`enrollment-tickets/*` 与 raw reveal、`gateways/list|get|status`、`agentsList` / `tasksGet` / `todo*` 全套 / `scenariosList` / `auditList`，以及 tty 六方法（`ttySessions` / `ttyAttach` / `ttyDetach` / `ttyInput` / `ttyTerminate` / `ttyStream`）与对应 DTO。WP13 起删除 SSH 四要素/凭据/`sshTargets` 方法及 `DeviceSshTarget*` DTO；旧聊天/transcript/`SubmitTaskInput`/Project/Resource/Review/Memory/Vault 的 Web facade 已随原生直达删除；`ScenarioView` 类型仍被 `TodoView` 使用。

## web-term（Device 视图内，docs/21 §4.4）

终端实现位于 `src/views/device/TerminalWorkspace.tsx`，WP13 拆为 `useTerminalAttachment.ts`（attachment controller）、`TerminalTabs.tsx`、`TerminalXtermView.tsx`；输入映射在 `terminal-input.ts`（测试 `terminal-input.test.ts`，由已删除的 dormant `TerminalRegion` 迁入），xterm 加载器在 `terminal-xterm.ts`。只有已批准且业务 active 的设备才开放终端；xterm 工厂继续走 `build:term` 懒加载，不进入默认 bundle。

链路（恢复时）：`tty/sessions`（设备 + control 侧已知会话/claim 投影）→ `tty/attach` → xterm 渲染 → 250ms 轮询 `tty/stream`（opaque cursor，按 `seq` 去重）→ 键盘 `onData` → `tty/input`。`tty/detach` 退订并保留 tmux 会话；`tty/terminate` 走 policy `tty.terminate` + control 侧 claim 第一道门（node-agentd 再 fail-closed 一次）。

| endpoint | 作用 |
|---|---|
| `tty/sessions` | `{ devices: [{ id, name, online, ttyAgents }], sessions: [{ deviceId, streamId, paneId, generation, lastSeq, attached, claimed, mode, lastSeenAt }] }` |
| `tty/attach` | policy `tty.view`（`ops_shell` 另过 `tty.createShell`）→ 订阅 relay → 发 `tty.attach`；返回 `attachId`（浏览器连接句柄） |
| `tty/detach` | 退订 relay + 发 `tty.control{action:'detach'}`；`force` 记 `tty.force_disconnect` 审计 |
| `tty/input` | policy `tty.input` → 发 `tty.input`（结构化白名单；正文不写审计/日志） |
| `tty/terminate` | policy `tty.terminate`（显式 deviceId+streamId）→ control 侧 claim 检查 → 发 `tty.control{action:'terminate'}` |
| `tty/stream` | 轮询取帧：`{ attachId, cursor? }` → `{ frames, cursor?, reset, gap?, generation, inputGeneration }` |

恢复步骤：

1. 在 `build.client.mjs` 的默认 `ENTRIES` 中恢复 `@starhive/web-term-xterm`（或单独发布 `build:term` 产物并接入 loader）；
2. 终端视图已挂载在 Device 主区；恢复独立视图时把 `StarhiveApi` 传给 `TerminalWorkspace`；
3. 断言语义沿用：`reset:true` 或 `generation` 变化时清空 xterm 并等新快照，跨代次不重放；慢消费 gap 显式提示。

**P1 升级**：浏览器 WS 推送（现为 `tty/stream` 轮询；transport relay 已有 push 订阅句柄，cursor/帧语义不变）。

## 图标入口

DSH 没有图标注册 API：`ui-theme` 只能替换 `ICON_SYMBOLS` 中已存在的 ID（未知 ID 拒绝）。因此 `src/icons/Icon.tsx` 是唯一入口，解析顺序：

1. starhive 自注册 SVG 表（`data-starhive-icon="<id>"`）；
2. DSH 原生 sprite：静态映射到 `@deepseek-ai/dsh-client-ui-primitives` 的 `Icon*Regular` 组件（`data-native-icon="<id>"`）；
3. 缺失图标兜底（`data-icon-missing="<id>"`，带无障碍标题）。

红线：页面不得直接 import 图标库或内联 svg（`docs/13` §3.4；需求#13 / A11）。图标模块不 import shell / 路由 / 业务代码。

## 结构

```text
src/
├── index.ts             # 宿主 seat（空 Cordis 插件，name=starhive-web）
├── client.tsx           # keyed main=starhive + panelInfo 纠正 + 子槽注册 + 样式注入
├── client-icons.ts      # @starhive/web-icons：Icon 导出 + 子插件 apply
├── client-xterm.ts      # @starhive/web-term-xterm：懒加载 xterm 模块（build:term）
├── client-context.ts    # client ctx / sessions / workspaces / slot 类型切片
├── icons/Icon.tsx       # 唯一图标入口
├── api/client.ts        # `/api/starhive` 命令面（ToDo/tty 等剩余视图）
├── api/types.ts         # 视图使用的结构化 DTO（不 runtime import contracts）
├── views/ConversationColumn.tsx  # 原生直达对话列 + `starhive.chat.content` 子槽
├── views/TodoView.tsx            # ToDo 决策面
├── views/DomainPlaceholder.tsx   # Scenario/Flow/Device 待讨论占位
├── views/device/terminal-input.ts # xterm onData → 结构化输入白名单
├── views/device/terminal-xterm.ts # build:term 懒加载器
├── shell/AppShell.tsx   # rail / 对话列 / 工作区
├── shell/routes.ts      # 四 tab + 旧 hash 归一 + useSyncExternalStore 数据源
├── shell/ErrorBoundary.tsx
└── styles.ts            # 壳/对话列/工作区/错误卡片样式（head 内注入一次）
```

DOM 断言钩子：`data-starhive-panel="starhive"`、`data-starhive-rail`、`data-starhive-chat`、`data-starhive-session-picker`、`data-starhive-session-title`、`data-starhive-session-history` / `data-starhive-session-id`、`data-starhive-embed="conversation.content"`、`data-starhive-tab="<id>"`、`data-starhive-view="todo|scenario|flow|device"`、`data-starhive-todo`、`data-starhive-action`、`data-starhive-error="render"`、`data-starhive-icon`、`data-native-icon`。

## 验收

```sh
pnpm -F @starhive/web typecheck
pnpm -F @starhive/web build          # 默认 icons + shell
pnpm -F @starhive/web build:term     # 可选 P1 终端模块，exit 0
pnpm typecheck && pnpm test && pnpm lint

pnpm build                           # control + web lib/
bash docs/evidence/v3-web/run.sh     # 隔离 DSH_HOME/STARHIVE_HOME + mock LLM + mock node + CDP
```

`docs/evidence/v3-web/` 断言覆盖：56px rail、25% 对话列、四视图；ToDo 七组/筛选/决策/派发/任务事实；**原生直达对话**——stock composer 输入触发 mock LLM 流式回复、`+` 连点只建一个原生会话且零 starhive chat/task RPC、A/B 切换标题与 `data-conversation-session` 一致、草稿跨切换与刷新恢复、手动改名不被自动标题覆盖、retain 无泄漏、切右域不丢聊天、无自建 composer DOM、控制台错误 0。证据：`logs/assert.json`、DOM、截图、stderr。
