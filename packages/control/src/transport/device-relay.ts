/**
 * Volatile query + durable command relay for node-side workspace/agent work
 * (WP09b, oracle-plan §3.2/§5.3).
 *
 * The secure v2 gateway already speaks the wire types; this module owns the
 * control-side request/response bookkeeping the HTTP surface must not know:
 *
 * - `device.query` is volatile request/response. A requestId correlates the
 *   reply; a missing reply times out (`TIMEOUT`), and a non-active connection
 *   is rejected before the socket write (`DEVICE_PENDING` / `DEVICE_OFFLINE`).
 * - `agent.command` is durable. The operation (requestKey → operationId) is a
 *   bounded in-memory projection; `agent.result` consumes update it and a
 *   replay of the same requestKey returns the stored operation instead of a
 *   second intent.
 *
 * Nothing here decodes terminal bytes or trusts transport acks as success:
 * `agent.result.status` comes from node evidence.
 *
 * @module @starhive/control/transport/device-relay
 */
import { randomUUID } from 'node:crypto'
import {
  deviceQueryPayloadSchema,
  deviceQueryResultPayloadSchema,
  envelopeV2Schema,
  newCorrelationId,
  newMessageId,
  type AgentCommandPayload,
  type AgentResultPayload,
  type AgentSessionDto,
  type DeviceQueryPayload,
  type DeviceQueryResultPayload,
  type EnvelopeError,
  type EnvelopeV2,
  type EnvelopeV2Type,
} from '@starhive/contracts'
import type { DurableConsumer } from './drain.js'
import type { AuthenticatedMessageContext } from './control/types.js'

/** Channel failure with a stable machine-readable code. */
export class DeviceRelayError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'DeviceRelayError'
    this.code = code
    this.details = details
  }
}

/**
 * Structural slice of `ControlTransportServer` this relay needs.
 *
 * v1 `LegacyTransportServer` exposes none of these; the relay then reports
 * `TRANSPORT_UNSUPPORTED` instead of pretending the query landed.
 */
export interface DeviceRelayTransport {
  readonly ttyProtocol?: 1 | 2
  onVolatile?(
    type: EnvelopeV2Type,
    handler: (
      envelope: EnvelopeV2,
      context: AuthenticatedMessageContext,
    ) => void | Promise<void>,
  ): () => void
  sendVolatileToDevice?(deviceId: string, envelope: EnvelopeV2): boolean
  sendDurable?(deviceId: string, envelope: EnvelopeV2): number
  registerDurableConsumer?(type: EnvelopeV2Type, consumer: DurableConsumer): void
  getConnectionEpoch?(deviceId: string): string | undefined
  getAdmissionRevision?(deviceId: string): number | undefined
  getConnectionPhase?(deviceId: string): string
  getDevice?(deviceId: string): unknown
}

/** Query ops the control HTTP surface relays (tools.status is control-only for now). */
export type RelayedQueryOp = 'fs.list' | 'workspace.resolve' | 'agents.list'

/** Query payload as supplied by the caller; the relay mints `requestId`. */
export type DeviceQueryRequest = DeviceQueryPayload extends infer T
  ? T extends { requestId: string }
    ? Omit<T, 'requestId'>
    : never
  : never

/** One already-validated query success payload. */
export type DeviceQuerySuccess = Extract<DeviceQueryResultPayload, { ok: true }>

/** Narrow one query success by its op discriminator. */
export type DeviceQuerySuccessFor<Op extends RelayedQueryOp> = Extract<
  DeviceQuerySuccess,
  { op: Op }
>

/** Operation projection exposed to `agents/get`; never persisted. */
export interface AgentOperationView {
  readonly operationId: string
  readonly deviceId: string
  readonly action: 'create' | 'terminate'
  readonly requestKey: string
  readonly instanceId: string
  status: 'pending' | 'succeeded' | 'failed' | 'uncertain'
  session?: AgentSessionDto
  error?: EnvelopeError
  readonly createdAt: string
  updatedAt: string
}

export interface DeviceRelayOptions {
  readonly transport: DeviceRelayTransport
  /** Milliseconds clock; injectable for deterministic assertions. */
  readonly now?: () => number
  /** Query timeout; the node answers fs.list/agents.list out of memory. */
  readonly queryTimeoutMs?: number
  /** Notified on every `agent.result`, before the operation map is read. */
  readonly onAgentResult?: (payload: AgentResultPayload) => void
}

interface PendingQuery {
  readonly deviceId: string
  readonly op: RelayedQueryOp
  /** Admission epoch at send time; a reply from another epoch is ignored. */
  readonly epoch: string | undefined
  readonly resolve: (value: DeviceQuerySuccess) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly detachSignal?: () => void
}

const DEFAULT_QUERY_TIMEOUT_MS = 5_000

function nowIso(now: () => number): string {
  return new Date(now()).toISOString()
}

function randomRequestId(): string {
  return `req_${randomUUID().replaceAll('-', '')}`
}

/**
 * Volatile query + durable command relay bound to one transport gateway.
 *
 * `start()` installs the volatile result handler and the durable
 * `agent.result` consumer; it is idempotent so a plugin reload never registers
 * the same durable consumer twice.
 */
export class DeviceRelayService {
  readonly #transport: DeviceRelayTransport
  readonly #now: () => number
  readonly #queryTimeoutMs: number
  readonly #onAgentResult: ((payload: AgentResultPayload) => void) | undefined
  readonly #pending = new Map<string, PendingQuery>()
  readonly #operations = new Map<string, AgentOperationView>()
  readonly #byRequestKey = new Map<string, AgentOperationView>()
  readonly #hashes = new Map<string, string>()
  #started = false
  #disposeVolatile: (() => void) | undefined

  constructor(options: DeviceRelayOptions) {
    this.#transport = options.transport
    this.#now = options.now ?? Date.now
    this.#queryTimeoutMs = options.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS
    this.#onAgentResult = options.onAgentResult
  }

  /** Install reply/result handlers exactly once. */
  start(): void {
    if (this.#started) return
    this.#started = true
    const onVolatile = this.#transport.onVolatile?.bind(this.#transport)
    if (onVolatile !== undefined) {
      this.#disposeVolatile = onVolatile('device.query.result', (envelope, context) => {
        this.#handleQueryResult(envelope, context)
      })
    }
    this.#transport.registerDurableConsumer?.('agent.result', (context) => {
      const envelope = context.row.envelope
      if (envelope.type !== 'agent.result') return
      this.#handleAgentResult(envelope.payload, context.peer)
      context.markProcessed()
    })
  }

  /** Release subscriptions and fail every in-flight query closed. */
  stop(): void {
    this.#disposeVolatile?.()
    this.#disposeVolatile = undefined
    for (const [requestId, pending] of this.#pending) {
      this.#pending.delete(requestId)
      clearTimeout(pending.timer)
      pending.detachSignal?.()
      pending.reject(
        new DeviceRelayError('STOPPED', 'the device relay stopped before the reply arrived', {
          requestId,
        }),
      )
    }
    this.#started = false
  }

  /**
   * Send one volatile `device.query` and await its correlated reply.
   *
   * The result is returned only when `ok: true`; node-side workspace errors
   * (`PATH_CHANGED`, `PATH_DENIED`, …) are rethrown with their stable code.
   */
  async query<Q extends DeviceQueryRequest & { op: RelayedQueryOp }>(
    deviceId: string,
    payload: Q,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
  ): Promise<DeviceQuerySuccessFor<Q['op']>> {
    this.#requireV2()
    const activeRevision = this.#requireActive(deviceId)
    const connectionEpoch = this.#transport.getConnectionEpoch?.(deviceId)
    const requestId = randomRequestId()
    const query = deviceQueryPayloadSchema.parse({ ...payload, requestId })
    if (options.signal?.aborted === true) {
      throw new DeviceRelayError('ABORTED', 'query was aborted before it was sent', {
        deviceId,
        op: query.op,
      })
    }

    const envelope = envelopeV2Schema.parse({
      v: 2,
      type: 'device.query',
      messageId: newMessageId(),
      correlationId: newCorrelationId(),
      sentAt: nowIso(this.#now),
      admissionRevision: activeRevision,
      payload: query,
    }) as EnvelopeV2

    return await new Promise<DeviceQuerySuccessFor<Q['op']>>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.#pending.delete(requestId)) return
        detachSignal?.()
        reject(
          new DeviceRelayError('TIMEOUT', `device ${deviceId} did not answer ${query.op}`, {
            deviceId,
            op: query.op,
            requestId,
            timeoutMs: options.timeoutMs ?? this.#queryTimeoutMs,
          }),
        )
      }, options.timeoutMs ?? this.#queryTimeoutMs)
      timer.unref?.()

      let detachSignal: (() => void) | undefined
      if (options.signal !== undefined) {
        const onAbort = (): void => {
          if (!this.#pending.delete(requestId)) return
          clearTimeout(timer)
          reject(
            new DeviceRelayError('ABORTED', 'query was aborted before the reply arrived', {
              deviceId,
              op: query.op,
              requestId,
            }),
          )
        }
        options.signal.addEventListener('abort', onAbort, { once: true })
        detachSignal = () => options.signal?.removeEventListener('abort', onAbort)
      }
      this.#pending.set(requestId, {
        deviceId,
        op: query.op as RelayedQueryOp,
        epoch: connectionEpoch,
        resolve: resolve as (value: DeviceQuerySuccess) => void,
        reject,
        timer,
        ...(detachSignal === undefined ? {} : { detachSignal }),
      })

      const send = this.#transport.sendVolatileToDevice?.bind(this.#transport)
      if (send === undefined || !send(deviceId, envelope)) {
        this.#pending.delete(requestId)
        clearTimeout(timer)
        detachSignal?.()
        reject(
          new DeviceRelayError('DEVICE_OFFLINE', `device ${deviceId} dropped the query`, {
            deviceId,
            op: query.op,
            requestId,
          }),
        )
      }
    })
  }

  /**
   * Persist one durable `agent.command` and record its pending projection.
   *
   * A replay of `(requestKey, requestHash)` returns the stored operation and
   * never emits a second intent; the same key with another hash is a conflict.
   */
  sendAgentCommand(deviceId: string, command: AgentCommandPayload): AgentOperationView {
    this.#requireV2()
    const activeRevision = this.#requireActive(deviceId)

    const existing = this.#byRequestKey.get(command.requestKey)
    if (existing !== undefined) {
      if (
        existing.action !== command.action ||
        this.#requestHashOf(existing) !== command.requestHash
      ) {
        throw new DeviceRelayError(
          'OPERATION_CONFLICT',
          'requestKey was already used with different command fields',
          { requestKey: command.requestKey, operationId: existing.operationId },
        )
      }
      return existing
    }
    if (this.#operations.has(command.operationId)) {
      throw new DeviceRelayError(
        'OPERATION_CONFLICT',
        'operationId is already used by another command',
        { operationId: command.operationId },
      )
    }

    const at = nowIso(this.#now)
    const operation: AgentOperationView = {
      operationId: command.operationId,
      deviceId,
      action: command.action,
      requestKey: command.requestKey,
      instanceId: command.instanceId,
      status: 'pending',
      createdAt: at,
      updatedAt: at,
    }
    this.#operations.set(operation.operationId, operation)
    this.#byRequestKey.set(command.requestKey, operation)
    this.#hashes.set(command.operationId, command.requestHash)

    const send = this.#transport.sendDurable?.bind(this.#transport)
    if (send === undefined) {
      this.#forget(operation)
      throw new DeviceRelayError(
        'TRANSPORT_UNSUPPORTED',
        'transport has no durable v2 command path',
      )
    }
    const envelope = envelopeV2Schema.parse({
      v: 2,
      type: 'agent.command',
      messageId: newMessageId(),
      correlationId: newCorrelationId(),
      sentAt: at,
      admissionRevision: activeRevision,
      payload: command,
    }) as EnvelopeV2
    try {
      send(deviceId, envelope)
    } catch (error) {
      this.#forget(operation)
      const message = error instanceof Error ? error.message : 'durable send failed'
      if (/not active|not connected|offline/i.test(message)) {
        throw new DeviceRelayError('DEVICE_OFFLINE', `device ${deviceId} is not active`, {
          deviceId,
        })
      }
      throw error
    }
    return operation
  }

  /** One stored agent operation, or `undefined` after a control restart. */
  getAgentOperation(operationId: string): AgentOperationView | undefined {
    return this.#operations.get(operationId)
  }

  // -------------------------------------------------------------------------
  // replies
  // -------------------------------------------------------------------------

  #handleQueryResult(
    envelope: EnvelopeV2,
    context: AuthenticatedMessageContext,
  ): void {
    if (envelope.type !== 'device.query.result') return
    const parsed = deviceQueryResultPayloadSchema.safeParse(envelope.payload)
    if (!parsed.success) return
    const pending = this.#pending.get(parsed.data.requestId)
    if (pending === undefined) return
    // Cross-device or cross-epoch forged replies are ignored: the legitimate
    // query stays pending (and times out) instead of being resolved by another
    // connection that merely guessed the requestId.
    if (pending.deviceId !== context.peerDeviceId) return
    if (pending.epoch !== undefined && pending.epoch !== context.connectionEpoch) return
    this.#pending.delete(parsed.data.requestId)
    clearTimeout(pending.timer)
    pending.detachSignal?.()

    if (parsed.data.ok) {
      pending.resolve(parsed.data)
      return
    }
    pending.reject(
      new DeviceRelayError(parsed.data.error.code, parsed.data.error.message, {
        deviceId: pending.deviceId,
        op: parsed.data.op,
        requestId: parsed.data.requestId,
        retryable: parsed.data.error.retryable,
      }),
    )
  }

  #handleAgentResult(
    payload: AgentResultPayload,
    peer: AuthenticatedMessageContext,
  ): void {
    try {
      this.#onAgentResult?.(payload)
    } catch {
      // The callback only warms projections; a failure must not block the
      // durable consumer (the result itself is still authoritative).
    }
    const operation = this.#operations.get(payload.operationId)
    if (operation === undefined) return
    // The authenticated peer must own the operation; otherwise a device could
    // mutate another device's projection by guessing an operationId.
    if (operation.deviceId !== peer.peerDeviceId) return
    operation.status = payload.status
    operation.updatedAt = nowIso(this.#now)
    if (payload.session !== undefined) operation.session = payload.session
    if (payload.error !== undefined) operation.error = payload.error
  }

  // -------------------------------------------------------------------------
  // guards
  // -------------------------------------------------------------------------

  #requireV2(): void {
    if (this.#transport.ttyProtocol !== 2) {
      throw new DeviceRelayError(
        'TRANSPORT_UNSUPPORTED',
        'device query/command requires the v2 secure transport',
      )
    }
  }

  /**
   * Only an active admission may carry business traffic.
   *
   * A live but pre-active connection (quarantined/admitted/ready) is
   * `DEVICE_PENDING`; no connection at all is `DEVICE_OFFLINE`.
   */
  #requireActive(deviceId: string): number {
    const phase = this.#transport.getConnectionPhase?.(deviceId)
    const device = this.#transport.getDevice?.(deviceId)
    if (device === undefined) {
      if (phase !== undefined && phase !== 'disconnected' && phase !== 'tls') {
        throw new DeviceRelayError('DEVICE_PENDING', `device ${deviceId} is not admitted yet`, {
          deviceId,
          phase,
        })
      }
      throw new DeviceRelayError('DEVICE_OFFLINE', `device ${deviceId} is not connected`, {
        deviceId,
        ...(phase === undefined ? {} : { phase }),
      })
    }
    if (phase !== undefined && phase !== 'active') {
      if (phase === 'disconnected' || phase === 'tls') {
        throw new DeviceRelayError('DEVICE_OFFLINE', `device ${deviceId} is offline`, {
          deviceId,
          phase,
        })
      }
      throw new DeviceRelayError('DEVICE_PENDING', `device ${deviceId} is not active`, {
        deviceId,
        phase,
      })
    }
    const revision = this.#transport.getAdmissionRevision?.(deviceId)
    if (revision === undefined) {
      throw new DeviceRelayError(
        'DEVICE_PENDING',
        `device ${deviceId} has no active approval revision`,
        { deviceId },
      )
    }
    return revision
  }

  /** Stable hash retained on the operation for requestKey conflict checks. */
  #requestHashOf(operation: AgentOperationView): string | undefined {
    return this.#hashes.get(operation.operationId)
  }

  #forget(operation: AgentOperationView): void {
    this.#operations.delete(operation.operationId)
    this.#byRequestKey.delete(operation.requestKey)
    this.#hashes.delete(operation.operationId)
  }
}
