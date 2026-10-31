/**
 * Compatibility facade for the former `secure-gateway.ts` (oracle-plan §9.1).
 *
 * The implementation is split into `control/` modules; this file only re-exports
 * the historical names so external import paths keep working during the
 * migration. New code imports `ControlTransportServer` from the transport
 * index (or `./control/server.js` directly).
 *
 * @module @starhive/control/transport/secure-gateway
 */
import { isReconcileRequestPayload, type EnvelopeV2Type } from '@starhive/contracts'
import { messageDirection } from '@starhive/contracts'

export { ControlTransportServer } from './control/server.js'
export { ControlTransportServer as SecureTransportGateway } from './control/server.js'
export { AdmissionGate } from './control/admission.js'
export { ConnectionRegistry } from './control/registry.js'
export { OutboundDispatcher } from './control/outbound.js'
export { NodeSessionHandler } from './control/session.js'
export {
  TransportPathAcl,
  NODE_ROUTE,
  MAINTENANCE_ROUTE,
  ARTIFACT_ROUTE_TEMPLATE,
  type TransportRoute,
} from './control/path-acl.js'
export {
  NODE_CHANNEL_REGISTRY,
  MAINTENANCE_CHANNEL_REGISTRY,
  registryForChannel,
  parseChannelEnvelope,
  type ChannelRegistry,
} from './control/channels.js'
export {
  contextForConnection,
  contextForRow,
  verifyPeerPayload,
} from './control/dispatch.js'
export * from './control/types.js'

/**
 * Inbound direction, with the `sync.reconcile` request/response exception.
 *
 * @deprecated prefer `isInboundDirectionAllowedForChannel`; kept for the
 * pre-WP02 import path.
 */
export function isInboundDirectionAllowed(
  type: EnvelopeV2Type,
  payload: unknown,
  inbound: 'c2n' | 'n2c',
): boolean {
  if (type === 'sync.reconcile') {
    const isRequest = isReconcileRequestPayload(payload)
    return inbound === 'n2c' ? !isRequest : isRequest
  }
  return messageDirection(type) === inbound
}

/** Dev plaintext fallback guard: explicit opt-in and loopback only. */
export function assertPlaintextLoopbackAllowed(options: {
  readonly allowPlaintextLoopback?: boolean
  readonly host: string
}): void {
  if (options.allowPlaintextLoopback !== true) {
    throw new Error('plaintext transport is disabled; enable allowPlaintextLoopback explicitly')
  }
  if (options.host !== '127.0.0.1' && options.host !== '::1' && options.host !== 'localhost') {
    throw new Error(`plaintext transport must bind loopback, got "${options.host}"`)
  }
}
