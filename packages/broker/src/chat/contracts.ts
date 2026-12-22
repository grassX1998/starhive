import type {
  ChatApprovalDecision,
  ChatAttachment,
  ChatBlobRef,
  ChatCatalogAgent,
  ChatCatalogCommand,
  ChatCatalogCurrent,
  ChatCatalogFeature,
  ChatCatalogMcp,
  ChatCatalogModel,
  ChatCatalogSkill,
  ChatChildHistoryResponse,
  ChatEngine,
  ChatInteractionRequestKind,
  ChatMention,
  ChatMessage,
  ChatMode,
  ChatModelState,
  ChatQuestion,
  ChatQueueState,
  ChatRevertState,
  ChatRewindFilesResponse,
  ChatSendDelivery,
  ChatTodoItem,
  ChatTodoState,
  ChatToolDetail,
  ChatToolStatus,
  ChatTurnReason,
  ChatUsageState,
  ModelEntry,
  ProviderProxyMode,
} from '@starhive/protocol'

/**
 * Phase C broker 内部契约：车道之间的接口约定（W2/W3 共用，改动需主会话同意）。
 *
 * - `AgentRuntimeProvider`：由「引擎安装 + 配置下发」车道实现（engines/、agentConfig/），
 *   给 agent-host 提供某个引擎的可执行文件、隔离配置目录与运行环境（含密钥）。
 * - `EngineAdapter`：由「agent-host」车道定义消费方式，W3 三个引擎各实现一个；
 *   host 负责 seq、日志、审批单写者与回放，adapter 只做引擎原生协议 ↔ 归一化事件。
 * - `AdapterHostApi`：host 回传给 adapter 的少量主动能力（当前只有内容寻址 blob）。
 */

// ---------------------------------------------------------------------------
// 运行时：引擎可执行文件 + 当前配置
// ---------------------------------------------------------------------------

export interface EngineRuntime {
  engine: ChatEngine
  /** 已校验安装的锁定版本。 */
  version: string
  /** 引擎主可执行文件的绝对路径（`<root>/engines/<engine>/<version>/...`）。 */
  binPath: string
  /** 该引擎本次对话使用的隔离配置目录（按配置 rev 固定，对话期间不变）。 */
  configDir: string
  /** 绑定的 Agent 配置 rev；新对话取当时的 current，进行中的对话不随配置变化。 */
  configRev: number
  /**
   * 需要注入引擎进程的环境变量（模型服务地址、密钥等）。只能经私有 IPC 交给 host，
   * 不得写入 argv、日志、jsonl、tmux 环境或任何落盘文件。
   */
  env: Record<string, string>
  /** 可选追加到引擎子进程 PATH 前端的受控目录（如 Broker 托管的 starhive-task 桥接目录）。 */
  extraPathDirs?: string[]
  /** 各引擎默认模型（magpie 别名，如 `group/main`）；未配置则交给引擎默认。 */
  model?: string
  /**
   * chat.v3 / agentConfig.v2（V7）：本对话绑定的模型目录，取自该对话 `meta.configRev`
   * 对应的 `ModelService.models[engine]`。空/缺省表示只公布默认模型。
   * 默认模型仍只由 `model`（defaultModels）决定，本字段只供 `chat.catalog.models` 展示与
   * `chat.setModel` 白名单校验。
   */
  models?: ModelEntry[]
  /**
   * 系统引擎（agy，A5）：会话级 MCP 服务器（ACP 形状，取自对话绑定 rev 的派生集合）。
   * 值里可能含密钥明文，与 `env` 同等对待：只经私有 IPC，不落盘、不进日志。
   */
  mcpServers?: AcpMcpServer[]
  /** agy（A5）：全局指令正文（绑定 rev）；空/缺省不注入。 */
  instructions?: string
  /** 仅在 STARHIVE_TASK_MODE=1 会话按条件注入的 Task 交付引导（空串表示配置已停用）。 */
  taskDeliveryBrief?: string
  /** 仅在托管项目 Task / Subtask 会话启动时按需只读注入的项目 Layer 0 记忆索引（≤ 1KB，字节稳定）。 */
  taskProjectMemoryIndex?: string
  /** agentConfig.v3：本会话启用的鉴权通道与 Provider Id（用于用量归属）。 */
  authMode?: 'provider' | 'subscription'
  providerId?: string
  /** Provider 网络配置：Provider baseUrl、代理模式与可选专用代理地址（供三引擎统一处理 NO_PROXY / 代理）。 */
  providerBaseUrl?: string
  providerProxyMode?: ProviderProxyMode
  providerProxyUrl?: string
  /** 从用户登录 shell 探测到的低优先级回退代理变量（不覆盖显式环境变量）。 */
  fallbackProxyEnv?: Record<string, string>
  /** OpenCode 插件与缓存支持：设备级共享缓存目录与插件开关标记。 */
  sharedCacheDir?: string
  hasPlugins?: boolean
  omoSlimEnabled?: boolean
}

/** ACP `session/new.mcpServers` 条目（stdio / http；SSE 不下发）。 */
export type AcpMcpServer =
  | {
      name: string
      command: string
      args: string[]
      env: Array<{ name: string; value: string }>
    }
  | {
      type: 'http'
      name: string
      url: string
      headers: Array<{ name: string; value: string }>
    }

/** 解析运行时的对话上下文：系统引擎按对话绑定的配置 rev 取 MCP 与指令（V6/A5）。 */
export interface EngineRuntimePin {
  /** 对话 `meta.configRev`；0/缺省表示尚未绑定，取当前配置。 */
  configRev?: number
}

export type EngineRuntimeUnavailable =
  | { reason: 'not-installed' | 'installing' | 'install-failed'; message: string }
  | { reason: 'no-config' | 'missing-secret'; message: string }

export interface AgentRuntimeProvider {
  /** 取某引擎当前可用的运行时；不可用时返回原因（host 据此发 `error{kind}`）。 */
  resolve(
    engine: ChatEngine,
    pin?: EngineRuntimePin,
  ): Promise<EngineRuntime | { unavailable: EngineRuntimeUnavailable }>
  /**
   * 进程刚启动、尚未收到首次 `agentConfig.apply` 同步内存密钥时返回 true。
   * 用于避免重启竞态下把瞬时 `missing-secret` 永久落盘为 auth 错误或提前回收存活 host。
   */
  isPendingInitialSync?(): boolean
}

// ---------------------------------------------------------------------------
// host 回传给 adapter 的能力
// ---------------------------------------------------------------------------

/** blob 的来源标注（写入 `blobs/index.jsonl`，便于审计与去重）。 */
export interface ChatBlobSource {
  /** 产生该内容的对话事件 seq（未知时省略）。 */
  seq?: number
  /** 关联的审批/交互 requestId（未知时省略）。 */
  requestId?: string
}

/**
 * host 提供给 adapter 的主动能力。
 *
 * `putBlob`：把任意原始字节写入本对话的 `blobs/<sha256>`（0600）并登记到
 * `blobs/index.jsonl`，返回协议形状的 `ChatBlobRef`。超长工具输出等较大内容应由
 * adapter 交给 host 存 blob、在事件里只带引用，避免撑爆单帧预算。
 * 配额（单 blob ≤ MAX_CHAT_BLOB_BYTES、单对话 ≤ MAX_CHAT_BLOBS_BYTES_PER_CHAT）
 * 由 host 校验，超额时 rejection 为 `ChatOpError('BAD_REQUEST')`。
 */
export interface AdapterHostApi {
  putBlob(bytes: Uint8Array, mime: string, source?: ChatBlobSource): Promise<ChatBlobRef>
}

// ---------------------------------------------------------------------------
// 引擎适配器：引擎原生协议 → 归一化事件
// ---------------------------------------------------------------------------

export interface EngineStartOptions {
  chatId: string
  cwd: string
  mode: ChatMode
  runtime: EngineRuntime
  /** 恢复已有引擎会话（Claude session_id / Codex threadId / OpenCode sessionID）。 */
  resumeId?: string
  /** OpenCode fork 家族共享数据目录（`<chatDir(familyRoot)>/opencode`，V10）。 */
  familyDir?: string
  /** Claude 子会话首次启动时的 fork 参数（`--resume <resumeId> --fork-session --resume-session-at <prevUuid>`）。 */
  forkFrom?: { resumeId: string; prevUuid?: string; messageId?: string }
  signal: AbortSignal
  /**
   * 本对话最后选中的模型（`chat.setModel` 记入日志状态的 `model_changed`）；恢复时由
   * 适配器重新设置（agy `session/set_model`，A6）。不支持重设的适配器忽略。
   */
  model?: string
  /** host 提供给 adapter 的主动能力（如把完整工具输出存 blob）。 */
  host?: AdapterHostApi
  /** 本会话专属的共享计划存储目录（`<root>/state/chats/<chatId>/plan`）。 */
  planDir?: string
  /** 会话创建时已确定的初始标题（用于跳过引擎兜底标题生成的额外 LLM 调用）。 */
  initialTitle?: string
  /** 是否携带外部不可信来源污点（sourceTrust === 'untrusted' 或非空 taintSources）；为 true 时 Adapter 须 Fail-Closed 禁用轮次自动重试。 */
  tainted?: boolean
}

/**
 * adapter 的 catalog 片段。host 把它合成为协议 `chat.catalog` 响应：
 * - 字段都由 adapter 填（引擎原生发现结果）；无内容的字段省略或空数组。
 * - `features` 只填本适配器实际支持的 chat.v3 能力名，取值必须来自
 *   `CHAT_CATALOG_FEATURES`（第一批候选：usage / todo / compaction / toolOutput /
 *   reasoningEnd / subagents / mcpStatus / skills）。host 会再与已知名取交集，
 *   Web 不得按引擎名推断能力。
 * - `models` 不由 adapter 提供：默认模型只由运行时 `defaultModels` 推导，可选目录由
 *   `EngineRuntime.models`（agentConfig.v2）提供（host 合成 catalog.models）。
 * - `mcp.state` 不公布 `needs-auth`（不做 OAuth），映射为 `failed` 并在 `error` 说明。
 */
export interface AdapterCatalog {
  features?: ChatCatalogFeature[]
  commands?: ChatCatalogCommand[]
  models?: ChatCatalogModel[]
  current?: ChatCatalogCurrent
  agents?: ChatCatalogAgent[]
  skills?: ChatCatalogSkill[]
  mcp?: ChatCatalogMcp[]
}

// ---------------------------------------------------------------------------
// 第二批：交互确认、输入、模型与队列
// ---------------------------------------------------------------------------

/**
 * V4 适配器确认语义的分类错误：host 据此决定「恢复 pending 可重试」还是「记 expired」。
 *
 * - `not-sent`：确定未发出（写入/连接在发送前失败）→ host 恢复 pending，用户可重试。
 * - `unknown`：可能已送达（发送后才出错）→ host 记 `expired`、note「结果未知」，不自动重发。
 *
 * 适配器抛出的其他错误一律按 `unknown` 处理（宁可让用户重问，也不自动重发）。
 * 各引擎口径：Claude `control_response` 写入 stdin 的回调成功即送达、回调报错算未发出；
 * OpenCode HTTP 2xx 算送达、连接在发送前被拒算未发出、其余网络错误算结果未知。
 */
export class AdapterConfirmError extends Error {
  readonly delivery: 'not-sent' | 'unknown'

  constructor(delivery: 'not-sent' | 'unknown', message: string) {
    super(message)
    this.name = 'AdapterConfirmError'
    this.delivery = delivery
  }
}

/**
 * v3 `chat.send` 归一化后的结构化输入（V5）。
 *
 * - `text`：prompt 正文；command/shell 时为空串（真实载荷见 `command` / `shell`）。
 *   旧适配器只读 `text` + `attachments`，自定义输入由 host 先按能力门控，不会流到旧适配器。
 * - `command` / `shell` 与 `text` 互斥由 host 保证；适配器只处理自己声明支持的一种。
 */
export interface SendPayload {
  text: string
  attachments?: ChatAttachment[]
  mentions?: ChatMention[]
  delivery?: ChatSendDelivery
  clientMessageId?: string
  /** 归一化命令输入（已过 host 的 denylist 与类型化 op 校验）。 */
  command?: { name: string; args?: string }
  /** 归一化 shell 输入（仅声明支持 `shell` 的适配器会收到）。 */
  shell?: { command: string }
}

/** V4 `answer` 的补充信息：编辑后接受的正文，或拒绝批注。 */
export interface AnswerExtra {
  /** 编辑后接受（仅 `editable: true` 的提案）时的新正文。 */
  editedText?: string
  /** 拒绝理由 / 批注；批准时的批注不承诺送达模型。 */
  message?: string
}

/** V4 问题卡的回答（`answerQuestion` 入参）。取消时 answers 缺省。 */
export interface AdapterQuestionAnswer {
  status: 'answered' | 'cancelled'
  answers?: Record<string, string[]>
}

/** V6 `chat.setModel` 的适配器入参（已过 host 的目录白名单校验）。 */
export interface SetModelRequest {
  model: string
  variant?: string
  effort?: string
  thinking?: boolean
}

/** V5 `chat.queueEdit` 的适配器入参（已过 host 的版本与能力校验）。 */
export interface QueueEditRequest {
  clientMessageId: string
  version: number
  op: 'cancel' | 'steer' | 'replace'
  text?: string
}

/**
 * 编辑提案的原始描述（V4）。adapter 把引擎原生的 Edit/Write 参数归一化成它；
 * host 负责生成 `proposalId`、把完整 `patch` 存 blob 填 `patchRef`，并保存底稿状态与哈希。
 *
 * - `patch` 可选：过大时省略，Web 走 `git.diffBase` 取全文；`preview` 有界展示。
 * - `baseState` / `baseHash` 是 host 判断「底稿是否已变化」的依据；`present` 时应给 `baseHash`
 *   （缺省时 host 在收到审批时读盘补齐）。
 * - `editable` 只有锁定版本探针证明陈旧写保护后才可为 true（V12）。
 */
export interface AdapterApprovalProposal {
  path: string
  /** 原生工具名；Edit 只允许改 new_string，Write 只允许改 content（由适配器锁定）。 */
  tool: string
  added: number
  removed: number
  patch?: string
  preview?: string
  baseState: 'absent' | 'present'
  baseHash?: string
  editable: boolean
}

/**
 * 计划审阅描述（V4/V12）。adapter 把 ExitPlanMode 的 `input.plan` 与 `planFilePath`
 * 经归属校验后交由 host 冻结成 blob 并生成 `approval_req{kind:'plan'}`。
 */
export interface AdapterApprovalPlan {
  text: string
  path?: string
  editable: boolean
}

/**
 * adapter 发给 host 的归一化事件；host 分配 seq 并转成协议 `chat.event`。
 *
 * 字段归属约定：
 * - adapter 只填引擎原生可观测到的值；`ChatMessage.id` / seq / 日志 / 审批单写者
 *   由 host 负责。
 * - `tool_call.output` 可以是完整输出；host 在超过内联阈值时改存 blob 并填
 *   `outputRef`，同时把 `output` 截成有界预览。
 * - 事件变体与 protocol `ChatStreamEvent` 一一对应；host 只做预算/存储/去重包装。
 */
export type AdapterEvent =
  | { type: 'engine_session'; resumeId: string }
  | {
      /** V2 原生锚点上报：只进 host 私有 `anchors.jsonl`，绝不上线。 */
      type: 'message_anchor'
      role: 'user' | 'assistant'
      clientMessageId?: string
      nativeSession?: string
      claude?: { userUuid: string; prevUuid?: string }
      opencode?: { messageId: string }
      codex?: { turnId: string }
    }
  | {
      /** V2 锚点代际递增（原生压缩、上下文重建、回退定稿）。 */
      type: 'anchor_generation'
      reason: 'compaction' | 'rebuild' | 'revert_commit'
    }
  | { type: 'turn_started'; turnId: string }
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string; blockId?: string }
  /** 一个思考块结束；host 直接转 `reasoning_end`。 */
  | { type: 'reasoning_end'; blockId: string; durationMs: number }
  | {
      type: 'tool_call'
      id: string
      name: string
      status: ChatToolStatus
      summary: string
      input?: string
      /** 完整输出；host 超阈值时改存 blob 并填 outputRef。 */
      output?: string
      /** chat.v3：工具类别；detail 必须与它匹配（见 validateToolCallDetail）。 */
      kind?: string
      parentId?: string
      childRef?: string
      detail?: ChatToolDetail
      durationMs?: number
    }
  /** 工具输出续读（OpenCode 按字节 cursor；Claude 仅后台任务尾部）。 */
  | { type: 'tool_output'; id: string; cursor: number; text: string }
  | { type: 'file_diff'; path: string; added: number; removed: number; patch?: string }
  | {
      type: 'approval'
      /** adapter 内部用于回答原生请求的引用；host 另生成对外的 requestId。 */
      nativeRef: string
      /** chat.v3 支持 `edit`（第二批）与 `plan`（第三批）。 */
      kind: ChatInteractionRequestKind
      tool: string
      summary: string
      target?: string
      command?: string
      choices: ChatApprovalDecision[]
      /**
       * chat.v3 第二批：kind='edit' 时提供的提案描述；host 生成 proposalId / patchRef。
       * kind!=='edit' 时忽略。
       */
      proposal?: AdapterApprovalProposal
      /**
       * chat.v3 第三批：kind='plan' 时提供的计划描述；host 把全文冻结为 blob 并填 plan.ref。
       */
      plan?: AdapterApprovalPlan
    }
  /** 引擎侧取消/失效了某个原生审批（例如 Codex serverRequest/resolved、中断）。 */
  | { type: 'approval_cancelled'; nativeRef: string }
  /**
   * chat.v3 第二批：引擎提问（V4）。host 生成 requestId、校验 8 KiB 预算后转
   * `question_req`；超限时取消原生请求并写有界 `notice`。
   */
  | {
      type: 'question'
      nativeRef: string
      /** 问题归属的 session（子会话下钻时用于路由回所属 session）。 */
      ownerRef: string
      questions: ChatQuestion[]
    }
  /** 引擎侧取消/失效了一个原生问题请求（中断、表单关闭等）。 */
  | { type: 'question_cancelled'; nativeRef: string }
  | { type: 'assistant_message'; text: string }
  /** 待办列表（Claude TodoWrite / OpenCode todowrite）；每次全量替换。 */
  | { type: 'todo'; items: ChatTodoItem[] }
  /** 用量（单轮 / 上下文 / 费用）；host 保留最新值。 */
  | ({ type: 'usage' } & ChatUsageState)
  | {
      type: 'compaction'
      phase: 'started' | 'completed' | 'failed'
      trigger: 'auto' | 'manual'
      preTokens?: number
    }
  /** 暂存回退状态（OpenCode）；host 保留最新值。 */
  | ({ type: 'revert_state' } & ChatRevertState)
  /** 待发送队列（后批次接线）；host 预留状态位。 */
  | ({ type: 'queue' } & ChatQueueState)
  /**
   * 排队/插话/立即发送的用户消息已在引擎侧真正生效（开始执行或并入当前轮）。
   * host 收到后才把对应的用户消息写入事件流，使气泡位置与实际交互轮次对齐。
   */
  | { type: 'user_message_delivered'; clientMessageId: string }
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; code: string; message: string }
  /** 引擎生成的会话标题（agy `session_info_update.title`、opencode `session.renamed`）；host 只在用户未命名时采用。 */
  | { type: 'title'; title: string }
  /** 引擎原生计划文件写入提示（如 Claude Plan 模式写入 `$CLAUDE_CONFIG_DIR/plans/<slug>.md`）。 */
  | { type: 'plan_file_hint'; path: string }
  | { type: 'mode_changed'; mode: ChatMode }
  | ({ type: 'model_changed' } & ChatModelState)
  /**
   * catalog 变化通知：host 更新缓存并（首次之后）写 `catalog_changed` 事件。
   * 也可以只在 `catalog()` 里按需返回，不推事件。
   */
  | { type: 'catalog'; catalog: AdapterCatalog }
  | {
      type: 'turn_finished'
      turnId: string
      state: 'completed' | 'interrupted' | 'failed'
      reason?: ChatTurnReason
    }
  | { type: 'error'; kind: 'auth' | 'network' | 'engine' | 'unsupported' | 'internal'; message: string }
  /** 引擎进程退出；host 把所有未决审批置 expired。 */
  | { type: 'exited'; code: number | null }

export interface EngineAdapter {
  readonly engine: ChatEngine
  /** 启动（或恢复）引擎会话；之后事件经 `events` 推送。 */
  start(options: EngineStartOptions): Promise<void>
  events(): AsyncIterable<AdapterEvent>
  /**
   * 发送（V5）。host 已按目录/能力做门控：`command` / `shell` / `mentions` / `delivery`
   * 只会在适配器声明对应 catalog feature 后出现；普通 prompt 的首字符 `/`/`!` 已按纯文本处理。
   * 适配器负责把它映射到引擎原生输入（Claude stream-json / OpenCode prompt / Codex turn）。
   */
  send(payload: SendPayload): Promise<void>
  interrupt(): Promise<void>
  /** 只在空闲时调用（v2）；v3 允许运行中切换，按适配器原生语义即时或下一轮生效。 */
  setMode(mode: ChatMode): Promise<void>
  /**
   * 回答原生审批；adapter 负责把 once/session/reject 映射为引擎原生决定。
   * `extra.editedText` 用于编辑后接受（构造 updatedInput），`extra.message` 为拒绝批注。
   *
   * 确认语义（V4）：确定未发出时抛 `AdapterConfirmError('not-sent', ...)`；发送后才出错时
   * 抛 `AdapterConfirmError('unknown', ...)`。host 据此决定恢复 pending 还是记 expired。
   */
  answer(nativeRef: string, decision: ChatApprovalDecision, extra?: AnswerExtra): Promise<void>
  /**
   * 可选（第二批）：回答引擎问题卡（V4）。未实现时 host 不公布 `question` 能力，
   * 收到 adapter 的 `question` 事件也只按「不支持」取消原生请求并写 notice。
   * 取消（用户点取消或 host 超限拒绝）时 `status: 'cancelled'`。
   */
  answerQuestion?(nativeRef: string, response: AdapterQuestionAnswer): Promise<void>
  /**
   * 可选（第二批）：切换模型（V6）。host 已校验目标在本对话目录内；失败时抛错即可，
   * host 不会改动 current。运行中调用按适配器语义下一轮生效。
   */
  setModel?(req: SetModelRequest): Promise<void>
  /**
   * 可选（第二批）：编辑排队项（V5）。host 已校验 clientMessageId、version 与 op 能力。
   * `replace` 目前只在适配器明确支持时才会被转发（第三批）。
   */
  queueEdit?(req: QueueEditRequest): Promise<void>
  /**
   * 可选：底稿变化后重新生成编辑提案（V4）。返回新提案则 host 用新 requestId/proposalId
   * 重新发起审批；返回 null 或未实现时 host 将旧请求记为 expired（note「文件已变化」）
   * 并写 notice，不自动重发。
   */
  repropose?(nativeRef: string): Promise<AdapterApprovalProposal | null>
  /**
   * 可选：返回当前 catalog 片段；host 在 `chat.catalog` 时调用并合成响应。
   * 变化时也可以推 `{type:'catalog'}` 事件通知 host 发 `catalog_changed`。
   */
  catalog?(): Promise<AdapterCatalog>
  /**
   * 可选（第三批）：在发送普通用户消息前预取/登记该条消息的原生锚点（V2）。
   * 立即已知锚点的引擎（如 Claude 的客户端 uuid + 上一条 uuid）可同步返回，
   * 使首条写盘的 `message` 事件直接携带准确的 `actions`。
   */
  prepareUserAnchor?(payload: SendPayload): {
    nativeSession: string
    claude?: { userUuid: string; prevUuid?: string }
    opencode?: { messageId: string }
  } | undefined
  /**
   * 可选（第三批）：在指定锚点分叉会话（V9）。
   * - Claude：返回 `{ resumeId, forkFrom: { resumeId, prevUuid } }`，子 chat 首次启动时传入 `--resume --fork-session --resume-session-at`。
   * - OpenCode：调用 `POST /api/session/:id/fork` `{before: messageId}`，返回新 session 的 `resumeId`、`restoredInput` 以及子会话真实消息 `initialMessages`。
   * - Codex：调用 `thread/fork` `{threadId, beforeTurnId}`，返回新 thread 的 `resumeId`。
   */
  fork?(req: {
    nativeSession: string
    userUuid?: string
    prevUuid?: string
    messageId?: string
    codex?: { turnId: string }
    familyDir?: string
  }): Promise<{
    resumeId: string
    forkFrom?: { resumeId: string; prevUuid?: string; messageId?: string }
    restoredInput?: string
    initialMessages?: Array<{
      role: 'user' | 'assistant'
      text: string
      at?: string
      claude?: { userUuid: string; prevUuid?: string }
      opencode?: { messageId: string }
      codex?: { turnId: string }
    }>
  }>
  /** 可选（第三批）：Claude 文件检查点回退（先 dry-run 再执行，V9）。 */
  rewindFiles?(req: { userUuid: string }): Promise<ChatRewindFilesResponse>
  /** 可选（第三批）：OpenCode 暂存/撤销/提交回退（V9）。 */
  revert?(req: { op: 'stage' | 'clear' | 'commit'; messageId?: string }): Promise<ChatRevertState>
  /** 可选（第三批）：主动触发上下文压缩（V9）。 */
  compact?(): Promise<void>
  /** 可选（第三批）：会话内 MCP 状态查询、临时启停与重连（V6/V9）。 */
  mcp?(req: {
    op: 'status' | 'toggle' | 'reconnect'
    name?: string
    enabled?: boolean
  }): Promise<ChatCatalogMcp[]>
  /** 可选（第三批）：导出当前会话内容（OpenCode，V9）。 */
  export?(req: { format: 'markdown' | 'json' }): Promise<{ content: string; mime: string }>
  /** 可选（第三批）：按轮次或整会话汇总文件 diff（V9）。 */
  diff?(req: {
    scope: 'turn' | 'chat'
    messageId?: string
    claude?: { userUuid?: string; prevUuid?: string }
    opencode?: { messageId?: string; nextMessageId?: string }
  }): Promise<{ patch: string; added: number; removed: number; truncated?: boolean }>
  /** 可选（第三批）：只读分页读取子会话历史（V8）。 */
  childHistory?(req: {
    childRef: string
    cursor?: string
  }): Promise<ChatChildHistoryResponse>
  /** 可选：手动停止单个运行中的后台任务或子代理。返回是否成功命中并触发停止。 */
  stopTask?(req: { toolId: string; childRef?: string }): Promise<boolean>
  close(): Promise<void>
}

export type EngineAdapterFactory = (engine: ChatEngine) => EngineAdapter
