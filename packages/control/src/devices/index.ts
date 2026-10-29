/**
 * `starhive-devices` — device registration, capability aggregation and derived
 * online state (docs/21 §1.1, §3).
 *
 * The plugin owns no transport mechanics: it consumes the `starhive.transport`
 * gateway's `onDeviceSeen` stream and its connection registry, persists durable
 * device rows through `starhive.store`, and exposes `starhive.devices` for
 * `mainagent` (`nodes_list`) and the web device view.
 *
 * @module @starhive/control/devices
 */
import type { Context } from '@deepseek-ai/cordis'
import { SERVICE_NAME as STORE_SERVICE } from '../core/store/index.js'
import { Config } from './config.js'
import { DeviceService, type DeviceServiceOptions } from './service.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-devices'

/** devices depends on the store and the transport gateway (docs/21 §1.1). */
export const inject = [STORE_SERVICE, 'starhive.transport']

/** Service exposed to sibling control plugins. */
export const provide = 'starhive.devices'

export { Config }

/**
 * Plugin entry: self-register the control host, subscribe to device sightings
 * and expose the service. The subscription is released when the fiber unloads;
 * the persisted rows stay.
 */
export function apply(ctx: Context, config: Config): void {
  const store = ctx.get(STORE_SERVICE)
  if (store === undefined) {
    throw new Error(`starhive-devices requires the "${STORE_SERVICE}" service`)
  }
  const transport = ctx.get('starhive.transport')
  if (transport === undefined) {
    throw new Error('starhive-devices requires the "starhive.transport" service')
  }

  const service = new DeviceService({
    ...config,
    store,
    transport: transport as DeviceServiceOptions['transport'],
  })
  service.start()
  try {
    ctx.provide(provide, service)
    ctx.effect(() => () => service.stop())
  } catch (error) {
    service.stop()
    throw error
  }
}

/** Object-plugin form for `ctx.plugin()` / tests. */
export const plugin = { name, inject, provide, Config, apply }

declare module '@deepseek-ai/cordis' {
  interface Context {
    'starhive.devices': DeviceService
  }
}

export * from './config.js'
export * from './repository.js'
export * from './service.js'
