# starhive 09 · 主 agent 指挥接口（工具面）

> ⚠️ **v1 冻结档案**（2026-10-29）：本篇设计决策已被 [20-总纲v2](20-总纲v2.md) 与 [21-插件与模块机制](21-插件与模块机制.md) 取代；文中【事实】类结论仍有效，设计以 v2 为准。


> 需求来源：**#1**（主 agent 下可直接指挥并看到各设备各子 agent 的任务与对话；也支持直接跟对应 agent 对话）、#4（Flow 可编排 agent）、#7（技术专家 agent 周期 review）。
> 现有文档只定义了 `Conversation.channel = direct | via_main_agent`（`11` §4.6）和页面上的"来源可见"（`13` §3），**没有定义主 agent 用什么手段去发现设备/agent、派单、读回执**。本文补这一层。
> 事实基准：`@deepseek-ai/dsh@0.2.2-alpha.2` 实装（见 §6）。

## 1. 边界

| 规则 | 内容 | 依据 |
|---|---|---|
| 工具是唯一指挥通道 | 主 agent 不直接读写 starhive 数据库、不直接读设备文件；一切经工具 → `control` 域接口 → 策略判定 | P9 一层写者；种子02 §13 |
| 工具不返回大对象 | 事件流、日志、Diff 只回 `artifactRef`/`cursor`，正文由 UI 或后续工具分页取 | 上下文成本 + P8 |
| 工具绝不返回凭证 | 需要凭证的动作（部署、拉私有仓库）由 `vault` 按 Grant 代执行，工具只回 `grantRef` 与结果摘要 | P8、16 §2 |
| 拒绝也是结果 | 权限不足/越界/循环调用一律返回结构化错误并写审计，不静默丢弃 | P10、A10 |

## 2. DSH 侧注册方式【事实】

```ts
// dsh-tools/lib/types/schema.d.ts:177-248
const tool = defineTool({
  name: 'starhive_task_dispatch',
  description: '…给模型看的说明…',
  parameters: { /* 每个属性一个 schema，整体是 implicit open object */ },
  output: { schema, render(args, value) { /* → ContentBlock[] */ } },
  timeoutMs: 30_000,
  isConcurrencySafe(args) { return true },
  async execute(args, exec) { /* exec 提供调用者、取消、嵌套信息 */ },
})
const dispose = ctx.tools.register(tool)   // dsh-tools/lib/types/index.d.ts:50，返回注销函数
```

- 名称全局唯一；`ctx.tools.register` 返回 disposer（与 RV-9 的"卸载释放"直接相关）。
- 工具可见性受 step-owned tool selection 约束（`dsh-tools/lib/types/index.d.ts:11,75`）：不是注册了就一定进模型上下文。
- `execute` 抛错 = 工具失败（模型可见的错误）；**不要**把业务失败包装成抛错（见 §5 的错误语义）。

## 3. 工具清单

命名统一 `starhive_*`（下划线，兼容各家模型对工具名的约束）。全部工具都要 `exec` 身份 → 解析出 `agentInstanceId` 做归属判定。

| # | 工具 | 作用 | 关键入参 | 出参（摘要） | 幂等键 | 权限 |
|---|---|---|---|---|---|---|
| 1 | `starhive_nodes_list` | 列出设备与在线态、能力 | `onlineOnly?` | `[{deviceId,name,online,capabilities,lastSeenAt}]` | 只读 | 全部可见 |
| 2 | `starhive_agents_list` | 按设备/场景列 AgentInstance 与活跃 Conversation | `deviceId?`,`scenarioId?` | `[{agentInstanceId,definitionRef,deviceId,status,activeConversationId?}]` | 只读 | 仅授权 scope |
| 3 | `starhive_conversation_open` | 打开或创建 Conversation（可选挂到设备实例） | `agentInstanceId`,`topicKey`,`title?` | `{conversationId,sessionRefId?}` | `agentInstanceId+topicKey` 唯一 | 目标设备授权 |
| 4 | `starhive_task_dispatch` | 向指定 AgentInstance 派单 | `agentInstanceId`,`prompt`,`attachments?[]`,`deadline?` | `{taskId,deliveryState:'accepted',conversationId}` | `messageId`（服务端生成并返回） | 目标设备 + agent scope |
| 5 | `starhive_task_status` | 查投递/执行状态与事件水位 | `taskId` | `{deliveryState,status,eventCursor,lastError?,artifactRefs[]}` | 只读 | 任务归属 |
| 6 | `starhive_task_cancel` | 终止一次执行（≠ 取消 Todo） | `taskId`,`reason` | `{status:'cancelling'}` | 同 taskId 重复调用幂等 | 任务归属 |
| 7 | `starhive_todo_propose` | 产出待办供人决策 | `subjectType`,`subjectId`,`title`,`rationale`,`dedupKey`,`evidenceRefs[]` | `{todoId,state:'pending',duplicateOf?}` | `dedupKey` | 可写（Review/记忆类 agent 限此工具） |
| 8 | `starhive_transcript_read` | 读会话事件切片（脱敏） | `conversationId`,`fromSeq`,`limit≤200` | `{events[],nextSeq,droppedFields[]}` | 只读（分页） | 会话归属 + 敏感字段脱敏 |

补充规则：

- **#4 的返回值只说"已受理"**：`deliveryState:'accepted'` 是 §5 状态机的起点；工具**不得**返回 `done`，除非 `starhive_task_status` 观察到回执（A2 红线）。
- **#5 带 `eventCursor`**：让主 agent 用游标增量读，而不是反复拉全量。
- **#7 的 `dedupKey`** 由调用方给（如 `review:<runId>:<findingId>`），重复提案返回 `duplicateOf`，不新建（对应 A8 的去重）。
- **#8 必须脱敏**：`CredentialRef`、`grantRef` 之外的一切疑似密钥字段返回 `droppedFields` 名称而不是值；正文超限走 `artifactRef`。

## 4. 与"两条入口"的关系

```text
直接对话：  用户 → Conversation(channel=direct)   → Task → 目标 AgentInstance
主 agent 指挥：用户 → 主 agent → starhive_task_dispatch → Task → 目标 AgentInstance
                              └→ starhive_task_status / transcript_read 观察
```

- 两条入口**共用同一条执行链**（同一 Task 状态机、同一回执、同一审计），差别只在 `channel` 与"谁写的 prompt"（A5、11 §4.6）。
- 主 agent 自己也是 DSH 上的一个 AgentInstance（`control` 宿主内），因此它的工具调用天然带 `exec` 身份，可用于归属判定与审计。
- **跨设备**只能走 Task：DSH 的 subagent spawn/fork 都是**同进程**（`dsh-subagent-spawn-in-process/lib/index.js:3-7,19-27`），没有跨机能力（`05` §0.2）。所以"主 agent 指挥远端子 agent"= 本机主 agent + 远端 node 上的 AgentInstance。

## 5. 错误语义（三类，不得混）

| 类别 | 例子 | 返回形态 | UI 表现 |
|---|---|---|---|
| 工具错误 | 参数非法、设备不存在、无权限、循环调用 | 工具错误（模型可见），`code` 明确 | 待办/会话里一条失败卡片 + 审计 |
| 业务失败 | 任务执行完但退出码非 0、agent turn 失败 | 工具**成功**返回 `status:'failed'` + `lastError` | Task 红色，可重试 |
| 不确定 | 断线时副作用未知 | 工具成功返回 `status:'blocked'` + `reason:'side_effect_uncertain'` | 黄色，要求人工核对（P5） |

**反模式**：把 `blocked` 当 `failed` 自动重试（可能重复副作用）；把 `accepted` 当完成；把权限拒绝包装成"任务失败"。

## 6. 循环与滥用防护

| 风险 | 规则 |
|---|---|
| 主 agent 给自己派单 | `starhive_task_dispatch` 校验 `exec.agentInstanceId !== target`，否则 `code:'self_dispatch'` |
| 主 agent ↔ 子 agent 互相指挥形成环 | `via_main_agent` 深度上限 1（子 agent 不得再经主 agent 转派）；超限 `code:'relay_depth_exceeded'` |
| 刷屏式派单 | 每 Conversation 60s 内最多 10 次 dispatch；超出 `code:'rate_limited'`（阈值进 `config`，可调） |
| 超大 prompt / 附件 | prompt ≤ 64 KiB；附件只收 `resourceId`/`artifactRef`，正文走 Artifact |
| 越权读他人会话 | `transcript_read` 按 Conversation 归属 + Device scope 双重判定 |

## 7. 与 Review / Flow 的关系

- **Review agent**（需求#7）只需 `agents_list`、`transcript_read`、`todo_propose` 三个工具；它不派单、不取消，避免"review 顺手改系统"。这是**只读 + 提案**的最小授权（P7）。
- **Flow 的 `agent` 步骤**不经过主 agent，直接由 `control/flow` 调 `control/tasks` 派单（INV-4：Review 复用 Flow 调度，不是复用主 agent）。
- Flow 的 `approval` 步骤若要放行的是**人批准 starhive 动作**，用 FlowRun 的 `waiting_approval`；只有要放行 DSH 工具调用时才用 `ctx.approval.request`（`07` §3）。

## 8. 验收（对应 A4、A5、A10、A12）

| 项 | 断言 |
|---|---|
| A4 | 从 Todo 卡片两次点击内到达 TerminalPanel/ArtifactPanel；数据来自 `starhive_task_status` 的同一字段 |
| A5 | 直接对话与主 agent 指产生两条 Task 记录，`channel` 不同、执行链字段一致；UI 显示来源 |
| A10 | 无 Grant 时 `task_dispatch` 到需凭证的 agent 返回 `code:'grant_required'` 并审计 |
| A12 | `task_cancel` 后 Task 仍 `executing` 直到 `turn/end=aborted`；Todo 取消不调用 `task_cancel` |

## 9. 来源与依据

- 需求：#1、#4、#7（`00-种子-需求原文.md`）。
- 实体与不变式：`11-领域模型.md` §4.6（Conversation.channel）、§4.9（Task）、§5（投递状态机）。
- 域归属与边界：`12-插件拆分.md` §1.1（agents/tasks/todo）、§2（依赖白名单）。
- 入口与页面：`13-页面信息架构.md` §2 路由、§3.1 组件（ConversationView 的来源区分）。
- 审批/取消语义与存储：`07-MVP技术预研.md` §2、§3。
- DSH 工具注册：`dsh-tools/lib/types/schema.d.ts:177-248`、`dsh-tools/lib/types/index.d.ts:11,50,75`；子 agent 同进程：`dsh-subagent-spawn-in-process/lib/index.js:3-7,19-27`；投递层缺失：`05-任务书-技术验证RV4-6.md` §0.2。
