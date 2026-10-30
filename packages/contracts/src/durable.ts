/**
 * Durable delivery policy shared by control and node (oracle-plan §5.2).
 *
 * This module carries no storage implementation: both ends persist an inbox with
 * the same status machine and derive the same serialisation key / retry delay.
 * Keeping the policy here means control and node cannot drift on when a message
 * is retryable or which work units must be processed in order.
 *
 * @module @starhive/contracts/durable
 */

/**
 * Durable inbox states.
 *
 * `legacy_unverified` is the isolation bucket for v1 rows that have no
 * authenticated peer; they are never migrated into trusted work.
 */
export const DURABLE_INBOX_STATUSES = [
  'pending',
  'processing',
  'processed',
  'rejected',
  'retry_wait',
  'recovery_required',
  'legacy_unverified',
] as const
export type DurableInboxStatus = (typeof DURABLE_INBOX_STATUSES)[number]

/** Maximum rows examined by one drain pass (§5.2: "每轮最多 100 行"). */
export const DURABLE_DRAIN_BATCH_SIZE = 100

/** Temporary errors retry at 1/2/4/8/16s; the fifth failure is terminal. */
export const DURABLE_RETRY_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const
export const DURABLE_MAX_RETRIES = DURABLE_RETRY_BACKOFF_MS.length

/**
 * Delay before the next attempt. `failures` is the number of attempts already
 * failed (1-based): `undefined` means no retry left → `recovery_required`.
 */
export function durableRetryDelayMs(failures: number): number | undefined {
  if (!Number.isInteger(failures) || failures < 1) {
    throw new Error('durable retry failures must be a positive integer')
  }
  return DURABLE_RETRY_BACKOFF_MS[failures - 1]
}

/** Structural-canonical JSON: object keys sorted, array order preserved. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value))
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => canonicalize(entry))
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) out[key] = canonicalize(record[key])
    return out
  }
  return value
}

function recordOf(payload: unknown): Record<string, unknown> {
  return payload !== null && typeof payload === 'object'
    ? (payload as Record<string, unknown>)
    : {}
}

/**
 * Work units an inbox row must be serialised against (§5.2: "每个
 * task/stream/operation 串行，不要求全机全局串行").
 *
 * A batch touching several streams is serialised against all of them; an
 * unclassified message falls back to its own messageId.
 */
export function durableSerialKeys(
  type: string,
  payload: unknown,
  messageId: string,
): string[] {
  const record = recordOf(payload)
  const keys = new Set<string>()
  const add = (prefix: string, value: unknown): void => {
    if (typeof value === 'string' && value.length > 0) keys.add(`${prefix}:${value}`)
  }

  add('task', record.taskId)
  add('attempt', record.attemptId)
  add('operation', record.operationId)
  add('instance', record.instanceId)
  add('stream', record.streamId)
  add('request', record.requestId)

  for (const field of ['events', 'streams', 'nextCursors'] as const) {
    const entries = record[field]
    if (!Array.isArray(entries)) continue
    for (const entry of entries) add('stream', recordOf(entry).streamId)
  }

  if (keys.size === 0) keys.add(`message:${messageId}`)
  return [...keys].sort()
}

/** True when a type is accepted pre-admission (register/handshake only). */
export const ADMISSION_FREE_MESSAGE_TYPES = [
  'device.register',
  'device.admission',
  'device.ready',
  'device.heartbeat',
] as const
export type AdmissionFreeMessageType = (typeof ADMISSION_FREE_MESSAGE_TYPES)[number]

/** `sync.reconcile` is a request one way and a response the other way. */
export function isReconcileRequestPayload(payload: unknown): boolean {
  return recordOf(payload).streams !== undefined
}
