/**
 * Shared vocabulary for `ControlTransportServer` (oracle-plan §8.1/§8.2).
 *
 * Everything here is wire/identity vocabulary: peer facts extracted from TLS,
 * the immutable {@link AuthenticatedMessageContext} handed to consumers, and the
 * structural options/logger surface. No IO and no class lives in this module.
 *
 * @module @starhive/control/transport/control/types
 */
import type {
  DeliveryClass,
  DeviceAdmissionPhase,
  DeviceId,
  EnvelopeV2,
  EnvelopeV2Type,
} from '@starhive/contracts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { X509Certificate } from 'node:crypto'
import type { StoreService } from '../../core/store/index.js'
import type { CertificateIdentity, PkiPaths } from '../pki.js'

/** Outbox topic owned by the secure gateway. */
export const TRANSPORT_V2_OUTBOX_TOPIC = 'transport.envelope.v2'

/**
 * Volatile send priority (oracle-plan §2.5): admission/ack/cancel/input control
 * outrank ordinary queries, which outrank tty output and metrics. The queue is
 * flushed in bounded batches so a bulk producer cannot starve control traffic.
 */
export const TRANSPORT_VOLATILE_PRIORITY_CONTROL = 10
export const TRANSPORT_VOLATILE_PRIORITY_NORMAL = 5
export const TRANSPORT_VOLATILE_PRIORITY_BULK = 0

/** Durable control (cancel/lifecycle) outranks bulk task/reconcile work. */
export function durablePriority(type: string): number {
  if (type === 'task.cancel' || type === 'agent.command') {
    return TRANSPORT_VOLATILE_PRIORITY_CONTROL
  }
  return 0
}

/** Fixed priority per volatile type; unknown types are ordinary. */
export function volatilePriority(type: string): number {
  if (type === 'tty.attach' || type === 'tty.input' || type === 'tty.control') {
    return TRANSPORT_VOLATILE_PRIORITY_CONTROL
  }
  if (type === 'tty.stream' || type === 'device.metrics') {
    return TRANSPORT_VOLATILE_PRIORITY_BULK
  }
  return TRANSPORT_VOLATILE_PRIORITY_NORMAL
}

/** Default duplicate-connection probe window. */
export const DEFAULT_DUPLICATE_PROBE_TIMEOUT_MS = 500

/** Approval state mirrored from the devices domain (read-only to transport). */
export type AdmissionApprovalState = 'pending' | 'approved' | 'rejected' | 'revoked'

/** One read-only approval decision supplied by the devices domain. */
export interface AdmissionDecision {
  readonly deviceId: string
  readonly enrollmentId: string
  readonly approvalRevision: number
  readonly approvalState: AdmissionApprovalState
  /** Registered SPKI (lowercase hex sha256); absent until control pins it. */
  readonly spkiSha256?: string
  /** Registered certificate serial; optional stricter pin. */
  readonly serial?: string
  /**
   * Additional accepted identities with an explicit expiry (§7.5 overlap).
   * A rotated-out certificate remains usable only until `validUntil`; after
   * that instant it is refused like any other unknown pin.
   */
  readonly alternateSpki?: readonly {
    readonly spkiSha256: string
    readonly serial?: string
    readonly validUntil: string
  }[]
  /**
   * Uninstall result-only scope (gateway-plan §7.6). While active, the identity
   * may open `/maintenance` for the handshake and send exactly this operation's
   * final result; every other business/maintenance frame is refused.
   */
  readonly resultOnly?: {
    readonly operationId: string
    readonly expiresAt: string
  }
  /**
   * Set when an authenticated uninstall result was committed. Business is
   * refused permanently; the result-only scope above only permits idempotent
   * re-delivery until it expires.
   */
  readonly businessClosedAt?: string
}

/**
 * Inverted dependency: transport never imports the devices domain. The owner
 * registers this provider at startup; missing/throwing provider fails closed.
 */
export interface AdmissionProvider {
  getAdmission(deviceId: string): AdmissionDecision | undefined
}

/**
 * One restricted plain-HTTP route mounted on the same mTLS listener.
 *
 * The listener verifies the path prefix + single digest segment, the client
 * certificate and admission **before** calling the handler. `deviceId` is the
 * authenticated peer; handlers must never derive identity from headers/query.
 */
export interface TransportHttpRouteSpec {
  /** Exact path when `exact` is true; otherwise a one-segment prefix. */
  readonly pathPrefix: string
  /** Match the request target byte-for-byte (no digest segment). */
  readonly exact?: boolean
  readonly httpMethods: readonly string[]
  /** Required for prefix routes; ignored for exact routes. */
  readonly segmentPattern?: RegExp
  /**
   * Optional route-specific authorization. When present it replaces the
   * default admission-pin check; the certificate time/EKU/URI-SAN checks have
   * already run. `/identity/confirm` uses this to accept the still-issued
   * successor certificate (which is *not* the current enrollment pin).
   */
  readonly authorize?: (input: {
    readonly certificate: X509Certificate
    readonly peer: SecurePeerIdentity
    readonly decision: AdmissionDecision | undefined
  }) => TransportHttpAuthorization
  readonly handler: (
    request: IncomingMessage,
    response: ServerResponse,
    context: TransportHttpContext,
  ) => void | Promise<void>
}

export type TransportHttpAuthorization =
  | {
      readonly ok: true
      readonly decision?: AdmissionDecision
      readonly identityGeneration?: number
    }
  | { readonly ok: false; readonly status: number; readonly code: string }

/** Authenticated facts available to a restricted HTTP handler. */
export interface TransportHttpContext {
  readonly deviceId: string
  readonly enrollmentId: string
  readonly approvalRevision: number
  readonly approvalState: AdmissionApprovalState
  /** Present only for routes with a custom `authorize` callback. */
  readonly certificate?: X509Certificate
  readonly peer?: SecurePeerIdentity
  /** Identity generation accepted by a custom authorizer (confirm route). */
  readonly identityGeneration?: number
}

/** Lifecycle phase of one authenticated connection. */
export type SecureConnectionPhase =
  | 'tls'
  | 'quarantined'
  | 'admitted'
  | 'ready'
  | 'active'
  | 'disconnected'

/** Minimal logger surface (Cordis bridge / tests). */
export interface SecureTransportLogger {
  info(message: string, meta?: unknown): void
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void
}

/** Channel carried by one authenticated WebSocket. */
export type TransportChannel = 'node' | 'maintenance'

/** Immutable peer facts extracted from the TLS client certificate. */
export interface SecurePeerIdentity extends CertificateIdentity {
  readonly tlsVersion: string
}

/**
 * Immutable, authenticated origin of one inbound message.
 *
 * Consumers must never derive identity from the payload: `peerDeviceId`,
 * `enrollmentId`, `approvalRevision`, `connectionEpoch` and `bootId` all come
 * from the TLS handshake/register and are frozen before dispatch.
 */
export interface AuthenticatedMessageContext {
  readonly peerDeviceId: DeviceId
  readonly enrollmentId: string
  readonly approvalRevision: number
  readonly connectionEpoch: string
  readonly channel: TransportChannel
  readonly bootId: string
}

/** One accepted mTLS connection. */
export interface SecureConnection {
  readonly connectionId: number
  readonly socket: import('ws').WebSocket
  readonly peer: SecurePeerIdentity
  readonly connectedAt: string
  readonly channel: TransportChannel
  deviceId?: DeviceId
  enrollmentId?: string
  /** Boot identity declared at register; heartbeats must not switch boots. */
  bootId?: string
  /** Release digest declared by a `/node` broker; maintenance does not set it. */
  releaseDigest?: string
  approvalRevision: number
  connectionEpoch?: string
  phase: SecureConnectionPhase
  decision?: AdmissionDecision
  registered: boolean
  /** Capabilities declared at register; v1 `device.seen` projections reuse them. */
  capabilities: Record<string, unknown>
  lastSeenAt: string
}

export interface SecureTransportOptions {
  readonly store: StoreService
  readonly pki: PkiPaths
  readonly admission?: AdmissionProvider | undefined
  readonly host: string
  readonly port: number
  readonly path: string
  readonly bootId?: string
  readonly logger?: SecureTransportLogger
  readonly duplicateProbeTimeoutMs?: number
  readonly ackTimeoutMs?: number
  /**
   * Outbound drain cadence. TaskService appends `transport.envelope` rows
   * directly to the shared outbox, so the secure gateway needs the same
   * periodic pump the v1 gateway had; 0 disables it (tests drive drain()).
   */
  readonly drainIntervalMs?: number
  /** Retained frames per stream (diagnostics/polling); bytes are capped too. */
  readonly ttyBufferFrames?: number
  readonly ttySubscriberBacklog?: number
  /** Restricted plain-HTTP routes on the same mTLS listener. */
  readonly httpRoutes?: readonly TransportHttpRouteSpec[]
}

/** A structured rejection sent before/without touching the inbox. */
export interface SecureRejection {
  readonly ok: false
  readonly code: string
  readonly message?: string
}

/** Handler for one volatile inbound type; runs only on an active connection. */
export type VolatileEnvelopeHandler = (
  envelope: EnvelopeV2,
  context: AuthenticatedMessageContext,
) => void | Promise<void>

/** Delivery class resolved through the channel's own registry (never merged). */
export type ChannelDeliveryClass = DeliveryClass

/** Type alias re-exported by the server for diagnostics. */
export type { DeviceAdmissionPhase, DeviceId, EnvelopeV2Type }
