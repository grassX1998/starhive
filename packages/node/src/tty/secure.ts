/**
 * v2 secure tty bridge (oracle-plan §2.5, §5.3 / WP04).
 *
 * The v1 plugin registers `tty.*` handlers on `NodeCore`; the v2 channel is
 * `NodeSecureClient`, which exposes volatile send and volatile handlers. This
 * adapter keeps the same split:
 *
 * - `tty.attach` / `tty.input` / `tty.control` are volatile requests handled in
 *   memory (never an inbox row, never replayed after reconnect);
 * - `tty.input` gets an asynchronous `tty.result`: `accepted` only proves the
 *   bridge handed the keystroke to tmux, not that the shell command succeeded;
 * - `tty.stream` goes back through `sendVolatile`, so terminal bytes never enter
 *   the outbox.
 *
 * @module @starhive/node/tty/secure
 */
import {
  envelopeV2Schema,
  newCorrelationId,
  newMessageId,
  type EnvelopeV2,
  type EnvelopeV2OfType,
  type EnvelopeV2Type,
  type TtyStreamCursorV2,
  type TtyFrameV2,
  type TtyResultStatus,
} from '@starhive/contracts'
import type { TtyFrame, TtyStreamCursor } from '@starhive/contracts'
import { TtyError } from './tmux-cli.js'
import {
  NodeTtyService,
  type TtyFrameSink,
  type TtyLogger,
  type TtyRequestContext,
} from './service.js'

/** Structural slice of `NodeSecureClient` used by the bridge. */
export interface SecureTtyClient {
  readonly approvalRevision: number | undefined
  readonly connectionEpoch: string | undefined
  sendVolatile(envelope: EnvelopeV2): boolean
  onVolatile(
    type: EnvelopeV2Type,
    handler: (envelope: EnvelopeV2) => void | Promise<void>,
  ): () => void
}

const NOOP_LOGGER: TtyLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

function nowIso(): string {
  return new Date().toISOString()
}

/** Frame sink backed by the v2 volatile path (no outbox, no replay). */
export class SecureTtyFrameSink implements TtyFrameSink {
  readonly #client: SecureTtyClient
  readonly #logger: TtyLogger

  constructor(client: SecureTtyClient, logger: TtyLogger = NOOP_LOGGER) {
    this.#client = client
    this.#logger = logger
  }

  send(frames: TtyFrame[], cursor: TtyStreamCursor): void {
    const revision = this.#client.approvalRevision
    if (revision === undefined) {
      throw new Error('tty.stream requires an active admission revision')
    }
    const envelope = envelopeV2Schema.parse({
      v: 2,
      type: 'tty.stream',
      messageId: newMessageId(),
      correlationId: newCorrelationId(),
      sentAt: nowIso(),
      admissionRevision: revision,
      payload: {
        frames: frames as unknown as TtyFrameV2[],
        cursor: cursor as unknown as TtyStreamCursorV2,
      },
    })
    if (!this.#client.sendVolatile(envelope)) {
      // A dropped socket discards the batch; the next attach takes a snapshot.
      this.#logger.warn('[starhive-node-tty] tty.stream dropped (socket closed)', {
        streamId: cursor.streamId,
        frames: frames.length,
      })
    }
  }
}

/** Send one `tty.result` for an input envelope. Never carries typed bytes. */
function sendTtyResult(
  client: SecureTtyClient,
  envelope: EnvelopeV2OfType<'tty.input'>,
  status: TtyResultStatus,
  errorCode?: string,
): void {
  const revision = client.approvalRevision
  if (revision === undefined) return
  try {
    const result = envelopeV2Schema.parse({
      v: 2,
      type: 'tty.result',
      messageId: newMessageId(),
      correlationId: envelope.messageId,
      sentAt: nowIso(),
      admissionRevision: revision,
      payload: {
        requestMessageId: envelope.messageId,
        connectionEpoch: envelope.payload.connectionEpoch,
        streamId: envelope.payload.streamId,
        generation: envelope.payload.generation,
        inputGeneration: envelope.payload.inputGeneration,
        status,
        ...(errorCode === undefined ? {} : { errorCode }),
      },
    })
    client.sendVolatile(result)
  } catch {
    // Result emission is best effort; the input itself is never replayed.
  }
}

/**
 * Register the three v2 tty handlers on a secure client. Returns an unsubscribe
 * function. Call only after `active` (the secure client never dispatches
 * volatile business traffic before then).
 */
export function attachSecureTty(
  client: SecureTtyClient,
  service: NodeTtyService,
  logger: TtyLogger = NOOP_LOGGER,
): () => void {
  const disposers = [
    client.onVolatile('tty.attach', async (envelope) => {
      if (envelope.type !== 'tty.attach') return
      const context: TtyRequestContext = {
        messageId: envelope.messageId,
        receivedAt: Date.now(),
        sentAt: envelope.sentAt,
        ...(envelope.payload.connectionEpoch === undefined
          ? {}
          : { connectionEpoch: envelope.payload.connectionEpoch }),
      }
      try {
        await service.handleAttach(envelope.payload, context)
      } catch (error) {
        // Attach has no result envelope: log metadata only, control re-attaches.
        logger.warn('[starhive-node-tty] v2 attach rejected', {
          streamId: envelope.payload.streamId,
          code: error instanceof TtyError ? error.code : 'unknown',
        })
      }
    }),
    client.onVolatile('tty.input', async (envelope) => {
      if (envelope.type !== 'tty.input') return
      const context: TtyRequestContext = {
        messageId: envelope.messageId,
        receivedAt: Date.now(),
        sentAt: envelope.sentAt,
        ...(envelope.payload.connectionEpoch === undefined
          ? {}
          : { connectionEpoch: envelope.payload.connectionEpoch }),
      }
      try {
        await service.handleInput(envelope.payload, context)
        sendTtyResult(client, envelope, 'accepted')
      } catch (error) {
        if (error instanceof TtyError) {
          sendTtyResult(client, envelope, 'rejected', error.code)
        } else {
          sendTtyResult(client, envelope, 'uncertain', 'bridge_error')
          logger.warn('[starhive-node-tty] v2 input failed', {
            streamId: envelope.payload.streamId,
            error: error instanceof Error ? error.name : 'unknown',
          })
        }
      }
    }),
    client.onVolatile('tty.control', async (envelope) => {
      if (envelope.type !== 'tty.control') return
      const context: TtyRequestContext = {
        messageId: envelope.messageId,
        receivedAt: Date.now(),
        sentAt: envelope.sentAt,
      }
      try {
        await service.handleControl(envelope.payload, context)
      } catch (error) {
        logger.warn('[starhive-node-tty] v2 control rejected', {
          streamId: envelope.payload.streamId,
          code: error instanceof TtyError ? error.code : 'unknown',
        })
      }
    }),
  ]
  return () => {
    for (const dispose of disposers) dispose()
  }
}
