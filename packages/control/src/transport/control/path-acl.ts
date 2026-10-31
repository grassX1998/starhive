/**
 * Exact-path ACL for `ControlTransportServer` (oracle-plan §8.2).
 *
 * The mTLS listener terminates TLS before HTTP, so a client certificate is
 * always presented. Routing still happens **before** certificate inspection:
 * only the registered paths exist, and the raw request target must match
 * exactly — no trailing slash, query string, percent-encoding or empty config.
 *
 * WebSocket upgrades and plain HTTP requests have separate allowlists; an HTTP
 * request can never inherit a WebSocket route (or the other way around).
 *
 * @module @starhive/control/transport/control/path-acl
 */
import type { TransportChannel } from './types.js'

/** One registered route. Only `upgrade` routes carry envelopes. */
export interface TransportRoute {
  /** Channel bound to connections accepted on this path. */
  readonly channel: TransportChannel | 'artifact'
  /** Exact request target (path only; must start with `/`). */
  readonly path: string
  /** Accept WebSocket upgrades on this path. */
  readonly upgrade: boolean
  /** HTTP methods allowed on this path; `undefined` means no HTTP route. */
  readonly httpMethods?: readonly string[]
  /**
   * HTTP-only prefix route (`path` is the literal prefix). The remainder must
   * be exactly one segment matching {@link segmentPattern}; this keeps the ACL
   * exact without registering every content digest in advance.
   */
  readonly pathPrefix?: string
  readonly segmentPattern?: RegExp
}

/** Default business route; the only fully wired route in WP02. */
export const NODE_ROUTE: TransportRoute = {
  channel: 'node',
  path: '/node',
  upgrade: true,
}

/**
 * Reserved maintenance route. It is recognised so a device without the
 * maintenance capability gets a stable refusal instead of a generic 404, but
 * the maintenance runtime itself lands in WP06.
 */
export const MAINTENANCE_ROUTE: TransportRoute = {
  channel: 'maintenance',
  path: '/maintenance',
  upgrade: true,
}

/** Reserved artifact route shape; not registered by WP02. */
export const ARTIFACT_ROUTE_TEMPLATE: TransportRoute = {
  channel: 'artifact',
  path: '/artifacts',
  upgrade: false,
  httpMethods: ['GET', 'HEAD'],
}

export type PathAclRejection = {
  readonly ok: false
  readonly status: number
  readonly code: string
}

export type UpgradeResolution =
  | { readonly ok: true; readonly route: TransportRoute }
  | PathAclRejection

export type HttpResolution =
  | { readonly ok: true; readonly route: TransportRoute; readonly method: string }
  | PathAclRejection

function validPath(path: string): boolean {
  return path.startsWith('/') && path.length > 1 && !path.includes('?') && !path.includes('#')
}

/**
 * Exact matcher seeded with the configured business path. `configuredPath` is
 * the user's `transport.path`; an empty value is rejected because it would
 * otherwise match every request.
 */
export class TransportPathAcl {
  readonly #routes: TransportRoute[]
  readonly #configuredPath: string

  constructor(options: {
    readonly path: string
    readonly additionalRoutes?: readonly TransportRoute[]
  }) {
    if (!validPath(options.path)) {
      throw new Error(
        `transport path must be an absolute non-root path without query, got "${options.path}"`,
      )
    }
    this.#configuredPath = options.path
    const routes: TransportRoute[] = [
      { channel: 'node', path: options.path, upgrade: true },
      ...(options.additionalRoutes ?? []),
    ]
    for (const route of routes) {
      if (!validPath(route.path)) {
        throw new Error(`registered transport route has an invalid path "${route.path}"`)
      }
    }
    this.#routes = routes
  }

  get configuredPath(): string {
    return this.#configuredPath
  }

  get routes(): readonly TransportRoute[] {
    return this.#routes
  }

  /** Mount additional HTTP routes after the listener has started. */
  addRoutes(routes: readonly TransportRoute[]): void {
    for (const route of routes) {
      const path = route.pathPrefix ?? route.path
      if (!validPath(path)) {
        throw new Error(`registered transport route has an invalid path "${path}"`)
      }
      if (route.pathPrefix !== undefined && route.upgrade) {
        throw new Error('prefix routes cannot accept WebSocket upgrades')
      }
      if (this.#routes.some((candidate) => candidate.path === route.path)) {
        throw new Error(`registered transport route duplicates "${route.path}"`)
      }
    }
    this.#routes.push(...routes)
  }

  /**
   * Resolve a WebSocket upgrade target. The raw request target is compared
   * byte-for-byte: `?…`, `%…`, `//` and any trailing content are refused.
   */
  resolveUpgrade(rawUrl: string | undefined): UpgradeResolution {
    if (rawUrl === undefined || rawUrl.length === 0) {
      return { ok: false, status: 403, code: 'PATH_NOT_ALLOWED' }
    }
    if (rawUrl.includes('?') || rawUrl.includes('#') || rawUrl.includes('%')) {
      return { ok: false, status: 403, code: 'PATH_NOT_ALLOWED' }
    }
    const route = this.#routes.find((candidate) => candidate.path === rawUrl)
    if (route === undefined || !route.upgrade) {
      return { ok: false, status: 403, code: 'PATH_NOT_ALLOWED' }
    }
    return { ok: true, route }
  }

  /**
   * Resolve one plain HTTP request against the separate HTTP allowlist. No
   * WebSocket route is ever reachable over HTTP.
   */
  resolveHttp(method: string | undefined, rawUrl: string | undefined): HttpResolution {
    if (method === undefined || rawUrl === undefined || rawUrl.length === 0) {
      return { ok: false, status: 404, code: 'NOT_FOUND' }
    }
    if (rawUrl.includes('?') || rawUrl.includes('#') || rawUrl.includes('%')) {
      return { ok: false, status: 404, code: 'NOT_FOUND' }
    }
    const exact = this.#routes.find(
      (candidate) =>
        candidate.pathPrefix === undefined &&
        candidate.path === rawUrl &&
        candidate.httpMethods !== undefined,
    )
    if (exact !== undefined) {
      if (!exact.httpMethods?.includes(method)) {
        return { ok: false, status: 405, code: 'METHOD_NOT_ALLOWED' }
      }
      return { ok: true, route: exact, method }
    }
    const prefixed = this.#routes.find(
      (candidate) =>
        candidate.pathPrefix !== undefined &&
        candidate.httpMethods !== undefined &&
        rawUrl.startsWith(candidate.pathPrefix),
    )
    if (prefixed === undefined) return { ok: false, status: 404, code: 'NOT_FOUND' }
    const segment = rawUrl.slice(prefixed.pathPrefix?.length ?? 0)
    if (
      segment.length === 0 ||
      segment.includes('/') ||
      prefixed.segmentPattern === undefined ||
      !prefixed.segmentPattern.test(segment)
    ) {
      return { ok: false, status: 404, code: 'NOT_FOUND' }
    }
    if (!prefixed.httpMethods?.includes(method)) {
      return { ok: false, status: 405, code: 'METHOD_NOT_ALLOWED' }
    }
    return { ok: true, route: prefixed, method }
  }
}
