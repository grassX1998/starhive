# RFC: Starhive Scenario Bot（场景控制面代理）架构与产品方案

- **状态**：已实施（Implemented，核心架构与 Phase 1–4 均已落地，详见 [architecture.md](./architecture.md) 与 [ops.md](./ops.md)）
- **范围**：`@starhive/protocol` / `@starhive/broker` / `@starhive/web-server` / `@starhive/web`
- **北极星目标**：注意力管理、尽量节省注意力、聚焦最小关键决策——将用户交互心智从「按物理机器思考（Host）」升级为「按业务场景思考（Scenario）」。
- **架构约束**：严格遵守 6 包无环 DAG、单文件 `≤ 650` 行、`state/` 隔离、零秘密泄露，以及 Zero-Hub 去中心化同步基线。

---

## 1. 现状盘点与复用点分析

基于当前仓库源码盘点，Starhive 已经具备高度成熟的单机控制面代理（`hostAgent`）、跨机 mTLS Mesh、任务隔离锁与前端统一对话表面，约 **70%+ 核心基础设施可直接复用或泛化**。

### 1.1 现有核心模块盘点

| 领域 | 现有实现位置 | 当前能力 | 与 Scenario Bot 目标的差距 |
|---|---|---|---|
| **Host Agent 运行时** | `packages/broker/src/hostAgent/{manager,store,loop,turnRunner,stateProjection,contextPruner,turnCompression,idleCompression}.ts` | 单例 `DEVICE_HOST_ID = 'device:self'` 控制面循环；三层 Prompt（Layer 0 缓存前缀 / Layer 1 DCP 裁剪历史 / Layer 2 实时状态板）；纯 JSON 控制面工具（零文件/零 Shell）；`memory.md` + `transcript.jsonl` + `compressions.json` | 强绑定单例 `device:self` 与本地 `HostAgentStore` 目录；无多 Bot 实例管理、无场景级 Scope 过滤与跨机聚合状态板 |
| **跨设备控制面 RPC** | `packages/protocol/src/hostAgentRemote.ts`<br>`packages/broker/src/hostAgent/{remoteCluster,remoteRpcHandler,ownerGuard}.ts` | `hostAgent.remote.v1` 已支持跨机读（`board`/`taskDetail`）与写（`taskCreate`/`taskSend`/`taskStop`/`taskArchive`/`taskAnswer`/`taskConfirmation`/`delegate`）；具备 mTLS 不可伪造 `orchestrator` 归属绑定与 `HostOwnerGuard` 防循环唤醒 | 仅按 `deviceId` 寻址，缺少 `botId` 维度的任务归属标记与多 Bot 视角过滤；`delegate` 受 `MAX_REMOTE_DELEGATION_DEPTH = 1` 限制 |
| **安全与角色边界** | `packages/broker/src/workspace/{store,storeGovernance,storeVerify,syncEngine}.ts`<br>`packages/broker/src/mesh/peerAuthz.ts`<br>`packages/web-server/src/{server,routes/*,ui/dispatch}.ts` | NS1 强签名角色（`root`/`trusted`/`untrusted`）+ NS2 加密同步；`web-server` 拦截 `untrusted` 写操作与全部 WS 转发；`peerAuthz.ts` 拦截 `ADMIN_ONLY_OPS` 与对特权节点的非白名单调用 | **存在两处必须重构的缺口**：① `peerAuthz.ts:66-76` 对 `untrusted ↔ untrusted` 缺乏基于 NS2 领地的受控鉴权，裸横向 RPC（`exec.start`/`fs.*`/`chat.*`）未受约束；② `untrusted` 节点仍可启动只读 `LocalWebServer` 且未收紧本地 CLI/API 跨机入口 |
| **任务隔离与并发锁** | `packages/broker/src/chat/managerParts/tasks.ts`<br>`packages/broker/src/git/worktreeOps.ts`<br>`packages/broker/src/chat/storage/workspaceLease.ts` | Git 项目默认独立 Worktree + 分支隔离；非 Git 支持 `copy` 或跨进程文件锁 `workspaceLease`（`inplace` 独占租约 + 死进程清理）；`GitManager` 仓级串行锁 + `withChatMetaLock` | **已天然支撑「领地重叠」**！只需在 `meta.json` 增加 `orchestrator.botId` 与冲突时的友好提示（展示占用方 Bot 名称） |
| **Cron 与 Proposal** | `packages/protocol/src/cron.ts`<br>`packages/broker/src/cron/{scheduler,store,gateRunner,scoutRunner}.ts`<br>`packages/broker/src/hostAgent/{proposalStore,confirmationStore}.ts` | 5 字段 Cron + 3 种事件触发（`git_push`/`ci_failed`/`task_merged`）；零 Token 预检门禁（`gateRunner`）；`proposal`/`report_only`/`task` 三种执行模式；`ProposalStore` 去重/驳回指纹；`TaskConfirmationStore` 待确认状态机 | `CronScope` 仅限本机 `device` 或单 `project`；不支持跨机多步骤编排（DAG/Pipeline）、无显式 Attention Gate 降噪策略、无 Session Review 自进化闭环 |
| **Web UI 与侧边栏** | `packages/web/src/components/Sidebar.tsx`<br>`packages/web/src/components/sidebar/{SidebarHostQueue,SidebarTaskQueue,hostAgentQueue}.ts`<br>`packages/web/src/components/hostAgent/{DeviceHostWorkspace,DecisionDeck,HostAgentView}.tsx`<br>`packages/web/src/components/chat/DelegationToolCard.tsx` | 侧栏为 `Host | 任务` 双 Tab；`SidebarHostQueue` 已实现未读 `seenSeq`、时间倒序、摘要预览与徽标；`UnifiedChatSurface` + `DelegationToolCard` + `DecisionDeck` + `ActivityStrip` 已组件化 | 左侧直接暴露底层 `任务` Tab 增加心智负担；无 Scenario Bot 一等公民视图与跨机任务/Flow 右侧抽屉 |
| **入域与集群初始化** | `packages/broker/src/workspace/memberBundle.ts`<br>`scripts/install-net.mjs`<br>`scripts/net/join-script.mjs` | 具备 `workspace init`、`export-member`、`apply-bundle` 与 `join.sh` 一键入网脚本 | 依赖人工复制 CLI 命令/二维码，缺少由 `Starhive Bot` 驱动的对话式 SSH 探测、自动部署与场景孵化闭环 |

### 1.2 复用与演进策略总览

- **直接复用（不重复造轮子）**：
  - `runHostAgentLoop`、`streamHostLlm`、`contextPruner`（DCP）、`spanSummarizer`、`HostIdleCompressor`、`historyRecall`
  - `MtlsPeerPool`、`MeshPeerRouter`、`WorkspaceStore`（NS1/NS2/NS4）与 `WorkspaceBlobStore`
  - `GitManager` Worktree 隔离、`workspaceLease.ts` 跨进程租约锁、`TaskMonitor` CI 监控
  - `UnifiedChatSurface`、`DelegationToolCard`、`DecisionDeck`、`ActivityStrip`、`SegmentedControl`
- **泛化重构（抽象升级）**：
  - `HostAgentManager` / `HostAgentStore` → 泛化为多实例 **`BotManager`** / **`BotStore`**（`host-bot` 为内置实例）
  - `HostRemoteCluster` / `hostAgent.remote.v1` → 扩展 `botId` 归属上下文与跨机事件汇总
  - `CronScheduler` / `CronStore` → 升级为 **`ScenarioFlowEngine`**（兼容旧 `CronJob` 为单步 Flow）
  - `peerAuthz.ts`、`localWeb.ts` & `control.sock` → 重构为**高出 Device 一层的管理端 + 基于 NS2 签名领地的受控 Bot 横向鉴权**（彻底关闭 `untrusted` 本地入口与 Web UI）
- **全新引入（聚焦增量）**：
  - `BotDefinition` / `BotScope` 领域模型与 NS2 `bots.registry` 同步
  - 创世 `Starhive Bot`（Meta-Bot）及其专属工具集（节点纳管、Bot 生命周期管理、全局治理）
  - `ScenarioFlow` 多步跨机编排 + Attention Gate + Session Review 自进化提议器
  - 左侧 `Scenario Bot | Host` IM 化入口与高阶对话流布局

---

## 2. 统一 Bot 领域模型与数据 Schema

### 2.1 三类 Bot 的统一抽象与宿主绑定模型

所有控制面代理统一为同一实体 **`Bot`**，且**每个 Bot 都必须绑定一个具体的宿主设备（`hostDeviceId`）**，仅通过 `kind` 与 `scope` 区分边界，底层共用同一套 LLM 控制面引擎、Memory/DCP 管道与 Tool 分发框架：

| `kind` | 实例标识示例 | 宿主设备（`hostDeviceId`） | 生命周期 | Scope 语义 | 专属权限与职责 |
|---|---|---|---|---|---|
| **`starhive`**（创世 Meta-Bot） | `bot:starhive`（全局唯一单例） | 固定为 **`root` 节点** | `workspace init` 时在 Root 节点自动创建，不可删除 | `{ mode: 'cluster' }`（全集群所有设备与项目） | 全局最高控制面权限：SSH 纳管新节点、成员角色治理、创建/编排/归档 Scenario Bot、全局 AgentConfig/Tailnet/Release 运维 |
| **`scenario`**（场景 Bot） | `bot:scn_<nanoid>`（如 `ivo-dev-bot`、`proxy-bot`、`nas-bot`） | **任意入域设备**（可为 `root`、`trusted` 或 **`untrusted`**，如 `ivo-dev-bot` 宿主在 `ivo-wsl`） | 由 `root`/`trusted` 管理端经 UI 或 `Starhive Bot` 创建/编辑/归档 | `{ mode: 'scoped', devices, projects, tags }`（支持跨设备/跨项目/标签组合，**允许领地重叠**） | 对其 Scope 内的全部设备与项目拥有完整任务编排、横向调用、Flow 调度与巡检权限；仅可见/可操作 Scope 内资源，降低噪音 |
| **`host`**（单机内置 Bot） | `bot:host:<deviceId>`（兼容旧 `device:self`） | 固定为**该设备自身（`<deviceId>`）** | 节点入域后自动映射，无需手动创建 | `{ mode: 'host', hostDeviceId: deviceId }`（单台物理/虚拟设备） | 单机兜底控制面入口：直接管理该设备的项目、底层终端/Exec、本地 Flow 与升级维护（对应旧 Host Agent） |

> **为什么 Scenario Bot 必须绑定宿主且允许宿主在 `untrusted` 设备？**
> - **数据与算力就近性**：研发或运维场景（如 `ivo-dev-bot` 宿主在主力开发机 `ivo-wsl`）就近访问本机项目、Worktree、本地状态与编排上下文，零额外网络跳数；
> - **天然单写不冲突**：每个 Bot 只有唯一宿主 `hostDeviceId` 承载运行态循环与 `transcript.jsonl`，彻底避免多节点双主写冲突与 Prompt Cache 失效；
> - **与管理入口解耦**：即便宿主是 `untrusted` 设备，用户仍统一通过 `root`/`trusted` 的高阶管理端交互与治理（见 §3），无需在 `untrusted` 上开放任何本地 UI 或本地控制接口。

### 2.2 核心 TypeScript / Zod Schema（拟落盘于 `packages/protocol/src/bot.ts`）

```ts
export type BotKind = 'starhive' | 'scenario' | 'host'

/** 设备/项目标签（存于 NS2 device.tags / project.tags，供动态领地匹配） */
export type BotTag = string // 如 "env:prod", "role:nas", "domain:proxy"

/** 领地选择器：支持显式设备、显式项目与动态标签的并集（允许与其他 Bot 重叠） */
export interface BotScope {
  mode: 'cluster' | 'host' | 'scoped'
  /** mode === 'host' 时必填 */
  hostDeviceId?: string
  /** mode === 'scoped' 时生效：按设备整机纳管（包含其下所有已注册项目） */
  deviceIds?: string[]
  /** mode === 'scoped' 时生效：按精确 (deviceId, projectPath) 纳管 */
  projects?: Array<{ deviceId: string; projectPath: string }>
  /** mode === 'scoped' 时生效：按设备/项目标签动态匹配（任一命中即纳入领地） */
  tags?: BotTag[]
  /** 可选排除项，便于「整机但排除某敏感目录」 */
  excludeProjects?: Array<{ deviceId: string; projectPath: string }>
}

/** 注意力门禁默认策略（控制 Bot 何时打扰用户） */
export interface BotAttentionPolicy {
  /** 静默期（如 "23:00-08:00"），非 critical 事件推迟汇总 */
  quietHours?: { start: string; end: string; timezone: string }
  /** 最低主动打扰级别：critical | high | medium | low */
  notifyMinSeverity: 'critical' | 'high' | 'medium' | 'low'
  /** 是否允许自动合并满足条件的本地/远端 PR 或自动归档只读巡检任务 */
  autoHandleRoutine: boolean
}

export interface BotDefinition {
  id: string // 'bot:starhive' | 'bot:scn_<id>' | 'bot:host:<deviceId>'
  kind: BotKind
  name: string // 如 "Starhive" / "Proxy Ops" / "NAS 管家"
  avatar?: string // 预设图标或 emoji
  description: string // 场景职责一句话描述
  personaPrompt: string // 场景专属指令（注入 Layer 0）
  scope: BotScope
  /** 必填：承载该 Bot 运行态与本地持久化数据的宿主设备 ID（可为 root / trusted / untrusted） */
  hostDeviceId: string
  modelSelection?: { providerId: string; modelId: string }
  attentionPolicy: BotAttentionPolicy
  pinned?: boolean
  archived?: boolean
  createdAt: number
  updatedAt: number
}
```

### 2.3 领地重叠与并发防冲突机制

同一个设备或项目（例如 `nas` 上的 `/srv/infra`）可同时归属 `nas-bot` 与 `proxy-bot`：
1. **视角隔离（Attribution）**：所有由 Bot 发起的 Task 在 `meta.json` 中扩展 `orchestrator: { deviceId, botId, botName, flowRunId? }`（向后兼容现有 `orchestrator.deviceId`）。各 Bot 的 Layer 2 实时状态板优先高亮**本 Bot 发起的任务**，同时以折叠摘要形式感知**同领地其他 Bot 的活跃写任务**（防止重复派单）。
2. **执行防冲突（复用现有隔离原语）**：
   - **Git 项目**：默认各自创建独立 Worktree + 分支（`task/<hex>`），天然并行零冲突；合并冲突由现有 Git Merge / PR 门禁处理。
   - **非 Git / `inplace` 项目**：复用 `workspaceLease.ts` 跨进程独占租约；若 `nas-bot` 正在写 `/etc/nginx`，`proxy-bot` 发起写任务时会收到结构化 `INPLACE_LOCKED` 错误（附带占用方 `botName` 与 `taskTitle`），`proxy-bot` 可自动选择只读探查、排队等待或向用户简报。

### 2.4 存储分布、NS2 同步与宿主路由模型

采用 **「权威配置 NS2 全网签名同步 + 宿主（`hostDeviceId`）本地单主运行 + Root/Trusted 管理端透明路由」** 模型：

```
Workspace NS2（仅 Root/Trusted 可签名写入，全网只读同步）
 ├─ bots.registry          → Record<botId, BotDefinition>（含 hostDeviceId 与 scope，兼作横向鉴权事实源）
 ├─ bots.tags              → 设备与项目标签表（用于动态 Scope 解析）
 ├─ bots.flows.<botId>     → ScenarioFlow 声明式定义列表（由 Root/Trusted 审批落盘）
 └─ bots.memory.<botId>    → 各 Bot 的核心 memory.md 快照（≤ 4 KiB，支持宿主迁移时保留长期记忆）

宿主节点（hostDeviceId，可为 root / trusted / untrusted）本地 <brokerRoot>/state/bots/<botId>/
 ├─ meta.json              → lastSeq, modelSelection, compression stats, lastInteractionAt
 ├─ memory.md              → 场景独立长期记忆
 ├─ transcript.jsonl       → 追加式完整对话与事件日志
 ├─ compressions.json      → DCP 压缩区间
 ├─ archive-digest.jsonl   → 历史里程碑摘要
 ├─ confirmations.json     → 场景级待确认状态机（含 plan_approval）
 └─ flow-runs.jsonl        → Flow 执行轨迹与步骤状态
```

- **高阶管理端透明路由**：用户在任意 `root` / `trusted` 设备打开 Web UI（或桌面端）时，`web-server` 读取 NS2 `bots.registry` 解析目标 Bot 的 `hostDeviceId`：
  - 若 `hostDeviceId === selfDeviceId`，走进程内零拷贝 `LocalPeerSession`；
  - 若 `hostDeviceId` 为远端节点（包括 `untrusted` 设备如 `ivo-wsl`），经 `MeshPeerRouter` 1 跳 mTLS 转发 `bot.*` RPC 至该宿主节点，并订阅其 `bot.event` 实时流，浏览器端完全无感。
- **宿主迁移与离线降级**：
  - 当 `untrusted` 宿主离线时，左侧列表将该 Bot 置灰并显示「宿主离线（`ivo-wsl`）」，历史摘要与 NS2 记忆仍可读；
  - 用户可在 `root`/`trusted` 管理端修改 `bot.hostDeviceId`（写入 NS2），将 Bot 迁移至另一台在线宿主（利用 NS2 同步的 `bots.flows.<botId>` 与 `bots.memory.<botId>` 续跑）。

### 2.5 独立 Memory 与三层 Prompt / DCP 机制

每个 Bot 拥有完全独立的 `memory.md`、`transcript.jsonl` 与 `compressions.json`，直接复用现有三层 Prompt 管道并按 `BotScope` 投影：
- **Layer 0（Cache 稳定前缀）**：`BOT_CORE_PROMPT` + `bot.personaPrompt` + `bot.memory.md` + 领地内项目记忆索引 + 历史 `archive-digest.jsonl`（无时间戳，确保高 Prompt Cache 命中率）。
- **Layer 1（DCP 裁剪历史）**：复用 `contextPruner.ts` 动态预算、`summarizeAssistantToolHistory`、`HostIdleCompressor`（空闲 6 分钟后静默压缩）与 `read_history`/`search_history` 召回工具。
- **Layer 2（跨机实时状态板）**：由 `BotStateProjection` 根据 `bot.scope` 聚合领地内所有在线/离线设备健康度、项目概览、本 Bot 活跃 Task、待拍板 Decision/Proposal、最近 Flow 运行结果以及同领地其他 Bot 的并发锁占位摘要，注入当前轮次尾部（不落盘进 Transcript）。

---

## 3. 安全与信任边界改造方案

围绕「**高出 Device 一层的 Root/Trusted 统一管理端 + 绝对信赖（内部零摩擦）+ 受控 Bot 横向能力 + 彻底关闭 Untrusted 本地入口与界面管理**」重构权限体系。

### 3.1 架构拓扑：高阶管理面 vs 受控 Bot 协作面

```
                 ┌──────────────────────────────────────────────────────┐
                 │        高出 Device 一层的统一管理端（绝对信赖域）        │
                 │       Root 节点 ◀════ mTLS 双向 ════▶ Trusted 节点    │
                 │  • Web UI / BFF / 本地控制入口【仅在此域开放】          │
                 │  • NS1 成员治理 & NS2 Bot/Flow 注册表【唯一签名写入口】  │
                 │  • 统一路由至集群内所有 Scenario Bot（含 Untrusted 宿主）│
                 └───────────────┬──────────────────────┬───────────────┘
                                 │ mTLS 管理面路由       │ mTLS 管理面路由
                                 │ (bot.* / exec / fs)  │ (bot.* / exec / fs)
                                 ▼                      ▼
                 ┌────────────────────────┐    ┌────────────────────────┐
                 │  Untrusted 宿主 A       │    │  Untrusted 宿主 B       │
                 │  (如 ivo-wsl)          │    │  (如 hk-gw / nas)       │
                 │  ✕ 禁止 Web UI/BFF     │    │  ✕ 禁止 Web UI/BFF     │
                 │  ✕ 禁止本地跨机 CLI/API │    │  ✕ 禁止本地跨机 CLI/API │
                 │  ✓ 宿主 Scenario Bot   │◀──▶│  ✓ 宿主 Scenario Bot   │
                 │    (如 ivo-dev-bot)    │    │    (如 proxy-bot)      │
                 └────────────────────────┘    └────────────────────────┘
                               ▲
                 受控 Bot 横向通道（mTLS + NS2 签名 bots.registry 校验）：
                 • 仅允许已注册 Bot 在其声明的 scope 内发起工作面横向 RPC
                 • 严禁任何 ADMIN_ONLY_OPS / 裸无 Bot 横向调用 / 越界访问
```

### 3.2 区分「受控 Bot 横向通道」与「禁止 Untrusted 本地入口」的 4 道机制

1. **彻底关闭 `untrusted` 节点的本地界面与本地控制入口**：
   - **禁止本地 Web UI / BFF（`packages/broker/src/mesh/localWeb.ts` & `packages/web-server/src/server.ts`）**：
     - 当节点 `workspace.role === 'untrusted'` 时，强制拒绝启动 `LocalWebServer`（CLI `web enable` 与远程 `node.webConfig.set` 均返回 `403 UNTRUSTED_WEB_FORBIDDEN`）；若节点从 `trusted` 被降级/吊销，立即热关闭本地 Web 监听。
     - `web-server` 登录与会话校验阶段直接拒绝 `effectiveRole === 'untrusted'`，彻底消除前端残缺只读态。
   - **收紧 `untrusted` 节点的本地控制接口（`control.sock` / CLI）**：
     - `untrusted` 节点上的本地 `control.sock`（`packages/broker/src/mesh/controlSocket.ts`）与 CLI **严禁暴露任何主动调起其他 Peer、向 Bot 发消息、创建/修改 Bot/Flow 或调用跨机 RPC 的本地接口**；
     - 仅保留本机必需的生命周期与离线入域命令（`workspace apply-bundle`、`workspace status`、`reload`、只读健康检查），彻底阻断在 `untrusted` 宿主机本地直接操作集群的能力。
   - **唯一合法入口**：对宿主在 `untrusted` 节点上的 Scenario Bot（如 `ivo-wsl` 上的 `ivo-dev-bot`），一切用户对话、审批、Flow 启停与配置变更**只能由 `root` / `trusted` 管理端经 mTLS 入站触发**（或由经 `root`/`trusted` 签名写入 NS2 的 `ScenarioFlow` 自动触发）。

2. **基于 NS2 签名注册表的受控 Bot 横向鉴权（`packages/broker/src/mesh/peerAuthz.ts`）**：
   - 不再一刀切禁止 `untrusted` 节点的横向 RPC，而是将入站 `/ws/peer` 请求按调用方角色与通道清晰分层：
     - **A. `callerTrusted === true`（`root` / `trusted` 发起）**：享有完整管理面与数据面权限（其中成员晋升/吊销 `trusted` 等仍校验 `root`）。
     - **B. `callerTrusted === false`（`untrusted` 节点发起）**：
       - **无 `callerBotId` 的裸横向调用**：除底层心跳与 `workspace.sync` 同步帧外，**一律拒绝（`403 UNAUTHORIZED`）**——彻底封堵原有 `peerAuthz.ts:66-76` 的 `untrusted ↔ untrusted` 无约束横向漏洞。
       - **携带 `callerBotId` 的受控 Bot 横向调用**：目标节点 `PeerServer` 执行**四步强校验**（均基于本地不可伪造的 NS1/NS2 签名快照）：
         1. **Bot 存在性**：`bots.registry[callerBotId]` 存在且 `archived !== true`；
         2. **宿主身份绑定**：`bots.registry[callerBotId].hostDeviceId === peerDeviceId`（mTLS 证书已认证的对端设备 ID，防止节点冒充其他 Bot）；
         3. **操作白名单（禁特权升级）**：`frame.op` 必须属于 **Bot 工作面 RPC 白名单**（`hostAgent.remote.*` / `bot.remote.*`、`projects.list`、`task.*`、`chat.*`、`subtask.*`、`flow.remoteCheck`），**绝对禁止一切 `ADMIN_ONLY_OPS`**（`node.webConfig.set`、`broker.directUpdate`、`tailnet.policy.*`、`agentConfig.apply`、`scm.account*`、`engines.*`、`sudo.exec`、NS1/NS2 写操作）；
         4. **领地边界校验（Scope Enforcement）**：请求目标 `(selfDeviceId, projectPath?)` 必须命中 `bots.registry[callerBotId].scope`（且不在 `excludeProjects` 中）；若请求为 `subtask.*`，仍同步校验 `parentNodeId === peerDeviceId` 且目标项目在所属 Bot 领地内。
   - **安全效果**：`ivo-dev-bot`（宿主 `ivo-wsl`，`untrusted`）可顺畅横向调起领地内 `nas` / `hk-gw` 甚至 `root` 上被授权项目的 Task 与巡检；但既无法触碰领地外项目，也无法执行任何集群级管理操作，更无法被 `ivo-wsl` 本机用户通过本地 CLI/Web 私自调用。

3. **`untrusted` 宿主的凭证与密钥边界**：
   - **按需密封下发**：当 `untrusted` 节点承载了一个或多个 Scenario Bot（或 `Host Bot`）时，可经现有 NS2 设备级 X25519 + AES-256-GCM 密封信封（`secret:<id>`）获得运行 LLM 控制面所需的模型 API Key；若某 `untrusted` 节点未承载任何 Bot 且仅作为纯执行器，可按需选择不向其分发控制面密钥。
   - **零管理面密钥**：`untrusted` 节点**永远不持有** `WorkspaceRootKey`、NS1/NS2 写签名权、Headscale API Key 或全局管理员口令明文；因此即便 `untrusted` 宿主失陷，攻击者无法篡改 `bots.registry` 扩大自身领地、无法篡改 `bots.flows` 注入恶意命令、无法开启本地 Web、也无法对集群执行 `ADMIN_ONLY_OPS` 提权。

4. **双层入站防护与 `starhive-tasks` MCP 协同**：
   - 运行在 `untrusted` 宿主上的 Scenario Bot 发起跨机任务时，Broker 在出站帧头/体自动注入 `callerBotId`（由 BotManager 进程内受控填充，外部不可随意覆盖）；
   - `starhive-tasks` MCP 发起的跨机只读 Subtask 若归属某 Scenario Bot（Task `meta.orchestrator.botId` 非空），可复用该 `callerBotId` 在领地内执行只读协查，超出领地则自动拦截。

### 3.3 绝对信赖模式下的权限简化与安全兜底

在 `root`/`trusted` 管理端及已授权 Scenario Bot 领地内，贯彻「绝对信赖、减少无意义内部摩擦」原则：
- **简化项**：
  1. Scenario Bot 对其 `scope` 内的项目（无论本机还是跨机）**默认免除冗余内部二次确认**（可直接创建 Task、派发只读/常规开发任务、拉取日志、运行预检、触发已授权 Flow）；
  2. 管理端 UI 彻底取消「只读节点」提示条与按钮灰显分支，所有能打开 UI 的会话均为完全可信的管理员会话；
  3. `Starhive Bot`（固定宿主于 `root`）可直接跨设备注册项目（`projects.add`）、纳管新节点、管理 Bot 注册表与触发集群自更新。
- **不可逾越的 5 条安全兜底（Hard Guardrails）**：
  1. **事件轮次防失控（Origin Gate）**：保留 `allowInEventTurn` 物理工具裁剪——后台事件/定时触发轮次严禁执行破坏性写操作（强制废弃未合并分支、吊销设备、删除生产配置、修改 Tailnet ACL），必须生成 **Decision Card / Proposal** 等待用户一键拍板；
  2. **`<root>/state/` 禁区与零秘密泄露**：文件 API、Bot 工具、Flow 输出与 `/ws/ui` 透传层维持严格的 `redactSecrets` 与 `state/` 目录拦截，永不回显私钥/Token/恢复短语；
  3. **不可逆破坏操作显式确认**：`force` 废弃未合并 Worktree、吊销节点、Headscale ACL 发布与 `sudo.exec` 高危特权命令仍需原生确认卡；
  4. **Git 保护分支防强推**：保留 `git.push` 对 `main`/`master` 强推的硬拒绝；
  5. **NS1/NS2 写权限密码学隔离**：修改 Bot 领地（`bots.registry`）、审批含命令的 Flow（`bots.flows`）仅限 `root`/`trusted`；成员晋升/吊销 `trusted` 仅限 `root`。

---

## 4. Vibe Flow（Scenario Flow）架构设计

Vibe Flow 是挂载在 Scenario Bot / Starhive Bot 上的**跨机声明式自动化编排引擎**，是对现有单机 `CronScheduler` 的超集演进。

### 4.1 声明式 Flow 模型（`packages/protocol/src/flow.ts`）

```ts
export type FlowTrigger =
  | { kind: 'schedule'; expr: string; timezone?: string }
  | { kind: 'event'; on: 'git_push' | 'ci_failed' | 'task_merged' | 'device_offline' | 'device_online' | 'manual' }
  | { kind: 'metric_threshold'; metric: 'cpu' | 'mem' | 'disk'; op: '>' | '>='; value: number; durationSec: number }

/** 零 Token 预检门禁：支持指定在某台目标设备或全部领地设备上执行 */
export interface FlowPreflightGate {
  target: 'all_scoped_devices' | 'any_scoped_device' | { deviceId: string }
  requireGitChangesSinceLastRun?: boolean
  command?: string // 仅用户确认/审批后写入，环境变量脱敏
  commandTriggerOn?: 'non_zero' | 'zero'
  timeoutMs?: number
}

/** Flow 步骤：支持跨机并行派发、单机命令/探查、Bot 汇总分析与条件分支 */
export type FlowStep =
  | {
      id: string
      kind: 'dispatch_task' // 在领地内指定设备/项目派发编码或巡检 Task
      target: { deviceId: string; projectPath?: string } | { tag: string }
      mode: 'readonly_scout' | 'worktree_task'
      engine: 'codex' | 'opencode' | 'agy' | 'dsh' | 'omo'
      model?: string
      promptTemplate: string // 支持 {{prev.stepId.summary}} 变量引用
      parallel?: boolean // 当 target 匹配多台设备/项目时并行扇出
    }
  | {
      id: string
      kind: 'remote_check' // 零 Token 轻量跨机命令探查（经 exec.start）
      target: { deviceId: string } | { tag: string }
      command: string
      timeoutMs?: number
    }
  | {
      id: string
      kind: 'bot_synthesize' // 由所属 Scenario Bot LLM 汇总前序步骤结果并产出结构化结论
      promptTemplate: string
      outputSchema: 'report' | 'findings' | 'decision_request'
    }

/** 最小打扰门禁（Attention Gate） */
export interface FlowAttentionGate {
  /** 仅当结论严重度达到阈值，或产出待审发现/决策时才在对话流高亮并通知用户 */
  notifyWhen: 'always' | 'on_anomaly_or_finding' | 'on_failure_only' | 'never_silent_log'
  minSeverity?: 'low' | 'medium' | 'high' | 'critical'
  /** 相同指纹（fingerprint）在冷却期内不重复打扰 */
  dedupeCooldownMinutes?: number
  /** 静默产出是否写入 Bot memory / archive-digest 供后续回忆 */
  recordDigestOnSilent?: boolean
}

export interface ScenarioFlow {
  id: string
  botId: string // 所属 Scenario Bot 或 Starhive Bot
  name: string
  description: string
  enabled: boolean
  trigger: FlowTrigger
  preflight?: FlowPreflightGate
  steps: FlowStep[]
  attentionGate: FlowAttentionGate
  guardrails: { maxConcurrent: number; maxConsecutiveFailures: number; timeoutMs: number }
  createdBy: 'user' | 'bot_conversation' | 'cron_migration'
  version: number
  updatedAt: number
}
```

### 4.2 与现有 Cron / Proposal / Confirmation 的平滑整合

- **向后兼容映射**：现有 `CronJob`（`packages/protocol/src/cron.ts`）本质上是「`steps.length === 1`（`dispatch_task`）+ 固定本机目标 + `attentionGate` 按 `action.mode` 映射」的特例。Phase 3 升级时：
  - `CronScheduler` 重构为 `ScenarioFlowEngine`，读取旧 `state/cron/jobs.json` 自动映射为对应 `bot:host:<deviceId>` 下的单步 Flow，**零数据丢失**；
  - 复用 `gateRunner.ts`（脱敏环境 + 进程组超时强杀）作为 `remote_check` 与 `preflight` 执行器，并支持经 `MeshPeerRouter` 远端执行；
  - `bot_synthesize` 与 `readonly_scout` 产出的待审发现统一落盘为 `Plan Task`（复用 `FindingDedupeStore` 指纹去重与 `dismissed-findings.json` 永久忽略，并登记 `plan_approval` 待确认）；
  - 需要用户介入的阻断项直接进入该 Bot 的 `DecisionDeck` 与 `TaskConfirmationStore`。
- **防打扰闭环**：
  - 巡检正常（`on_anomaly_or_finding` 未命中异常）→ 静默归档至 `flow-runs.jsonl` 并在右侧 Flow 面板更新绿点，**不产生未读红点、不把 Bot 顶到左侧列表顶部**；
  - 发现异常或高价值问题 → 创建/复用 `Plan Task` 并挂 `plan_approval` 待确认提醒，用户审阅后可一键 `promoteWorkspace` 升维执行、外发 Staging Draft 或归档忽略同类指纹。

### 4.3 对话生成 Flow 与 Session Review 自进化闭环

1. **对话式构建（Vibe Flow Creation）**：
   - 用户直接在 `proxy-bot` 对话框说：「每天凌晨 3 点帮我检查香港和东京节点上的 sing-box 证书有效期和流量异常，有问题再叫我」。
   - `proxy-bot` 调用 `draft_flow` 工具生成结构化 `ScenarioFlow` 草案，在对话流渲染**可视化 Flow 预览卡**（触发器 → 步骤链 → 打扰门禁），用户点击「确认启用」或口头微调即持久化至 NS2 `bots.flows.<botId>` 并立即进入调度。
2. **Session Review 自进化闭环（从一次性排障沉淀为自动化 Flow）**：
   - 触发时机：复用 `HostIdleCompressor`（空闲 6 分钟后低成本后台扫描）或用户手动触发「复盘并沉淀」。
   - 机制：`SessionReviewer` 检查近期完成的对话与 Task 轨迹，识别以下两类高价值模式：
     - **知识沉淀**：新发现的运维经验、排障命令、架构约束 → 生成「更新 `memory.md`」轻量建议（或低风险自动合入并附变更摘要）；
     - **重复动作自动化**：用户反复要求 Bot 执行的跨机检查/发布前验证/日志巡检 → 通过 Bot 对话内 `draft_flow` 预览卡（`FlowDraftCard`）引导用户确认并固化为长期运行的 Scenario Flow；工程缺陷类遥测聚类则经 `FindingDedupeStore` 落盘为 `Plan Task`。

---

## 5. UI/UX 信息架构与交互原型

核心设计原则：**高阶心智入口、类 IM 零学习成本、默认隐藏底层噪音、按需下钻细节**。

### 5.1 左侧导航改造：`Scenario Bot | Host`

- **移除顶部 `任务` Tab**（原 `Sidebar.tsx` 为 `Host | 任务`），改为 **`Scenario | Host`**（默认选中 `Scenario`）：
  - **`Scenario` 视图（默认）**：
    - 顶部置顶 **`Starhive`**（创世总控 Meta-Bot，带全局健康微标），下方为所有 `Scenario Bot`，**严格按最后有意义交互时间（用户消息 / 需拍板决策 / 命中门禁的 Flow 异常）倒序排列**，呈现类 IM 列表体验；
    - 复用 `SidebarHostQueue.tsx` 的未读 `seenSeq` 追踪、1 行摘要、相对时间与状态徽标（仅展示两类核心信号：`需拍板 N` 琥珀色徽标 + `运行中 N` 轻灰呼吸点）；
    - 底部 `+ 新建场景 Bot` 按钮（支持快速表单或直接跳转 `Starhive Bot` 对话孵化）。
  - **`Host` 视图（运维兜底）**：
    - 保留物理设备清单，供查看设备在线状态、CPU/内存、进入单机 `Host Bot`、打开原始终端/文件树或触发单机升级。
- **底部功能区保持极简**：`Agent 配置`、`网络策略`、`设置`（原「添加设备」入口可保留，点击后默认引导至 `Starhive Bot` 的 Vibe Onboarding 流，并保留传统邀请码/成员包兜底入口）。

### 5.2 主工作区布局（High-Level 对话中心 + 按需右侧抽屉）

```
┌──────────────────────────┬─────────────────────────────────────────────┬──────────────────────────┐
│  Starhive          [⌘K]  │  🧭 Proxy Ops  [宿主: hk-gw · 2台设备/3项目] │ [任务(2)] [Flow(3)] [记忆] │
│ ┌──────────┬───────────┐ │  领地: hk-gw, jp-gw · sing-box, caddy       │ ──────────────────────── │
│ │ Scenario │   Host    │ ├─────────────────────────────────────────────┤ ▸ 运行中 (1)             │
│ └──────────┴───────────┘ │                                             │ ┌──────────────────────┐ │
│                          │  ┌─ 需拍板 (1) ───────────────────────────┐ │ │ ● 检查 jp-gw 证书     │ │
│  ✦ Starhive        刚刚  │  │ [提案] jp-gw 证书 5 天后到期，是否续签？│ │ │   jp-gw · worktree   │ │
│    3台在线 · 一切正常     │  │ [✓ 立即执行]  [查看详情]  [忽略7天]    │ │ │   [打开工作区] [停止] │ │
│  ──────────────────────  │  └────────────────────────────────────────┘ │ └──────────────────────┘ │
│  ● Proxy Ops      2分前  │                                             │ ▸ 最近完成 (1)           │
│    [需拍板 1] 证书续签    │  ── 03:00 Flow「每日代理巡检」命中异常 ──  │ ┌──────────────────────┐ │
│                          │                                             │ │ ✓ hk-gw 延迟诊断     │ │
│    NAS 管家       1小时前 │  🧭 Proxy Ops:                             │ │   PR #42 · CI ✓      │ │
│    磁盘 68% · 巡检正常    │  凌晨巡检发现 jp-gw 的 TLS 证书将于 5 天后  │ │   [查看改动] [归档]   │ │
│                          │  到期，hk-gw 状态正常。已为你起草续签方案：  │ └──────────────────────┘ │
│    Starhive 开发   昨天  │                                             │                          │
│    PR #108 已合并        │  ┌─ Task 卡片 (DelegationToolCard) ───────┐ │ ──────────────────────── │
│                          │  │ ⚡ [jp-gw] caddy-infra · 证书预检       │ │ 同领地协作提示：          │
│                          │  │ 状态: 已完成 · 耗时 18s · 只读探查      │ │ • nas-bot 无活跃写锁   │
│                          │  │ [展开摘要]  [进入项目工作区 ↗]          │ │                          │
│  ──────────────────────  │  └────────────────────────────────────────┘ │                          │
│  [+ 新建 Scenario Bot]   │                                             │                          │
│  Agent · 网络 · 设置     │  ┌────────────────────────────────────────┐ │                          │
│                          │  │ 给 Proxy Ops 发消息，或 /flow 创建流程… │ │                          │
│                          │  │ [模型: 默认]            [发送 ↵]       │ │                          │
│                          │  └────────────────────────────────────────┘ │                          │
└──────────────────────────┴─────────────────────────────────────────────┴──────────────────────────┘
```

### 5.3 Task 退居二线的 3 层渐进披露与高阶管理端路由

- **高阶管理端透明接入**：Web UI 仅在 `root` / `trusted` 设备开启；无论某 Scenario Bot 的宿主是 `root`、`trusted` 还是 `untrusted`（如 `ivo-wsl` 上的 `ivo-dev-bot`），UI 都以完全一致的交互体验通过 `web-server → MeshPeerRouter` 1 跳 mTLS 直连对应 `hostDeviceId`；创建或编辑 Scenario Bot 时，表单支持选择「宿主设备（`hostDeviceId`）」与「领地范围（设备/项目/标签）」。
- **3 层渐进披露**：
  1. **L1 对话流内联状态卡（默认可见）**：复用并增强 `DelegationToolCard`，Bot 派发跨机任务后在对话流中直接展示「设备 · 项目 · 状态 · PR/CI 徽标 · 一句话结果」；同类高频系统事件折叠进 `ActivityStrip`。
  2. **L2 右侧上下文抽屉（默认折叠或窄栏，按需切换）**：整合原 `HostWorkspaceRightPane`，提供 3 个精简 Tab：
     - **`任务`**：当前 Bot 领地内的活跃/近期任务列表（附带同领地其他 Bot 的并发锁提示）；
     - **`Flow`**：该 Bot 挂载的 Scenario Flow 列表（开关、立即运行、最近执行日志与静默跳过统计）；
     - **`领地与记忆`**：宿主设备（`hostDeviceId`）展示/迁移、设备/项目/标签配置编辑、`memory.md` 查看与编辑、DCP 上下文压缩。
  3. **L3 深度编码工作区（按需下钻）**：点击任意 Task 卡片上的「进入项目工作区 ↗」，无缝切换到现有 `ProjectWorkspace`（Monaco 编辑器 + Diff + Worktree 隔离终端 + 底层 Agent 对话），顶部带面包屑「`← 返回 Proxy Ops`」，解决完底层细节一键回到高阶场景视角。

---

## 6. Vibe Onboarding 端到端流程

将「安装集群 → 纳管机器 → 盘点项目 → 建立日常场景治理」全链路收口到创世总控 **`Starhive Bot`** 的自然语言对话流中：

```mermaid
flowchart LR
    A["1. Root 安装启动"] --> B["2. 首次打开 Web UI\n直达 Starhive Bot"]
    B --> C["3. 用户口述/粘贴 SSH\n纳管目标机器"]
    C --> D["4. Starhive Bot 自动探测\nOS/Tailnet/目录并预检"]
    D --> E["5. 用户一键确认\n自动生成 Member Bundle 并部署"]
    E --> F["6. 新节点 mTLS 上线\n自动盘点项目与服务"]
    F --> G["7. 智能推荐并一键孵化\nScenario Bot + 初始 Flow"]
```

### 详细 6 步体验流

1. **Step 1：Root 节点初始化自动创世**
   - 执行 `starhive-broker workspace init` 启动 Root 节点时，系统自动在 NS2 写入 `bot:starhive`（`kind: 'starhive'`，`scope: { mode: 'cluster' }`），并开启本地 Web UI（`:8443` 或 Tailnet 地址）。
2. **Step 2：首次打开 UI，零空白页冷启动**
   - 用户登录 Web UI，左侧默认选中 `Scenario → ✦ Starhive`。`Starhive Bot` 主动展示简洁欢迎卡片（当前 Root 硬件/项目概况 + 3 个快捷引导：「纳管一台新机器」「把本机项目分组建场景 Bot」「配置模型与 API Key」）。
3. **Step 3：对话式提交目标机器（SSH Vibe Onboarding）**
   - 用户直接输入：「帮我把家里的 NAS 加进来，`ssh root@192.168.1.50`，还有香港的代理机 `ssh ubuntu@hk.example.com`」。
   - 若本机无免密密钥，`Starhive Bot` 弹出安全临时凭据输入卡（走内存态一次性 `SSH_ASKPASS` / 临时密钥，**绝不写入 transcript.jsonl 与磁盘**）。
4. **Step 4：只读探测与方案确认（Safety Gate）**
   - `Starhive Bot` 在 Root 的 `device-workspace` 中调用专属 `probe_remote_node`（或受控设备任务），通过 SSH 只读探测远端 OS/架构（`linux-x64` / `darwin-arm64`）、是否已有 Tailscale、磁盘空间以及常见项目/Docker 目录。
   - 向用户呈现一张结构化 **Onboarding 确认卡**（目标主机、拟分配角色默认 `untrusted`、安装方式、是否接入 Tailnet），用户点一次「确认纳管」。
5. **Step 5：自动签发 Member Bundle + 远程幂等部署**
   - `Starhive Bot` 调用内置工具 `export_member_bundle`（复用 `packages/broker/src/workspace/memberBundle.ts`），在 Root 签发 `0600` 一次性成员包；
   - 经 SSH 将签名安装包（或 `join.sh`）与成员包传输至远端并执行 `workspace apply-bundle`（远端 `untrusted` 节点默认禁开 Web UI 与本地跨机控制入口）+ 注册 `systemd`/`LaunchDaemon` 服务，传输完成后立即清理远端临时 bundle 文件；
   - 新节点经 `:8445` mTLS 自动连回 Root，对话流内的节点卡片实时变为「🟢 已在线」。
6. **Step 6：自动项目盘点与一键孵化 Scenario Bot**
   - 新节点上线后，`Starhive Bot` 自动调用远端只读盘点（扫描 git 仓库、compose/systemd 服务），向用户提议并推荐最优宿主（就近宿主在对应机器上）：
     - 「在 `nas` 上发现了 `docker-compose`、`backup-scripts`；在 `hk-gw` 上发现了 `sing-box`、`caddy`。建议为你孵化两个场景 Bot：
       1. **NAS 管家**（宿主：`nas`，领地：`nas` 全部项目，附带每日磁盘与容器健康 Flow）
       2. **Proxy Ops**（宿主：`hk-gw`，领地：`hk-gw` + `nas/proxy-sync`，附带证书与延迟巡检 Flow）
       是否一键创建？」
   - 用户点击「一键孵化」，`Starhive Bot` 批量调用 `create_bot` + `upsert_flow`，左侧 Scenario 列表即时出现新 Bot，用户即刻进入场景化工作流。

---

## 7. 分阶段落地路线图与风险评估

严格遵循「小步快跑、每期可独立验证并合入、控制单 PR 体量」原则，将整体架构拆分为 **4 个可独立交付的 Phase**：

### Phase 1：安全边界重构与统一 Bot 底座（协议 + Broker 核心）
- **范围**：
  1. **高阶管理端隔离与受控 Bot 横向鉴权**：
     - `packages/broker/src/mesh/localWeb.ts`、`controlSocket.ts` & `packages/web-server/src/server.ts`：彻底禁止 `untrusted` 节点启动 Web UI、登录管理端或通过本地 CLI/API 主动调起其他 Peer/Bot；
     - `packages/broker/src/mesh/peerAuthz.ts`：实现基于 NS2 签名 `bots.registry` 的四步强校验（放行合法 `callerBotId` 在领地内的工作面横向 RPC；拒绝一切无 Bot 裸横向调用、冒充 `hostDeviceId`、越出 `scope` 及 `ADMIN_ONLY_OPS`）。
  2. **统一 Bot Schema 与 NS2 注册表**：在 `packages/protocol/src/bot.ts` 定义 `BotDefinition`（含必填 `hostDeviceId`）/ `BotScope` / `bot.*` RPC 协议；NS2 新增 `bots.registry` / `bots.tags` / `bots.memory.<botId>`。
  3. **多实例 `BotManager` 重构**：将 `HostAgentManager` / `HostAgentStore` 泛化为支持多 `botId` 实例的 `BotManager`（每个 Broker 仅加载并运行 `hostDeviceId === selfDeviceId` 的 Bot，保留 `bot:host:<deviceId>` 自动映射与旧 `device:self` 无缝迁移；Root 自动创世 `bot:starhive`）。
  4. **Task 归属扩展**：在 Task `meta.json` 与 `hostAgent.remote.v1` 中透传 `orchestrator.botId` / `botName` 与 `callerBotId`。
- **核心改动模块**：`packages/protocol/src/{bot.ts,hostAgentRemote.ts,ops/*}`、`packages/broker/src/{mesh/peerAuthz.ts,mesh/localWeb.ts,mesh/controlSocket.ts,hostAgent/*,chat/subtaskIpc.ts}`、`packages/web-server/src/{server.ts,ui/dispatch.ts}`。
- **验收标准**：
  - `pnpm verify` 全绿；
  - 集成测试验证：① `untrusted` 节点无法启动本地 Web、本地 CLI/API 无法主动发起跨机控制；② 宿主在 `untrusted` 上的合法 Scenario Bot 携带 `callerBotId` 可在其 `scope` 内成功横向调用其他 Peer；③ 无 `callerBotId` 的裸横向调用、伪造 `callerBotId`、越出 `scope` 目标以及任何 `ADMIN_ONLY_OPS` 均返回 `403/UNAUTHORIZED`；
  - Root 初始化自动生成 `bot:starhive`，支持在 `root`/`trusted`/`untrusted` 任意节点上创建自定义 `scenario` Bot 并跨 2 台设备并行派发重叠领地任务且 `inplace` 锁冲突提示清晰。

### Phase 2：极简 UI 入口与高阶管理端路由（Web + BFF）
- **范围**：
  1. **左侧导航切换为 `Scenario | Host`**：改造 `Sidebar.tsx` 与状态 Store（`ActiveSelection` 新增 `{ type: 'bot'; botId: string }`），默认展示 `Scenario` 列表（置顶 `Starhive`，其余按最后交互时间倒序），隐藏原 `任务` Tab。
  2. **Scenario Bot 工作台**：复用 `UnifiedChatSurface`、`DelegationToolCard`、`DecisionDeck`、`ActivityStrip` 构建 `BotWorkspace`，支持右侧按需抽屉（`任务` / `Flow` / `领地与记忆`）及一键下钻 `ProjectWorkspace` 并带返回面包屑。
  3. **跨宿主透明路由**：`web-server`（仅运行于 `root`/`trusted`）根据 NS2 `bots.registry` 的 `hostDeviceId` 将 `bot.*` WS RPC 与 `bot.event` 订阅透明路由至对应宿主（含 `untrusted` 宿主），支持宿主离线状态展示。
  4. **Bot 创建/宿主与领地编辑浮层**：支持选择宿主设备（`hostDeviceId`）、设备/项目/标签领地，展示领地重叠提示，并支持将 Bot 迁移至新宿主。
- **核心改动模块**：`packages/web-server/src/ui/{hub,dispatch}.ts`、`packages/web/src/{state/workspace/*,components/Sidebar.tsx,components/sidebar/*,components/bot/*}`。
- **验收标准**：
  - `pnpm verify` 全绿；
  - Playwright 真机 E2E 截图验收：`Scenario | Host` 切换、IM 倒序排序与未读红点、通过 Root/Trusted UI 与宿主在 `untrusted` 上的 Scenario Bot 无缝对话、对话流内联 Task 卡片、右侧抽屉展开与下钻返回主路径全通。

### Phase 3：Vibe Flow 引擎与 Session Review 自进化闭环
- **范围**：
  1. **Flow 协议与调度引擎**：在 `packages/protocol/src/flow.ts` 定义 `ScenarioFlow`；将 `CronScheduler` 演进为 `ScenarioFlowEngine`，支持跨机 `remote_check` / `dispatch_task`（含并行扇出）/ `bot_synthesize` 与 `AttentionGate` 静默降噪。
  2. **旧 Cron 无缝迁移**：自动将既有 `state/cron/jobs.json` 映射为对应 `host` Bot 的单步 Flow。
  3. **对话式 Flow 构建与自进化**：为 Bot 注入 `draft_flow` / `upsert_flow` / `run_flow_now` 控制面工具；在 `HostIdleCompressor` 周期内增加 `SessionReviewer`，支持自动提议 `memory.md` 更新与重复模式 Flow 提案。
  4. **内置 Skill 与文档同步**：新增/更新 `packages/protocol/src/systemSkills/` 与 `docs/ops.md`。
- **核心改动模块**：`packages/protocol/src/{flow.ts,systemSkills/*}`、`packages/broker/src/{cron/*,hostAgent/idleCompression.ts,bot/*}`、`packages/web/src/components/bot/FlowPanel.tsx`。
- **验收标准**：
  - 跨 2 台节点的多步 Flow（预检 → 并行探查 → 汇总）端到端跑通；
  - 正常巡检零未读打扰，异常巡检生成 Decision Card 且同指纹冷却期内不重复刷屏；
  - Playwright 验收对话式 Flow 预览卡一键启用流程。

### Phase 4：Vibe Onboarding（创世 `Starhive Bot` 完整闭环）
- **范围**：
  1. **`Starhive Bot` 专属工具集**：`probe_remote_node`（只读 SSH 探测）、`onboard_remote_node`（自动 `export-member` + SSH 部署 + `apply-bundle` + 清理临时凭据）、`discover_node_projects`、`incubate_scenario_bots`。
  2. **安全临时凭据输入卡**：Web UI 新增一次性密码/私钥输入交互卡（内存态直传 Root，严格零落盘、零日志回显）。
  3. **首次冷启动引导与一键孵化体验**：Root 首次打开直接进入 `Starhive Bot` 引导对话流，完成从 0 到多机 Scenario Bot 集群的闭环。
- **核心改动模块**：`packages/broker/src/bot/starhiveTools.ts`、`packages/broker/src/workspace/memberBundle.ts`、`packages/web/src/components/bot/OnboardingCards.tsx`。
- **验收标准**：
  - 在隔离测试环境（双容器/双 loopback SSH）验证从 Root 初始化 → 对话纳管新节点 → 自动盘点项目 → 一键孵化 Scenario Bot 全链路；
  - 审计确认 `transcript.jsonl` 与所有日志文件零 SSH 密码/私钥/Bundle 残留。

### 7.1 兼容性与风险评估

| 风险项 | 影响等级 | 缓解与兜底策略 |
|---|---|---|
| **安全边界重构破坏现有测试或旧版节点** | 高 | ① 协议层通过新特性位 `bot.v1` / `botAuthz.v1` 渐进协商；② Phase 1 同步审计并更新所有依赖 `untrusted` Web UI 或无 Bot 裸横向调用的既有单测/E2E；③ 明确文档告知 `untrusted` 节点升级后不再提供本地 Web 与本地跨机控制入口。 |
| **`untrusted` 宿主离线导致其承载的 Scenario Bot 暂不可用** | 中 | Bot 定义、Flow 与 `memory.md` 均通过 NS2 实时同步；宿主离线时左侧列表明确标灰「宿主离线」，用户可查看历史摘要，或在 `root`/`trusted` 管理端一键修改 `hostDeviceId` 迁移至其他在线宿主续跑。 |
| **`untrusted` 宿主失陷时的爆炸半径控制** | 高 | ① NS2 签名注册表强制将横向调用锁死在该 Bot 声明的 `scope` 与工作面 RPC 白名单内，绝对禁止 `ADMIN_ONLY_OPS` 与 NS1/NS2 写操作；② 一旦发现异常，`root`/`trusted` 可一键吊销该节点（NS1 epoch 递增立即断连并使密钥失效）或清空其 Bot `scope`。 |
| **多 Bot 重叠领地导致并发写冲突或重复派单** | 中 | ① Git 项目默认 Worktree 隔离；② 非 Git 项目由 `workspaceLease.ts` 硬互斥并返回占用方 `botName`；③ Layer 2 状态板交叉展示同领地其他 Bot 的活跃写任务，从提示词层避免重复派单。 |
| **Flow 误触发导致 Token 飙升或告警疲劳** | 中 | ① 默认强制启用零 Token `preflight` 门禁与 `guardrails`（并发上限 + 连续失败自动暂停）；② `AttentionGate` 默认 `on_anomaly_or_finding` + 指纹冷却期；③ 所有由 Bot 起草的含 `command` 的 Flow 必须经 `root`/`trusted` 显式确认卡批准并签名写入 NS2 后方可生效。 |
| **Vibe Onboarding 期间 SSH 凭据泄露风险** | 高 | SSH 密码/临时私钥仅走内存态 IPC + 一次性 `SSH_ASKPASS` 管道，严禁作为工具参数回传给 LLM 或写入 `transcript.jsonl`；远程 `member-bundle.json` 导入后立即 `shred/rm` 清理。 |
