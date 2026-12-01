import {
  CHAT_ENGINE_MODES,
  type ChatCatalogFeature,
  type ChatQuestion,
} from '@starhive/protocol'

export const API_PREFIX = '/api'
export const SERVER_USERNAME = 'opencode'
export const READY_TIMEOUT_MS = 30_000
/** 启用 npm 插件（oh-my-opencode-slim / opencode-dcp）时的冷启动就绪超时。 */
export const READY_TIMEOUT_WITH_PLUGINS_MS = 90_000
export const TERMINATE_GRACE_MS = 3_000
export const CATALOG_REFRESH_DEBOUNCE_MS = 120
export const BACKGROUND_CHILD_RECONCILE_MS = 15_000
export const CHILD_PROGRESS_THROTTLE_MS = 2_500
export const SHELL_OUTPUT_POLL_MS = 250
export const SHELL_OUTPUT_FAST_MS = 10
/** 单次 shell 输出读取上限；远小于 MAX_CHAT_TEXT_CHARS，保证一帧放得下。 */
export const SHELL_OUTPUT_LIMIT_BYTES = 64 * 1024
export const SHELL_OUTPUT_MAX_BYTES = 32 * 1024 * 1024
/** OpenCode 的 primary agent 中可作为对话模式的取值（见协议 CHAT_ENGINE_MODES.opencode）。 */
export const OPENCODE_CHAT_MODES = new Set<string>(CHAT_ENGINE_MODES.opencode.modes)
export const OPENCODE_CATALOG_FEATURES: ChatCatalogFeature[] = [
  'usage',
  'todo',
  'compaction',
  'toolOutput',
  'reasoningEnd',
  'subagents',
  'mcpStatus',
  'skills',
  'question',
  'setModel',
  'commands',
  'shell',
  'mentions',
  'queue',
  'queueCancel',
  'steer',
  'interrupt',
  'fork',
  'revert',
  'compact',
  'export',
  'mcpControl',
  'childHistory',
  'stopTask',
]
export const CATALOG_SIGNAL_EVENTS = new Set([
  'agent.updated',
  'command.updated',
  'skill.updated',
  'config.updated',
  'mcp.status.changed',
  'mcp.tools.changed',
  'model.updated',
  'provider.updated',
])

export interface ActiveTurn {
  id: string
  text: string
  /** 当前 text part 在 `text` 里的起点（多步对话里每一步的 ordinal 都从 0 开始）。 */
  partStart: number
  /** 当前 text part 已累积的增量。 */
  partText: string
  rejected: boolean
  errorEmitted: boolean
}

export interface ReasoningBlock {
  blockId: string
  startedAt: number
  hadDelta: boolean
}

export interface ShellPoll {
  shellID: string
  cursor: number
  timer: NodeJS.Timeout | null
  stopped: boolean
  /** 本 poll 已发出的字节（用于显式 shell 的最终 output）。 */
  outputText: string
}

/** 用户显式执行的 shell（`!cmd`）；原生事件里没有 assistant tool id，用合成 id 呈现。 */
export interface ExplicitShell {
  toolId: string
  command: string
  startedAt: number
}

/** 已映射的原生表单（OpenCode form）。nativeRef 用 formID。 */
export interface PendingForm {
  formID: string
  sessionID: string
  questions: ChatQuestion[]
}

export type QueueDelivery = 'queue' | 'steer'

export interface QueueEntry {
  inboxID: string
  clientMessageId: string
  preview: string
  delivery: QueueDelivery
  state: 'queued' | 'sending' | 'delivered' | 'cancelled' | 'failed'
  version: number
}

export interface PendingQueueSend {
  clientMessageId: string
  preview: string
  delivery: QueueDelivery
}

/** HTTP 请求失败时记录连接是否已建立，用于 V4 的送达分类。 */
export class OpencodeRequestError extends Error {
  readonly sent: boolean

  constructor(message: string, sent: boolean) {
    super(message)
    this.name = 'OpencodeRequestError'
    this.sent = sent
  }
}

/**
 * start 阶段的失败分类。contracts.ts 的 `EngineAdapter.start` 只能抛 Error，
 * agent-host 目前统一记成 kind:'engine'；带上 kind 便于调用方/后续版本还原真实原因。
 */
export class OpencodeStartError extends Error {
  readonly kind: 'auth' | 'engine' | 'network'

  constructor(kind: 'auth' | 'engine' | 'network', message: string) {
    super(message)
    this.name = 'OpencodeStartError'
    this.kind = kind
  }
}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function responseErrorKind(status: number): 'auth' | 'network' | 'engine' | 'internal' {
  if (status === 401 || status === 403) return 'auth'
  if (status >= 500) return 'engine'
  return 'internal'
}
