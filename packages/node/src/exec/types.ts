/**
 * node-exec 的公共类型（docs/21 §1.2, §4.2, §4.3, §5）。
 *
 * 执行器只认两件事：node-core 的 `send`/`on` 结构面（回执经 outbox 持久化）
 * 与 {@link DshDriver} 适配接缝。它不 import control（D-2），也不直接读 DSH
 * 包；DSH 宿主以结构化接口传入（见 `dsh-adapter.ts`）。
 *
 * **输入映射**：`@starhive/contracts` 的 `task.dispatch.payload.input` 使用
 * `mode: 'session' | 'command' | 'message'`；执行器内部只区分 `dsh` 与
 * `command`，`session`/`message` 在 {@link extractExecInput} 中归一化为
 * `dsh`。`task.receipt` 不携带 token（docs/21 §4.2：线上 fencing 以
 * attemptId 为权威，token 为进程内保留字段）。{@link ExecInput} 仍是执行器
 * 的内部形状；测试可直接传。`prompt` 暂留在 payload 顶层，执行文本从那里取。
 *
 * @module @starhive/node/exec/types
 */
import type {
  AttemptId,
  CancelPayload,
  DispatchPayload,
  EnvelopeOfType,
  EnvelopeType,
  ReceiptEvidence,
  ReconcileRequestPayload,
  ReconcileResponsePayload,
  TaskId,
} from '@starhive/contracts'
import type { EnvelopeDraft } from '../core/protocol.js'

/** Execution mode resolved from the dispatch runtime plus the optional input. */
export type ExecMode = 'dsh' | 'command' | 'unsupported' | 'pending'

/** Optional execution input carried alongside a dispatch (M1 extension). */
export interface ExecInput {
  /** Explicit mode; wins over runtime/command inference. */
  mode?: 'dsh' | 'command'
  /** command mode: executable name/path (spawn without a shell). */
  command?: string
  /** command mode: argv after the executable. */
  args?: readonly string[]
  /** command mode: working directory, relative to the attempt dir unless absolute. */
  cwd?: string
  /** dsh mode: resume this native session instead of creating a new one. */
  sessionId?: string
  /** dsh mode: agent preset passed to session creation. */
  agentPreset?: string
  /** dsh mode: model route overrides. */
  provider?: string
  model?: string
  reasoningEffort?: string
  /** dsh mode: projection epoch; defaults to `0`. */
  epoch?: number
}

/** Minimal envelope transport surface node-exec needs from node-core. */
export interface ExecCore {
  readonly config: {
    readonly deviceId: string
    readonly databasePath: string
  }
  send(draft: EnvelopeDraft): unknown
  on<T extends EnvelopeType>(
    type: T,
    handler: (envelope: EnvelopeOfType<T>) => void | Promise<void>,
  ): () => void
  /**
   * Optional durable-source hook: when present, node-exec registers its event
   * ledger so node-core can answer `sync.reconcile` without knowing storage.
   */
  setReconcileSource?(
    source: (request: ReconcileRequestPayload) => ReconcileResponsePayload | Promise<ReconcileResponsePayload>,
  ): () => void
}

/** Logger surface; bridged to Cordis in the plugin entry and silenced in tests. */
export interface ExecLogger {
  info(message: string, meta?: unknown): void
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void
}

/** Locally retained result details; the wire result evidence only carries outcome. */
export interface ExecResultSummary {
  mode: ExecMode
  outcome?: 'succeeded' | 'failed'
  sessionId?: string
  turn?: number | null
  reason?: string | null
  assistantText?: string | null
  exitCode?: number | null
  signal?: string | null
  workDir?: string
  stdoutTail?: string
  stderrTail?: string
  error?: string
  eventCursor?: { streamId: string; seq: number }
}

/** Constructor options for {@link NodeExecService}. */
export interface NodeExecOptions {
  core: ExecCore
  /** Injected DSH driver (the plugin builds the real one from the host context). */
  driver: import('./dsh-adapter.js').DshDriver
  /** Node home; defaults to the directory of node-core's database. */
  home?: string
  /** Lease/receipt SQLite path; defaults to `<home>/exec.db`. */
  databasePath?: string
  /** Attempt work directories root; defaults to `<home>/work`. */
  workRoot?: string
  promptTimeoutMs?: number
  cancelTimeoutMs?: number
  /** Delay between SIGTERM and SIGKILL when cancelling a command. */
  killTimeoutMs?: number
  /** Extra time to wait for the supervised exit after SIGKILL. */
  confirmTimeoutMs?: number
  /** dsh transcript/event batch page size. */
  eventPageSize?: number
  logger?: ExecLogger
}

/** Envelope handed to `handleDispatch`; payload plus optional local input. */
export interface DispatchRequest {
  payload: DispatchPayload
  input?: ExecInput
}

/** Envelope handed to `handleCancel`. */
export type CancelRequest = CancelPayload

/** Receipt evidence used by the executor; alias for readability. */
export type ExecReceiptEvidence = ReceiptEvidence

export type ExecTaskId = TaskId
export type ExecAttemptId = AttemptId
