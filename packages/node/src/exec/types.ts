/**
 * node-exec 的公共类型（docs/21 §1.2, §4.2, §4.3, §5）。
 *
 * 执行器只认两件事：node-core 的 `send`/`on` 结构面（回执经 outbox 持久化）
 * 与 {@link DshDriver} 适配接缝。它不 import control（D-2），也不直接读 DSH
 * 包；DSH 宿主以结构化接口传入（见 `dsh-adapter.ts`）。
 *
 * **输入扩展说明**：当前 `@starhive/contracts` 的 `task.dispatch` payload 尚未
 * 携带执行输入（`input`），`task.receipt` 也没有 token 字段（docs/21 §4.2
 * 明确线上 fencing 以 attemptId 为权威，token 为进程内保留字段）。因此
 * {@link ExecInput} 是本包内的 M1 扩展：真实信封 handler 会尝试从 payload
 * 上提取同名对象；测试与后续 contracts 增量可直接传入。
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
