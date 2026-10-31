/**
 * Web-facing gateway management adapter (gateway-plan §4, WP11).
 *
 * This module is an adapter only: the gateways domain owns validation, state
 * transitions and provisioning. Keeping the surface here (instead of growing
 * the global dispatcher) follows §9.1: `api/handlers.ts` assembles endpoints,
 * domain handlers stay in their domain.
 *
 * No method returns key material: SSH identity is represented by a path only,
 * and `list`/`get` expose the public deployment projection.
 *
 * @module @starhive/control/api/gateways
 */
import type {
  GatewayAdminPort,
  GatewayAdminView,
  GatewayOperationView,
  GatewayStatusView,
} from '../gateways/index.js'

/** Structural port consumed by the dispatcher. */
export type GatewayApiPort = Pick<
  GatewayAdminPort,
  'list' | 'get' | 'create' | 'deploy' | 'upgrade' | 'rollback' | 'setConfig' | 'status'
>

/** Delegating adapter (tests can pass any structural implementation). */
export class GatewayApiService {
  readonly #gateways: GatewayApiPort

  constructor(gateways: GatewayApiPort) {
    this.#gateways = gateways
  }

  list(payload: unknown): { readonly gateways: GatewayAdminView[] } {
    return this.#gateways.list(payload)
  }

  get(payload: unknown): {
    readonly gateway: GatewayAdminView
    readonly operations: GatewayOperationView[]
  } {
    return this.#gateways.get(payload)
  }

  create(payload: unknown): GatewayAdminView {
    return this.#gateways.create(payload)
  }

  deploy(payload: unknown): Promise<{
    readonly gateway: GatewayAdminView
    readonly operation: GatewayOperationView
  }> {
    return this.#gateways.deploy(payload)
  }

  upgrade(payload: unknown): Promise<{
    readonly gateway: GatewayAdminView
    readonly operation: GatewayOperationView
  }> {
    return this.#gateways.upgrade(payload)
  }

  rollback(payload: unknown): Promise<{
    readonly gateway: GatewayAdminView
    readonly operation: GatewayOperationView
  }> {
    return this.#gateways.rollback(payload)
  }

  setConfig(payload: unknown): Promise<{
    readonly gateway: GatewayAdminView
    readonly operation: GatewayOperationView
  }> {
    return this.#gateways.setConfig(payload)
  }

  status(payload: unknown): Promise<GatewayStatusView> {
    return this.#gateways.status(payload)
  }
}
