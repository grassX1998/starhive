# starhive 07 · MVP 技术预研：客户端接线 / 存储 / 审批

> ⚠️ **v1 冻结档案**（2026-10-29）：本篇设计决策已被 [20-总纲v2](20-总纲v2.md) 与 [21-插件与模块机制](21-插件与模块机制.md) 取代；文中【事实】类结论仍有效，设计以 v2 为准。


> 触发：MVP 实施计划（`06`）的 WP13（前端接线）与 WP2（存储）各有一个"首日才能验证"的假设。本文把两条先验证掉，给出**可执行结论 + 需补做的一次实验（RV-10）**。
> 方法与标注：全部结论来自 `@deepseek-ai/dsh@0.2.2-alpha.2` 实装源码（`path:line`）；标注【事实】/【决策】/【待验证】。
> 影响面：`13-页面信息架构.md` §1、`06-MVP实施计划.md` §4/§6、`14-roadmap.md` §1（新增 RV-10）。

## 1. 客户端 slot 所有权：RV-2 的阴影 root 不能承载 stock 内容

### 1.1 事实

| 事实 | 证据 |
|---|---|
| 入口组件要渲染某个子槽，必须在**自己的注册项上声明** `children`；渲染时用注入的 `renderSlot(key, owner)` prop | `dsh-client-ui-renderer/lib/client.js:342-352` |
| 未声明即调用会抛 `SlotOwnershipError: slot '<key>' is not declared by this entry's children`；`chain` 类型必须用 `renderSlotChain` | 同上 `:345-347` |
| `ctx.slots.renderSlot(...)` 在运行时**只允许 root 注册项**调用，非 root 调用抛错 | `dsh-client-ui-renderer/lib/types/client/registry.d.ts:150-158`；实现 `.../client.js:1531` |
| `ctx.slots.entriesOfSlot(key)` 只返回"胜出的注册项"用于检视，**不组装** hooks/store/session scope/ownership，不是渲染 API | `registry.d.ts:165`；组装逻辑 `client.js:729` |
| 本仓 RV-2 已实测：重复声明同一子槽会抛 `slot "…" is already declared` | `packages/web/README.md` §root 布局替换 |
| stock `ui-layout` 的 root 注册项声明了 `sidebar`(single) / `main`(keyed) / `rightbar`(single) / `shell.bottom`(single) / `shell.overlay`(list) / `shell.leading`(single)，并 `provideRoot({hooks:{panelInfo}})`、`reflect.provide('layout')` | `dsh-client-ui-layout/lib/client.js:641-668` |

**结论【事实】**：starhive 现在这个 `priority:-1` 的 root 注册项没有声明任何 `children`，所以它**无法**调用 `renderSlot` 去渲染 `sidebar/main/rightbar`；而它也不能补声明——槽声明是全局的，stock root 已经声明过，重复声明直接抛错。

### 1.2 stock root 实际长什么样（决定了改造空间）

`dsh-client-ui-layout/lib/client.js:313-355` 的 root 渲染结构：

```text
[leadingSeat]  仅 macOS 且 sidebar 收起时渲染 shell.leading
[sidebar 列]   renderSlot("sidebar", {collapsed,width})
[center 列]    renderSlot("main", {}, {entryKey: panelInfo.activePanelId ?? "conversation"})
[rightbar 列]  renderSlot("rightbar", {width,viewportWidth,canShow})
[bottomRow]    renderSlot("shell.bottom", {})      ← 跨三栏全宽
[overlayLayer] renderSlot("shell.overlay", {})     ← 覆盖层（list 槽）
```

**没有全局顶栏**（源码里无 TopBar/header 组件）。`main` 是 keyed 槽，靠 `ctx.layout.selectPanel(id)` 切换，未知 key 抛错（`dsh-client-ui-layout/lib/types/client/service.d.ts:23`）。

推论：需求#12 的"最上面一层 tab"**只能由 starhive 自己提供**——要么占 `shell.overlay`/`shell.leading`，要么整个替换 root。而"中央列上下分区"（下区不是全宽）**天然可以由我们自己的 `main` 面板内部实现**：`main` 就是那一列，面板内部爱怎么分怎么分。

### 1.3 三条路线与取舍【决策】

| 路线 | 做法 | 代价 | 判定 |
|---|---|---|---|
| **R1 保留 stock root，向既有槽注入（采用）** | ① `main` 注册 keyed 项 `starhive`，用 `ctx.layout.selectPanel('starhive')` 切页；面板内部自建 `MainUpper + MainLower`（含 Terminal/Log/Artifact 三面板）② 顶 tab 用 `shell.overlay`（list，多个项可叠加）或 `shell.leading` ③ 右侧待办：先渲染在我们的 `main` 面板内右栏；若要真占 `rightbar`，需 shadow single 槽（见 RV-10-c） ④ 对话页沿用 stock `main` 的 `conversation` key，**不重写聊天/流式渲染** | 五区的"左右栏"在非对话页由面板内部实现，DOM 层次与 RV-2 空壳不同；`13 §1` 的 ASCII 图需注明"视觉等价、DOM 不同" | ✅ 唯一不破坏 stock 24 个插件的路线 |
| R2 阴影 root + 自建五区 + 重写内容 | 继续用 `priority:-1` root，自行声明全部子槽并渲染 | 子槽声明与 stock 冲突；若 `disabled` 掉 `ui-layout`，其 24 个依赖 pending、整页 "Failed to load plugins"（RV-2 已实测） | ❌ 否决 |
| R3 阴影 root + 只渲染自建内容、不渲染 stock | 相当于重写整个前端 | 违反 P1（复用而非重建）；聊天流、审批、文件上传全要重做 | ❌ 否决（P2 阶段前不考虑） |

### 1.4 R1 的具体接线点【事实】

- 服务端注册页面数据接口：`ctx.connection.rpc.handle(channel, handler)`（逻辑通道）或 `ctx.connection.fetch.register({path, methods, requestBody, fetch})`（`/api` 下的精确路由，自动继承 trust/auth）。证据 `dsh-client-connection/lib/types/rpc.d.ts:118,142,244`。
- 客户端调用：`ctx.connection.rpc.call(channel, endpoint, payload, signal)`；订阅用 `ctx.remote.$on('event', fn)`（stock schedule 即此模式：`dsh-client-ui-schedule/lib/client.js:6368`）。
- 面板切换：`ctx.layout.selectPanel(panelId)`；读取当前面板 `panelInfo.activePanelId`（`ui-layout/lib/types/client/service.d.ts:23`）。

### 1.5 URL 路由：DSH 没有【事实】

- 未发现通用的客户端 URL router / 路由注册 API / stock `/settings` 页注册；stock 导航是"keyed panel + `selectPanel`"，不写 URL。
- 因此 `13 §2` 的 12 条路由**由 starhive 自建**：`history.pushState` + 一个 `route ↔ panelKey` 映射表；`/chat` → `selectPanel('conversation')`，其余 → `selectPanel('starhive')` 并由我们的面板按 route 渲染子页。
- 直接输入 URL 是否由宿主回退到 index（SPA fallback）**未验证** → RV-10-d。

## 2. 存储：DSH 的 `storageDomain` 是 JSON 文档域，不是 SQLite

### 2.1 事实

| 事实 | 证据 |
|---|---|
| API：`defineDomain({name,version,tables,global?,layout?,compatibleVersions?})`（zod + `domainTable`），`await ctx.storageDomain.open(spec)` 返回句柄 | `dsh-storage-domain/lib/types/spec.d.ts:30,76`；`index.d.ts:20,64` |
| 后端可替换，官方实现是 `dsh-storage-json`（原子整文档重写），**不天然是 SQLite** | `dsh-storage-domain/lib/types/index.d.ts:34`；`dsh-storage-json/lib/types/index.d.ts:1` |
| 写入**按域串行**、先持久化再改内存/发事件；`table.update` 是原子排队 read-modify-write；**没有多操作事务 API**；单文档原子、批记录在 resolve 前非崩溃原子 | `dsh-storage-domain/lib/types/domain.d.ts:1,72,87`；`dsh-storage/lib/types/backend.d.ts:72` |
| 迁移是"兼容版本"而非迁移回调：只列 `compatibleVersions`；不兼容整单元直接拒绝，转换要自己做 | `dsh-storage-domain/lib/types/spec.d.ts:43` |

### 2.2 决策【决策】

**控制面业务数据用自建 SQLite（`node:sqlite`），不用 `storageDomain`。** 理由：

1. 需要**跨表事务**（Task + outbox + AuditEvent 一次提交），`storageDomain` 没有（其文档明确"no general multi-operation transaction"）。
2. 需要**显式单向迁移 + 迁移前备份**（B7 恢复演练），`storageDomain` 是兼容版本制，不契合。
3. 需要**追加式审计**（触发器拒绝 UPDATE/DELETE），整文档重写模型不提供该保证。
4. 需要**单调 seq / 幂等唯一键**等关系约束，SQLite 直接表达。

代价与边界：
- 失去 DSH 域的"事件 + 存储一起发"能力 → starhive 自建 outbox（已有设计，P9）。
- **DSH 需要看见的数据**（如将来把 starhive 状态暴露给 stock UI）仍可走 `ctx.storageDomain` 单域只读投影；MVP 不需要。
- `node:sqlite` 已实测：WAL、`INSERT OR IGNORE`（重复 `changes:0`）、`VACUUM INTO` 备份、SQLite 3.50.4（`06` §4）。

## 3. 审批与取消：两套语义不要混

| 需要 | DSH 提供【事实】 | starhive 用法【决策】 |
|---|---|---|
| agent 工具调用的中途批准 | `ctx.approval.request({agent, toolName, callId?, reason?, signal?})` → `allowed-once / rejected / cancelled / unavailable`；只有首个应答生效，无应答者时**fail closed**；`approval/asked`、`approval/decided` 是持久会话事件 | Flow 的 `approval` 步骤若只是"人批准 starhive 动作"，走**我们自己的** `waiting_approval`；只有当它要放行**某个 DSH 工具调用**时才映射到 `ctx.approval` |
| 取消一次运行 | 客户端取消 → 服务端 `agent.cancel({kind:'user'},{keepInbox:true})`，**只 ack 请求、不等于完成**；`agent.cancel` 会清空排队/steering（除非 keepInbox） | Task 的 `cancelled` 只在观察到 `turn/end.reason=aborted` 后写入；此前保持 `executing`，UI 显示"取消中"。不新增状态值，避免改 11 §3 的 INV-2 状态集 |

## 4. 由此产生的文档修订

| 文档 | 修订 |
|---|---|
| `06` §6 | 前端接线策略整段替换为 R1（保留 stock root + 注入 main/overlay），删掉"用 slot outlet 渲染 stock 子槽"的错误前提 |
| `06` §4 | 明确"自建 SQLite 而非 `storageDomain`"，并给出理由（本文 §2.2） |
| `06` §2 WP13 | 交付物改为"路由层 + `main` keyed 面板 + `shell.overlay` 顶栏 + 面板内上下分区" |
| `13` §1 | 补"实现形态"注记：视觉五区不变，DOM 由 `main` 面板内部承载左右栏；顶栏占 `shell.overlay` |
| `14` §1 | 新增 **RV-10**（客户端五区接入方式），作为 WP13 的准入实验 |

## 5. RV-10：客户端接入实验（WP13 准入）

> 目的：把 R1 的四个未验证点一次性钉死。**允许 fail，fail 则降级并改 13/06**。

| 子项 | 步骤 | pass 条件 | 证据 |
|---|---|---|---|
| RV-10-a `main` keyed 注入 | 注册 `main` 项 `starhive`，调用 `ctx.layout.selectPanel('starhive')`，再切回 `conversation` | 自有面板渲染；stock 会话面板切回后仍正常（无 pending/报错） | `.artifacts/rv10-a.png` + DOM 断言 |
| RV-10-b 顶栏占 overlay | 在 `shell.overlay` 注册一个只占顶部条带的组件 | 顶栏可见、不遮挡交互（除自身高度）；stock 弹层仍可显示在其上 | `.artifacts/rv10-b.png` |
| RV-10-c 阴影 `sidebar`/`rightbar` | 以 `priority:-1` 注册 `sidebar`、`rightbar` | ① 我们的条目收到 `{collapsed,width}` / `{width,viewportWidth,canShow}` ② 依赖 stock sidebar/rightbar 服务的插件**仍激活**（boot 审计无 pending） ③ 失败即可接受"面板内实现左右栏" | `.artifacts/rv10-c.json`（boot 审计 + 收到的 props） |
| RV-10-d 深链直达 | `curl -s http://127.0.0.1:308x/flows` 看是否返回 index | 返回 index（SPA 可接管）；否则记录需服务端 fallback 或改用 hash 路由 | `.artifacts/rv10-d.txt` |

判定：a、b 必须 pass；c 可 fail（降级为面板内左右栏）；d 可 fail（降级 hash 路由）。**a 失败则 WP13 必须重新设计**，不得带着"无法注入"进入 MVP。

## 6. 来源与依据

- slot 所有权与 renderSlot 语义：`dsh-client-ui-renderer/lib/client.js:342-352,729,1531`、`lib/types/client/registry.d.ts:150-174`；stock root 子槽声明 `dsh-client-ui-layout/lib/client.js:641-668`；渲染结构 `:313-355`。
- 面板切换与 `panelInfo`：`dsh-client-ui-layout/lib/types/client/service.d.ts:23`。
- 客户端 RPC/fetch 注册：`dsh-client-connection/lib/types/rpc.d.ts:118,142,244`；`ctx.remote.$on` 实例 `dsh-client-ui-schedule/lib/client.js:6368`。
- 存储域：`dsh-storage-domain/lib/types/{spec,index,domain}.d.ts`、`dsh-storage-json/lib/types/index.d.ts`、`dsh-storage/lib/types/backend.d.ts`。
- 审批与取消：`dsh-user-approval/lib/types/{index,types}.d.ts`、`dsh-client-ui-approval/lib/client.js:475`、`dsh-api-session-controller/lib/index.js:955`、`dsh-agent/lib/types/runtime-types.d.ts:177`。
- RV-2 实测（子槽重复声明抛错、禁用 ui-layout 的后果）：`packages/web/README.md`。
- 存储实测（WAL/去重/VACUUM INTO）：`06-MVP实施计划.md` §4。
