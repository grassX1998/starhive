/**
 * node-tty bridge service (docs/21 §1.2, §4.4).
 *
 * The bridge only executes: node-agentd decides lifetime, control policy decides
 * permissions. This service:
 * - owns one tmux control-mode client per session and normalizes
 *   `%output`/`%extended-output` into `tty.frame` batches;
 * - generates `seq` in the bridge, keeps it monotonic per stream generation;
 * - answers attach with a bounded `capture-pane` snapshot plus a watermark;
 * - accepts only the structured input whitelist and quotes every argument;
 * - refuses to terminate a session that node-agentd has not claimed;
 * - resets + snapshots on reconnect (no replay buffer), and drops frames under
 *   backpressure with an explicit gap instead of sending `%pause`.
 *
 * @module @starhive/node/tty/service
 */
import {
  TTY_INPUT_TTL_MS,
  TTY_MAX_BATCH_BYTES,
  TTY_MAX_FRAME_BYTES,
  TTY_MAX_QUEUE_BYTES,
  parseTtyStreamIdV2,
  utf8ByteLength,
  ttyStreamIdSchema,
  ttyStreamIdV2Schema,
  type TtyAttachRequest,
  type TtyAttachRequestV2,
  type TtyControlRequest,
  type TtyControlRequestV2,
  type TtyFrame,
  type TtyInputRequest,
  type TtyInputRequestV2,
  type TtyStreamCursor,
} from '@starhive/contracts'
import type { EnvelopeDraft } from '../core/protocol.js'
import {
  TmuxControl,
  type TmuxControlHandle,
  type TmuxControlHandlers,
} from './control.js'
import { TtyFrameQueue } from './frame-queue.js'
import { quoteTmuxArgument } from './parser.js'
import { TtyError, TmuxCliTty, type TtyPaneLocation, type TtyTmuxCli } from './tmux-cli.js'

const DEFAULT_SOCKET = 'starhive'
const DEFAULT_SNAPSHOT_HISTORY = 500
const DEFAULT_MAX_QUEUED_FRAMES = 256
/** Raw bytes per output frame: base64 + envelope overhead stays under 32 KiB. */
const OUTPUT_CHUNK_BYTES = 20 * 1024
/** Leave room for the envelope wrapper inside the 64 KiB batch bound. */
const BATCH_FRAME_BUDGET_BYTES = TTY_MAX_BATCH_BYTES - 16 * 1024

const PANE_ID = /^%[0-9]+$/
const SESSION_ID = /^\$[0-9]+$/

export interface TtyLogger {
  info(message: string, meta?: unknown): void
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void
}

/** Minimal node-core surface: outbound frames only. */
export interface TtyCore {
  readonly config: {
    readonly deviceId: string
    readonly databasePath: string
  }
  send(draft: EnvelopeDraft): unknown
  /** Volatile bypass (tty.stream); falls back to `send` when absent. */
  sendVolatile?(draft: EnvelopeDraft): unknown
}

/** Lifecycle checks node-tty may ask; node-agentd is the owner. */
export interface TtyLifecycleOwner {
  isClaimedSession(sessionId: string): boolean
}

export interface TtyFrameSink {
  send(frames: TtyFrame[], cursor: TtyStreamCursor): void
}

export interface ControlFactoryOptions {
  socket: string
  sessionName: string
  handlers: TmuxControlHandlers
}

export type ControlFactory = (options: ControlFactoryOptions) => TmuxControlHandle

/** Request envelope facts the bridge needs for v2 binding and dedupe. */
export interface TtyRequestContext {
  readonly messageId?: string
  readonly connectionEpoch?: string
  readonly sentAt?: string
  readonly receivedAt?: number
  readonly sentAtMs?: number
}

export type TtyAnyAttachRequest = TtyAttachRequest | TtyAttachRequestV2
export type TtyAnyInputRequest = TtyInputRequest | TtyInputRequestV2
export type TtyAnyControlRequest = TtyControlRequest | TtyControlRequestV2

export interface NodeTtyOptions {
  core?: TtyCore
  agentd?: TtyLifecycleOwner
  tmux?: TtyTmuxCli
  controlFactory?: ControlFactory
  frameSink?: TtyFrameSink
  socket?: string
  /** Opaque socket identity used in v2 stream ids (default `managed`). */
  socketId?: string
  /** History lines requested for snapshots (`capture-pane -S -N`). */
  snapshotHistory?: number
  maxQueuedFrames?: number
  commandTimeoutMs?: number
  logger?: TtyLogger
}

interface StreamState {
  streamId: string
  sessionId: string
  sessionName: string
  paneId: string
  mode: TtyAttachRequest['mode']
  generation: number
  seq: number
  inputGeneration: number
  connectionEpoch?: string
  /** Bounded per-connection input dedupe: messageId → error code (or accepted). */
  readonly inputResults: Map<string, string | undefined>
  readonly queue: TtyFrameQueue
  paused: boolean
  flushScheduled: boolean
  resyncing: boolean
  commandChain: Promise<void>
}

interface SessionState {
  sessionName: string
  generation: number
  control: TmuxControlHandle
  readonly streams: Set<StreamState>
}

const NOOP_LOGGER: TtyLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

/**
 * Frame sink backed by node-core (one `tty.stream` envelope per batch).
 *
 * Frames go through the volatile path when available: terminal bytes never
 * enter the outbox and are never retried after a disconnect (oracle-plan §2.5).
 */
export class CoreTtyFrameSink implements TtyFrameSink {
  private readonly core: TtyCore

  constructor(core: TtyCore) {
    this.core = core
  }

  send(frames: TtyFrame[], cursor: TtyStreamCursor): void {
    const draft = { type: 'tty.stream' as const, payload: { frames, cursor } }
    if (this.core.sendVolatile !== undefined) this.core.sendVolatile(draft)
    else this.core.send(draft)
  }
}

export class NodeTtyService {
  readonly socket: string
  readonly socketId: string
  readonly snapshotHistory: number
  readonly maxQueuedFrames: number

  private readonly agentd: TtyLifecycleOwner | undefined
  private readonly tmux: TtyTmuxCli
  private readonly controlFactory: ControlFactory
  private readonly frameSink: TtyFrameSink
  private readonly commandTimeoutMs: number
  private readonly logger: TtyLogger
  private readonly controls = new Map<string, SessionState>()
  private readonly generations = new Map<string, number>()
  private readonly streams = new Map<string, StreamState>()
  private closed = false

  constructor(options: NodeTtyOptions) {
    this.socket = options.socket ?? DEFAULT_SOCKET
    this.socketId = options.socketId ?? 'managed'
    this.snapshotHistory = options.snapshotHistory ?? DEFAULT_SNAPSHOT_HISTORY
    this.maxQueuedFrames = options.maxQueuedFrames ?? DEFAULT_MAX_QUEUED_FRAMES
    this.agentd = options.agentd
    this.tmux = options.tmux ?? new TmuxCliTty({ socket: this.socket })
    this.commandTimeoutMs = options.commandTimeoutMs ?? 10_000
    this.logger = options.logger ?? NOOP_LOGGER
    this.controlFactory =
      options.controlFactory ??
      ((factoryOptions) =>
        new TmuxControl({
          socket: factoryOptions.socket,
          sessionName: factoryOptions.sessionName,
          handlers: factoryOptions.handlers,
          commandTimeoutMs: this.commandTimeoutMs,
        }))
    const sink =
      options.frameSink ??
      (options.core === undefined ? undefined : new CoreTtyFrameSink(options.core))
    if (sink === undefined) {
      throw new Error('node-tty requires a frameSink or a nodeCore service')
    }
    this.frameSink = sink
  }

  // -------------------------------------------------------------------------
  // attach
  // -------------------------------------------------------------------------

  async handleAttach(
    request: TtyAnyAttachRequest,
    context: TtyRequestContext = {},
  ): Promise<void> {
    const v2 = 'target' in request
    const parsed = this.parseRequestStreamId(request.streamId, v2)
    const { streamId, sessionId, paneId } = parsed
    if (v2) {
      if (request.target.sessionId !== sessionId || request.target.paneId !== paneId) {
        throw new TtyError(
          'invalid_stream',
          `attach target does not match stream ${request.streamId}`,
        )
      }
      if (request.target.socketId !== this.socketId) {
        throw new TtyError(
          'invalid_stream',
          `socket ${request.target.socketId} is not the managed socket ${this.socketId}`,
        )
      }
    } else if (request.paneId !== paneId) {
      throw new TtyError(
        'invalid_stream',
        `attach paneId ${request.paneId} does not match stream ${request.streamId}`,
      )
    }
    if (request.mode === 'agent' && !this.isClaimed(sessionId)) {
      throw new TtyError(
        'not_claimed',
        `refusing to attach agent stream for unclaimed session ${sessionId}`,
      )
    }

    const location = this.resolvePane(paneId, sessionId)
    const session = await this.acquireControl(location.sessionName)

    let stream = this.streams.get(streamId)
    const epochChanged =
      stream !== undefined &&
      v2 &&
      stream.connectionEpoch !== undefined &&
      stream.connectionEpoch !== context.connectionEpoch
    if (
      stream !== undefined &&
      (stream.generation !== session.generation || epochChanged)
    ) {
      // A new bridge epoch or a new connection epoch invalidates the old
      // attachment: reset + snapshot, never replay across epochs.
      this.removeStream(stream)
      stream = undefined
    }
    if (stream === undefined) {
      stream = {
        streamId,
        sessionId,
        sessionName: location.sessionName,
        paneId,
        mode: request.mode,
        generation: session.generation,
        seq: 0,
        inputGeneration: 0,
        ...(v2 && context.connectionEpoch !== undefined
          ? { connectionEpoch: context.connectionEpoch }
          : {}),
        queue: new TtyFrameQueue(this.maxQueuedFrames, TTY_MAX_QUEUE_BYTES),
        paused: false,
        flushScheduled: false,
        resyncing: false,
        inputResults: new Map(),
        commandChain: Promise.resolve(),
      }
      this.streams.set(streamId, stream)
      session.streams.add(stream)
    } else {
      stream.mode = request.mode
      if (v2 && context.connectionEpoch !== undefined) {
        stream.connectionEpoch = context.connectionEpoch
      }
    }

    await this.snapshot(stream)
    this.emitControl(stream, 'attached', {
      inputGeneration: stream.inputGeneration,
    })
  }

  // -------------------------------------------------------------------------
  // input
  // -------------------------------------------------------------------------

  async handleInput(
    request: TtyAnyInputRequest,
    context: TtyRequestContext = {},
  ): Promise<void> {
    const stream = this.requireStream(request.streamId)
    this.assertGeneration(stream, request.generation)
    if ('connectionEpoch' in request) {
      this.assertConnectionEpoch(stream, request.connectionEpoch)
      this.assertInputFresh(context)
      const duplicate = this.#rememberInput(stream, context.messageId)
      if (duplicate !== undefined) {
        if (duplicate.code !== undefined) {
          throw new TtyError(duplicate.code as TtyError['code'], 'duplicate input')
        }
        return
      }
    }

    try {
      await this.runExclusive(stream, async () => {
        // Re-check inside the queue: a control transfer may have won the race.
        this.assertGeneration(stream, request.generation)
        if (request.inputGeneration !== stream.inputGeneration) {
          throw new TtyError(
            'stale_input_generation',
            `input generation ${request.inputGeneration} is not the current owner ` +
              `(${stream.inputGeneration})`,
          )
        }
        const control = this.requireControl(stream)

        switch (request.op) {
          case 'input': {
            const text = decodeLiteral(request.data)
            if (text.length === 0) return
            // The control protocol is line-based: a raw CR/LF/NUL would become a
            // second tmux command line. Enter/control keys have their own `key` op.
            if (/[\r\n\0]/.test(text)) {
              throw new TtyError(
                'invalid_input',
                'literal input must not contain CR/LF/NUL; use the key operation',
              )
            }
            await this.sendInputCommand(
              control,
              `send-keys -t ${assertPaneId(stream.paneId)} -l -- ${quoteTmuxArgument(text)}`,
              'literal',
            )
            return
          }
          case 'key': {
            await this.sendInputCommand(
              control,
              `send-keys -t ${assertPaneId(stream.paneId)} ${request.key}`,
              'key',
            )
            return
          }
          case 'resize': {
            const cols = clamp(request.cols, 20, 400)
            const rows = clamp(request.rows, 5, 200)
            await this.sendInputCommand(
              control,
              `refresh-client -C ${cols}x${rows}`,
              'resize',
            )
            return
          }
          case 'snapshot': {
            await this.snapshotLocked(stream)
            return
          }
        }
      })
    } catch (error) {
      if ('connectionEpoch' in request) {
        this.#recordInputError(stream, context.messageId, error)
      }
      throw error
    }
  }

  /** Bounded per-messageId dedupe: at most one tmux write per envelope. */
  #rememberInput(
    stream: StreamState,
    messageId: string | undefined,
  ): { code?: string } | undefined {
    if (messageId === undefined) return undefined
    if (stream.inputResults.has(messageId)) {
      return { code: stream.inputResults.get(messageId) }
    }
    stream.inputResults.set(messageId, undefined)
    while (stream.inputResults.size > 1_024) {
      const oldest = stream.inputResults.keys().next()
      if (oldest.done === true) break
      stream.inputResults.delete(oldest.value)
    }
    return undefined
  }

  #recordInputError(stream: StreamState, messageId: string | undefined, error: unknown): void {
    if (messageId === undefined) return
    const code = error instanceof TtyError ? error.code : 'bridge_error'
    stream.inputResults.set(messageId, code)
  }

  // -------------------------------------------------------------------------
  // control
  // -------------------------------------------------------------------------

  async handleControl(
    request: TtyAnyControlRequest,
    context: TtyRequestContext = {},
  ): Promise<void> {
    const stream = this.requireStream(request.streamId)
    this.assertGeneration(stream, request.generation)
    if ('connectionEpoch' in request) {
      this.assertConnectionEpoch(stream, request.connectionEpoch)
      if (context.messageId === undefined) {
        // Volatile control is not deduped by messageId here; it is stateless.
      }
    }

    await this.runExclusive(stream, async () => {
      this.assertGeneration(stream, request.generation)
      switch (request.action) {
        case 'attach': {
          this.emitControl(stream, 'attached', {
            inputGeneration: stream.inputGeneration,
          })
          return
        }
        case 'detach': {
          this.emitControl(stream, 'detached')
          this.removeStream(stream)
          this.releaseIdleControl(stream.sessionName)
          return
        }
        case 'controlTransfer': {
          if (request.inputGeneration <= stream.inputGeneration) {
            throw new TtyError(
              'stale_input_generation',
              `control transfer must advance the input generation ` +
                `(current ${stream.inputGeneration}, requested ${request.inputGeneration})`,
            )
          }
          stream.inputGeneration = request.inputGeneration
          this.emitControl(stream, 'control_transferred', {
            inputGeneration: request.inputGeneration,
          })
          return
        }
        case 'terminate': {
          // v2 removed terminate from tty.control; a v1 caller still reaches
          // the legacy path, and node-agentd remains the claim owner.
          const legacy = request as Extract<TtyControlRequest, { action: 'terminate' }>
          if (!this.isClaimed(stream.sessionId)) {
            throw new TtyError(
              'not_claimed',
              `refusing to terminate unclaimed session ${stream.sessionId}`,
            )
          }
          this.emitControl(stream, 'terminated', {
            ...(legacy.reason === undefined ? {} : { reason: legacy.reason }),
          })
          this.tmux.killSession(stream.sessionId)
          this.removeStream(stream)
          this.releaseIdleControl(stream.sessionName)
          return
        }
      }
    })
  }

  // -------------------------------------------------------------------------
  // snapshots
  // -------------------------------------------------------------------------

  /** Reset + bounded snapshot; frames ≤ watermark are folded in, not a gap. */
  private snapshot(stream: StreamState): Promise<void> {
    return this.runExclusive(stream, () => this.snapshotLocked(stream))
  }

  private async snapshotLocked(stream: StreamState): Promise<void> {
    const control = this.requireControl(stream)
    const seqAtRequest = stream.seq
    stream.paused = true

    let raw: string
    let historySize = 0
    let cursor: { x: number; y: number; alternateOn: boolean } | undefined
    try {
      const historyArgs =
        this.snapshotHistory > 0 ? ` -S -${this.snapshotHistory}` : ''
      raw = await control.sendCommand(
        `capture-pane -p -e -t ${assertPaneId(stream.paneId)}${historyArgs}`,
        this.commandTimeoutMs,
      )
      try {
        const state = await control.sendCommand(
          `display-message -p -t ${assertPaneId(stream.paneId)} ` +
            `'#{history_size} #{cursor_x} #{cursor_y} #{alternate_on}'`,
          this.commandTimeoutMs,
        )
        const [history, x, y, alternate] = state.trim().split(' ')
        const parsed = [history, x, y].map((value) => Number(value))
        if (parsed.every((value) => Number.isFinite(value))) {
          historySize = parsed[0] as number
          cursor = {
            x: parsed[1] as number,
            y: parsed[2] as number,
            alternateOn: alternate === '1',
          }
        }
      } catch {
        // Cursor state is an enhancement; the snapshot itself is still usable.
      }
    } catch (error) {
      stream.paused = false
      throw new TtyError(
        'control_unavailable',
        `snapshot failed for ${stream.streamId}: ${error instanceof Error ? error.name : 'unknown'}`,
      )
    }

    const lines = raw.split('\n')
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    const windowFrames = stream.seq - seqAtRequest
    stream.queue.dropThrough(seqAtRequest)

    let truncated = this.snapshotHistory > 0 && historySize >= this.snapshotHistory
    // One snapshot frame is also bounded; keep the newest lines (the tail is
    // what a terminal user needs after reset).
    for (;;) {
      const candidate: TtyFrame = {
        streamId: stream.streamId as TtyFrame['streamId'],
        generation: stream.generation,
        paneId: stream.paneId,
        seq: seqAtRequest,
        kind: 'snapshot',
        seqAtRequest,
        windowFrames,
        lines,
        truncated,
        ...(cursor === undefined ? {} : { cursor }),
      }
      if (utf8ByteLength(candidate) <= TTY_MAX_FRAME_BYTES) break
      truncated = true
      if (lines.length > 1) {
        lines.shift()
        continue
      }
      const tail = lines[0] ?? ''
      if (tail.length === 0) break
      lines[0] = tail.slice(Math.ceil(tail.length / 8))
      if ((lines[0] ?? '').length === tail.length) break
    }

    const frame: TtyFrame = {
      streamId: stream.streamId as TtyFrame['streamId'],
      generation: stream.generation,
      paneId: stream.paneId,
      seq: seqAtRequest,
      kind: 'snapshot',
      seqAtRequest,
      windowFrames,
      lines,
      truncated,
      ...(cursor === undefined ? {} : { cursor }),
    }

    stream.paused = false
    this.sendFrames(stream, [frame])
    this.flush(stream)
  }

  // -------------------------------------------------------------------------
  // control-mode plumbing
  // -------------------------------------------------------------------------

  private async acquireControl(sessionName: string): Promise<SessionState> {
    const existing = this.controls.get(sessionName)
    if (existing !== undefined && existing.control.alive) return existing

    const generation =
      (existing?.generation ?? this.generations.get(sessionName) ?? 0) + 1
    const control = this.controlFactory({
      socket: this.socket,
      sessionName,
      handlers: {
        onOutput: (output) => this.routeOutput(sessionName, output),
        onExit: (info) => this.handleControlExit(sessionName, info.reason),
      },
    })
    const state: SessionState = {
      sessionName,
      generation,
      control,
      streams: new Set(),
    }
    this.controls.set(sessionName, state)

    try {
      await control.start()
    } catch (error) {
      control.close()
      this.controls.delete(sessionName)
      this.generations.set(sessionName, generation)
      throw new TtyError(
        'control_unavailable',
        `cannot attach tmux control to ${sessionName}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      )
    }

    this.logger.info('[starhive-node-tty] control attached', {
      sessionName,
      generation,
    })
    return state
  }

  private routeOutput(sessionName: string, output: { paneId: string; data: string }): void {
    const session = this.controls.get(sessionName)
    if (session === undefined) return
    if (output.data.length === 0) return // partial UTF-8 sequence; wait for the tail
    for (const stream of session.streams) {
      if (stream.paneId !== output.paneId) continue
      this.emitOutput(stream, output.data)
    }
  }

  private handleControlExit(sessionName: string, reason: string): void {
    const session = this.controls.get(sessionName)
    if (session === undefined) return
    this.generations.set(sessionName, session.generation)
    this.controls.delete(sessionName)
    for (const stream of [...session.streams]) {
      this.emitExit(stream, reason)
      this.removeStream(stream)
    }
    this.logger.warn('[starhive-node-tty] control exited', { sessionName, reason })
  }

  private releaseIdleControl(sessionName: string): void {
    const session = this.controls.get(sessionName)
    if (session === undefined || session.streams.size > 0) return
    this.generations.set(sessionName, session.generation)
    this.controls.delete(sessionName)
    session.control.close()
  }

  // -------------------------------------------------------------------------
  // frame emission
  // -------------------------------------------------------------------------

  private emitOutput(stream: StreamState, data: string): void {
    const raw = Buffer.from(data, 'utf8')
    for (let offset = 0; offset < raw.length; offset += OUTPUT_CHUNK_BYTES) {
      stream.seq += 1
      const frame: TtyFrame = {
        streamId: stream.streamId as TtyFrame['streamId'],
        generation: stream.generation,
        paneId: stream.paneId,
        seq: stream.seq,
        kind: 'output',
        // One frame ≤32 KiB; byte-level splitting keeps ANSI/RGB intact.
        data: raw.subarray(offset, offset + OUTPUT_CHUNK_BYTES).toString('base64'),
      }
      stream.queue.push(frame)
    }
    if (!stream.paused) this.flush(stream)
  }

  private emitControl(
    stream: StreamState,
    event: 'attached' | 'detached' | 'control_transferred' | 'terminated',
    extra: {
      inputGeneration?: number
      reason?: string
    } = {},
  ): void {
    stream.seq += 1
    const frame: TtyFrame = {
      streamId: stream.streamId as TtyFrame['streamId'],
      generation: stream.generation,
      paneId: stream.paneId,
      seq: stream.seq,
      kind: 'control',
      event,
      ...(extra.inputGeneration === undefined
        ? {}
        : { inputGeneration: extra.inputGeneration }),
      ...(extra.reason === undefined ? {} : { reason: extra.reason }),
    }
    stream.queue.push(frame)
    if (!stream.paused) this.flush(stream)
  }

  private emitExit(stream: StreamState, reason: string): void {
    stream.seq += 1
    const frame: TtyFrame = {
      streamId: stream.streamId as TtyFrame['streamId'],
      generation: stream.generation,
      paneId: stream.paneId,
      seq: stream.seq,
      kind: 'exit',
      reason: reason.length > 0 ? reason : 'control-exit',
    }
    // Teardown is not queued: pending output is irrelevant once the stream dies.
    stream.queue.drain()
    this.sendFrames(stream, [frame])
  }

  /**
   * Send one bounded batch (≤64 KiB) and yield between batches.
   *
   * Terminal output is bulk traffic: a flood must not monopolise the event loop
   * or delay durable control (cancel/ack) messages. Queue overflow becomes an
   * explicit gap plus a scheduled reset + snapshot.
   */
  private flush(stream: StreamState): void {
    if (stream.paused) return
    const drained = stream.queue.drain(BATCH_FRAME_BUDGET_BYTES)
    const frames: TtyFrame[] = []
    if (drained.gap !== undefined) {
      frames.push({
        streamId: stream.streamId as TtyFrame['streamId'],
        generation: stream.generation,
        paneId: stream.paneId,
        seq: drained.gap.toSeq,
        kind: 'control',
        event: 'gap',
        fromSeq: drained.gap.fromSeq,
        toSeq: drained.gap.toSeq,
      })
    }
    frames.push(...drained.frames)
    if (frames.length > 0) this.sendFrames(stream, frames)
    if (drained.droppedFrames > 0) {
      this.logger.warn('[starhive-node-tty] dropped frames under backpressure', {
        streamId: stream.streamId,
        droppedFrames: drained.droppedFrames,
      })
      this.scheduleResync(stream)
    }
    if (stream.queue.size > 0 && !stream.flushScheduled) {
      stream.flushScheduled = true
      setImmediate(() => {
        stream.flushScheduled = false
        this.flush(stream)
      })
    }
  }

  /** Overflow recovery: gap already queued → reset + bounded snapshot. */
  private scheduleResync(stream: StreamState): void {
    if (stream.resyncing || this.closed) return
    stream.resyncing = true
    setImmediate(() => {
      void this.snapshot(stream)
        .catch((error: unknown) => {
          this.logger.warn('[starhive-node-tty] resync snapshot failed', {
            streamId: stream.streamId,
            error: error instanceof TtyError ? error.code : 'unknown',
          })
        })
        .finally(() => {
          stream.resyncing = false
        })
    })
  }

  private sendFrames(stream: StreamState, frames: TtyFrame[]): void {
    const last = frames[frames.length - 1]
    if (last === undefined) return
    const cursor: TtyStreamCursor = {
      streamId: last.streamId,
      generation: last.generation,
      seq: last.seq,
    }
    try {
      this.frameSink.send(frames, cursor)
    } catch (error) {
      this.logger.error('[starhive-node-tty] frame sink failed', {
        streamId: stream.streamId,
        error: error instanceof Error ? error.name : 'unknown',
      })
    }
  }

  // -------------------------------------------------------------------------
  // guards / helpers
  // -------------------------------------------------------------------------

  private parseRequestStreamId(
    streamId: string,
    v2: boolean,
  ): {
    streamId: string
    sessionId: string
    paneId: string
    socketId?: string
  } {
    if (v2) {
      const parsed = ttyStreamIdV2Schema.safeParse(streamId)
      if (!parsed.success) {
        throw new TtyError('invalid_stream', `invalid v2 tty stream id: ${streamId}`)
      }
      const target = parseTtyStreamIdV2(streamId)
      assertSessionId(target.sessionId)
      assertPaneId(target.paneId)
      return { streamId, ...target }
    }
    const parsed = ttyStreamIdSchema.safeParse(streamId)
    if (!parsed.success) {
      throw new TtyError('invalid_stream', `invalid tty stream id: ${streamId}`)
    }
    const [, sessionId, paneId] = streamId.split(':')
    if (sessionId === undefined || paneId === undefined) {
      throw new TtyError('invalid_stream', `invalid tty stream id: ${streamId}`)
    }
    assertSessionId(sessionId)
    return { streamId, sessionId, paneId }
  }

  /** v2 input/control must belong to the attach-bound connection epoch. */
  private assertConnectionEpoch(stream: StreamState, epoch: string): void {
    if (stream.connectionEpoch !== undefined && stream.connectionEpoch !== epoch) {
      throw new TtyError(
        'connection_epoch_stale',
        `connection epoch ${epoch} is stale; re-attach before sending input`,
      )
    }
  }

  /** Input is only valid for 2s after it was sent; stale input is dropped. */
  private assertInputFresh(context: TtyRequestContext): void {
    const sentAt = context.sentAtMs ?? (context.sentAt === undefined ? undefined : Date.parse(context.sentAt))
    if (sentAt === undefined || Number.isNaN(sentAt)) return
    const now = context.receivedAt ?? Date.now()
    if (now - sentAt > TTY_INPUT_TTL_MS) {
      throw new TtyError('input_expired', 'tty.input exceeded the 2s validity window')
    }
  }

  private resolvePane(paneId: string, expectedSessionId: string): TtyPaneLocation {
    assertPaneId(paneId)
    const location = this.tmux.resolvePane(paneId)
    if (location.paneId !== paneId || location.sessionId !== expectedSessionId) {
      throw new TtyError(
        'invalid_stream',
        `pane ${paneId} resolves to ${location.sessionId}:${location.paneId}, ` +
          `expected ${expectedSessionId}:${paneId}`,
      )
    }
    return location
  }

  private requireStream(streamId: string): StreamState {
    const stream = this.streams.get(streamId)
    if (stream === undefined) {
      throw new TtyError('unknown_stream', `stream ${streamId} is not attached`)
    }
    return stream
  }

  private requireControl(stream: StreamState): TmuxControlHandle {
    const session = this.controls.get(stream.sessionName)
    if (session === undefined || !session.control.alive) {
      throw new TtyError(
        'control_unavailable',
        `tmux control for ${stream.sessionName} is not available`,
      )
    }
    return session.control
  }

  /**
   * Execute one whitelisted input operation. Error messages are sanitized: the
   * command line may contain typed text, which must not reach logs or inbox
   * rejection payloads (docs/21 §4.4: typed text is not recorded by default).
   */
  private async sendInputCommand(
    control: TmuxControlHandle,
    command: string,
    operation: 'literal' | 'key' | 'resize',
  ): Promise<void> {
    try {
      await control.sendCommand(command, this.commandTimeoutMs)
    } catch (error) {
      this.logger.warn('[starhive-node-tty] input command failed', {
        operation,
        error: error instanceof Error ? error.name : 'unknown',
      })
      throw new TtyError('tmux_failed', `tmux rejected ${operation} input`)
    }
  }

  private assertGeneration(stream: StreamState, generation: number): void {
    if (generation !== stream.generation) {
      throw new TtyError(
        'stale_generation',
        `stream generation ${generation} is stale (current ${stream.generation}); ` +
          `reconnect with attach to reset + snapshot`,
      )
    }
  }

  private isClaimed(sessionId: string): boolean {
    return this.agentd?.isClaimedSession(sessionId) === true
  }

  private runExclusive(stream: StreamState, task: () => Promise<void>): Promise<void> {
    const run = stream.commandChain.then(task, task)
    stream.commandChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private removeStream(stream: StreamState): void {
    this.streams.delete(stream.streamId)
    this.controls.get(stream.sessionName)?.streams.delete(stream)
  }

  /** Close every control client; sessions themselves are left running. */
  close(): void {
    if (this.closed) return
    this.closed = true
    for (const session of this.controls.values()) {
      for (const stream of [...session.streams]) this.removeStream(stream)
      session.control.close()
      this.generations.set(session.sessionName, session.generation)
    }
    this.controls.clear()
    this.streams.clear()
  }
}

function assertPaneId(value: string): string {
  if (!PANE_ID.test(value)) {
    throw new TtyError('invalid_stream', `invalid tmux pane id: ${value}`)
  }
  return value
}

export function assertSessionId(value: string): string {
  if (!SESSION_ID.test(value)) {
    throw new TtyError('invalid_stream', `invalid tmux session id: ${value}`)
  }
  return value
}

function decodeLiteral(data: string): string {
  const bytes = Buffer.from(data, 'base64')
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new TtyError('invalid_input', 'tty.input literal is not valid UTF-8')
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.trunc(value)))
}
