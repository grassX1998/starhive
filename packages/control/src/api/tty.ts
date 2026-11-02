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
 * This file remains the single owner of attachment/input-control state and the
 * thin façade over `./tty/*.ts` helpers (buffer/cursor, authorization, v1/v2
 * wire builders, attachment lifecycle).
 *
 * @module @starhive/control/api/tty
 */
import {
  newMessageId,
  type Principal,
  type TtyAttachMode,
  type TtyStreamId,
} from '@starhive/contracts'
import {
  DEFAULT_ATTACHMENT_BYTES,
  DEFAULT_ATTACHMENT_FRAMES,
  TtyAttachmentBuffer,
  decodeCursor,
  encodeCursor,
  nowIso,
} from './tty/buffer-cursor.js'
import {
  attachmentFor,
  attachmentsFor,
  noteFrames,
  releaseAttachment,
  requireAttachment,
  type Attachment,
} from './tty/attachment-lifecycle.js'
import { auditTty, ttyPolicyDenied } from './tty/authorization.js'
import {
  buildAttachEnvelopeV1,
  buildControlEnvelopeV1,
  buildInputEnvelopeV1,
  inputPayloadV1,
  parseStreamIdV1,
  parseTerminateStreamId,
  sendV1,
} from './tty/wire-v1.js'
import {
  admissionRevision,
  buildAttachEnvelopeV2,
  buildControlEnvelopeV2,
  buildInputEnvelopeV2,
  inputPayloadV2,
  isV2,
  parseStreamIdV2,
  sendVolatileV2,
  type TtyControlV2Payload,
} from './tty/wire-v2.js'
import {
  TtyApiError,
  type TtyApiOptions,
  type TtyAttachInput,
  type TtyAttachResult,
  type TtyAttachV2Input,
  type TtyControlInput,
  type TtyControlResult,
  type TtyDetachInput,
  type TtyDetachResult,
  type TtyDeviceView,
  type TtyInputInput,
  type TtyInputResult,
  type TtySessionView,
  type TtySessionsResult,
  type TtyStreamInput,
  type TtyStreamResult,
  type TtyTerminateInput,
  type TtyTerminateResult,
} from './tty/types.js'

/** The control-side tty session/attachment surface. */
export class TtyApiService {
  readonly #store: TtyApiOptions['store']
  readonly #policy: TtyApiOptions['policy']
  readonly #transport: TtyApiOptions['transport']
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
      const attachment = attachmentFor(this.#attachments, stream.deviceId, stream.streamId)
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
    const v2 = isV2(this.#transport)
    const parsed = v2 ? parseStreamIdV2(input.streamId) : parseStreamIdV1(input.streamId)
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
      throw ttyPolicyDenied(view, 'tty.view')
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
        throw ttyPolicyDenied(shell, 'tty.createShell')
      }
    }

    if (this.#transport.getDevice(input.deviceId) === undefined) {
      throw new TtyApiError('device_offline', `device ${input.deviceId} is not connected`, {
        deviceId: input.deviceId,
      })
    }
    const connectionEpoch = v2
      ? this.#transport.getConnectionEpoch?.(input.deviceId)
      : undefined
    if (v2 && connectionEpoch === undefined) {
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
        if (attachment !== undefined) noteFrames(attachment, queue, batch.frames)
      },
    )
    const generation = input.sessionGeneration ?? 0
    try {
      if (v2) {
        this.#sendVolatileV2(
          input.deviceId,
          buildAttachEnvelopeV2(this.#now, {
            admissionRevision: this.#admissionRevision(input.deviceId),
            streamId,
            connectionEpoch: connectionEpoch as string,
            ...(input.agentSessionId === undefined
              ? {}
              : { agentSessionId: input.agentSessionId }),
            sessionGeneration: generation,
            mode,
          }),
        )
      } else {
        sendV1(
          this.#transport,
          input.deviceId,
          buildAttachEnvelopeV1(this.#now, { streamId, generation, paneId, mode }),
        )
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
    if (!isV2(this.#transport)) {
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
    const attachment = requireAttachment(this.#attachments, input.attachId)
    releaseAttachment(this.#attachments, attachment)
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
    const attachment = requireAttachment(this.#attachments, input.attachId)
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
      throw ttyPolicyDenied(decision, 'tty.input')
    }

    const generation = input.generation ?? attachment.generation
    const inputGeneration = input.inputGeneration ?? attachment.inputGeneration
    // Typed text is deliberately absent from audit/log detail (docs/21 §4.4).
    if (isV2(this.#transport)) {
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
        buildInputEnvelopeV2(this.#now, {
          messageId,
          admissionRevision: this.#admissionRevision(attachment.deviceId),
          payload: inputPayloadV2(
            attachment.streamId,
            input,
            generation,
            inputGeneration,
            connectionEpoch,
          ),
        }),
      )
      return { accepted: true, generation, inputGeneration, requestMessageId: messageId }
    }

    const payload = inputPayloadV1(attachment.streamId as TtyStreamId, input, generation, inputGeneration)
    sendV1(
      this.#transport,
      attachment.deviceId,
      buildInputEnvelopeV1(this.#now, payload),
    )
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
    const attachment = requireAttachment(this.#attachments, input.attachId)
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
      throw ttyPolicyDenied(decision, 'tty.input')
    }
    if (!isV2(this.#transport)) {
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
    releaseAttachment(this.#attachments, attachment)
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

  #sendControlV2(attachment: Attachment, payload: TtyControlV2Payload): void {
    this.#sendVolatileV2(
      attachment.deviceId,
      buildControlEnvelopeV2(this.#now, {
        admissionRevision: this.#admissionRevision(attachment.deviceId),
        payload,
      }),
    )
  }

  // -------------------------------------------------------------------------
  // terminate (first gate; node-agentd is authoritative)
  // -------------------------------------------------------------------------

  terminate(input: TtyTerminateInput, principal: Principal): TtyTerminateResult {
    if (isV2(this.#transport)) {
      // v2 deliberately removed terminate from tty.control: the durable
      // agent.command (node-agentd lifecycle) owns reliable kill.
      throw new TtyApiError(
        'agent_command_required',
        'terminate is no longer a tty.control action; use the agent command',
        { deviceId: input.deviceId },
      )
    }
    const streamId = parseTerminateStreamId(input.streamId)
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
      throw ttyPolicyDenied(decision, 'tty.terminate')
    }

    const attachments = attachmentsFor(this.#attachments, input.deviceId, streamId)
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
      releaseAttachment(this.#attachments, owned)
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
    const attachment = requireAttachment(this.#attachments, input.attachId)
    const cursor = input.cursor === undefined ? undefined : decodeCursor(input.cursor)
    if (cursor !== undefined && cursor.streamId !== attachment.streamId) {
      throw new TtyApiError('invalid_cursor', 'cursor belongs to another tty stream')
    }
    const result = attachment.queue.read(cursor)
    noteFrames(attachment, attachment.queue, result.frames)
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

  #sendControl(
    attachment: Attachment,
    action: 'detach' | 'terminate',
    reason?: string,
    generation = attachment.generation,
  ): void {
    if (isV2(this.#transport) && action === 'detach') {
      const connectionEpoch =
        attachment.connectionEpoch ??
        this.#transport.getConnectionEpoch?.(attachment.deviceId)
      if (connectionEpoch !== undefined) {
        this.#sendControlV2(attachment, {
          streamId: attachment.streamId,
          connectionEpoch,
          generation,
          action: 'detach',
        })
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

  #sendControlEnvelope(
    deviceId: string,
    payload: Parameters<typeof buildControlEnvelopeV1>[1],
  ): void {
    sendV1(this.#transport, deviceId, buildControlEnvelopeV1(this.#now, payload))
  }

  #admissionRevision(deviceId: string): number {
    return admissionRevision(this.#transport, deviceId)
  }

  /** v2 volatile: direct socket write; a false result is a dropped frame. */
  #sendVolatileV2(deviceId: string, envelope: Parameters<typeof sendVolatileV2>[2]): void {
    sendVolatileV2(this.#transport, deviceId, envelope)
  }

  #audit(
    principal: Principal,
    action: string,
    subject: string,
    detail: Record<string, unknown>,
  ): void {
    auditTty(this.#store, principal, action, subject, detail)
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

export { TtyApiError, type TtyDeviceId } from './tty/types.js'
export type {
  TtyAgentView,
  TtyApiOptions,
  TtyAttachInput,
  TtyAttachResult,
  TtyAttachV2Input,
  TtyControlInput,
  TtyControlResult,
  TtyDetachInput,
  TtyDetachResult,
  TtyDeviceView,
  TtyInputInput,
  TtyInputResult,
  TtySessionView,
  TtySessionsResult,
  TtyStreamInput,
  TtyStreamResult,
  TtyTerminateInput,
  TtyTerminateResult,
  TtyTransportPort,
} from './tty/types.js'
