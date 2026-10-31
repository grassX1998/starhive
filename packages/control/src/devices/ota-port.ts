/**
 * Production {@link OtaLifecyclePort} over the `/maintenance` transport channel
 * (gateway-plan §7.1, §7.7, WP08).
 *
 * This adapter is the only place where the devices domain touches the
 * supervisor channel. It sends durable commands/reconcile frames, observes
 * durable events/results and the ready handshake, and never opens SSH or
 * exposes a download location.
 *
 * Offline semantics: `sendMaintenanceCommand`/`reconcile` return `false` when
 * there is no active maintenance connection. The devices domain keeps the
 * operation durable in `queued`; it retries after the next ready handshake.
 *
 * @module @starhive/control/devices/ota-port
 */
import {
  maintenanceEventPayloadSchema,
  maintenanceResultPayloadSchema,
  type MaintenanceCommandPayload,
  type MaintenanceReconcilePayload,
} from '@starhive/contracts'
import {
  buildMaintenanceFrame,
  type DurableConsumerContext,
  type TransportService,
} from '../transport/index.js'
import type { OtaLifecycleMessage, OtaLifecyclePort } from './deployment.js'

/** Transport-backed port; absent optional transport methods fail closed. */
export class TransportOtaLifecyclePort implements OtaLifecyclePort {
  readonly #transport: TransportService

  constructor(transport: TransportService) {
    this.#transport = transport
  }

  maintenanceEpoch(deviceId: string, enrollmentId: string): string | undefined {
    return this.#transport.getMaintenanceEpoch?.(deviceId, enrollmentId)
  }

  sendMaintenanceCommand(command: MaintenanceCommandPayload): boolean {
    if (this.#transport.sendMaintenanceDurable === undefined) return false
    const envelope = buildMaintenanceFrame('maintenance.command', command, {
      admissionRevision: command.approvalRevision,
      deadline: command.deadline,
    })
    return (
      this.#transport.sendMaintenanceDurable(
        command.deviceId,
        command.enrollmentId,
        envelope,
      ) !== undefined
    )
  }

  reconcile(payload: MaintenanceReconcilePayload): boolean {
    if (this.#transport.sendMaintenanceDurable === undefined) return false
    const envelope = buildMaintenanceFrame('maintenance.reconcile', payload)
    return (
      this.#transport.sendMaintenanceDurable(
        payload.deviceId,
        payload.enrollmentId,
        envelope,
      ) !== undefined
    )
  }

  observeEvents(listener: (message: OtaLifecycleMessage) => void): () => void {
    const unsubscribe: (() => void)[] = []
    if (this.#transport.registerMaintenanceConsumer !== undefined) {
      const onEvent = (context: DurableConsumerContext): void => {
        const payload = maintenanceEventPayloadSchema.safeParse(
          (context.row.envelope as { payload?: unknown }).payload,
        )
        if (!payload.success) return
        listener({
          type: 'event',
          deviceId: context.peer.peerDeviceId,
          enrollmentId: context.peer.enrollmentId,
          payload: payload.data,
        })
      }
      const onResult = (context: DurableConsumerContext): void => {
        const payload = maintenanceResultPayloadSchema.safeParse(
          (context.row.envelope as { payload?: unknown }).payload,
        )
        if (!payload.success) return
        listener({
          type: 'result',
          deviceId: context.peer.peerDeviceId,
          enrollmentId: context.peer.enrollmentId,
          payload: payload.data,
        })
      }
      this.#transport.registerMaintenanceConsumer('maintenance.event', (context) => {
        onEvent(context)
        return Promise.resolve()
      })
      this.#transport.registerMaintenanceConsumer('maintenance.result', (context) => {
        onResult(context)
        return Promise.resolve()
      })
    }
    const ready = this.#transport.onMaintenanceReady?.((facts) => {
      listener({
        type: 'ready',
        deviceId: facts.deviceId,
        enrollmentId: facts.enrollmentId,
        maintenanceEpoch: facts.maintenanceEpoch,
        approvalRevision: facts.approvalRevision,
      })
    })
    if (ready !== undefined) unsubscribe.push(ready)
    return () => {
      for (const off of unsubscribe) off()
    }
  }
}
