import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import {
  MAX_CHAT_ATTACHMENTS_PER_MESSAGE,
  chatAttachmentSchema,
  type ChatAttachment,
  type HostAgentModelSelection,
} from '@starhive/protocol'

import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { BrokerRequestError } from '../shared/errors.js'
import { errorMessageOf, isPermanentErrorMessage, isTransientError } from '../shared/retry.js'
import type { HostTurnOrigin } from './types.js'

/** Host Agent 轮次级兜底：整轮共享最多 2 次自动重试，退避 1.5s → 4s。 */
export const HOST_TURN_RETRY_DELAYS_MS: readonly number[] = [1_500, 4_000]

/** 模型能力同步延迟导致的偶发「模型不存在」类错误（同一模型下一轮通常即可恢复）。 */
const MODEL_SYNC_FLAKY_PATTERN = /unknown model|model[^\n]{0,60}(?:not found|does not exist)/i

/** 可能为瞬时故障的 HTTP 状态码（仍需经永久性错误文本排除，如 429 insufficient_quota）。 */
const TRANSIENT_HTTP_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 529])

/**
 * 判定 Host Agent LLM 调用失败是否值得自动重试：
 * - 用户中断（AbortError）、鉴权/配额/非法请求等永久性错误一律不重试；
 * - 429 / 5xx / 超时 / 连接抖动 / 流提前中断，以及模型同步延迟的 Unknown model（HTTP 400/404）可重试。
 */
export function isRetryableHostTurnError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return false
  const explicitRetryable = (error as { retryable?: unknown } | null)?.retryable
  if (typeof explicitRetryable === 'boolean') return explicitRetryable
  const message = errorMessageOf(error)
  const status = (error as { status?: unknown } | null)?.status
  if (typeof status === 'number') {
    if ((status === 400 || status === 404) && MODEL_SYNC_FLAKY_PATTERN.test(message)) return true
    if (!TRANSIENT_HTTP_STATUS.has(status) && !(status >= 500 && status <= 599)) return false
    return !isPermanentErrorMessage(message)
  }
  if (MODEL_SYNC_FLAKY_PATTERN.test(message) && !isPermanentErrorMessage(message)) return true
  return isTransientError(error)
}

type RouteResolver = (
  selection?: HostAgentModelSelection,
) => { ok: true; route: { providerId: string; model: string } } | { ok: false; reason: string }

/** 新的模型选择是否改变了实际生效的 provider/model（仅改写法、如默认→显式同一模型，视为未变）。 */
export function effectiveModelChanged(
  resolve: RouteResolver,
  prev: HostAgentModelSelection | undefined,
  next: HostAgentModelSelection | undefined,
): boolean {
  if (next === undefined) return false
  const key = (selection: HostAgentModelSelection | undefined): string => {
    const res = resolve(selection)
    return res.ok ? `${res.route.providerId}\u0000${res.route.model}` : `!${JSON.stringify(selection ?? {})}`
  }
  return key(prev) !== key(next)
}

/** 失败轮次持久化记录（host 目录下 `failed-turn.json`）：broker 重启后手动重试依旧可用。 */
export interface FailedHostTurnRecord {
  origin: HostTurnOrigin
  /** 原始 LLM 载荷（与首跑完全一致，避免重放时被截断或改写）。 */
  payloadText: string
  /** 可选：原始随消息附带的附件列表（供手动重试完整保留附件）。 */
  attachments?: ChatAttachment[]
  /** 触发条目 seq（user / system_event），重放时从历史中排除以免与实时尾部重复。 */
  triggerSeq: number
  /** 失败时写入的 error 条目 seq。 */
  errorSeq: number
  /** 本轮是否已发起过写类工具（mutation / safe_mutation）；为 true 时拒绝整轮重放，避免重复副作用。 */
  sideEffects: boolean
  at: string
}

const FAILED_TURN_FILE = 'failed-turn.json'

function parseFailedTurnRecord(value: unknown): FailedHostTurnRecord | null {
  if (value === null || typeof value !== 'object') return null
  const r = value as Record<string, unknown>
  if (r.origin !== 'user' && r.origin !== 'event') return null
  if (typeof r.payloadText !== 'string') return null
  if (typeof r.triggerSeq !== 'number' || !Number.isInteger(r.triggerSeq) || r.triggerSeq <= 0) return null
  if (typeof r.errorSeq !== 'number' || !Number.isInteger(r.errorSeq) || r.errorSeq <= 0) return null
  const attachments: ChatAttachment[] = []
  if (Array.isArray(r.attachments)) {
    for (const item of r.attachments.slice(0, MAX_CHAT_ATTACHMENTS_PER_MESSAGE)) {
      const parsed = chatAttachmentSchema.safeParse(item)
      if (parsed.success) attachments.push(parsed.data)
    }
  }
  if (r.payloadText.length === 0 && attachments.length === 0) return null
  return {
    origin: r.origin,
    payloadText: r.payloadText,
    ...(attachments.length > 0 ? { attachments } : {}),
    triggerSeq: r.triggerSeq,
    errorSeq: r.errorSeq,
    sideEffects: r.sideEffects === true,
    at: typeof r.at === 'string' ? r.at : '',
  }
}

/** 按 hostId 读写失败轮次记录；任何一轮成功结束都会清除，新的失败会覆盖旧记录。 */
export class FailedHostTurnStore {
  constructor(private readonly dirFor: (hostId: string) => string) {}

  private pathFor(hostId: string): string {
    return join(this.dirFor(hostId), FAILED_TURN_FILE)
  }

  read(hostId: string): FailedHostTurnRecord | null {
    try {
      return parseFailedTurnRecord(JSON.parse(readFileSync(this.pathFor(hostId), 'utf8')))
    } catch {
      return null
    }
  }

  write(hostId: string, record: FailedHostTurnRecord): void {
    mkdirSync(this.dirFor(hostId), { recursive: true, mode: 0o700 })
    atomicWriteJsonSync(this.pathFor(hostId), record)
  }

  clear(hostId: string): void {
    rmSync(this.pathFor(hostId), { force: true })
  }
}

function sideEffectRetryError(): BrokerRequestError {
  return new BrokerRequestError(
    'BAD_REQUEST',
    '失败轮次中已执行过写操作工具，为避免重复执行不支持直接重试，请确认现状后重新发送指令',
  )
}

function noRetryableTurnError(): BrokerRequestError {
  return new BrokerRequestError('NOT_FOUND', '没有可重试的失败轮次')
}

function hostBusyError(): BrokerRequestError {
  return new BrokerRequestError('CONFLICT', '当前仍有进行中或排队的轮次，请稍后再重试')
}

/** 校验并取出可重放的失败轮次记录；运行/排队中或已执行写工具时抛出标准协议错误。 */
export function requireRetryableFailedTurn(input: {
  busy: boolean
  failed: FailedHostTurnRecord | null
}): FailedHostTurnRecord {
  if (input.busy) throw hostBusyError()
  if (input.failed === null) throw noRetryableTurnError()
  if (input.failed.sideEffects) throw sideEffectRetryError()
  return input.failed
}

/** 按 hostId 维护当前轮次的「自动重试取消」控制器：用户切换模型时立即取消后续自动重试。 */
export class HostTurnRetryCancels {
  private readonly controllers = new Map<string, AbortController>()

  register(hostId: string, ctrl: AbortController): void {
    this.controllers.set(hostId, ctrl)
  }

  clear(hostId: string, ctrl: AbortController): void {
    if (this.controllers.get(hostId) === ctrl) this.controllers.delete(hostId)
  }

  cancel(hostId: string): void {
    this.controllers.get(hostId)?.abort()
  }
}
