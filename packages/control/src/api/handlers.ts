/**
 * `starhive-api` handler — the thin, typed RPC surface the web client calls.
 *
 * This module is an adapter only: it validates wire input with the contracts
 * zod schemas, resolves the single M1 web principal, and forwards to the
 * domain services. It contains no business rules of its own (docs/21 §1.3,
 * §4.4).
 *
 * Transport facts (source evidence in `packages/web/README.md`):
 *   - Host: `ctx.connection.rpc.handle(channel, handler)`
 *     (`dsh-client-connection/lib/types/rpc.d.ts:150-171`);
 *   - Client: `ctx.connection.rpc.call(channel, endpoint, payload)`
 *     (`dsh-client-connection/lib/types/rpc.d.ts:255-283`);
 *   - the request envelope is `{type:'client-request', rpcId, method, payload}`
 *     and the response is `{type:'server-response', rpcId, result}`
 *     (`dsh-client-connection/lib/types/rpc.d.ts:45-72`).
 *
 * Route factories live in `./handlers/*.ts`; this façade only composes them and
 * owns the unknown-endpoint/exception projection. Shared types, validation and
 * errors are re-exported here so the module's public surface is unchanged.
 *
 * @module @starhive/control/api/handlers
 */
import { failureFrom } from './handlers/errors.js'
import { createAgentsTasksRoutes } from './handlers/agents-tasks.js'
import { createCatalogSessionsRoutes } from './handlers/catalog-sessions.js'
import { createDevicesEnrollmentGatewaysRoutes } from './handlers/devices-enrollment-gateways.js'
import { createReviewMemoryRoutes } from './handlers/review-memory.js'
import { createTodoFlowRoutes } from './handlers/todo-flow.js'
import { createTranscriptRoutes } from './handlers/transcript.js'
import { createTtyRoutes } from './handlers/tty.js'
import { createVaultRoutes } from './handlers/vault.js'
import type {
  HandlerScope,
  RouteTable,
  StarhiveApiDeps,
  StarhiveApiHandler,
  StarhiveApiOptions,
} from './handlers/types.js'

export { ApiError } from './handlers/errors.js'
export { STARHIVE_API_CHANNEL } from './handlers/types.js'
export type {
  StarhiveApiDeps,
  StarhiveApiFailure,
  StarhiveApiHandler,
  StarhiveApiOptions,
  StarhiveApiRequestContext,
  StarhiveApiResult,
} from './handlers/types.js'

/**
 * Build the endpoint dispatcher bound to the domain services and one principal.
 * The returned function matches `ConnectionRpcHandler` so the plugin can hand
 * it straight to `ctx.connection.rpc.handle`.
 */
export function createStarhiveApiHandler(
  deps: StarhiveApiDeps,
  options: StarhiveApiOptions,
): StarhiveApiHandler {
  const scope: HandlerScope = { deps, options, principal: options.principal }
  const endpoints: RouteTable = {
    ...createDevicesEnrollmentGatewaysRoutes(scope),
    ...createCatalogSessionsRoutes(scope),
    ...createAgentsTasksRoutes(scope),
    ...createTodoFlowRoutes(scope),
    ...createReviewMemoryRoutes(scope),
    ...createVaultRoutes(scope),
    ...createTtyRoutes(scope),
    ...createTranscriptRoutes(scope),
  }

  return async (endpoint, payload, signal, _peer, context = {}) => {
    const handler = endpoints[endpoint]
    if (handler === undefined) {
      return {
        ok: false,
        error: {
          code: 'unknown_endpoint',
          message: `unknown starhive endpoint: ${endpoint}`,
          details: { endpoint },
        },
      }
    }
    try {
      return { ok: true, value: await handler(payload, signal, context) }
    } catch (error) {
      return { ok: false, error: failureFrom(error) }
    }
  }
}
