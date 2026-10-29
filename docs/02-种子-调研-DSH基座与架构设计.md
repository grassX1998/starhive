# starhive 种子文档 02：DSH 基座调研与整体架构建议

> 来源：debugger 调研代理，2026-10-29。调研基准：DSH 源码提交 `f3803c96974ad4a94195fb97e5c637e9c2a3afe3`（包版本 0.2.2-alpha.2，官方标注 developer preview）。【事实】= 已读官方文档/源码；【设计】= 针对需求的方案；【未查证】= 无实现证据。
> 全部来源 URL 见文末 Sources。

## 结论摘要

**建议将 starhive 建成一组 DSH Cordis 插件，而不是重新开发一个独立 agent harness。** 产品形态是一个专用 Web 工作台，底层分为控制端、设备执行节点和独立凭证保管服务。

DSH 已具备的基础能力：原生 Web、插件化 UI、agent preset、Skill、MCP、会话持久化、headless、SDK、模型适配和定时提醒。以下能力**不能**直接视为现成可用：

1. **跨设备持续指挥与完整对话可见性**：原生子 agent 的续聊、驻留和所有权图主要限于同一进程；外部 agent provider 的能力更有限。
2. **可恢复的 Flow 执行**：默认 jobs 不恢复执行；原生 schedule 负责定时向会话投递消息，不等于可靠工作流引擎。
3. **真正的凭证隔离**：默认凭据文件是明文 YAML，官方明确说明它不能隔离同一 OS 用户下的 agent 工具进程。
4. **用户指定的完整页面布局**：可以通过插件重新组合，但不能仅靠给现有侧栏加几个标签页完成。
5. **所有图标统一入口**：DSH 已有产品图标 sprite，但没有覆盖文件类型、插件、品牌等全部图标。

**最小正确方向：复用 DSH 的运行与扩展能力，自建 starhive 的业务状态、跨设备协议、Flow 状态机、Review、Memory 和 Vault 边界。**

---

# Part 1：技术基座调研

## 1. DSH 插件如何定义、装配与运行

### 1.1 插件系统是 Cordis

【事实】DSH 的模型适配器、工具注册、会话日志、agent loop 和 Web 功能都通过插件组合（"everything-is-a-plugin"）。

| 项目 | 机制 | 来源 |
|---|---|---|
| 插件入口 | 导出 `name`、可选 `inject`、`apply(ctx, config)`；也支持对象插件与 `Service` 子类 | [S2] |
| 配置 Schema | 导出 `Config` 类型及同名 Schema（官方教程用 Schemastery） | [S2] |
| 服务依赖 | `inject` 声明；依赖就绪后激活 | [S2] |
| 生命周期 | `ctx.on()`、`ctx.effect()`；effect 返回 disposer | [S2] |
| 热替换 | 配置变化卸载旧实例、加载新实例 | [S2] |
| 分发清单 | `package.json` 的 `dsh.bundle.patch` | [S1] |
| 浏览器入口 | `dsh.client` 声明 `platform: 'web'`，`exports["./client"]` | [S3] |
| 组合单位 | 命名 profile（`$DSH_HOME/profiles/<name>/`，`package.json` + `cordis.patch.yml`） | [S6] |

【事实】配置叠加顺序：**profile 的有序 bundles → profile patch → home patch → 命令行 `--patch`**。Patch 覆盖可能替换整条配置，不是简单递归合并。

【设计】starhive 应发布自己的 bundle/profile 并锁定经验证的 DSH 版本；不修改 DSH 核心；Flow 临时配置不写进所有会话共用的 profile。

### 1.2 插件能力面

| 能力 | 入口 | 对 starhive 的意义 |
|---|---|---|
| UI 扩展 | 浏览器 Cordis、React、`ctx.slots.register()`、`ctx.remote.*` | 页面、对话扩展、管理入口 |
| HTTP/WS 服务 | **`ctx.webServer`**（`register()`、`registerUpgrade()`） | 插件提供接口与连接 |
| 出站 Web | `ctx.web.search()`、`ctx.web.fetch()`（不是 Web 服务器） | 搜索/抓取缝 |
| 人类命令 | `ctx.commands.register()` | `/review`、`/todo` 等 |
| 模型工具 | `ctx.tools.register()` | 主 agent 的派单/查询/记忆检索工具 |
| 业务存储 | `ctx.storageDomain`（JSON/SQLite backend；**无跨表事务**） | 业务状态（需自建事务层） |
| 会话管理 | Session、持久化接缝、Session Controller | 创建、恢复、历史、实时跟随 |
| 进程 | `ctx.subprocess.spawn()` | 设备 runner 基础 |
| 长任务 | `ctx.jobs`（**当前进程内，不恢复**） | 不够用，Flow 自建 |
| 定时 | schedule 插件（持久 cron/日历，向原会话投递消息） | 提醒类可用 |
| 凭据 | `ctx.credentials`（可替换后端；默认明文 YAML） | Vault 自建 |

**边界：Cordis 插件依赖、agent preset 和工具可见性都不等于 OS 安全隔离。**

## 2. Web、headless、SDK 与外部会话驱动

| 模式 | 行为 | 用途 |
|---|---|---|
| `dsh web` | 原生 Web，默认 127.0.0.1:3080 | starhive 首选 Web 基础 |
| `dsh --profile headless "job"` | 一次持久化会话，输出后退出 | 批处理 |
| `dsh --profile sdk` | JSON-RPC over stdio | 本机程序驱动 |
| TypeScript SDK | `DeepSeekHarness`、`run()`、`resumeSession()`；**默认拉起本地子进程**，不是远程 HTTP 客户端 | 本地运行适配器 |
| Python SDK | 官方提供 | 量化侧接入选项 |
| ACP profile | 自动化协议入口 | 特定客户端集成 |

【事实】DSH Gateway 提供 Host—Client RPC 和流，但没有完整的多设备注册、调度、租约、持久消息联邦；流重连不自动拥有业务重放语义。[S19]

【事实】原生 Web 有启动令牌、签名 cookie、Host/Origin 校验、TLS；`--public-url` 只是展示 URL 不是授权。starhive 仍需自己的用户/设备/资源权限与审计。[S18]

## 3. Session / transcript 落盘与归档

【事实】默认 `$DSH_HOME`（或 `~/.dsh`）；会话根目录 `dshHomePath('sessions')`：

```text
$DSH_HOME/sessions/--<normalized-cwd>--/<encoded-session-id>/
  session.vN.jsonl.zstd    # 追加式事件日志，zstd 帧带校验和
  session.lock             # 同一会话单一 writer
```

- `compression: none` 时为普通 JSONL；历史格式迁移保留旧代文件；**不应由 starhive 追加或改写这些日志**。
- 已确认文档漂移：README 示例仍写 `v3/current`，源码 `SESSION_FORMAT_VERSION = 4`（packages/core/session/src/types.ts:90）——不要硬编码格式。
- 「归档」主要是 Workspace 状态：活动 turn、subagent、job、schedule 会影响归档准入。

【设计】后台记忆整理应读取「已归档且已稳定」的日志快照，记录读取到的 revision/事件水位，不能只监听一次 archive 事件就立即总结。

## 4. Agent、Skill、MCP 的定义方式

### 4.1 概念要分开

| 概念 | 含义 |
|---|---|
| Agent | 活跃执行实体 |
| Session | 持久化会话及事件历史 |
| Agent preset | persona、工具、Skill、MCP 等插件组合（Cordis 行定义，`config.id` + `config.plugins`） |
| Activation | 一次受管子 agent 执行及其结果、释放生命周期 |

【事实】Registry 不扫描 agent 目录、不接受 preset 路径作为定义身份——不能套用 `.claude/agents/` 约定。运行中的 Agent 固定到其 preset revision；进程重启后恢复的是该 preset ID 的当前定义。[S8][S10]

【设计】Flow 必须保存 AgentDefinition 的版本与实际配置快照，不能只记录可变的 preset ID。

### 4.2 原生子 agent 不足以满足跨设备要求

【事实】本地 `spawn`/`fork` 支持续聊；`sendMessage()` 面向相邻本地父子；驻留和所有权图不跨两个 Harness 进程；没有持久 parent mailbox；已接收未落盘的消息崩溃后可能丢失。外部 Claude Code provider 是一次 activation 执行，不支持后续输入或恢复。[S8][S9]

**结论：需求 1 必须新增 starhive 的跨设备会话与消息层。**

### 4.3 Skill

【事实】`<name>/SKILL.md` 或 `<name>.md`；发现范围：`<projectRoot>/.dsh/skills`、`.agents/skills`、自定义目录、`$DSH_HOME/skills`、用户 agents skills、bundled skills。`disable-model-invocation: true` 禁止模型自动调用。正文按需读取。[S11]

### 4.4 MCP

【事实】每个 server 一条 `@deepseek-ai/dsh-mcp-client` 配置：stdio（`command/args/env/cwd`）或 Streamable HTTP（`url/headers`）；工具名 `mcp__<serverName>__<tool>`。MCP prompts、资源订阅不能视为完整支持。[S12]

## 5. magpie 接入判断

【事实】DSH 自定义模型 API 支持 `anthropic-messages`，可手动配置模型 ID、base URL 和凭据引用。[S22]

【设计】路由用法：`group/main`=主 agent/架构判断/数据边界与时间序列纪律的量化任务；`group/flash`=封闭搜索/提取/格式化/有验证回路的简单生成；`group/debugger`=根因诊断。

【未查证】DSH 侧对含斜杠模型 ID（`group/main`）的传递需实测；streaming、工具参数、取消、usage 字段需联调。

## 6. 调度、jobs 与可靠 Flow 的差距

| 能力 | 已实现 | 不能直接推导 |
|---|---|---|
| schedule | 持久规则（after/at/周期/cron，IANA 时区），重启后重新评估，向原 Session 投递 user 消息 | Flow 状态机、每步验收、跨设备租约；消息已投递≠模型已执行 |
| jobs-local | 当前进程内任务状态、输出、取消 | 重启后继续执行、排队重试、持久 DAG |

【设计】原生 schedule 保留给「提醒我继续某个会话」；starhive Flow 自建持久触发记录、Run/Step 状态、重试、租约、幂等和人工批准节点。不要用主 agent 充当调度器。

## 7. 凭证存储的真实边界

【事实】默认 `dsh-credentials-local`：`$DSH_HOME/.credentials.yaml`，版本化明文 YAML，POSIX 仅所有者可读；值优先于环境变量；**同 UID 的 agent 工具进程仍可读取**。`ctx.credentials` 是可替换服务接缝，但未查到官方通用外部 Vault 后端。[S17]

【设计】「项目拥有所有资源权限」应落实为：控制面受用户委托管理全部凭证；每次任务只取得完成该任务所需的使用权限。不应变成「每个 agent 都能读取所有密钥明文」。

## 8. 插件生态盘点

| 项目 | 作用 | 复用建议 |
|---|---|---|
| `omdsh-dev/DSH-better-sidebar` | 文件编辑、Git、侧对话、子 agent 展示、第三方 tab/viewer 注册 | 复用交互与扩展思路，不绑死布局 |
| `csyangwen/dsh-memory-evolve` | 跨会话记忆、分支信息、回合评审、待办、协作、同步 | 参考价值高，但与 starhive Memory/Todo/Review 重叠，未证实满足 archive-only 整理 |
| `Edge-Echo/dsh-mcp-bridge` | MCP 配置集合、安装、校验、连通性诊断 | 借用 catalog/诊断设计 |
| `liiiubai/dsh-mcp-bridge` | 把 DSH 工具暴露为 MCP 服务（默认只读白名单） | 方向是外部调用 DSH |
| `nuomisp/dsh-mcp-bridge` | 外部 MCP 客户端向 DSH 子 agent 派单并查询 | 参考异步任务接口 |
| `zhu1090093659/dsh-web` | 挂在官方 Web 上的插件和主题集合 | 不是独立 Web 后端 |
| `Fishquito7/dsh-skill-mcp-panel` | Skill 导入/启停、MCP 管理、连接测试、OAuth | 参考管理交互；令牌写回配置不满足 Vault 边界 |

【设计】首期优先官方能力，社区插件逐个验证；不要同时引入几套各自拥有待办、记忆和调度数据库的大插件。

## 9. 参考项目

### 9.1 youdid.wtf（still.fail）
Agents（在自己电脑运行 agent CLI，网页等入口指挥）/ Resources（CPU、内存、磁盘、文件汇总，按负载排队）/ Keys（集中管理订阅 profile 与 API key，安全模式涉及人类授权）。部署形态：本地 station（agent runtimes、jobs、files、vault）+ 云端账号/中继 + 客户端。Vault 区分默认未加锁模式与加密安全模式，也承认同系统用户下环境变量注入无法阻止有意窃取。[R1][R2][R3]

【设计】吸收三个管理域，无需为家庭内网首版复制整套云端中继。

### 9.2 B 站视频与淋雨家工作台
视频主题是 DSH 记忆机制与控制电脑，**视频具体实现未查证**（无字幕稿）。关联公开仓库（mashanglinyu/luanyujia-workbench）明确写出：
- 短规则注入层、场景私有记忆、共享台账/索引、按需读取细则；
- 一个事实只保留一个真源，其他位置放指针；
- 交接摘要回答身份、进度、下一步、卡点；
- 派单必须有判据、结果位置和回执；已投递、未回执、已回执分开管理；
- 历史归档与聊天全文不直接混入长期记忆。[R5][R6]

【设计】吸收「事实唯一、交接简短、派单有回执、结果有证据」；关系图做展示层，不从图数据库开始。

---

# Part 2：架构设计（以下命名均为 starhive 拟定义，不是 DSH 已有 API）

## 10. 部署：控制端、设备节点、Vault 分离

| 单元 | 初期位置 | 职责 |
|---|---|---|
| `starhive-control` | 当前 Ubuntu 主机 | Web、设备注册、业务数据、任务路由、Flow、Todo、Review、Memory |
| `starhive-node` | 当前主机及接入的其他机器 | 本机会话、外部 agent、命令/MCP 执行、资源上报、事件缓冲 |
| Vault broker | 初期当前主机，**独立进程与服务身份** | 凭证保管、授权、使用、审计 |
| magpie | gomami | 模型路由，不承担设备调度 |
| NAS | 初期作为 Resource | 存储、订阅、备份；能否部署 node 另行确认 |

主 agent 可运行在控制端，默认只挂载查询、派单、读取授权信息等工具；文件/shell 操作交给 node。

网络策略：Device ID 与地址分开（IP 不是身份）；node 主动连接 control；后续 Tailscale 只是传输路径变化，不改变任务与权限模型。

## 11. 领域模型

| 实体 | 核心定义与关系 |
|---|---|
| `Device` | 稳定身份、公钥、地址集合、能力、在线状态、资源容量 |
| `Resource` | 代码库、目录、NAS 共享、服务端点、回测接口、日志/指标源 |
| `Project` | 被开发或评审的项目，关联代码资源、指标、Scenario |
| `AgentDefinition` | 版本化定义：runtime、persona、模型、工具、Skill、MCP、权限模板 |
| `AgentInstance` | 某设备上的运行实例，引用确定版本的定义 |
| `Conversation` / `SessionRef` | 平台会话身份与原生 `node/runtime/sessionId` 映射 |
| `Scenario` | 业务上下文与资源组织（正职、量化、NAS、agents 管理） |
| `FlowDefinition` | 版本化步骤、依赖、条件、重试、超时、批准与终止规则 |
| `FlowRun` / `StepAttempt` | 一次运行及步骤尝试，保存输入、输出、错误和配置快照 |
| `Task` | 可派发的执行单元，来自聊天、Todo 或 Flow |
| `Todo` | 待评估、安排或处理的事项，关联主体、来源、prompt、执行记录 |
| `ReviewDefinition` / `ReviewRun` | 目标、周期、标准、证据源与评审结果 |
| `MemoryFact` / `MemoryRevision` | 单事实及其来源、作用域、有效期、修订、替代关系 |
| `CredentialRef` / `Grant` | 凭证引用与某次使用授权，不在普通业务表保存明文 |
| `Artifact` / `Evidence` | 产物、测试结果、报告、日志片段与不可变定位信息 |
| `AuditEvent` | 谁以什么授权，对哪个资源做了什么，结果如何 |

必须坚持的关系：
1. **Scenario 与 Flow 平行，不是父子目录**；Flow 可关联多个 Scenario，每步声明实际读写的资源与授权范围。
2. **Todo 不等于 Task**：Todo 是人类决策对象；Task 是一次执行；一个 Todo 可经历多次尝试。
3. **AgentDefinition 不等于 Session**。
4. **Review 是统一业务类别，不是另一套调度引擎**：它使用 Flow/调度执行，产出 ReviewRun 和待评估 Todo。
5. **资源归属不等于授权继承**。

## 12. 模块与插件拆分

| 拟议插件/模块 | 职责 | 主要依赖 |
|---|---|---|
| `starhive-contracts` | ID、事件、接口与版本规范；纯类型/协议库 | 无 |
| `starhive-store` | 业务仓储、迁移、事务、outbox | contracts |
| `starhive-policy` | 用户、设备身份、资源授权、审批 | store |
| `starhive-vault` | 凭证引用、授权申请、broker 适配；不对模型返回明文 | policy、外部 broker |
| `starhive-devices` | 注册、心跳、能力、资源发现、连接管理 | policy、store |
| `starhive-node-runtime` | 本机任务执行、进程监督、事件缓冲 | devices、DSH 执行能力 |
| `starhive-agents` | 定义、实例、Session 映射、能力声明 | devices、store、DSH |
| `starhive-catalog` | Agent preset、Skill、MCP 的版本与安装管理 | agents、policy |
| `starhive-tasks` | 派单、消息箱、取消、回执、幂等与任务状态 | agents、devices、store |
| `starhive-scenarios` | 场景、项目、资源与上下文关系 | store、policy |
| `starhive-flow` | 触发器、Run/Step 状态机、重试、批准、非 LLM 步骤 | tasks、catalog、vault |
| `starhive-todo` | 待办、主体筛选、prompt、派发和人工决策 | tasks、store |
| `starhive-review` | Review 定义、证据采集、评审结果、Todo 去重 | flow、todo |
| `starhive-memory` | 归档整理、单事实文件、索引、检索、修订 | sessions、flow、store |
| `starhive-web-shell` | 顶部 tab、左右栏、中间上下区、导航状态 | 各业务前端服务、icons |
| `starhive-icons` | 统一图标注册、渲染、主题与安全校验 | DSH UI 基础 |
| `starhive-architecture` | 设备、agent、Flow、资源及依赖的只读视图 | 各域的投影视图 |

MVP 可用 monorepo + 少量 bundle + 多插件入口，先保证边界清楚。

依赖原则：UI 不直接写数据库或 YAML；Review 不直接改项目代码；Memory 不直接更改运行时权限；图标模块不依赖业务域；跨域状态变化通过明确接口与事务/outbox，不靠监听聊天文本猜状态。

## 13. 主 agent、子 agent 与跨设备指挥

- **两种入口，共用同一条执行链**：直接对话（选 agent → 定位 Conversation → 消息落盘 → 目标 node 投递 → 事件回传）；主 agent 中转（主 agent 调派单工具 → 创建 Task 与目标 Conversation → 执行与回执）。两者都过权限校验、消息落盘和审计。
- **「看见全部」分两层**：Web 按权限查看所有 agent 的任务、对话、工具事件、产物和错误；主 agent 查询全局目录和任务状态，按需读取某段对话，默认收结构化进度和最终回执。不把所有设备的所有 token 持续塞进主 agent 上下文。
- 持久消息字段：`messageId/taskId/conversationId/sender/recipient/correlationId/sequence/deadline/grantRef`；状态机：**已接受 → 已投递 → 执行中 → 等待批准/阻塞 → 完成/失败/取消**。「RPC 200」「消息已入 inbox」不能显示为「任务完成」。
- 至少一次传递 + `messageId` 幂等去重 + node 本地持久接收记录 + 执行租约与代次 fencing + 持久事件游标 + 断线增量补齐；不确定副作用进人工核对，不自动重跑。
- 外部 agent 必须声明能力：`supportsResume/supportsFollowup/supportsCancel/supportsTranscript/supportsToolsStream`。MVP 用原生 DSH agent 满足平台内会话控制；P1 再为外部 CLI 做独立持久适配器。

## 14. Flow：支持 LLM 与非 LLM

首批步骤类型：`agent`（指定版本 AgentDefinition）、`command`（白名单程序+明确参数）、`http`（已登记端点）、`mcp`（指定 server/tool）、`condition`、`approval`（人工批准）、`artifact`（校验/转换/登记）、`subflow`。触发器：手动、定时、Webhook、资源事件。FlowRun 保存定义版本、输入快照和使用的 agent/skill/MCP 版本。

- **通用 agent**：复用基础 preset，覆盖允许变化的模型路由、persona、工具集和资源范围。
- **完全定制 agent**：最小 DSH 组合，只挂载任务所需 MCP/工具，不默认授予 shell、全盘文件和全局凭证。
- 配置覆盖有白名单，不允许 Flow 随意改宿主加载器或安装任意插件。

量化 Flow 示例：数据版本检查 → 因子/策略生成 → 产物校验 → 回测接口 → 指标与约束评估 → 入库 → 报告/待办。生成可用 LLM；数据切分、回测、指标计算和准入条件由确定性程序执行；保存数据版本、as-of 时间、训练/验证/样本外区间、代码版本和实验 ID；自动迭代必须有次数、时间、成本和停止条件；**实盘交易不因「策略评分高」自动获得授权**。

NAS Flow 示例：订阅源检查 → 去重与规则匹配 → 生成下载任务 → 调用已有下载服务 → 结果验证 → 通知。大多数步骤无需 LLM。

## 15. 数据存储与事实来源

| 数据 | 建议存储 | 权威来源 |
|---|---|---|
| Device、Agent、Scenario、Todo、Flow 状态 | 控制端本地 SQLite，显式事务与迁移 | starhive |
| DSH 原生会话事件 | 每个 node 的 DSH session 存储 | 所属 node/DSH |
| 跨设备事件索引与展示投影 | 控制端 SQLite（可由源事件重建） | starhive |
| 大型产物、日志附件 | 本地对象目录，按 hash/ID 引用 | Artifact 记录 |
| Memory | Markdown 单事实文件与索引，数据库作可重建索引 | 版本化记忆文件 |
| 凭证 | 独立 Vault 后端 | Vault |
| 审计 | 追加式审计记录，定期独立备份 | 审计存储 |

避免：SQLite 活跃库放 NAS 网络共享；多设备同写一个 session root；中央 transcript 投影当可编辑权威日志；备份成功≠恢复可用；控制端停机时 node 可继续已授权任务但新调度暂停，恢复后对账。

## 16. Vault：管理全部资源，但不向所有 agent 发全部密钥

四层权限：用户管理权 → 控制面决策权（哪个 Task 可用哪个 CredentialRef）→ Vault 使用权（一次受限操作或短期授权）→ 执行器资源权（本次允许的目录/服务/账号/设备）。Vault broker 独立服务身份。

凭证交付优先级：代执行/代理签名 → 短期限定目标凭证 → 受限 ssh-agent/socket 句柄 → 环境变量注入（最弱，明确标记）。

后端：优先评估成熟 Vault 后端或 OS 密钥设施，不自创密码协议【未查证具体产品选型】。MVP 至少：加密静态存储；解锁密钥不与密文同存；执行进程与保管进程分离；凭证只按引用出现在 Flow/Todo/Memory；使用与拒绝均审计；轮换、撤销和恢复演练。

**必须由用户决定**：无人值守与人工解锁不能同时无条件满足——每次批准 / 预批准某类操作 / 时间窗口授权 / 长期机器身份，属于产品权限决策，不应由主 agent 自行放宽。

## 17. Memory：索引、单事实、归档整理、周期治理

每 scope（用户级 / Scenario 级 / Project 级 / Agent 专属级 / 授权共享全局）建索引与单事实文件，建议根目录 `~/.local/share/starhive/memory/`。每事实：`id/scope/type/statement/sourceRefs/observedAt/validFrom/reviewAfter/status/supersedes`；索引只写简短描述与链接。

后台整理链路：扫描已归档会话/完成任务/允许的归档资料 → 确认活动停止或取得稳定水位 → 脱敏排除凭证与噪声 → 提取候选事实附来源引用 → 与现有事实比较（新增/重复/冲突/过期/替代）→ 生成修订 → 原子写入 → 周期整理过期项和悬空引用。归档事件加速触发，周期扫描补漏。

防污染：自动提取首先是候选；用户纠正优先；冲突不覆盖走修订链；网页/仓库/工具输出是资料不是系统指令；高敏感、跨场景共享或行为约束类记忆需人工确认；归档解除后按新 revision 重新判断。周期性「记忆复核」归入 Review；「归档提取」是维护 Flow。

## 18. Review、Roadmap 与 Todo

统一 Review 类目：项目技术 review、日志与 metrics 完整度、性能回归、架构合理性、依赖与安全配置、记忆有效性、Flow 质量与失败模式。每个 ReviewDefinition 含目标、周期、证据源、检查规则、专家 agent、预算与输出 Schema。

ReviewRun 产出：检查范围、证据是否充分、已确认问题/推断/待验证项、严重度/价值/工作量、建议 Todo、与已有 Todo 的重复关系。缺日志/metrics 标记「不可评估」，不自动给健康结论。

Todo 双状态：决策（待评估/接受/拒绝/暂缓/取消）× 执行（未派发/排队/运行/阻塞/失败/待验收/完成）。用户可补充或覆盖 prompt、选 agent 与设备、设资源范围和批准策略、失败重派、标记不需要并记录原因。**「取消待办」和「终止正在执行的任务」是两个动作。Roadmap 是按目标、依赖、优先级和阶段组织的 Todo 视图，不建第二套任务库。**

## 19. Web 技术形态与布局

**推荐：DSH 原生 Web 插件 + 专用布局。** 布局插件通过 `ctx.slots.register({ name: 'root', children: … }, AppFrame)` 注册完整外壳并提供 `ctx.layout` [S4]。保留 DSH 会话、流、审批和客户端加载基础；用 `starhive-web-shell` 替换布局插件；业务页面作为客户端插件；保持 slot 契约。**不推荐首期独立 Next.js 再包一层 SDK**（重复建设认证、会话流、审批；SDK 不是现成远程后端）。

信息架构（对齐需求 6、12）：

| 区域 | 职责 |
|---|---|
| 顶部 tab | 对话、场景、Flow、架构；设备、Review、记忆、凭证等入口放主导航或管理菜单 |
| 左侧列表 | 随 tab 改变：agents/会话、场景、Flow、架构对象选择器 |
| 右侧待办 | 按当前主体过滤，可切全局；评估、派发和状态 |
| 中间上区 | 主/子 agent 对话、场景详情、Flow 配置/运行、架构视图 |
| 中间下区 | 终端、日志、错误、任务事件、信息与产物 |
| 全局状态 | 当前设备、会话、授权范围、连接状态；不可只用颜色表达 |

注意：原生 `shell.bottom` 是跨三栏底部区域，**不完全等于「中间区域下半部分」**——专用布局应把下方面板放中央列内部。设备管理页含身份、连接、资源、agent、任务、凭证引用和审计，不展示密钥明文。

图标统一模块 `starhive-icons`：图标 ID 注册、渲染入口、尺寸/主题/可访问性、fallback、受控 SVG 校验、DSH 产品图标适配。所有 starhive 页面禁止直接散落引入不同图标库。

## 20. 分期 Roadmap

### 开工前：小型技术验证（MVP 准入条件）
1. 固定 DSH 版本，加载一个最小 starhive 插件。
2. 验证 root 布局替换、客户端服务依赖和图标入口。
3. 验证 magpie 三路模型、工具流、错误和取消。
4. 验证 Session 创建、恢复、事件补读、归档读取。
5. 验证两个 node 之间派单、断线、重连和去重。
6. 验证 Vault 隔离：执行器不能直接读保管存储。

### MVP：一条可用的管理闭环
单用户 Web 工作台（指定布局）；主 agent 与原生 DSH 子 agent 对话；当前机 + 一台测试设备接入；主 agent 派单、直接对话、任务与事件可见；四个初始 Scenario；Todo 手动创建、附 prompt、派发、取消、验收；一个简单 Flow（含至少一个非 LLM 步骤）；一个项目 Review → 待评估 Todo 闭环；已归档数据 → 记忆候选 → 确认/写入索引闭环；最小安全 Vault 与授权审计；全部自研 UI 用统一图标入口。
验收重点：重启不丢 Todo/Flow 状态；重复投递不重复执行确定性步骤；凭证不进 transcript；一个 Todo 能追到执行日志和产物。

### P1：可靠自动化与完整管理
版本化 Agent/Skill/MCP 管理；Flow DAG、条件、重试、超时、批准、预算；完整 Review 类目与去重建议；Memory 冲突/替代/过期治理；外部 agent 持久适配器及能力差异展示；量化实验 Flow 与 NAS 订阅 Flow；资源限额、并发、工作目录冲突控制；凭证轮换、撤销、备份恢复演练。

### P2：规模化与增强体验
Tailscale 等跨网络接入；更细权限、多用户（如确有需求）；多控制节点/高可用（单机成为瓶颈后）；设备资源调度与更丰富架构视图；量化实验治理与趋势分析；插件市场接入、签名/来源审计与升级回滚；灾难恢复和长期审计归档。

## 21. 13 条需求逐项覆盖

| # | 架构落点 | 首期边界 |
|---|---|---|
| 1 | agents、tasks、持久消息、Session 映射、事件汇聚；直接/中转共用执行链 | MVP 完整支持原生 DSH；外部 agent 依能力分期 |
| 2 | Vault broker、CredentialRef、Grant、设备身份、审计 | 控制面管理全部，执行器不默认获得全部明文 |
| 3 | Scenario 四个初始实例 | 不是安全边界替代品 |
| 4 | 独立 FlowDefinition，多对多关联 Scenario，支持非 LLM 步骤 | MVP 简单流程，P1 完整编排 |
| 5 | 版本化 AgentDefinition、preset、runtime adapter、路由覆盖 | 覆盖单次运行，不改公共全局配置 |
| 6 | 主对话首页、管理入口、设备页、主体化 Todo | 视觉细节留 designer |
| 7 | ReviewDefinition → ReviewRun → Todo，Roadmap 为 Todo 视图 | 先覆盖一个指定项目 |
| 8 | Todo prompt、受派 agent、Task、取消与验收 | 决策取消与执行终止分离 |
| 9 | DSH profile/bundle + Cordis 插件 | Vault/数据库可外部运行，由插件适配 |
| 10 | MEMORY 索引、单事实、归档提取、周期治理 | 来源、脱敏、冲突、稳定水位不可省略 |
| 11 | 周期性评估统一 Review 类目 | 调度复用 Flow，不另建调度系统 |
| 12 | 专用 Web shell，顶部/左侧/右侧/中央上下区 | 不把原生全宽底栏误当中央下区 |
| 13 | starhive-icons，统一注册渲染及第三方适配 | 原生部分图标 sprite 不等于全部覆盖 |

## 22. 风险与开放问题

主要风险：DSH 预览版 API 漂移（锁版本+契约测试）；把 RPC 成功当任务成功（分状态）；断线盲目重试（幂等键+回执）；公共 profile 热改（版本化快照）；同 UID 保管密钥（独立服务身份）；插件供应链（白名单锁版本）；自动记忆污染（候选+人工批准）；多 agent 同改代码（worktree+写入租约）；主开发机休眠（持久队列+恢复对账）；量化自动迭代失控（数据纪律+预算+停止条件）。

最关键验证场景：投递前/后、执行中、完成回执前分别断网重启；同任务重发不产生不受控重复副作用；主 agent 与用户同时向同一 agent 发消息的排序与来源可见；取消后进程及子进程真正停止；归档时仍有活动任务；preset 升级后恢复旧 Flow 不静默变化；过期/撤销 Grant 不可继续使用且日志无密钥；第三方插件卸载后监听器确实释放；从备份实际恢复演练。

### 需要用户拍板的问题（默认建议）
1. 原生 DSH agent 优先、外部 Claude Code/Codex 完整接入后置？**建议接受**。
2. 「所有资源权限」= 控制面管理权 + agent 最小授权，不做全局无审批 root？**建议如此**。
3. 无人值守任务的凭证解锁方式（每次确认/预授权/时间窗/长期机器身份）？待定。
4. 正职工作数据允许流向 magpie 对应哪些模型路由？需按数据类别明确。待定。
5. 当前主机是否常驻？不能则控制端迁常开设备。待定。
6. 量化范围仅研究与回测、**排除自动实盘下单**？建议首期明确排除。
7. 记忆自动写入的批准级别（低风险项目事实自动；用户偏好/全局规则/跨场景需确认）？建议如括号所述。
8. NAS 的 OS/容器/执行能力（Resource 还是可部署 node 的 Device）？待确认。

---

# Sources

- [S1] 架构/README/bundle 清单：https://github.com/deepseek-ai/deepseek-harness/blob/f3803c96974ad4a94195fb97e5c637e9c2a3afe3/docs/architecture.md 、https://github.com/deepseek-ai/deepseek-harness
- [S2] 插件入门/配置与生命周期：https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/index.md 、…/config.md
- [S3] 客户端插件加载/Web Client/Web Server：…/docs/subsystems/client-modules.md 、web-client.md 、web-server.md
- [S4] 布局源码 root 注册及子 slots：packages/client/ui-layout/src/client/index.ts#L158-L190 、…/docs/subsystems/slots.md
- [S5] 主题与图标：packages/client/ui-theme/README.md
- [S6] CLI/profile/TS SDK：apps/cli/README.md 、packages/sdk/client/README.md
- [S7] JSONL 持久化/格式常量/sessions 根目录/Session Controller：packages/session/session-persistence-jsonl/README.md 、packages/core/session/src/types.ts#L90 、packages/bundle/base/cordis.patch.yml#L138-L141 、packages/api/session-controller/README.md
- [S8] Subagent 子系统及限制：docs/subsystems/subagent.md 、packages/subagent/subagent/README.md
- [S9] Claude Code provider / DSH SDK provider：packages/subagent/subagent-claude-code/README.md 、subagent-dsh-sdk/README.md
- [S10] Agent preset registry：packages/preset/agent-preset-registry/README.md
- [S11] Skills：docs/subsystems/skills.md 、packages/skill/skill-filesystem/src/index.ts#L1014-L1022
- [S12] MCP 子系统/client 配置：docs/subsystems/mcp.md 、packages/mcp/mcp-client/README.md
- [S13] Schedule：packages/schedule/schedule/README.md
- [S14] Jobs-local：packages/jobs/jobs-local/README.md
- [S15] Storage domain：packages/storage/storage-domain/README.md
- [S16] SQLite backend：packages/storage/storage-sqlite/README.md
- [S17] Credentials-local / Credentials 抽象：packages/credentials/credentials-local/README.md 、credentials/README.md
- [S18] Web 部署与认证/安全说明：docs/user/guide/public-deployments.md 、SAFETY.md
- [S19] API Gateway：packages/api/gateway/README.md
- [S20] Web 出站/Commands/Subprocess：packages/web/web/README.md 、packages/interaction/commands/README.md 、packages/subprocess/subprocess/README.md
- [S21] Workspace Controller 与归档：packages/api/workspace-controller/README.md
- [S22] 模型配置/pi-ai 适配器：docs/user/guide/providers.md 、packages/llm/llm-pi-ai/README.md
- [E1]–[E8] 插件生态：https://github.com/topics/dsh-plugin 、https://dsh-plugin.github.io/directory.html 、https://github.com/omdsh-dev/DSH-better-sidebar 、https://github.com/csyangwen/dsh-memory-evolve 、https://github.com/Edge-Echo/dsh-mcp-bridge 、https://github.com/liiiubai/dsh-mcp-bridge 、https://github.com/nuomisp/dsh-mcp-bridge 、https://github.com/zhu1090093659/dsh-web 、https://github.com/Fishquito7/dsh-skill-mcp-panel
- [R1]–[R3] youdid.wtf/still.fail/Vault 设计：https://youdid.wtf/ 、https://github.com/AFK-surf/still.fail 、…/docs/vault.md
- [R4]–[R6] 视频与淋雨家工作台：https://www.bilibili.com/video/BV1o4xg6RE9m/ 、https://linyujia.me/ 、https://github.com/mashanglinyu/luanyujia-workbench （总纲.md、00-核心机制/二-记忆机制.md、四-派单机制.md）
- [R7] Claude Code 官方记忆文档：https://code.claude.com/docs/en/memory
