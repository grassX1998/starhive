import type {
  ChatApprovalDecision,
  ChatAttachment,
  ChatMode,
  ChatSnapshotEventV3,
  ChatStreamEvent,
  ChatSummary,
  ErrorCode,
  HostHello,
} from '@starhive/protocol'

import type { EngineRuntime, EngineRuntimeUnavailable } from './contracts.js'

export type ChatSnapshotEvent = ChatSnapshotEventV3

/**
 * broker ⇄ agent-host 私有 IPC（行分隔 JSON，unix socket）。
 *
 * 事件唯一来源是 host：host 先写 jsonl（fsync）再经 `event` 发布；broker 只读日志
 * 做回放，不写事件（除 host 死亡后的恢复性 expired 记录）。
 *
 * 运行时（含密钥 env）只经 `runtime` 消息下发，绝不进 argv / tmux 环境 / 日志。
 */
export const MAX_HOST_LINE_BYTES = 8 * 1024 * 1024

export type ChatHostOp =
  | 'send'
  | 'interrupt'
  | 'approve'
  | 'approvalBatch'
  | 'approveBatch'
  | 'answer'
  | 'setMode'
  | 'setModel'
  | 'queueEdit'
  | 'fork'
  | 'rewindFiles'
  | 'revert'
  | 'compact'
  | 'rename'
  | 'mcp'
  | 'export'
  | 'diff'
  | 'childHistory'
  | 'stopTask'
  | 'appendEvent'
  | 'close'
  | 'snapshot'
  | 'state'
  | 'catalog'

/**
 * host 在 hello.caps 里声明的能力。旧 host 省略；manager 据此决定第二批/第三批 op 是否可用。
 * - `catalog` / `blob` / `v3events`：第一批。
 * - `interactions2`：第二批（问题卡、单次提案审阅、setModel、queueEdit、运行中 setMode）。
 * - `sessionOps3`：第三批（计划审阅、fork、rewindFiles、revert、compact、mcp、export、diff、childHistory）。
 */
export const HOST_CAP_CATALOG = 'catalog'
export const HOST_CAP_BLOB = 'blob'
export const HOST_CAP_V3_EVENTS = 'v3events'
export const HOST_CAP_INTERACTIONS2 = 'interactions2'
export const HOST_CAP_SESSION_OPS3 = 'sessionOps3'
export const HOST_CAP_STOP_TASK = 'stopTask'

export interface ChatSendInput {
  text: string
  attachments?: ChatAttachment[]
}

export interface ChatApproveInput {
  requestId: string
  decision: ChatApprovalDecision
}

export interface ChatSetModeInput {
  mode: ChatMode
}

export interface ChatSnapshotInput {
  fromSeq: number
}

/** 回放帧：seq 单调、事件已按 chatStreamEventSchema 过滤（未知事件已投影为 gap）。 */
export interface ChatReplayEvent {
  seq: number
  event: ChatStreamEvent
}

/**
 * host 随 snapshot 响应返回的尾部事件字节上限。留出余量低于
 * `MAX_HOST_LINE_BYTES`；超限时改发快照（快照受消息预算约束，体积有界）。
 */
export const MAX_SNAPSHOT_REPLAY_BYTES = 4 * 1024 * 1024

export interface ChatSnapshotResult {
  summary: ChatSummary
  /** 订阅屏障：此刻已写入日志的最后 seq，回放到此为止。 */
  replayTo: number
  /**
   * fromSeq < baseSeq 时给出的快照。活 host 的快照标 baseSeq = 当前 lastSeq
   * （状态已含全部尾日志），manager 不得再从旧 baseSeq 重放尾部。
   */
  snapshot?: ChatSnapshotEvent
  /**
   * 无快照时需要补发的尾部事件（seq 在 (fromSeq, replayTo]）。host 在自己的写屏障里
   * 同步读取，天然不会与 host 压缩交错，manager 不得再自行读盘。
   */
  events?: ChatReplayEvent[]
}

export type HostToBrokerMessage =
  /** caps 为 host 声明的能力（catalog/blob/v3events）；hostVersion 为 host 运行版本；旧 host 省略。 */
  | ({ t: 'hello' } & HostHello & { caps?: string[]; hostVersion?: string })
  | { t: 'event'; seq: number; event: ChatStreamEvent }
  /** host 在事件流之外修改了 meta（如引擎异步生成会话标题）时通知 broker 失效列表缓存并广播 chats-changed。 */
  | { t: 'meta_changed' }
  | { t: 'res'; id: string; ok: true; body: unknown }
  | { t: 'res'; id: string; ok: false; error: { code: ErrorCode; message: string } }

export type BrokerToHostMessage =
  | { t: 'welcome'; hostProto: number; lastSeq: number }
  | { t: 'runtime'; runtime: EngineRuntime }
  | { t: 'runtime_unavailable'; unavailable: EngineRuntimeUnavailable }
  | { t: 'op'; id: string; op: ChatHostOp; body: unknown; deadlineMs?: number }
  | { t: 'cancel_op'; id: string }

/**
 * 行解码器：按 `\n` 切分、丢弃空行，单行超过 8 MiB 视为协议错误。
 * 返回 `{lines, error}`，调用方决定是否断开连接。
 */
export function decodeHostLines(
  buffer: Buffer,
  onLine: (value: unknown) => void,
): { rest: Buffer; error?: string } {
  let start = 0
  for (;;) {
    const newline = buffer.indexOf(0x0a, start)
    if (newline < 0) break
    const line = buffer.subarray(start, newline)
    start = newline + 1
    if (line.length === 0) continue
    if (line.length > MAX_HOST_LINE_BYTES) {
      return { rest: Buffer.alloc(0), error: 'ipc line exceeds limit' }
    }
    let value: unknown
    try {
      value = JSON.parse(line.toString('utf8')) as unknown
    } catch {
      return { rest: buffer.subarray(start), error: 'ipc line is not valid JSON' }
    }
    onLine(value)
  }
  const rest = buffer.subarray(start)
  if (rest.length > MAX_HOST_LINE_BYTES) {
    return { rest: Buffer.alloc(0), error: 'ipc partial line exceeds limit' }
  }
  return { rest }
}

export function encodeHostLine(message: HostToBrokerMessage | BrokerToHostMessage): string {
  return `${JSON.stringify(message)}\n`
}

/** 可能等待慢引擎冷启动/会话初始化的 host op 默认超时（覆盖 agy 90s / opencode 插件 90s）。 */
export const ADAPTER_INIT_OP_TIMEOUT_MS = 105_000

const ADAPTER_INIT_BLOCKING_OPS: ReadonlySet<ChatHostOp> = new Set([
  'send',
  'setMode',
  'setModel',
  'catalog',
  'compact',
  'mcp',
  'fork',
  'rewindFiles',
  'revert',
])

/** 计算单次 broker → host 请求的超时：尊重显式 timeoutMs，未显式覆盖 hostOpTimeoutMs 时放宽慢启动类 op。 */
export function resolveHostOpTimeoutMs(
  op: ChatHostOp,
  defaultOpTimeoutMs: number,
  explicitTimeoutMs: number | undefined,
  hasCustomDefaultOpTimeout: boolean,
): number {
  const base =
    explicitTimeoutMs ??
    (!hasCustomDefaultOpTimeout && ADAPTER_INIT_BLOCKING_OPS.has(op)
      ? Math.max(defaultOpTimeoutMs, ADAPTER_INIT_OP_TIMEOUT_MS)
      : defaultOpTimeoutMs)
  return Math.max(50, base)
}

/** 宽松判断 host 消息形状；严格字段由消费方按 op 再校验。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
