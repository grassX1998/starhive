/**
 * Gateway-local failure codes.
 *
 * These are *not* wire contract codes: the closed gateway/enrollment set lives
 * in `@starhive/contracts/gatewayErrors`. Relay/config/install-layout failures
 * stay inside this standalone process (or its deployment adapter) and are
 * emitted as structured metadata, never as traffic content.
 *
 * @module @starhive/gateway/errors
 */

export const GATEWAY_CONFIG_ERROR_CODES = [
  'CONFIG_UNREADABLE',
  'CONFIG_TOO_LARGE',
  'CONFIG_PARSE_FAILED',
  'CONFIG_INVALID',
] as const
export type GatewayConfigErrorCode = (typeof GATEWAY_CONFIG_ERROR_CODES)[number]

export class GatewayConfigError extends Error {
  readonly code: GatewayConfigErrorCode
  readonly detail: string | undefined

  constructor(code: GatewayConfigErrorCode, message: string, detail?: string) {
    super(message)
    this.name = 'GatewayConfigError'
    this.code = code
    this.detail = detail
  }
}

/** Relay failure metadata; also the `code` field of connection logs. */
export const RELAY_ERROR_CODES = [
  'BACKEND_UNREACHABLE',
  'BACKEND_ERROR',
  'PEER_RESET',
  'LIMIT_MAX_CONNECTIONS',
  'LIMIT_BUFFER',
  'IDLE_TIMEOUT',
  'RELAY_STOPPED',
] as const
export type RelayErrorCode = (typeof RELAY_ERROR_CODES)[number]

export class RelayStartError extends Error {
  readonly code = 'LISTENER_BIND_FAILED'
  readonly routeId: string
  readonly bind: string
  readonly port: number

  constructor(listener: { routeId: string; bind: string; port: number }, cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    super(`gateway listener ${listener.routeId}@${listener.bind}:${listener.port} failed to bind: ${reason}`)
    this.name = 'RelayStartError'
    this.routeId = listener.routeId
    this.bind = listener.bind
    this.port = listener.port
  }
}

export const INSTALL_LAYOUT_ERROR_CODES = [
  'HOME_UNAVAILABLE',
  'INVALID_DIGEST',
  'RELEASE_MISSING',
  'RELEASE_CONFLICT',
  'RELEASE_DIGEST_MISMATCH',
  'RELEASE_SYMLINK',
  'RELEASE_CHANGED',
  'NO_PREVIOUS_RELEASE',
  'STATUS_PATH_IN_USE',
  'IDENTITY_INVALID',
] as const
export type InstallLayoutErrorCode = (typeof INSTALL_LAYOUT_ERROR_CODES)[number]

export class InstallLayoutError extends Error {
  readonly code: InstallLayoutErrorCode

  constructor(code: InstallLayoutErrorCode, message: string) {
    super(message)
    this.name = 'InstallLayoutError'
    this.code = code
  }
}
