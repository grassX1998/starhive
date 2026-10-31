/**
 * Narrow business-facing transport service (oracle-plan §8.6).
 *
 * Sibling plugins depend on this structural surface rather than on the
 * concrete server class. Optional members are absent on test fakes and callers
 * already guard for that.
 *
 * @module @starhive/control/transport/service
 */
import type { DeviceId, Envelope, EnvelopeV2, EnvelopeV2Type } from '@starhive/contracts'
import type { DurableConsumer, DurableConsumerContext } from './drain.js'
import type {
  DeliveryEventListener,
  DeviceEventListener,
  InboundEnvelopeType,
  InboundHandler,
} from './events.js'
import type { TtyRelayListener, TtyRelayStreamView } from './tty-relay.js'
import type {
  AdmissionProvider,
  AuthenticatedMessageContext,
  TransportHttpRouteSpec,
  VolatileEnvelopeHandler,
} from './control/types.js'
import type { BootstrapEnrollmentService } from './bootstrap/enrollment.js'
import type { DeviceEnrollmentSlotPort } from './bootstrap/types.js'

/** The only transport shape business plugins may depend on. */
export interface TransportService {
  readonly ttyProtocol?: 1 | 2

  // Liveness/event surface (both assemblies).
  onDeviceSeen(listener: DeviceEventListener): () => void
  getDevice(deviceId: string): { readonly lastSeenAt: string } | undefined
  onDelivered(listener: DeliveryEventListener): () => void
  onInbound<T extends InboundEnvelopeType>(type: T, handler: InboundHandler<T>): () => void
  /** Drain pending outbound work once (interval drains are internal). */
  drain(): Promise<unknown>
  listTtyStreams(deviceId?: string): TtyRelayStreamView[]
  subscribeTty(
    deviceId: string,
    streamId: string,
    listener: TtyRelayListener,
  ): () => void

  // Secure v2 surface (optional on the legacy harness).
  markConsumersReady?(): void
  getConnectionPhase?(deviceId: string): string
  getConnectionEpoch?(deviceId: string): string | undefined
  getAdmissionRevision?(deviceId: string): number | undefined
  onVolatile?(type: EnvelopeV2Type, handler: VolatileEnvelopeHandler): () => void
  sendVolatileToDevice?(deviceId: string, envelope: EnvelopeV2): boolean
  sendDurable?(deviceId: string, envelope: EnvelopeV2): number
  registerDurableConsumer?(type: EnvelopeV2Type, consumer: DurableConsumer): void
  /** Register the single durable consumer for a maintenance type (WP08). */
  registerMaintenanceConsumer?(
    type: 'maintenance.event' | 'maintenance.result',
    consumer: DurableConsumer,
  ): void
  /**
   * Queue a maintenance envelope on the device's active `/maintenance`
   * connection. Returns `undefined` while the supervisor is offline; the
   * operation stays durable in `queued` and is dispatched after ready.
   */
  sendMaintenanceDurable?(
    deviceId: string,
    enrollmentId: string,
    envelope: unknown,
  ): number | undefined
  /** Metadata-only warned when a supervisor completes the maintenance handshake. */
  onMaintenanceReady?(
    listener: (facts: {
      readonly deviceId: string
      readonly enrollmentId: string
      readonly maintenanceEpoch: string
      readonly approvalRevision: number
    }) => void,
  ): () => void
  /** Admitted maintenance epoch, or `undefined` while offline. */
  getMaintenanceEpoch?(deviceId: string, enrollmentId: string): string | undefined
  /** Release digest declared by the active `/node` broker (succeeded gate). */
  getDeviceReleaseDigest?(deviceId: string): string | undefined
  setAdmissionProvider?(provider: AdmissionProvider | undefined): void
  notifyApproved?(deviceId: string): boolean
  notifyRevoked?(deviceId: string, reasonCode?: string): boolean
  /**
   * Trusted admission fact became result-only/business-closed. The gateway
   * closes `/node` and narrows an existing `/maintenance` connection to the
   * scoped result.
   */
  notifyRestricted?(deviceId: string): boolean
  listDevices?(): readonly unknown[]
  /** Bootstrap enrollment seam (secure assembly only). */
  readonly enrollmentService?: BootstrapEnrollmentService
  /** Public PKI paths for the identity domain (secure assembly only). */
  readonly pki?: import('./pki.js').ControlPki
  setEnrollmentSlots?(slots: DeviceEnrollmentSlotPort | undefined): void
  /** Mount restricted artifact HTTP routes on the secure listener. */
  mountHttpRoutes?(routes: readonly TransportHttpRouteSpec[]): void

  // v1 compatibility durable/volatile surface (legacy harness + tty).
  sendToDevice?(
    deviceId: string,
    envelope: Envelope,
    options?: { readonly priority?: number },
  ): number
}

/** Durable handler context is re-exported so consumers need one import edge. */
export type { AuthenticatedMessageContext, DurableConsumerContext, DeviceId }
export type { EnvelopeV2, EnvelopeV2Type }
