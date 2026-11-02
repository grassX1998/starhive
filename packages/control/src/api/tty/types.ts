/**
 * Public tty surface types and errors.
 *
 * This module depends only on contracts and domain service types; it never
 * imports the façade (`../tty.ts`) or another tty submodule, so extraction
 * cannot create a cycle.
 */
import type {
  AgentSessionDto,
  AgentSessionPermissions,
  Envelope,
  EnvelopeV2,
  TtyAttachMode,
  TtyFrame,
  TtyInputKey,
} from '@starhive/contracts'
import type { AgentsService } from '../../agents/index.js'
import type { PolicyService } from '../../core/policy/index.js'
import type { StoreService } from '../../core/store/index.js'
import type { DeviceService } from '../../devices/index.js'
import type {
  TtyRelayBatch,
  TtyRelayGap,
  TtyRelayStreamView,
} from '../../transport/index.js'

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

/** DeviceId alias kept for callers importing from this module. */
export type TtyDeviceId = import('@starhive/contracts').DeviceId
