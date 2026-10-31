/**
 * Listener fan-out for `ControlTransportServer`.
 *
 * Kept tiny and isolated so a throwing consumer can never break transport: each
 * listener runs in its own try/catch and failures are metadata-only logs.
 *
 * @module @starhive/control/transport/control/events
 */
import type { DeliveryEvent, DeliveryEventListener, DeviceEventListener } from '../gateway.js'
import type { SecureTransportLogger } from './types.js'

export class TransportEventFanout {
  readonly #deviceListeners = new Set<DeviceEventListener>()
  readonly #deliveryListeners = new Set<DeliveryEventListener>()
  readonly #logger: SecureTransportLogger

  constructor(logger: SecureTransportLogger) {
    this.#logger = logger
  }

  onDeviceSeen(listener: DeviceEventListener): () => void {
    this.#deviceListeners.add(listener)
    return () => {
      this.#deviceListeners.delete(listener)
    }
  }

  onDelivered(listener: DeliveryEventListener): () => void {
    this.#deliveryListeners.add(listener)
    return () => {
      this.#deliveryListeners.delete(listener)
    }
  }

  emitDevice(event: Parameters<DeviceEventListener>[0]): void {
    for (const listener of [...this.#deviceListeners]) {
      try {
        listener(event)
      } catch (error) {
        this.#logger.warn('[starhive-transport] device event listener failed', {
          error: error instanceof Error ? error.name : 'unknown',
        })
      }
    }
  }

  emitDelivery(event: DeliveryEvent): void {
    for (const listener of [...this.#deliveryListeners]) {
      try {
        listener(event)
      } catch (error) {
        this.#logger.warn('[starhive-transport] delivery event listener failed', {
          error: error instanceof Error ? error.name : 'unknown',
        })
      }
    }
  }
}
