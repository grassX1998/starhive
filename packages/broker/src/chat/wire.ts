import type {
  ChatAttachment,
  ChatApprovalDecision,
  ChatEvent,
  ChatMode,
  ChatSummary,
  ErrorCode,
  HostHello,
} from '@starhive/protocol'

import type { EngineRuntime, EngineRuntimeUnavailable } from './contracts.js'

export type ChatSnapshotEvent = Extract<ChatEvent, { type: 'snapshot' }>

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
  | 'setMode'
  | 'close'
  | 'snapshot'
  | 'state'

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

export interface ChatSnapshotResult {
  summary: ChatSummary
  /** 订阅屏障：此刻已写入日志的最后 seq，回放到此为止。 */
  replayTo: number
  /**
   * fromSeq < baseSeq 时给出的快照。活 host 的快照标 baseSeq = 当前 lastSeq
   * （状态已含全部尾日志），manager 不得再从旧 baseSeq 重放尾部。
   */
  snapshot?: ChatSnapshotEvent
}

export type HostToBrokerMessage =
  | ({ t: 'hello' } & HostHello)
  | { t: 'event'; seq: number; event: ChatEvent }
  | { t: 'res'; id: string; ok: true; body: unknown }
  | { t: 'res'; id: string; ok: false; error: { code: ErrorCode; message: string } }

export type BrokerToHostMessage =
  | { t: 'welcome'; hostProto: number; lastSeq: number }
  | { t: 'runtime'; runtime: EngineRuntime }
  | { t: 'runtime_unavailable'; unavailable: EngineRuntimeUnavailable }
  | { t: 'op'; id: string; op: ChatHostOp; body: unknown }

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

/** 宽松判断 host 消息形状；严格字段由消费方按 op 再校验。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
