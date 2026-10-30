/**
 * dshkit 的公共类型与驱动接缝（docs/21 §4.7）。
 *
 * 设计边界：所有 DSH API 触点都经 {@link DshDriver}，本包其余代码只认这组
 * 结构类型。这样升级 DSH 时，需要复核的只有 `dsh-driver.ts` 与契约测试。
 *
 * 这些类型刻意**不** import `@deepseek-ai/dsh-*` 包：control 的运行时依赖里
 * 没有 DSH（DSH 只作为宿主存在）。真实形态按下列源码取证，字段名与语义
 * 不得凭记忆改动（路径相对 DSH 安装根 `$DSH`）：
 *
 * - `$DSH/node_modules/@deepseek-ai/dsh-agent/lib/types/index.d.ts:49-117`
 *   `CreateAgentOptions` / `ResumeAgentOptions`（`sessionId`、`meta.cwd`、
 *   `agentOptions.{provider,model,reasoningEffort}`、`resumeSessionId`）。
 * - `$DSH/node_modules/@deepseek-ai/dsh-agent/lib/types/index.d.ts:292,300`
 *   `ctx.agents.create()` / `ctx.agents.resume()` 返回 `AgentHandle`。
 * - `$DSH/node_modules/@deepseek-ai/dsh-agent/lib/types/runtime-types.d.ts:184,191,219`
 *   `agent.cancel(cause)` / `agent.whenIdle()` / `agent.followup(message)`。
 * - `$DSH/node_modules/@deepseek-ai/dsh-session/lib/types/types.d.ts:268,279,300,338`
 *   `turn/start`、`turn/end`、`user/message`、`assistant/message` 事件形态；
 *   `:175` 的 `aborted` 结束原因；`:546` 的 `seq`。
 * - `$DSH/node_modules/@deepseek-ai/dsh-session/lib/index.js:1430`：恢复持久化
 *   Session 时若日志末尾不是 `session/end-seed` 会追加一条边界事件。RV-4 的
 *   "重启后事件数"断言必须容忍这条边界（证据见 docs/evidence/m1-rv4）。
 * - `$DSH/node_modules/@deepseek-ai/dsh-session-persistence/lib/types/index.d.ts:133,160`
 *   `open(id, 'read')` / `stat(id)`；`handle.d.ts:75` 的 `read(offset,length)`
 *   （offset 为**包含式** seq，补读传 `cursor + 1`）。
 * - `$DSH/node_modules/@deepseek-ai/dsh-workspace/lib/types/index.d.ts:196,214,225,231,239,248`
 *   `archivedSessionIds` / `archiveSession(id,{stopActivity?})` /
 *   `unarchiveSession(id)` / `pinnedSessionIds` / `pinSession` / `unpinSession`。
 * - `$DSH/node_modules/@deepseek-ai/dsh-web-app/node_modules/@deepseek-ai/dsh-api-session-controller/lib/types/index.d.ts`
 *   `sessionController.list(request, signal)`（Host 侧会话列表）。
 * - 同包 `types.d.ts:135-146,246-252`：`SessionSummary`（`updatedAt` /
 *   `running` / `blank` / 可选 `origin`、`cwd`、`projections`）与
 *   `SessionListValue`。`lastPromptAt` 藏在
 *   `projections.values.sessionListMetadata`；`retainedBy` 只在客户端
 *   session service（前端引用计数），Host 列表不带，故此处为可选字段。
 * - `$DSH/node_modules/@deepseek-ai/dsh-tools/lib/types/index.d.ts:50`
 *   `ctx.tools.register(definition, options)`；`schema.d.ts:248` 的 `defineTool`。
 * - `$DSH/node_modules/@deepseek-ai/dsh-llm/lib/types/message.d.ts:213` /
 *   `lib/index.js:59`：`createUserMessage({content,source})` 只补 `id` 与
 *   `role:'user'` 并冻结，故驱动可按同构对象注入用户消息。
 *
 * @module @starhive/control/core/dshkit/types
 */

/** 一条 DSH 会话事件；`seq` 从 0 连续递增（dsh-session types.d.ts:546）。 */
export interface DshEvent {
  /** 事件类型，例如 `turn/start` / `user/message` / `turn/end`。 */
  readonly type: string
  /** 会话内连续序号（首个事件为 0）。 */
  readonly seq: number
  /** Unix epoch 毫秒。 */
  readonly time: number
  /** 事件负载；结构随 `type` 变化，dshkit 只解释少量边界字段。 */
  readonly data: Readonly<Record<string, unknown>>
}

/** 驱动持有的活会话句柄；`agent` 对 dshkit 不透明。 */
export interface DshSessionHandle {
  /** 原生 DSH sessionId。 */
  readonly sessionId: string
  /** 驱动私有运行时句柄（真实驱动放 `AgentHandle`），dshkit 不得读取其内部。 */
  readonly agent: unknown
}

/** 新建会话参数；投影自 `CreateAgentOptions`。 */
export interface DshCreateSessionOptions {
  /** 原生 sessionId；省略时由驱动生成。 */
  readonly sessionId?: string
  /** 会话工作目录（`meta.cwd`）。 */
  readonly cwd?: string
  /** Agent 预设（`meta.agentPreset`）。 */
  readonly agentPreset?: string
  /** 模型路由 provider（`agentOptions.provider`）。 */
  readonly provider?: string
  /** 模型 id（`agentOptions.model`）。 */
  readonly model?: string
  /** 推理强度（`agentOptions.reasoningEffort`）。 */
  readonly reasoningEffort?: string
}

/** 恢复会话参数；投影自 `ResumeAgentOptions`。 */
export interface DshResumeSessionOptions {
  /** 要恢复的原生 sessionId。 */
  readonly sessionId: string
  /** 恢复后的模型路由 provider。 */
  readonly provider?: string
  /** 恢复后的模型 id。 */
  readonly model?: string
  /** 恢复后的推理强度。 */
  readonly reasoningEffort?: string
}

/** 一次 prompt 的驱动参数。 */
export interface DshPromptOptions {
  /** 用户回合文本。 */
  readonly text: string
  /** 调用方铸的幂等键（starhive requestId）。 */
  readonly requestId: string
  /** 等待回合结束的超时；省略表示驱动默认值。 */
  readonly timeoutMs?: number
  /** 调用方取消（不是会话 cancel）；触发后拒绝本次等待。 */
  readonly signal?: AbortSignal
}

/** 回合结束原因；`kind` 取值见 `TurnEndReasonMap`（dsh-session types.d.ts:170+）。 */
export interface DshTurnEndReason {
  readonly kind: string
  readonly [key: string]: unknown
}

/** 驱动观测到的一次回合结果。 */
export interface DshPromptOutcome {
  /** 原样回传调用方 requestId。 */
  readonly requestId: string
  /** 回合号；无法确定时为 null。 */
  readonly turn: number | null
  /** `turn/end.reason`；回合未正常闭合时为 null。 */
  readonly reason: DshTurnEndReason | null
  /** 回合内最后一条 assistant 文本；没有可见文本时为 null。 */
  readonly assistantText: string | null
}

/** 取消观测结果（如何等到 `turn/end.reason=aborted` 的显式证据）。 */
export interface DshCancelObservation {
  /** 是否已向 DSH 发出 cancel。 */
  readonly requested: boolean
  /** `aborted` = 观察到 `turn/end.reason.kind==='aborted'`；`idle` = 取消时本无活动回合。 */
  readonly observed: 'aborted' | 'idle' | 'other'
  /** 被取消（或判定空闲）的回合号。 */
  readonly turn: number | null
  /** 观测到的 `turn/end.reason`。 */
  readonly reason: DshTurnEndReason | null
  /** 从调用 cancel 到观测结束的毫秒数。 */
  readonly elapsedMs: number
}

/** 一页 transcript；`events` 为 `seq >= offset` 的连续切片。 */
export interface DshTranscriptPage {
  /** 本页事件（连续、无洞）。 */
  readonly events: readonly DshEvent[]
  /** 下一页应传的包含式 offset（= 本页最后 seq + 1；空页保持原 offset）。 */
  readonly nextSeq: number
  /** 本页之后是否还有事件（驱动可多取一条判断）。 */
  readonly hasMore: boolean
}

/** 持久化会话的观测快照（不透传 DSH 的进程内 revision ）。 */
export interface DshSessionStat {
  /** 逻辑事件数；后端不能廉价提供时省略。 */
  readonly eventCount?: number
  /** 物理产物字节数（JSONL 后端提供）。 */
  readonly sizeBytes?: number
  /** 物理产物位置；用于诊断，不是读取入口。 */
  readonly location?: { readonly kind: string; readonly path: string }
}

/**
 * Host 侧会话列表的一行（`SessionSummary` 的结构投影）。
 *
 * `updatedAt` 是 DSH 的列表排序键；`lastPromptAt` 来自
 * `sessionListMetadata`，是"最后一次人工 prompt"的权威时间，缺失时上层
 * 退回 `updatedAt`。`retainedBy` 只在客户端引用计数层存在；真实 Host 列表
 * 不带时保持 `undefined`，扫描器按"无 retain"处理。
 */
export interface DshSessionSummary {
  /** 原生 DSH sessionId。 */
  readonly sessionId: string
  /** 会话最后活动时间（Unix epoch 毫秒）。 */
  readonly updatedAt: number
  /** 当前是否持有在途 Agent 回合。 */
  readonly running: boolean
  /** 是否尚未发生过任何回合。 */
  readonly blank: boolean
  /** 最后一次人工 prompt 时间；无则为 null，未知则省略。 */
  readonly lastPromptAt?: number | null
  /** 客户端引用来源计数；Host 列表通常不提供。 */
  readonly retainedBy?: Readonly<Record<string, number>>
  /** DSH 的 `origin`（例如 `subagent`）。 */
  readonly origin?: string
  /** 会话工作目录。 */
  readonly cwd?: string
}

/** 工具定义：真实对象由 `defineTool` 构造，驱动只透传给 `ctx.tools.register`。 */
export interface DshToolDefinition {
  /** 模型可见的工具名。 */
  readonly name: string
}

/** 工具注册选项；`when` 为 DSH 的步级激活条件。 */
export interface DshToolRegistrationOptions {
  /** 步级激活条件（`{agent, modelSelection, signal}` → boolean）。 */
  readonly when?: unknown
}

/** 注销工具的函数（DSH `register` 的返回值）。 */
export type DshToolDisposer = () => void

/**
 * 所有 DSH 触点的唯一接缝。默认实现见 `dsh-driver.ts`；契约测试在 mock
 * 驱动上逐方法断言行为，RV-4 脚本再用同一组语义打真实驱动。
 */
export interface DshDriver {
  /** 新建会话并取得活句柄。 */
  createSession(options: DshCreateSessionOptions): Promise<DshSessionHandle>
  /** 按原生 sessionId 恢复会话；会话不存在时抛 `session_not_found`。 */
  resumeSession(options: DshResumeSessionOptions): Promise<DshSessionHandle>
  /** 释放活会话（停止、注销、释放写句柄）。 */
  disposeSession(session: DshSessionHandle): Promise<void>
  /** 注入一个用户回合并同步等待 `turn/end`。 */
  prompt(session: DshSessionHandle, options: DshPromptOptions): Promise<DshPromptOutcome>
  /** 请求取消并观测 `turn/end.reason`。 */
  cancel(
    session: DshSessionHandle,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<DshCancelObservation>
  /** 经持久化公开接缝按 offset 分页读事件（禁止 magic 扫描物理帧）。 */
  readTranscript(
    sessionId: string,
    options?: {
      readonly offset?: number
      readonly limit?: number
      readonly signal?: AbortSignal
    },
  ): Promise<DshTranscriptPage>
  /** 观测持久化快照；会话不存在时返回 undefined。 */
  statSession(sessionId: string, options?: { readonly signal?: AbortSignal }): Promise<DshSessionStat | undefined>
  /** 读 Host 侧会话列表（不激活 Agent）。 */
  listSessions(options?: {
    readonly signal?: AbortSignal
  }): Promise<readonly DshSessionSummary[]>
  /** 归档会话（只写归档集合，不冻结日志）。 */
  archiveSession(sessionId: string, options?: { readonly stopActivity?: boolean }): Promise<void>
  /** 从归档集合恢复会话（幂等）。 */
  unarchiveSession(sessionId: string): Promise<void>
  /** 会话是否在归档集合中。 */
  isSessionArchived(sessionId: string): boolean
  /** 当前 pin 集合（最近 pin 在前）。 */
  pinnedSessionIds(): readonly string[]
  /** 星标一个未归档会话（幂等）。 */
  pinSession(sessionId: string): Promise<void>
  /** 取消星标（幂等）。 */
  unpinSession(sessionId: string): Promise<void>
  /** 注册工具，返回精确的注销函数。 */
  registerTool(definition: DshToolDefinition, options?: DshToolRegistrationOptions): DshToolDisposer
}
