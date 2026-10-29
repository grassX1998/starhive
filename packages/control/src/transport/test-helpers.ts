/**
 * Fixtures shared by transport tests (not product code).
 *
 * @module @starhive/control/transport/test-helpers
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
import { WebSocket, type RawData } from 'ws'

export const TEST_TOKEN = 'm0-test-token'
export const TEST_DEVICE_ID = 'dev_testnode'

export function makeRegisterEnvelope(
  deviceId = TEST_DEVICE_ID,
  capabilities: Record<string, unknown> = {},
): EnvelopeOfType<'device.register'> {
  return envelopeSchema.parse({
    v: ENVELOPE_VERSION,
    type: 'device.register',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: { deviceId, publicKey: 'm0-test-key', capabilities },
  }) as EnvelopeOfType<'device.register'>
}

export function makeHeartbeatEnvelope(
  deviceId = TEST_DEVICE_ID,
  status: 'online' | 'offline' | 'degraded' = 'online',
): EnvelopeOfType<'device.heartbeat'> {
  return envelopeSchema.parse({
    v: ENVELOPE_VERSION,
    type: 'device.heartbeat',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: { deviceId, status },
  }) as EnvelopeOfType<'device.heartbeat'>
}

/** Minimal `event.batch`: one projected event on one stream. */
export function makeEventBatchEnvelope(
  streamId = 'ses_teststream',
): EnvelopeOfType<'event.batch'> {
  return envelopeSchema.parse({
    v: ENVELOPE_VERSION,
    type: 'event.batch',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: {
      events: [
        {
          streamId,
          epoch: 0,
          seq: 0,
          type: 'turn.end',
          occurredAt: new Date().toISOString(),
          data: { reason: 'completed' },
        },
      ],
    },
  }) as EnvelopeOfType<'event.batch'>
}

/** Minimal `task.receipt` carrying a `started` evidence fact. */export function makeReceiptEnvelope(): EnvelopeOfType<'task.receipt'> {
  return envelopeSchema.parse({
    v: ENVELOPE_VERSION,
    type: 'task.receipt',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: {
      taskId: newTaskId(),
      attemptId: newAttemptId(),
      evidence: { kind: 'started' },
    },
  }) as EnvelopeOfType<'task.receipt'>
}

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
        deviceId: TEST_DEVICE_ID,
      },
      prompt: 'hello from control',
      input: { mode: 'session', prompt: 'hello from control' },
    },
    ...overrides,
  }
  return envelopeSchema.parse(raw) as EnvelopeOfType<'task.dispatch'>
}

/** Minimal `tty.stream` batch: one output frame on `tty:$0:%0`. */
export function makeTtyStreamEnvelope(
  frames: Array<{ seq: number; text?: string; generation?: number }> = [{ seq: 1 }],
  streamId = 'tty:$0:%0',
): EnvelopeOfType<'tty.stream'> {
  const parsedFrames = frames.map((frame) => ({
    streamId,
    generation: frame.generation ?? 1,
    paneId: '%0',
    seq: frame.seq,
    kind: 'output' as const,
    data: Buffer.from(frame.text ?? `frame-${frame.seq}`, 'utf8').toString('base64'),
  }))
  const last = parsedFrames[parsedFrames.length - 1] as (typeof parsedFrames)[number]
  return envelopeSchema.parse({
    v: ENVELOPE_VERSION,
    type: 'tty.stream',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: {
      frames: parsedFrames,
      cursor: { streamId, generation: last.generation, seq: last.seq },
    },
  }) as EnvelopeOfType<'tty.stream'>
}

/** Untyped JSON shape of an envelope (what actually travels on the wire). */
export function wire(envelope: Envelope): Record<string, unknown> {
  return JSON.parse(JSON.stringify(envelope)) as Record<string, unknown>
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(10)
  }
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  return Buffer.from(data).toString('utf8')
}

/** Minimal WS client for asserting the raw wire protocol (test tooling). */
export class RawClient {
  readonly frames: Record<string, unknown>[] = []

  private constructor(readonly socket: WebSocket) {
    socket.on('message', (data) => {
      this.frames.push(JSON.parse(rawDataToString(data)) as Record<string, unknown>)
    })
  }

  static connect(url: string, token?: string): Promise<RawClient> {
    return new Promise((resolve, reject) => {
      const socket =
        token === undefined
          ? new WebSocket(url)
          : new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } })
      const client = new RawClient(socket)
      socket.once('open', () => resolve(client))
      socket.once('error', (error) => {
        socket.terminate()
        reject(error)
      })
      socket.once('unexpected-response', (_request, response) => {
        socket.terminate()
        reject(new Error(`unexpected handshake response: ${response.statusCode}`))
      })
    })
  }

  send(frame: unknown): void {
    this.socket.send(JSON.stringify(frame))
  }

  /** Send unparseable bytes to exercise the parser's invalid-envelope path. */
  sendRaw(raw: string): void {
    this.socket.send(raw)
  }

  async waitFor(
    predicate: (frame: Record<string, unknown>) => boolean,
    from = 0,
    timeoutMs = 3_000,
  ): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs
    while (true) {
      const found = this.frames.slice(from).find(predicate)
      if (found !== undefined) return found
      if (Date.now() > deadline) {
        throw new Error(
          `timed out waiting for frame; received: ${JSON.stringify(this.frames.slice(from))}`,
        )
      }
      await sleep(10)
    }
  }

  close(): void {
    this.socket.terminate()
  }
}
