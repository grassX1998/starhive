# @starhive/web

【域15–17】`starhive-web-shell`（R1 注入布局、hash 路由、顶栏）+ `starhive-web-icons`（图标单一入口），合包发布为 `@starhive/web`（`docs/12-插件拆分.md` §1.1；v2 运行时见 `docs/21-插件与模块机制.md` §1.3）。

状态：**M3 web-term 接线**。R1 布局保留；docs/21 §4.4 的两个对话入口各有路由：`#/` 主对话（stock conversation 全屏直调本机会话）与 `#/conv` 子对话（starhive 面板 `web-conv`：嵌入 stock `conversation.content` factory + control 受理 composer），顶栏提供「主对话 / 子对话」双入口切换。「管理」是设备/任务/Todo 的真实投影。「场景 / Flow」为真数据视图，「架构」仍为占位。下区终端已接 control transport tty relay（xterm + 轮询 `tty/stream`）。

## 客户端产物：一个 bundle，两个 lazy-CJS 注册

DSH 的 client bundle 以**包名**寻址（一个包一个 `exports["./client"]` 产物），因此 `build.client.mjs` 产出一个文件，内部依次注册两个模块：

| module id | 内容 | 依赖 |
|---|---|---|
| `@starhive/web-icons` | `src/client-icons.ts` → `Icon` 入口 | 仅 React + shell primitives，零业务依赖 |
| `@starhive/web-term-xterm` | `src/client-xterm.ts` → `Terminal`/`FitAddon`/CSS 文本 | `@xterm/xterm@6` + `@xterm/addon-fit@0.11`（**有意打包**，见 `build.client.mjs` 的 `BUNDLED_MODULES`） |
| `@starhive/web` | `src/client.tsx` → R1 布局/路由/顶栏/下区终端 | `@starhive/web-icons`、`@starhive/web-term-xterm`（懒 require）、stock `slots`/`layout` 服务 |

- shell 模块 id 必须等于包名（boot graph 行以包名寻址）。
- shell 在 `apply` 中 `require('@starhive/web-icons')` 并把 icons 模块作为**子插件** `ctx.plugin(icons)` 挂载；icons 工厂由同一脚本先行注册，因此 materialize 不依赖额外请求。
- `web-term` 在首次连接终端时才 `require('@starhive/web-term-xterm')`，因此 xterm 的初始化不发生在页面加载/普通视图渲染时。
- `profiles/default/cordis.patch.yml` 的 starhive web 条目仍只有一行 `@starhive/web`；它加载整包，两个模块由同一产物注册。
- 构建：esbuild 分别编译三个入口（`format: cjs`，React / `@deepseek-ai/*` / `@starhive/web-icons` external），再拼进 `window.__ModuleLoader__.load({ id, factory })` 外壳；source map 为 indexed sections。

## R1 接线（不替换 stock root）

- **不注册 `root`**，不声明任何 stock 子槽。stock `ui-layout` 继续拥有 `sidebar/main/rightbar/shell.bottom/shell.overlay/shell.leading` 与 `ctx.layout`。
- keyed `main` 注册：`{ name: 'main', key: 'starhive', children: { 'starhive.upper', 'starhive.lower' } }`。
- `shell.overlay` 注册顶栏（list，`id: 'starhive-topbar'`，`order: 100`）。
- `starhive.upper`：视图区（single，`scope: 'session-maybe'`）；`starhive.lower`：web-term 终端（single，`scope: 'root'`）。
- 切换面板只看路由：`conversation → ctx.layout.selectPanel(null)`，其余 → `selectPanel('starhive')`。**只传 `null` 与 `'starhive'`**（传未注册 key 会抛错，E1 已取证）。
- 每个注入区域自带可见 error boundary；`?starhive-error=1` 在顶栏渲染时抛错，展示 `data-starhive-error="render"` 卡片，stock root 仍存活。重试会清除该查询参数。

## hash 路由（自建，无路由库）

| tab / 入口 | hash | 面板 |
|---|---|---|
| 对话 · 主对话（默认） | `#/` | stock conversation（`selectPanel(null)`，直调本机会话） |
| 对话 · 子对话 | `#/conv` | starhive + `web-conv`（M1 真数据；嵌入 stock conversation.content） |
| 场景 | `#/scn` | starhive + 场景占位（M2） |
| Flow | `#/flow` | starhive + Flow 占位（M2） |
| 架构 | `#/arch` | starhive + 只读架构占位（M2） |
| 管理 | `#/admin` | starhive + `web-admin`（M1 真数据） |

点 tab 改 hash；`hashchange` 回到同一 store，再驱动 tab 高亮与 `selectPanel`。`#/` 与 `#/conv` 同属「对话」tab：顶栏在该 tab 下显示「主对话 / 子对话」分段切换，两个按钮与两条路由双向同步；其余路径不显示该切换。空/未知 hash 用 `history.replaceState` 归一到 `#/`。场景 / Flow / 架构占位内容仍为静态，M2 接数据（`src/shell/PlaceholderView.tsx`）。

## M1 真数据接线（命令 → control）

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

**principal**：Connection 的浏览器 Peer 不携带 web 用户凭证，M1 在 `starhive-api` apply 时解析单个配置用户：配置 `webUserToken` 时走 `policy.authenticate('web_user', { token })`，否则直接使用 `webUserId`。多用户凭证不在 M1。

### 视图接线

- `web-conv`（`src/views/ConversationView.tsx`，路由 `#/conv`；`#/` 保持 stock 主对话）：视图内注明两种入口（子 agent 直接对话=统一受理链；主对话=stock 直调本机会话）。上区 `renderFactorySlot('conversation.content', { variant:'embedded', … })`（M0 实验准入的 factory；`views` 局部槽走 stock chat）。当前平台 Conversation 有原生 session 且在该 Host 的 sessions 目录中时，用 `sessions.retain(id, {source:'mainView'})` 绑定；否则 factory 显示空态。stock composer 被容器样式隐藏，提交由 starhive composer 负责：`conversations/open` + `tasks/submit(entry=direct)`。
- `web-admin`（`src/views/AdminView.tsx`）：设备（在线态/能力）、Agent 定义、任务（status / delivery / cancelRequested / stalled / attempt）、`uncertain` 的人工 resolution（`tasks/resolve`）、Todo 提案；另有命令 launcher 走同一 `tasks/submit`（`command` 输入）。
- `transcript/read` 的**复合游标**（conversation + native session + nextSeq，base64url）由 control 生成、前端原样回传。
- **M1 投影策略 = 拉取 + 手动刷新**：管理页 mount 拉取并 5s 轮询，另有刷新按钮；视图不自行开连接。**WS 推送投影留 M2**（transport 事件 → 客户端 store），`transcript/read` 的增量续读同理。

### 证据

`docs/evidence/m1-web/`：`run.sh` 起 profile + mock node（transport WS 注册/ack/回执），再用 CDP 断言父会话提交、设备在线、命令任务到终态、`uncertain` 人工 resolution、Todo 投影；`logs/assert.json` 为逐项结果。

## M3 web-term（下区终端，docs/21 §4.4）

链路：`tty/sessions`（设备 + control 侧已知会话/claim 投影）→ `tty/attach` → xterm 渲染 → 250ms 轮询 `tty/stream`（opaque cursor，按 `seq` 去重）→ 键盘 `onData` → `tty/input`。`tty/detach` 退订并保留 tmux 会话；`tty/terminate` 走 policy `tty.terminate` + control 侧 claim 第一道门（node-agentd 再 fail-closed 一次）。

| endpoint | 作用 |
|---|---|
| `tty/sessions` | `{ devices: [{ id, name, online, ttyAgents }], sessions: [{ deviceId, streamId, paneId, generation, lastSeq, attached, claimed, mode, lastSeenAt }] }` |
| `tty/attach` | policy `tty.view`（`ops_shell` 另过 `tty.createShell`）→ 订阅 relay → 发 `tty.attach`；返回 `attachId`（浏览器连接句柄） |
| `tty/detach` | 退订 relay + 发 `tty.control{action:'detach'}`；`force` 记 `tty.force_disconnect` 审计 |
| `tty/input` | policy `tty.input` → 发 `tty.input`（结构化白名单；正文不写审计/日志） |
| `tty/terminate` | policy `tty.terminate`（显式 deviceId+streamId）→ control 侧 claim 检查 → 发 `tty.control{action:'terminate'}` |
| `tty/stream` | 轮询取帧：`{ attachId, cursor? }` → `{ frames, cursor?, reset, gap?, generation, inputGeneration }` |

语义要点：

- **不解析帧内容**：control transport relay 只缓冲/计数/转发；浏览器按 `output` / `snapshot` / `control(gap/attached/control_transferred/terminated)` / `exit` 渲染。
- **重连 = 重置 + 快照**：`reset:true` 或 `generation` 变化时清空 xterm，等新快照；跨代次不重放（tmux 不提供续读）。
- **慢消费 gap**：relay（每 stream 有界）与 attachment（每浏览器连接有界）两层都会丢最旧帧并产出 `control{event:'gap',fromSeq,toSeq}`；界面显示「⚠ 输出有缺口」并把标记写进终端。
- **控制消息优先**：`tty.attach/input/control` 以 outbox priority 10 发送；relay 的推送投递走低优先级调度，同步控制路径不被终端流阻塞。
- **输入白名单**：xterm `onData` → `mapTerminalInput`：`\r`→Enter、`\x7f`→BSpace、Tab/Escape/方向/Home/End/DC/IC/C-c/C-d；其余按 base64 文本；未知 CSI 序列吞掉，绝不转发原始 tmux 命令。
- **P1**：M3 明确不做浏览器 WS 推送；transport relay 已有 push 订阅句柄，升级时把轮询替换为推送即可，cursor/帧语义不变。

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
├── client.tsx           # @starhive/web：R1 注入 + 路由→layout + 样式注入
├── client-icons.ts      # @starhive/web-icons：Icon 导出 + 子插件 apply
├── client-xterm.ts      # @starhive/web-term-xterm：懒加载 xterm 模块
├── client-context.ts    # 本包使用的 client ctx / slot / layout 类型切片
├── icons/Icon.tsx       # 唯一图标入口
├── api/client.ts        # `/api/starhive` 命令面封装（Connection RPC caller）
├── api/types.ts         # 视图使用的结构化 DTO（不 runtime import contracts）
├── views/ConversationView.tsx  # web-conv：stock factory + control composer
├── views/AdminView.tsx         # web-admin：设备/任务/Todo/命令 launcher
├── views/TerminalRegion.tsx    # web-term：tty/attach → xterm → 轮询 / 输入 / 重连 / gap
├── shell/AppShell.tsx   # TopBar / StarhivePanel / UpperRegion / LowerRegion
├── shell/routes.ts      # 五 tab + `#/conv` 子路由 + useSyncExternalStore 数据源
├── shell/PlaceholderView.tsx
├── shell/ErrorBoundary.tsx
└── styles.ts            # 顶栏/面板/占位/错误卡片/视图样式（head 内注入一次）
```

DOM 断言钩子：`data-starhive-topbar="r1"`、`data-starhive-tab="<id>"`、`data-starhive-panel="starhive"`、`data-starhive-view="conv|scn|flow|arch|admin"`、`data-starhive-embed`、`data-starhive-device`、`data-starhive-agent`、`data-starhive-task` / `data-task-status|delivery|attempt`、`data-starhive-todo`、`data-starhive-action`、`data-starhive-terminal="web-term"`、`data-tty-status`、`data-tty-device`、`data-tty-session`、`data-tty-stream`、`data-tty-mode`、`data-tty-attach|detach|reconnect|terminate`、`data-tty-gap`、`data-tty-error`、`data-tty-xterm`、`data-starhive-error="render"`、`data-starhive-icon`、`data-native-icon`。旧阴影 root 标记 `data-starhive-shell` 已移除。

## 验收

```sh
pnpm -F @starhive/web typecheck
pnpm -F @starhive/web build
pnpm typecheck

pnpm build                                                  # control + web lib/
bash docs/evidence/m1-web/run.sh 3091 8791                  # 起 profile + mock node + CDP
```

M1 断言覆盖：`#/` 下 stock `main.conversation` 可见、`#/conv` 下 starhive 面板与嵌入 `conversation.content` 可见、主/子双入口双向切换、子对话 composer 走 `conversations/open` + `tasks/submit`、mock node 收到 dispatch、设备列表含本机且在线、命令任务到 `succeeded/acked/finished`、`uncertain` 人工 resolution 可点、Todo 提案渲染、控制台错误 0。证据：`docs/evidence/m1-web/`（断言 JSON、DOM、截图、stderr）。

M0 布局回归仍可用 `node scripts/rv2-dom-assert.mjs`（`#/` 的主对话已恢复，M0 的 conversation 入口断言重新成立；M1 新增的 `#/conv` 不改变 stock root）。

## M1 明确不做

- 场景 / Flow / 架构管理页仍是占位（M2）。
- WS 推送投影、增量 transcript 自动续读（M2）；M1 为拉取 + 手动/定时刷新。
- 左右栏注入（RV-10-c 未验，保持 stock）。
- 终端 WS 推送（P1）：M3 用 `tty/stream` 轮询 + cursor；transport relay 已提供 push 订阅句柄，升级时浏览器侧改为推送即可。
- 多用户凭证 / 登录态（M1 单配置 web 用户）。
- 上区高度拖拽（P1）。
