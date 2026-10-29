/**
 * Envelope fixtures for contract tests (not product code).
 *
 * @module @starhive/node/core/test-helpers/envelopes
 */
import {
  ENVELOPE_VERSION,
  envelopeSchema,
  newAgentId,
  newAttemptId,
  newCorrelationId,
  newMessageId,
  newTaskId,
  type Envelope,
  type EnvelopeOfType,
} from '@starhive/contracts'

export function makeDispatchEnvelope(
  overrides: Record<string, unknown> = {},
): EnvelopeOfType<'task.dispatch'> {
  const raw: Record<string, unknown> = {
    v: ENVELOPE_VERSION,
    type: 'task.dispatch',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: {
      taskId: newTaskId(),
      attemptId: newAttemptId(),
      kind: 'job',
      runtime: 'dsh',
      dispatchTarget: {
        agentDefId: newAgentId(),
        version: 'v1',
        deviceId: 'dev_testnode',
      },
      prompt: 'hello from control',
      input: { mode: 'session', prompt: 'hello from control' },
    },
    ...overrides,
  }
  return envelopeSchema.parse(raw) as EnvelopeOfType<'task.dispatch'>
}

export function makeCancelEnvelope(
  overrides: Record<string, unknown> = {},
): EnvelopeOfType<'task.cancel'> {
  const raw: Record<string, unknown> = {
    v: ENVELOPE_VERSION,
    type: 'task.cancel',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: {
      taskId: newTaskId(),
      attemptId: newAttemptId(),
    },
    ...overrides,
  }
  return envelopeSchema.parse(raw) as EnvelopeOfType<'task.cancel'>
}

export function makeReceiptEnvelope(
  overrides: Record<string, unknown> = {},
): EnvelopeOfType<'task.receipt'> {
  const raw: Record<string, unknown> = {
    v: ENVELOPE_VERSION,
    type: 'task.receipt',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: {
      taskId: newTaskId(),
      attemptId: newAttemptId(),
      evidence: { kind: 'result', outcome: 'succeeded', artifacts: [] },
    },
    ...overrides,
  }
  return envelopeSchema.parse(raw) as EnvelopeOfType<'task.receipt'>
}

/** Untyped JSON shape of an envelope (what actually travels on the wire). */
export function wire(envelope: Envelope): Record<string, unknown> {
  return JSON.parse(JSON.stringify(envelope)) as Record<string, unknown>
}
