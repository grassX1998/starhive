import type {
  ChatApprovalDecision,
  ChatApprovalKind,
  ChatAttachment,
  ChatBlobRef,
  ChatCatalogAgent,
  ChatCatalogCommand,
  ChatCatalogCurrent,
  ChatCatalogFeature,
  ChatCatalogMcp,
  ChatCatalogModel,
  ChatCatalogSkill,
  ChatEngine,
  ChatMode,
  ChatModelState,
  ChatQueueState,
  ChatRevertState,
  ChatTodoItem,
  ChatTodoState,
  ChatToolDetail,
  ChatToolStatus,
  ChatTurnReason,
  ChatUsageState,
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
  /** 各引擎默认模型（magpie 别名，如 `group/main`）；未配置则交给引擎默认。 */
  model?: string
}

export type EngineRuntimeUnavailable =
  | { reason: 'not-installed' | 'installing' | 'install-failed'; message: string }
  | { reason: 'no-config' | 'missing-secret'; message: string }

export interface AgentRuntimeProvider {
  /** 取某引擎当前可用的运行时；不可用时返回原因（host 据此发 `error{kind}`）。 */
  resolve(engine: ChatEngine): Promise<EngineRuntime | { unavailable: EngineRuntimeUnavailable }>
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
  signal: AbortSignal
  /** host 提供给 adapter 的主动能力（如把完整工具输出存 blob）。 */
  host?: AdapterHostApi
}

/**
 * adapter 的 catalog 片段。host 把它合成为协议 `chat.catalog` 响应：
 * - 字段都由 adapter 填（引擎原生发现结果）；无内容的字段省略或空数组。
 * - `features` 只填本适配器实际支持的 chat.v3 能力名，取值必须来自
 *   `CHAT_CATALOG_FEATURES`（第一批候选：usage / todo / compaction / toolOutput /
 *   reasoningEnd / subagents / mcpStatus / skills）。host 会再与已知名取交集，
 *   Web 不得按引擎名推断能力。
 * - `models` 第一批不使用：默认模型只由运行时 `defaultModels` 决定。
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
      kind: ChatApprovalKind
      tool: string
      summary: string
      target?: string
      command?: string
      choices: ChatApprovalDecision[]
    }
  /** 引擎侧取消/失效了某个原生审批（例如 Codex serverRequest/resolved、中断）。 */
  | { type: 'approval_cancelled'; nativeRef: string }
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
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; code: string; message: string }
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
  send(text: string, attachments: ChatAttachment[]): Promise<void>
  interrupt(): Promise<void>
  /** 只在空闲时调用（host 保证）。 */
  setMode(mode: ChatMode): Promise<void>
  /** 回答原生审批；adapter 负责把 once/session/reject 映射为引擎原生决定。 */
  answer(nativeRef: string, decision: ChatApprovalDecision): Promise<void>
  /**
   * 可选：返回当前 catalog 片段；host 在 `chat.catalog` 时调用并合成响应。
   * 变化时也可以推 `{type:'catalog'}` 事件通知 host 发 `catalog_changed`。
   */
  catalog?(): Promise<AdapterCatalog>
  close(): Promise<void>
}

export type EngineAdapterFactory = (engine: ChatEngine) => EngineAdapter
