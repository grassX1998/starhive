/**
 * Connection registry for `ControlTransportServer` (oracle-plan §8.4).
 *
 * Connections are keyed by `(deviceId, enrollmentId, channel)`. Two channels of
 * the same device are independent: the duplicate-probe/`DEVICE_ALREADY_CONNECTED`
 * mutex applies per key, so `/maintenance` never closes or supersedes `/node`.
 * Business readiness (`getDevice`, `getConnectionPhase`, …) still reads only the
 * `node` channel.
 *
 * @module @starhive/control/transport/control/registry
 */
import { WebSocket } from 'ws'
import type { DeviceId } from '@starhive/contracts'
import type {
  SecureConnection,
  SecureConnectionPhase,
  TransportChannel,
} from './types.js'

function keyOf(deviceId: string, enrollmentId: string, channel: TransportChannel): string {
  return `${deviceId}\u0000${enrollmentId}\u0000${channel}`
}

export class ConnectionRegistry {
  readonly #connections = new Map<number, SecureConnection>()
  readonly #byKey = new Map<string, SecureConnection>()
  /** Latest capabilities declared on the node channel, for capability gates. */
  readonly #capabilities = new Map<string, Record<string, unknown>>()

  add(connection: SecureConnection): void {
    this.#connections.set(connection.connectionId, connection)
  }

  /** Bind the authenticated identity once `device.register` is accepted. */
  bind(connection: SecureConnection, deviceId: DeviceId, enrollmentId: string): void {
    this.#byKey.set(keyOf(deviceId, enrollmentId, connection.channel), connection)
    if (connection.channel === 'node') {
      this.#capabilities.set(deviceId, connection.capabilities)
    }
  }

  getByChannel(
    deviceId: string,
    enrollmentId: string,
    channel: TransportChannel,
  ): SecureConnection | undefined {
    return this.#byKey.get(keyOf(deviceId, enrollmentId, channel))
  }

  /** Business (`/node`) connection for a device, or `undefined`. */
  getNode(deviceId: string): SecureConnection | undefined {
    for (const connection of this.#byKey.values()) {
      if (
        connection.deviceId === deviceId &&
        connection.channel === 'node'
      ) {
        return connection
      }
    }
    return undefined
  }

  getCapabilities(deviceId: string): Record<string, unknown> | undefined {
    return this.#capabilities.get(deviceId)
  }

  setCapabilities(deviceId: string, capabilities: Record<string, unknown>): void {
    this.#capabilities.set(deviceId, capabilities)
  }

  delete(connection: SecureConnection): void {
    this.#connections.delete(connection.connectionId)
    for (const [key, candidate] of this.#byKey) {
      if (candidate === connection) this.#byKey.delete(key)
    }
  }

  listAll(): SecureConnection[] {
    return [...this.#connections.values()]
  }

  /** Registered node-channel connections (the v1 `listDevices()` shape). */
  listNode(): SecureConnection[] {
    return this.listAll().filter(
      (connection) =>
        connection.channel === 'node' && connection.registered,
    )
  }

  listPhases(): { deviceId: string; phase: SecureConnectionPhase; channel: TransportChannel }[] {
    return [...this.#byKey.values()].map((connection) => ({
      deviceId: connection.deviceId ?? '',
      phase: connection.phase,
      channel: connection.channel,
    }))
  }

  /**
   * Decide whether a second connection on the same key may replace the first.
   * A live socket that answers a ping within `timeoutMs` wins; anything else is
   * treated as stale and closed by the caller.
   */
  probeExisting(
    connection: SecureConnection,
    timeoutMs: number,
    onUnresponsive: () => void,
    onHealthy: () => void,
  ): void {
    if (connection.socket.readyState !== WebSocket.OPEN) {
      onUnresponsive()
      return
    }
    let settled = false
    const finish = (healthy: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      connection.socket.off('pong', onPong)
      if (healthy) onHealthy()
      else onUnresponsive()
    }
    const onPong = (): void => finish(true)
    const timer = setTimeout(() => finish(false), timeoutMs)
    timer.unref?.()
    connection.socket.on('pong', onPong)
    try {
      connection.socket.ping()
    } catch {
      finish(false)
    }
  }
}
