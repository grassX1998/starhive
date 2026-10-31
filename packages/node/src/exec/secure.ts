/**
 * Secure-client wiring for WP05's node-exec plugin (oracle-plan §2.1/§2.4).
 *
 * The executor was written against node-core's v1 `on('task.dispatch')` /
 * `send()` surface. On the secure link the same work is consumed from the
 * durable v2 inbox after `active`, and receipts/event batches go back through
 * `sendDurable` (persisted in the node outbox until the peer acks).
 *
 * `task.dispatch`/`task.cancel` payload schemas are shared between v1 and v2,
 * so only the envelope shell is lifted. A receipt produced before admission
 * reaches `active` is queued in the outbox and flushed by the client's own
 * activation path instead of being dropped.
 *
 * @module @starhive/node/exec/secure
 */
import {
  envelopeV2Schema,
  newCorrelationId,
  newMessageId,
  type EnvelopeOfType,
  type EnvelopeV2,
  type EnvelopeV2Type,
} from '@starhive/contracts'
import type { DurableNodeConsumer } from '../core/durable.js'
import type { EnvelopeDraft } from '../core/protocol.js'
import { extractExecInput, type NodeExecService } from './executor.js'
import type { ExecLogger } from './types.js'

/** Structural slice of `NodeSecureClient` used by this bridge. */
export interface SecureExecClient {
  readonly isActive: boolean
  readonly approvalRevision: number | undefined
  sendDurable(envelope: EnvelopeV2): void
  onDurable(type: EnvelopeV2Type, consumer: DurableNodeConsumer): void
  readonly store: {
    insertOutboxV2(envelope: EnvelopeV2): boolean
  }
}

const NOOP_LOGGER: ExecLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

function toEnvelopeV2(
  client: SecureExecClient,
  draft: EnvelopeDraft,
): EnvelopeV2 {
  const revision = client.approvalRevision
  return envelopeV2Schema.parse({
    v: 2,
    type: draft.type,
    messageId: draft.messageId ?? newMessageId(),
    correlationId: draft.correlationId ?? newCorrelationId(),
    sentAt: draft.sentAt ?? new Date().toISOString(),
    ...(revision === undefined ? {} : { admissionRevision: revision }),
    ...(draft.deadline === undefined ? {} : { deadline: draft.deadline }),
    payload: draft.payload,
  })
}

function enqueue(client: SecureExecClient, envelope: EnvelopeV2): void {
  if (client.isActive) {
    try {
      client.sendDurable(envelope)
      return
    } catch {
      // A duplicate messageId with a different `sentAt` is ignored here; the
      // first durable copy is already the authoritative one.
      client.store.insertOutboxV2(envelope)
      return
    }
  }
  // Not active yet (e.g. startup recovery): persist and let the client flush
  // this row on activation.
  client.store.insertOutboxV2(envelope)
}

/**
 * Register the durable dispatch/cancel consumers, route receipts through the
 * secure outbox, and run executor recovery. Returns a dispose handle (durable
 * consumers live for the process; closing the service tears down the store).
 */
export function attachSecureExec(
  client: SecureExecClient,
  service: NodeExecService,
  logger: ExecLogger = NOOP_LOGGER,
): () => void {
  service.setEnvelopeSink((draft) => {
    const envelope = toEnvelopeV2(client, draft)
    try {
      enqueue(client, envelope)
    } catch (error) {
      logger.warn('[starhive-node-exec] envelope emission failed', {
        type: envelope.type,
        error: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
    return envelope
  })

  // Dispatch is fire-and-forget, matching the v1 `core.on('task.dispatch')`
  // semantics: `handleDispatch` creates the lease and marks it running
  // synchronously before its first await, so marking the row processed here is
  // safe (a crash afterward recovers the running lease as `uncertainty`). If we
  // awaited the whole turn, the durable drain would stay inside this row and a
  // later `task.cancel` for the same device could never preempt a long prompt.
  client.onDurable('task.dispatch', (context) => {
    const incoming = context.row.envelope
    if (incoming.type !== 'task.dispatch') return
    void service
      .handleDispatch(
        incoming as unknown as EnvelopeOfType<'task.dispatch'>,
        extractExecInput(incoming.payload),
      )
      .catch((error) => {
        logger.error('[starhive-node-exec] background dispatch failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      })
    context.markProcessed()
  })

  client.onDurable('task.cancel', async (context) => {
    const incoming = context.row.envelope
    if (incoming.type !== 'task.cancel') return
    await service.handleCancel(
      incoming.payload as EnvelopeOfType<'task.cancel'>['payload'],
    )
    context.markProcessed()
  })

  service.start()
  return () => {}
}
