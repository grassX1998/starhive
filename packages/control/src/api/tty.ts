/**
 * tty command surface (docs/21 §4.4, M3).
 *
 * The api owns the *control-side* tty semantics that policy cannot know:
 * - an attachment registry (one relay subscription + bounded consumer queue per
 *   browser attachment, released on detach);
 * - the first terminate gate ("is this stream attached/known to control?"),
 *   with node-agentd remaining the authoritative claim owner;
 * - operation-level audit rows (attach/detach/shell create/terminate) and the
 *   policy decisions for the four permission segments.
 *
 * Transport is only reached through the relay: this module never opens a
 * socket and never decodes terminal bytes. Typed input is never written to
 * audit rows or logs (docs/21 §4.4).
 *
 * M3 polling: `tty/stream` returns frames after an opaque cursor. WS push to the
 * browser is P1; the relay already offers a push handle for that upgrade.
 *
 * @module @starhive/control/api/tty
 */
import {
  ENVELOPE_VERSION,
  envelopeSchema,
  envelopeV2Schema,
  newCorrelationId,
  newMessageId,
  parseTtyStreamIdV2,
  ttyStreamIdSchema,
  ttyStreamIdV2Schema,
  type DeviceId,
  type AgentSessionDto,
  type AgentSessionPermissions,
  type Envelope,
  type EnvelopeOfType,
  type EnvelopeV2,
  type EnvelopeV2OfType,
  type Principal,
  type TtyAttachMode,
  type TtyFrame,
  type TtyInputKey,
  type TtyStreamCursor,
  type TtyStreamId,
} from '@starhive/contracts'
import type { AgentsService } from '../agents/index.js'
import { principalActor, type PolicyService } from '../core/policy/index.js'
import type { StoreService } from '../core/store/index.js'
import type { DeviceService } from '../devices/index.js'
import {
  TRANSPORT_CONTROL_PRIORITY,
  type TtyRelayBatch,
  type TtyRelayGap,
  type TtyRelayStreamView,
} from '../transport/index.js'

const DEFAULT_ATTACHMENT_FRAMES = 2_048
/** Per-attachment memory bound (oracle-plan §2.5); overflow becomes a gap. */
const DEFAULT_ATTACHMENT_BYTES = 1024 * 1024

/** Policy failure with a stable code (non-policy failures use their own codes). */
export class TtyApiError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'TtyApiError'
    this.code = code
    this.details = details
  }
}

/** Structural slice of the transport gateway this surface needs. */
export interface TtyTransportPort {
  /** Wire generation this transport speaks (defaults to v1). */
  readonly ttyProtocol?: 1 | 2
  /** v2 volatile path: direct socket write, never an outbox row. */
  sendVolatileToDevice?(deviceId: string, envelope: EnvelopeV2): boolean
  /** v1 compatibility path (M1/M3 harnesses); v2 transports do not provide it. */
  sendToDevice?(
    deviceId: string,
    envelope: Envelope,
    options?: { readonly priority?: number },
  ): number
  /** Current admission epoch for a live v2 connection. */
  getConnectionEpoch?(deviceId: string): string | undefined
  /** Approval revision attached to formal v2 messages. */
  getAdmissionRevision?(deviceId: string): number | undefined
  subscribeTty(
    deviceId: string,
    streamId: string,
    listener: (batch: TtyRelayBatch) => void | Promise<void>,
  ): () => void
  listTtyStreams(deviceId?: string): TtyRelayStreamView[]
  getDevice(deviceId: string): { readonly lastSeenAt: string } | undefined
}

export interface TtyApiOptions {
  readonly store: Pick<StoreService, 'withTx' | 'audit'>
  readonly policy: Pick<PolicyService, 'authorize'>
  readonly transport: TtyTransportPort
  readonly devices: Pick<DeviceService, 'list'>
  readonly agents: Pick<AgentsService, 'listDefinitions'>
  /** WP09b: resolve an opaque discovery id to its tmux identity (agents.list). */
  readonly resolveAgentSession?: (input: {
    deviceId: string
    agentSessionId: string
    workspaceId?: string
  }) => Promise<AgentSessionDto | undefined> | AgentSessionDto | undefined
  /** Milliseconds clock; injectable for deterministic attach ids/timestamps. */
  readonly now?: () => number
  readonly newAttachId?: () => string
  readonly maxAttachmentFrames?: number
  readonly maxAttachmentBytes?: number
}

export interface TtyAgentView {
  readonly agentDefId: string
  readonly name: string
  readonly version: string
}

export interface TtyDeviceView {
  readonly id: string
  readonly name: string
  readonly online: boolean
  readonly ttyAgents: readonly TtyAgentView[]
}

export interface TtySessionView {
  readonly deviceId: string
  readonly deviceName: string
  readonly online: boolean
  readonly streamId: string
  readonly paneId?: string
  readonly generation: number
  readonly lastSeq?: number
  readonly mode?: TtyAttachMode
  readonly attached: boolean
  /** Control-side claim projection; node-agentd remains authoritative. */
  readonly claimed: boolean
  readonly lastSeenAt?: string
}

export interface TtySessionsResult {
  readonly devices: readonly TtyDeviceView[]
  readonly sessions: readonly TtySessionView[]
}

export interface TtyAttachInput {
  readonly deviceId: string
  readonly streamId: string
  readonly mode?: TtyAttachMode
  readonly sessionGeneration?: number
  /** v2: opaque discovery id echoed into the attach target. */
  readonly agentSessionId?: string
}

/** v2 attach input: discovery identity, not a control-guessed stream id. */
export interface TtyAttachV2Input {
  readonly deviceId: string
  readonly workspaceId: string
  readonly agentSessionId: string
  readonly expectedGeneration: number
  readonly mode?: TtyAttachMode
}

export interface TtyAttachResult {
  readonly attachId: string
  readonly deviceId: string
  readonly streamId: string
  readonly paneId: string
  readonly mode: TtyAttachMode
  /** Provisional until the first frame fixes the bridge epoch. */
  readonly generation: number
  readonly inputGeneration: number
  /** v2 only: the admission epoch this attachment is bound to. */
  readonly connectionEpoch?: string
  /** v2 discovery identity and backend-authoritative permission segments. */
  readonly workspaceId?: string
  readonly agentSessionId?: string
  readonly permissions?: AgentSessionPermissions
  readonly attachedAt: string
}

/** `tty/control` acquire/release pair over volatile `tty.control`. */
export interface TtyControlInput {
  readonly attachId: string
  readonly action: 'acquire' | 'release'
  readonly inputGeneration?: number
  readonly generation?: number
}

export interface TtyControlResult {
  readonly action: 'acquire' | 'release'
  readonly streamId: string
  readonly generation: number
  readonly inputGeneration: number
  readonly connectionEpoch?: string
  readonly acquired?: true
  readonly released?: true
}

export interface TtyDetachInput {
  readonly attachId: string
  readonly force?: boolean
}

export interface TtyDetachResult {
  readonly detached: boolean
  readonly streamId?: string
}

export interface TtyInputInput {
  readonly attachId: string
  readonly op: 'input' | 'key' | 'resize' | 'snapshot'
  readonly data?: string
  readonly key?: TtyInputKey
  readonly cols?: number
  readonly rows?: number
  readonly generation?: number
  readonly inputGeneration?: number
}

export interface TtyInputResult {
  /** Submission accepted; node's `tty.result` proves bridge intake. */
  readonly accepted: true
  readonly generation: number
  readonly inputGeneration: number
  /** v2 only: correlation id for the asynchronous `tty.result`. */
  readonly requestMessageId?: string
}

export interface TtyTerminateInput {
  readonly deviceId: string
  readonly streamId: string
  readonly generation?: number
  readonly reason?: string
}

export interface TtyTerminateResult {
  readonly terminated: true
  readonly streamId: string
}

export interface TtyStreamInput {
  readonly attachId: string
  readonly cursor?: string
}

export interface TtyStreamResult {
  readonly attachId: string
  readonly frames: readonly TtyFrame[]
  readonly cursor?: string
  readonly reset: boolean
  readonly gap?: TtyRelayGap
  readonly generation: number
  readonly inputGeneration: number
  readonly attached: boolean
}

interface Attachment {
  readonly attachId: string
  readonly deviceId: string
  readonly streamId: string
  readonly paneId: string
  readonly mode: TtyAttachMode
  generation: number
  inputGeneration: number
  readonly connectionEpoch?: string
  readonly attachedAt: string
  readonly queue: TtyAttachmentBuffer
  readonly unsubscribe: () => void
}

interface AttachmentRead {
  readonly frames: TtyFrame[]
  readonly cursor?: TtyStreamCursor
  readonly gap?: TtyRelayGap
  readonly reset: boolean
}

/**
 * Per-attachment bounded queue. The transport subscription pushes into it; the
 * polling endpoint drains it by cursor. Overflow drops the oldest frames and
 * records a gap, so a slow browser sees an explicit hole rather than a splice.
 */
class TtyAttachmentBuffer {
  readonly maxFrames: number
  readonly maxBytes: number
  readonly #frames: TtyFrame[] = []
  #bytes = 0
  generation: number | undefined
  #gapFrom: number | undefined
  #gapTo: number | undefined
  #dropped = 0

  constructor(maxFrames: number, maxBytes = DEFAULT_ATTACHMENT_BYTES) {
    if (!Number.isInteger(maxFrames) || maxFrames < 1) {
      throw new Error('attachment maxFrames must be a positive integer')
    }
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      throw new Error('attachment maxBytes must be a positive number')
    }
    this.maxFrames = maxFrames
    this.maxBytes = maxBytes
  }

  get size(): number {
    return this.#frames.length
  }

  get droppedFrames(): number {
    return this.#dropped
  }

  push(frames: readonly TtyFrame[]): void {
    for (const frame of frames) {
      this.#frames.push(frame)
      this.#bytes += Buffer.byteLength(JSON.stringify(frame), 'utf8')
      this.generation = frame.generation
    }
    while (this.#frames.length > this.maxFrames || this.#bytes > this.maxBytes) {
      const removed = this.#frames.shift()
      if (removed === undefined) break
      this.#bytes = Math.max(0, this.#bytes - Buffer.byteLength(JSON.stringify(removed), 'utf8'))
      this.#dropped += 1
      if (this.#gapFrom === undefined || removed.seq < this.#gapFrom) {
        this.#gapFrom = removed.seq
      }
      this.#gapTo =
        this.#gapTo === undefined ? removed.seq : Math.max(this.#gapTo, removed.seq)
    }
  }

  read(cursor?: TtyStreamCursor): AttachmentRead {
    if (
      cursor !== undefined &&
      this.generation !== undefined &&
      cursor.generation !== this.generation
    ) {
      return { frames: [], reset: true }
    }

    const fromSeq = cursor === undefined ? -1 : cursor.seq
    const frames: TtyFrame[] = []
    for (const frame of this.#frames) {
      if (frame.seq > fromSeq) frames.push(frame)
    }

    let gap: TtyRelayGap | undefined
    const gapFrom = this.#gapFrom
    const gapTo = this.#gapTo
    if (gapFrom !== undefined && gapTo !== undefined && gapTo > fromSeq) {
      const effectiveFrom = Math.max(gapFrom, fromSeq + 1)
      if (effectiveFrom <= gapTo) gap = { fromSeq: effectiveFrom, toSeq: gapTo }
    }

    const last = frames.at(-1)
    if (gap !== undefined) {
      const template = frames.find((frame) => frame.seq > gap.toSeq) ?? this.#frames.at(-1)
      if (template !== undefined && last !== undefined) {
        frames.unshift({
          streamId: template.streamId,
          generation: template.generation,
          paneId: template.paneId,
          seq: gap.toSeq,
          kind: 'control',
          event: 'gap',
          fromSeq: gap.fromSeq,
          toSeq: gap.toSeq,
        } as TtyFrame)
      }
    }
    const cursorOut = frames.at(-1) ?? last
    return {
      frames,
      reset: false,
      ...(cursorOut === undefined
        ? {}
        : {
            cursor: {
              streamId: cursorOut.streamId,
              generation: cursorOut.generation,
              seq: cursorOut.seq,
            },
          }),
      ...(gap === undefined ? {} : { gap }),
    }
  }
}

function encodeCursor(cursor: TtyStreamCursor): string {
  return Buffer.from(JSON.stringify({ v: 1, ...cursor }), 'utf8').toString('base64url')
}

function decodeCursor(raw: string): TtyStreamCursor {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    throw new TtyApiError('invalid_cursor', 'tty cursor is not decodable')
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new TtyApiError('invalid_cursor', 'tty cursor is malformed')
  }
  const record = parsed as Record<string, unknown>
  const v2 = ttyStreamIdV2Schema.safeParse(record.streamId)
  const v1 = v2.success ? undefined : ttyStreamIdSchema.safeParse(record.streamId)
  if (
    record.v !== 1 ||
    (!v2.success && v1?.success !== true) ||
    typeof record.generation !== 'number' ||
    !Number.isInteger(record.generation) ||
    record.generation < 0 ||
    typeof record.seq !== 'number' ||
    !Number.isInteger(record.seq) ||
    record.seq < 0
  ) {
    throw new TtyApiError('invalid_cursor', 'tty cursor has an unsupported shape')
  }
  return {
    // v2 ids share the runtime string shape; the relay treats them opaquely.
    streamId: (v2.success ? v2.data : v1?.data) as TtyStreamCursor['streamId'],
    generation: record.generation,
    seq: record.seq,
  }
}

function nowIso(now: () => number): string {
  return new Date(now()).toISOString()
}

/** The control-side tty session/attachment surface. */
export class TtyApiService {
  readonly #store: TtyApiOptions['store']
  readonly #policy: TtyApiOptions['policy']
  readonly #transport: TtyTransportPort
  readonly #devices: TtyApiOptions['devices']
  readonly #agents: TtyApiOptions['agents']
  readonly #resolveAgentSession: TtyApiOptions['resolveAgentSession']
  readonly #now: () => number
  readonly #newAttachId: () => string
  readonly #maxAttachmentFrames: number
  readonly #maxAttachmentBytes: number
  readonly #attachments = new Map<string, Attachment>()

  constructor(options: TtyApiOptions) {
    this.#store = options.store
    this.#policy = options.policy
    this.#transport = options.transport
    this.#devices = options.devices
    this.#agents = options.agents
    this.#resolveAgentSession = options.resolveAgentSession
    this.#now = options.now ?? Date.now
    this.#newAttachId = options.newAttachId ?? (() => `att_${randomId()}`)
    this.#maxAttachmentFrames = options.maxAttachmentFrames ?? DEFAULT_ATTACHMENT_FRAMES
    this.#maxAttachmentBytes = options.maxAttachmentBytes ?? DEFAULT_ATTACHMENT_BYTES
  }

  // -------------------------------------------------------------------------
  // sessions
  // -------------------------------------------------------------------------

  sessions(
    input: { readonly deviceId?: string },
    _principal: Principal,
  ): TtySessionsResult {
    const deviceFilter = input.deviceId
    const devices = this.#devices
      .list()
      .filter((device) => deviceFilter === undefined || device.id === deviceFilter)
    const ttyAgents = this.#agents
      .listDefinitions()
      .filter((definition) => definition.runtime === 'tty')
    const streams = this.#transport.listTtyStreams(deviceFilter)

    const deviceViews: TtyDeviceView[] = devices.map((device) => ({
      id: device.id,
      name: device.name,
      online: device.online,
      ttyAgents: ttyAgents
        .filter((definition) => definition.deviceId === device.id)
        .map((definition) => ({
          agentDefId: definition.id,
          name: definition.name,
          version: definition.version,
        })),
    }))
    const byId = new Map(deviceViews.map((view) => [view.id, view]))

    const sessions: TtySessionView[] = []
    const covered = new Set<string>()
    for (const stream of streams) {
      covered.add(`${stream.deviceId}\u0000${stream.streamId}`)
      const attachment = this.#attachmentFor(stream.deviceId, stream.streamId)
      sessions.push({
        deviceId: stream.deviceId,
        deviceName: byId.get(stream.deviceId)?.name ?? stream.deviceId,
        online: byId.get(stream.deviceId)?.online ?? false,
        streamId: stream.streamId,
        paneId: stream.paneId,
        generation: stream.generation,
        lastSeq: stream.lastSeq,
        ...(attachment === undefined ? {} : { mode: attachment.mode }),
        attached: attachment !== undefined,
        claimed: true,
        lastSeenAt: stream.lastSeenAt,
      })
    }
    for (const attachment of this.#attachments.values()) {
      const key = `${attachment.deviceId}\u0000${attachment.streamId}`
      if (covered.has(key)) continue
      covered.add(key)
      sessions.push({
        deviceId: attachment.deviceId,
        deviceName: byId.get(attachment.deviceId)?.name ?? attachment.deviceId,
        online: byId.get(attachment.deviceId)?.online ?? false,
        streamId: attachment.streamId,
        paneId: attachment.paneId,
        generation: attachment.generation,
        mode: attachment.mode,
        attached: true,
        claimed: true,
        lastSeenAt: attachment.attachedAt,
      })
    }

    return { devices: deviceViews, sessions }
  }

  // -------------------------------------------------------------------------
  // attach / detach
  // -------------------------------------------------------------------------

  attach(input: TtyAttachInput, principal: Principal): TtyAttachResult {
    const parsed = this.#parseStreamId(input.streamId)
    const { streamId, paneId } = parsed
    const mode: TtyAttachMode = input.mode ?? 'agent'

    const viewScope = { deviceId: input.deviceId, streamId, mode }
    const view = this.#policy.authorize(principal, 'tty.view', viewScope)
    if (!view.allowed) {
      this.#audit(principal, 'tty.attach.deny', `tty:${streamId}`, {
        deviceId: input.deviceId,
        mode,
        code: view.code,
        reason: view.reason,
      })
      throw new TtyApiError('policy_denied', view.reason, {
        code: view.code ?? 'POLICY_DENIED',
        action: 'tty.view',
      })
    }
    if (mode === 'ops_shell') {
      const shell = this.#policy.authorize(principal, 'tty.createShell', {
        deviceId: input.deviceId,
        streamId,
      })
      if (!shell.allowed) {
        this.#audit(principal, 'tty.attach.deny', `tty:${streamId}`, {
          deviceId: input.deviceId,
          mode,
          code: shell.code,
          reason: shell.reason,
        })
        throw new TtyApiError('policy_denied', shell.reason, {
          code: shell.code ?? 'POLICY_DENIED',
          action: 'tty.createShell',
        })
      }
    }

    if (this.#transport.getDevice(input.deviceId) === undefined) {
      throw new TtyApiError('device_offline', `device ${input.deviceId} is not connected`, {
        deviceId: input.deviceId,
      })
    }
    const connectionEpoch = this.#isV2()
      ? this.#transport.getConnectionEpoch?.(input.deviceId)
      : undefined
    if (this.#isV2() && connectionEpoch === undefined) {
      throw new TtyApiError('device_offline', 'connection has no active admission epoch', {
        deviceId: input.deviceId,
      })
    }

    const attachId = this.#newAttachId()
    const queue = new TtyAttachmentBuffer(this.#maxAttachmentFrames, this.#maxAttachmentBytes)
    let attachment: Attachment | undefined
    // Subscribe before sending attach: the snapshot can arrive immediately.
    const unsubscribe = this.#transport.subscribeTty(
      input.deviceId,
      streamId,
      (batch) => {
        queue.push(batch.frames)
        if (attachment !== undefined) this.#noteFrames(attachment, queue, batch.frames)
      },
    )
    const generation = input.sessionGeneration ?? 0
    try {
      if (this.#isV2()) {
        const target = parseTtyStreamIdV2(streamId)
        this.#sendVolatileV2(
          input.deviceId,
          envelopeV2Schema.parse({
            v: 2,
            type: 'tty.attach',
            messageId: newMessageId(),
            correlationId: newCorrelationId(),
            sentAt: nowIso(this.#now),
            admissionRevision: this.#admissionRevision(input.deviceId),
            payload: {
              streamId,
              connectionEpoch,
              target: {
                ...target,
                ...(input.agentSessionId === undefined
                  ? {}
                  : { agentSessionId: input.agentSessionId }),
              },
              sessionGeneration: generation,
              mode,
            },
          }) as EnvelopeV2,
        )
      } else {
        const envelope = envelopeSchema.parse({
          v: ENVELOPE_VERSION,
          type: 'tty.attach',
          messageId: newMessageId(),
          correlationId: newCorrelationId(),
          sentAt: nowIso(this.#now),
          payload: {
            streamId,
            sessionGeneration: generation,
            paneId,
            mode,
          },
        }) as EnvelopeOfType<'tty.attach'>
        this.#sendV1(input.deviceId, envelope)
      }
    } catch (error) {
      // Never leave an orphan relay subscription when the request cannot land.
      unsubscribe()
      throw error
    }

    attachment = {
      attachId,
      deviceId: input.deviceId,
      streamId,
      paneId,
      mode,
      generation,
      inputGeneration: 0,
      ...(connectionEpoch === undefined ? {} : { connectionEpoch }),
      attachedAt: nowIso(this.#now),
      queue,
      unsubscribe,
    }
    this.#attachments.set(attachId, attachment)

    this.#audit(principal, 'tty.attach', `tty:${streamId}`, {
      deviceId: input.deviceId,
      attachId,
      mode,
      streamId,
    })
    if (mode === 'ops_shell') {
      this.#audit(principal, 'tty.shell.create', `tty:${streamId}`, {
        deviceId: input.deviceId,
        attachId,
      })
    }
    return {
      attachId,
      deviceId: input.deviceId,
      streamId,
      paneId,
      mode,
      generation,
      inputGeneration: 0,
      ...(connectionEpoch === undefined ? {} : { connectionEpoch }),
      attachedAt: attachment.attachedAt,
    }
  }

  /**
   * v2 HTTP attach: resolve an opaque discovery id, then use the stream id the
   * node minted. The control surface never invents socket/session/pane ids.
   *
   * `expectedGeneration` guards against attaching to a pane the node has since
   * replaced (tmux server restart bumps the generation).
   */
  async attachV2(input: TtyAttachV2Input, principal: Principal): Promise<TtyAttachResult> {
    if (!this.#isV2()) {
      throw new TtyApiError(
        'transport_unsupported',
        'agent-session attach requires the v2 secure transport',
        { deviceId: input.deviceId },
      )
    }
    if (this.#resolveAgentSession === undefined) {
      throw new TtyApiError(
        'agent_session_resolver_unavailable',
        'no discovery resolver is mounted for agent sessions',
        { deviceId: input.deviceId },
      )
    }
    const session = await this.#resolveAgentSession({
      deviceId: input.deviceId,
      agentSessionId: input.agentSessionId,
      workspaceId: input.workspaceId,
    })
    if (session === undefined) {
      throw new TtyApiError(
        'agent_session_not_found',
        'agentSessionId is not in a recent discovery result; refresh agents/list',
        { deviceId: input.deviceId, agentSessionId: input.agentSessionId },
      )
    }
    if (session.workspaceId !== input.workspaceId) {
      throw new TtyApiError(
        'workspace_mismatch',
        'agentSessionId belongs to another workspace',
        {
          deviceId: input.deviceId,
          agentSessionId: input.agentSessionId,
          workspaceId: input.workspaceId,
          actualWorkspaceId: session.workspaceId,
        },
      )
    }
    if (session.generation !== input.expectedGeneration) {
      throw new TtyApiError(
        'generation_mismatch',
        'expectedGeneration does not match the discovered session',
        {
          deviceId: input.deviceId,
          agentSessionId: input.agentSessionId,
          expectedGeneration: input.expectedGeneration,
          generation: session.generation,
        },
      )
    }

    const result = this.attach(
      {
        deviceId: input.deviceId,
        streamId: session.streamId,
        ...(input.mode === undefined ? {} : { mode: input.mode }),
        sessionGeneration: session.generation,
        agentSessionId: session.id,
      },
      principal,
    )
    return {
      ...result,
      workspaceId: session.workspaceId,
      agentSessionId: session.id,
      permissions: session.permissions,
    }
  }

  detach(input: TtyDetachInput, principal: Principal): TtyDetachResult {
    const attachment = this.#attachments.get(input.attachId)
    if (attachment === undefined) {
      throw new TtyApiError('attach_not_found', 'tty attachment does not exist', {
        attachId: input.attachId,
      })
    }
    attachment.unsubscribe()
    this.#attachments.delete(attachment.attachId)
    this.#sendControl(attachment, 'detach')
    this.#audit(
      principal,
      input.force === true ? 'tty.force_disconnect' : 'tty.detach',
      `tty:${attachment.streamId}`,
      {
        deviceId: attachment.deviceId,
        attachId: attachment.attachId,
        force: input.force === true,
      },
    )
    return { detached: true, streamId: attachment.streamId }
  }

  // -------------------------------------------------------------------------
  // input
  // -------------------------------------------------------------------------

  input(input: TtyInputInput, principal: Principal): TtyInputResult {
    const attachment = this.#requireAttachment(input.attachId)
    const decision = this.#policy.authorize(principal, 'tty.input', {
      deviceId: attachment.deviceId,
      streamId: attachment.streamId,
      op: input.op,
    })
    if (!decision.allowed) {
      this.#audit(principal, 'tty.input.deny', `tty:${attachment.streamId}`, {
        deviceId: attachment.deviceId,
        attachId: attachment.attachId,
        op: input.op,
        code: decision.code,
        reason: decision.reason,
      })
      throw new TtyApiError('policy_denied', decision.reason, {
        code: decision.code ?? 'POLICY_DENIED',
        action: 'tty.input',
      })
    }

    const generation = input.generation ?? attachment.generation
    const inputGeneration = input.inputGeneration ?? attachment.inputGeneration
    // Typed text is deliberately absent from audit/log detail (docs/21 §4.4).
    if (this.#isV2()) {
      const connectionEpoch = this.#transport.getConnectionEpoch?.(attachment.deviceId)
      if (connectionEpoch === undefined) {
        throw new TtyApiError('device_offline', 'connection has no active admission epoch', {
          attachId: attachment.attachId,
        })
      }
      if (connectionEpoch !== attachment.connectionEpoch) {
        // Never replay input across a reconnect: the caller must re-attach.
        throw new TtyApiError('stale_connection_epoch', 'attachment epoch is stale')
      }
      const messageId = newMessageId()
      this.#sendVolatileV2(
        attachment.deviceId,
        envelopeV2Schema.parse({
          v: 2,
          type: 'tty.input',
          messageId,
          correlationId: newCorrelationId(),
          sentAt: nowIso(this.#now),
          admissionRevision: this.#admissionRevision(attachment.deviceId),
          payload: this.#inputPayloadV2(
            attachment,
            input,
            generation,
            inputGeneration,
            connectionEpoch,
          ),
        }) as EnvelopeV2,
      )
      return { accepted: true, generation, inputGeneration, requestMessageId: messageId }
    }

    const payload = this.#inputPayload(attachment, input, generation, inputGeneration)
    const envelope = envelopeSchema.parse({
      v: ENVELOPE_VERSION,
      type: 'tty.input',
      messageId: newMessageId(),
      correlationId: newCorrelationId(),
      sentAt: nowIso(this.#now),
      payload,
    }) as EnvelopeOfType<'tty.input'>
    this.#sendV1(attachment.deviceId, envelope)
    return { accepted: true, generation, inputGeneration }
  }

  // -------------------------------------------------------------------------
  // control ownership (v2 only)
  // -------------------------------------------------------------------------

  /**
   * Acquire input control (`controlTransfer`) or release the attachment.
   *
   * v2 deliberately has no `tty.control.terminate`; this endpoint never carries
   * a kill. Both actions are audited as control-ownership transitions.
   */
  control(input: TtyControlInput, principal: Principal): TtyControlResult {
    const attachment = this.#requireAttachment(input.attachId)
    const decision = this.#policy.authorize(principal, 'tty.input', {
      deviceId: attachment.deviceId,
      streamId: attachment.streamId,
      op: input.action,
    })
    if (!decision.allowed) {
      this.#audit(principal, 'tty.control.deny', `tty:${attachment.streamId}`, {
        deviceId: attachment.deviceId,
        attachId: attachment.attachId,
        action: input.action,
        code: decision.code,
        reason: decision.reason,
      })
      throw new TtyApiError('policy_denied', decision.reason, {
        code: decision.code ?? 'POLICY_DENIED',
        action: 'tty.input',
      })
    }
    if (!this.#isV2()) {
      throw new TtyApiError(
        'transport_unsupported',
        'tty/control requires the v2 secure transport',
        { attachId: attachment.attachId },
      )
    }
    const connectionEpoch = this.#transport.getConnectionEpoch?.(attachment.deviceId)
    if (connectionEpoch === undefined) {
      throw new TtyApiError('device_offline', 'connection has no active admission epoch', {
        attachId: attachment.attachId,
      })
    }
    if (connectionEpoch !== attachment.connectionEpoch) {
      throw new TtyApiError('stale_connection_epoch', 'attachment epoch is stale')
    }
    const generation = input.generation ?? attachment.generation

    if (input.action === 'acquire') {
      const inputGeneration = input.inputGeneration ?? attachment.inputGeneration + 1
      if (inputGeneration <= attachment.inputGeneration) {
        throw new TtyApiError(
          'stale_input_generation',
          'control transfer must advance the input generation',
          { current: attachment.inputGeneration, requested: inputGeneration },
        )
      }
      this.#sendControlV2(attachment, {
        streamId: attachment.streamId,
        connectionEpoch,
        generation,
        action: 'controlTransfer',
        inputGeneration,
      })
      attachment.inputGeneration = inputGeneration
      this.#audit(principal, 'tty.control.acquire', `tty:${attachment.streamId}`, {
        deviceId: attachment.deviceId,
        attachId: attachment.attachId,
        generation,
        inputGeneration,
      })
      return {
        action: 'acquire',
        acquired: true,
        streamId: attachment.streamId,
        generation,
        inputGeneration,
        connectionEpoch,
      }
    }

    this.#sendControlV2(attachment, {
      streamId: attachment.streamId,
      connectionEpoch,
      generation,
      action: 'detach',
    })
    attachment.unsubscribe()
    this.#attachments.delete(attachment.attachId)
    this.#audit(principal, 'tty.control.release', `tty:${attachment.streamId}`, {
      deviceId: attachment.deviceId,
      attachId: attachment.attachId,
      generation,
      inputGeneration: attachment.inputGeneration,
    })
    return {
      action: 'release',
      released: true,
      streamId: attachment.streamId,
      generation,
      inputGeneration: attachment.inputGeneration,
      connectionEpoch,
    }
  }

  #sendControlV2(
    attachment: Attachment,
    payload:
      | {
          streamId: string
          connectionEpoch: string
          generation: number
          action: 'detach'
        }
      | {
          streamId: string
          connectionEpoch: string
          generation: number
          action: 'controlTransfer'
          inputGeneration: number
        },
  ): void {
    this.#sendVolatileV2(
      attachment.deviceId,
      envelopeV2Schema.parse({
        v: 2,
        type: 'tty.control',
        messageId: newMessageId(),
        correlationId: newCorrelationId(),
        sentAt: nowIso(this.#now),
        admissionRevision: this.#admissionRevision(attachment.deviceId),
        payload,
      }) as EnvelopeV2,
    )
  }

  #inputPayloadV2(
    attachment: Attachment,
    input: TtyInputInput,
    generation: number,
    inputGeneration: number,
    connectionEpoch: string,
  ): EnvelopeV2OfType<'tty.input'>['payload'] {
    const base = {
      streamId: attachment.streamId,
      connectionEpoch,
      generation,
      inputGeneration,
    }
    switch (input.op) {
      case 'input':
        if (input.data === undefined) {
          throw new TtyApiError('invalid_request', 'input op requires data')
        }
        return { ...base, op: 'input', data: input.data } as EnvelopeV2OfType<'tty.input'>['payload']
      case 'key':
        if (input.key === undefined) {
          throw new TtyApiError('invalid_request', 'key op requires key')
        }
        return { ...base, op: 'key', key: input.key } as EnvelopeV2OfType<'tty.input'>['payload']
      case 'resize':
        if (input.cols === undefined || input.rows === undefined) {
          throw new TtyApiError('invalid_request', 'resize op requires cols and rows')
        }
        return {
          ...base,
          op: 'resize',
          cols: input.cols,
          rows: input.rows,
        } as EnvelopeV2OfType<'tty.input'>['payload']
      case 'snapshot':
        return { ...base, op: 'snapshot' } as EnvelopeV2OfType<'tty.input'>['payload']
    }
  }

  #inputPayload(
    attachment: Attachment,
    input: TtyInputInput,
    generation: number,
    inputGeneration: number,
  ): EnvelopeOfType<'tty.input'>['payload'] {
    const base = {
      streamId: attachment.streamId as TtyStreamId,
      generation,
      inputGeneration,
    }
    switch (input.op) {
      case 'input':
        if (input.data === undefined) {
          throw new TtyApiError('invalid_request', 'input op requires data')
        }
        return { ...base, op: 'input', data: input.data }
      case 'key':
        if (input.key === undefined) {
          throw new TtyApiError('invalid_request', 'key op requires key')
        }
        return { ...base, op: 'key', key: input.key }
      case 'resize':
        if (input.cols === undefined || input.rows === undefined) {
          throw new TtyApiError('invalid_request', 'resize op requires cols and rows')
        }
        return { ...base, op: 'resize', cols: input.cols, rows: input.rows }
      case 'snapshot':
        return { ...base, op: 'snapshot' }
    }
  }

  // -------------------------------------------------------------------------
  // terminate (first gate; node-agentd is authoritative)
  // -------------------------------------------------------------------------

  terminate(input: TtyTerminateInput, principal: Principal): TtyTerminateResult {
    if (this.#isV2()) {
      // v2 deliberately removed terminate from tty.control: the durable
      // agent.command (node-agentd lifecycle) owns reliable kill.
      throw new TtyApiError(
        'agent_command_required',
        'terminate is no longer a tty.control action; use the agent command',
        { deviceId: input.deviceId },
      )
    }
    const parsed = ttyStreamIdSchema.safeParse(input.streamId)
    if (!parsed.success) {
      throw new TtyApiError('invalid_stream', 'streamId must be tty:<sessionId>:<paneId>')
    }
    const streamId = parsed.data
    const decision = this.#policy.authorize(principal, 'tty.terminate', {
      deviceId: input.deviceId,
      streamId,
    })
    if (!decision.allowed) {
      this.#audit(principal, 'tty.terminate.deny', `tty:${streamId}`, {
        deviceId: input.deviceId,
        code: decision.code,
        reason: decision.reason,
      })
      throw new TtyApiError('policy_denied', decision.reason, {
        code: decision.code ?? 'POLICY_DENIED',
        action: 'tty.terminate',
      })
    }

    const attachments = [...this.#attachments.values()].filter(
      (attachment) =>
        attachment.deviceId === input.deviceId && attachment.streamId === streamId,
    )
    const stream = this.#transport
      .listTtyStreams(input.deviceId)
      .find((view) => view.streamId === streamId)
    if (attachments.length === 0 && stream === undefined) {
      this.#audit(principal, 'tty.terminate.deny', `tty:${streamId}`, {
        deviceId: input.deviceId,
        code: 'stream_not_claimed',
        reason: 'control has no attachment or observed frames for this stream',
      })
      throw new TtyApiError(
        'stream_not_claimed',
        'control has no claim on this stream; attach first (node-agentd checks again)',
        { deviceId: input.deviceId, streamId },
      )
    }

    const attachment = attachments[0]
    const generation =
      input.generation ??
      (attachment !== undefined && attachment.generation > 0
        ? attachment.generation
        : stream?.generation ?? attachment?.generation ?? 0)
    if (attachment !== undefined) {
      this.#sendControl(attachment, 'terminate', input.reason, generation)
    }
    else {
      this.#sendControlEnvelope(input.deviceId, {
        streamId,
        generation,
        action: 'terminate',
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      })
    }
    for (const owned of attachments) {
      owned.unsubscribe()
      this.#attachments.delete(owned.attachId)
    }
    this.#audit(principal, 'tty.terminate', `tty:${streamId}`, {
      deviceId: input.deviceId,
      generation,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    })
    return { terminated: true, streamId }
  }

  // -------------------------------------------------------------------------
  // polling
  // -------------------------------------------------------------------------

  stream(input: TtyStreamInput, principal: Principal): TtyStreamResult {
    const attachment = this.#requireAttachment(input.attachId)
    const cursor = input.cursor === undefined ? undefined : decodeCursor(input.cursor)
    if (cursor !== undefined && cursor.streamId !== attachment.streamId) {
      throw new TtyApiError('invalid_cursor', 'cursor belongs to another tty stream')
    }
    const result = attachment.queue.read(cursor)
    this.#noteFrames(attachment, attachment.queue, result.frames)
    for (const frame of result.frames) {
      if (frame.kind === 'control' && frame.event === 'control_transferred') {
        // Control-transfer audit belongs at the api boundary (the relay itself
        // stays opaque; this frame was delivered to a browser at most once).
        this.#audit(principal, 'tty.control_transfer', `tty:${attachment.streamId}`, {
          deviceId: attachment.deviceId,
          attachId: attachment.attachId,
          inputGeneration: frame.inputGeneration,
        })
      }
    }
    return {
      attachId: attachment.attachId,
      frames: result.frames,
      ...(result.cursor === undefined ? {} : { cursor: encodeCursor(result.cursor) }),
      reset: result.reset,
      ...(result.gap === undefined ? {} : { gap: result.gap }),
      generation: attachment.generation,
      inputGeneration: attachment.inputGeneration,
      attached: true,
    }
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  #requireAttachment(attachId: string): Attachment {
    const attachment = this.#attachments.get(attachId)
    if (attachment === undefined) {
      throw new TtyApiError('attach_not_found', 'tty attachment does not exist', {
        attachId,
      })
    }
    return attachment
  }

  #attachmentFor(deviceId: string, streamId: string): Attachment | undefined {
    for (const attachment of this.#attachments.values()) {
      if (attachment.deviceId === deviceId && attachment.streamId === streamId) {
        return attachment
      }
    }
    return undefined
  }

  #sendControl(
    attachment: Attachment,
    action: 'detach' | 'terminate',
    reason?: string,
    generation = attachment.generation,
  ): void {
    if (this.#isV2() && action === 'detach') {
      const connectionEpoch =
        attachment.connectionEpoch ??
        this.#transport.getConnectionEpoch?.(attachment.deviceId)
      if (connectionEpoch !== undefined) {
        this.#sendVolatileV2(
          attachment.deviceId,
          envelopeV2Schema.parse({
            v: 2,
            type: 'tty.control',
            messageId: newMessageId(),
            correlationId: newCorrelationId(),
            sentAt: nowIso(this.#now),
            admissionRevision: this.#admissionRevision(attachment.deviceId),
            payload: {
              streamId: attachment.streamId,
              connectionEpoch,
              generation,
              action: 'detach',
            },
          }) as EnvelopeV2,
        )
      }
      return
    }
    this.#sendControlEnvelope(attachment.deviceId, {
      streamId: attachment.streamId as TtyStreamId,
      generation,
      action: action as 'detach' | 'terminate',
      ...(action === 'terminate' && reason !== undefined ? { reason } : {}),
    })
  }

  #noteFrames(
    attachment: Attachment,
    queue: TtyAttachmentBuffer,
    frames: readonly TtyFrame[],
  ): void {
    if (queue.generation !== undefined) attachment.generation = queue.generation
    for (const frame of frames) {
      if (frame.kind === 'control' && frame.inputGeneration !== undefined) {
        attachment.inputGeneration = frame.inputGeneration
      }
    }
  }

  #sendControlEnvelope(
    deviceId: string,
    payload: EnvelopeOfType<'tty.control'>['payload'],
  ): void {
    const envelope = envelopeSchema.parse({
      v: ENVELOPE_VERSION,
      type: 'tty.control',
      messageId: newMessageId(),
      correlationId: newCorrelationId(),
      sentAt: nowIso(this.#now),
      payload,
    }) as EnvelopeOfType<'tty.control'>
    this.#sendV1(deviceId, envelope)
  }

  #isV2(): boolean {
    return this.#transport.ttyProtocol === 2
  }

  /** Accept both identities at the api boundary; the transport picks the wire. */
  #parseStreamId(raw: string): { streamId: string; paneId: string } {
    if (this.#isV2()) {
      const parsed = ttyStreamIdV2Schema.safeParse(raw)
      if (!parsed.success) {
        throw new TtyApiError(
          'invalid_stream',
          'streamId must be tty:<socketId>:<sessionId>:<paneId>',
        )
      }
      const target = parseTtyStreamIdV2(parsed.data)
      return { streamId: parsed.data, paneId: target.paneId }
    }
    const parsed = ttyStreamIdSchema.safeParse(raw)
    if (!parsed.success) {
      throw new TtyApiError('invalid_stream', 'streamId must be tty:<sessionId>:<paneId>')
    }
    const paneId = parsed.data.split(':')[2]
    if (paneId === undefined || paneId.length === 0) {
      throw new TtyApiError('invalid_stream', 'streamId has no pane id')
    }
    return { streamId: parsed.data, paneId }
  }

  #admissionRevision(deviceId: string): number {
    const revision = this.#transport.getAdmissionRevision?.(deviceId)
    if (revision === undefined) {
      throw new TtyApiError('device_offline', 'connection has no approval revision', {
        deviceId,
      })
    }
    return revision
  }

  /** v2 volatile: direct socket write; a false result is a dropped frame. */
  #sendVolatileV2(deviceId: string, envelope: EnvelopeV2): void {
    const send = this.#transport.sendVolatileToDevice?.bind(this.#transport)
    if (send === undefined) {
      throw new TtyApiError('transport_unsupported', 'transport has no volatile v2 path')
    }
    if (!send(deviceId, envelope)) {
      throw new TtyApiError('device_offline', `device ${deviceId} dropped the volatile frame`, {
        deviceId,
      })
    }
  }

  #sendV1(deviceId: string, envelope: Envelope): void {
    const send = this.#transport.sendToDevice?.bind(this.#transport)
    if (send === undefined) {
      throw new TtyApiError('transport_unsupported', 'transport has no v1 send path')
    }
    send(deviceId, envelope, { priority: TRANSPORT_CONTROL_PRIORITY })
  }

  #audit(
    principal: Principal,
    action: string,
    subject: string,
    detail: Record<string, unknown>,
  ): void {
    const actor = principalActor(principal)
    this.#store.withTx(() => {
      this.#store.audit(actor, action, subject, detail)
    })
  }
}

function randomId(): string {
  const bytes = new Uint8Array(8)
  const crypto = (globalThis as { crypto?: { getRandomValues?: (b: Uint8Array) => void } })
    .crypto
  if (crypto?.getRandomValues !== undefined) crypto.getRandomValues(bytes)
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** DeviceId alias kept for callers importing from this module. */
export type TtyDeviceId = DeviceId
