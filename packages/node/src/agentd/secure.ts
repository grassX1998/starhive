/**
 * Secure-client wiring for WP07 workspace/query + agent lifecycle (oracle-plan
 * §2.5/§5.3).
 *
 * - `device.query` is volatile: results go back through `sendVolatile`, never
 *   the outbox, and are silently dropped if the connection is gone (control
 *   retries its own read).
 * - `agent.command` is durable: the consumer only runs after the `active`
 *   admission, executes the idempotent intent, and emits `agent.result` through
 *   `sendDurable`. Transport ack is not success evidence; `status` comes from
 *   observed tmux state.
 *
 * @module @starhive/node/agentd/secure
 */
import {
  envelopeV2Schema,
  newCorrelationId,
  newMessageId,
  type AgentResultPayload,
  type DeviceQueryPayload,
  type DeviceQueryResultPayload,
  type EnvelopeV2,
  type EnvelopeV2Type,
} from '@starhive/contracts'
import type {
  DurableNodeConsumer,
  DurableNodeContext,
} from '../core/durable.js'
import type { AgentdLogger } from './types.js'
import type { WorkspaceService as NodeWorkspaceService } from './workspace.js'

/** Structural slice of `NodeSecureClient` used by this bridge. */
export interface SecureWorkspaceClient {
  readonly isActive: boolean
  readonly approvalRevision: number | undefined
  readonly connectionEpoch: string | undefined
  sendVolatile(envelope: EnvelopeV2): boolean
  sendDurable(envelope: EnvelopeV2): void
  onVolatile(
    type: EnvelopeV2Type,
    handler: (envelope: EnvelopeV2) => void | Promise<void>,
  ): () => void
  onDurable(type: EnvelopeV2Type, consumer: DurableNodeConsumer): void
}

const NOOP_LOGGER: AgentdLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

function nowIso(): string {
  return new Date().toISOString()
}

function envelope(
  client: SecureWorkspaceClient,
  type: EnvelopeV2Type,
  correlationId: string,
  payload: unknown,
): EnvelopeV2 {
  const revision = client.approvalRevision
  return envelopeV2Schema.parse({
    v: 2,
    type,
    messageId: newMessageId(),
    correlationId,
    sentAt: nowIso(),
    ...(revision === undefined ? {} : { admissionRevision: revision }),
    payload,
  })
}

/**
 * Register the volatile query handler and the durable agent-command consumer.
 * Returns an unsubscribe function for both.
 */
export function attachSecureWorkspace(
  client: SecureWorkspaceClient,
  service: NodeWorkspaceService,
  logger: AgentdLogger = NOOP_LOGGER,
): () => void {
  const disposeQuery = client.onVolatile('device.query', async (incoming) => {
    if (incoming.type !== 'device.query') return
    service.setConnectionEpoch(client.connectionEpoch)
    const query = incoming.payload as DeviceQueryPayload
    const result: DeviceQueryResultPayload = await service.handleQuery(query, {
      ...(client.connectionEpoch === undefined
        ? {}
        : { connectionEpoch: client.connectionEpoch }),
    })
    try {
      const reply = envelope(
        client,
        'device.query.result',
        incoming.messageId,
        result,
      )
      if (!client.sendVolatile(reply)) {
        logger.warn('[starhive-node-agentd] query result dropped (socket closed)', {
          op: query.op,
        })
      }
    } catch (error) {
      logger.warn('[starhive-node-agentd] query result emission failed', {
        op: query.op,
        error: error instanceof Error ? error.name : 'unknown',
      })
    }
  })

  client.onDurable('agent.command', async (context: DurableNodeContext) => {
    const incoming = context.row.envelope
    if (incoming.type !== 'agent.command') return
    const result: AgentResultPayload = await service.executeAgentCommand(incoming.payload)
    const reply = envelope(client, 'agent.result', incoming.messageId, result)
    try {
      client.sendDurable(reply)
      context.markProcessed()
    } catch (error) {
      // Not processed: the durable drain retries the same requestKey, which
      // replays the stored intent result instead of creating a second session.
      logger.warn('[starhive-node-agentd] agent.result emission failed', {
        operationId: result.operationId,
        error: error instanceof Error ? error.message : 'unknown',
      })
      throw error
    }
  })

  return () => {
    disposeQuery()
  }
}
