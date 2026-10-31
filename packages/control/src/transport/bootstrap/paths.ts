/**
 * Exact bootstrap path ACL (gateway-plan §8.1/§8.2).
 *
 * The bootstrap listener is public HTTPS (no client certificate). Only three
 * exact request targets exist; there is no redirect, no query-string variant
 * and no percent-decoding step. Wrong method on a valid path is `405`, every
 * other target is `404`.
 *
 * @module @starhive/control/transport/bootstrap/paths
 */
import { BootstrapError } from './types.js'

export const BOOTSTRAP_BASE = '/bootstrap/v1'
export const CHALLENGES_PATH = `${BOOTSTRAP_BASE}/challenges`
export const CLAIMS_PATH = `${BOOTSTRAP_BASE}/claims`

const ATTEMPT_PATTERN = /^[a-z0-9]{8,64}$/

export type BootstrapRoute =
  | { readonly kind: 'challenges' }
  | { readonly kind: 'claims' }
  | { readonly kind: 'resume'; readonly attemptId: string }

export type BootstrapPathResolution =
  | { readonly ok: true; readonly route: BootstrapRoute }
  | { readonly ok: false; readonly status: number; readonly code: 'NOT_FOUND' | 'METHOD_NOT_ALLOWED' }

/**
 * Resolve one request. `rawUrl` is compared byte-for-byte; any `?`, `#`, `%`
 * or trailing slash is rejected before any parsing happens.
 */
export function resolveBootstrapPath(method: string | undefined, rawUrl: string | undefined): BootstrapPathResolution {
  if (method === undefined || rawUrl === undefined || !rawUrl.startsWith('/')) {
    return { ok: false, status: 404, code: 'NOT_FOUND' }
  }
  if (rawUrl.includes('?') || rawUrl.includes('#') || rawUrl.includes('%')) {
    return { ok: false, status: 404, code: 'NOT_FOUND' }
  }

  const route = matchRoute(rawUrl)
  if (route === undefined) {
    return { ok: false, status: 404, code: 'NOT_FOUND' }
  }
  if (method !== 'POST') {
    return { ok: false, status: 405, code: 'METHOD_NOT_ALLOWED' }
  }
  return { ok: true, route }
}

function matchRoute(rawUrl: string): BootstrapRoute | undefined {
  if (rawUrl === CHALLENGES_PATH) return { kind: 'challenges' }
  if (rawUrl === CLAIMS_PATH) return { kind: 'claims' }
  const prefix = `${CLAIMS_PATH}/`
  if (!rawUrl.startsWith(prefix) || !rawUrl.endsWith('/resume')) return undefined
  const attemptId = rawUrl.slice(prefix.length, rawUrl.length - '/resume'.length)
  if (!ATTEMPT_PATTERN.test(attemptId)) return undefined
  return { kind: 'resume', attemptId }
}

/** Throw the stable ACL failure for callers that prefer exceptions. */
export function requireBootstrapRoute(
  method: string | undefined,
  rawUrl: string | undefined,
): BootstrapRoute {
  const resolution = resolveBootstrapPath(method, rawUrl)
  if (!resolution.ok) {
    throw new BootstrapError(
      resolution.code,
      resolution.status,
      resolution.code === 'NOT_FOUND' ? 'not found' : 'method not allowed',
    )
  }
  return resolution.route
}
