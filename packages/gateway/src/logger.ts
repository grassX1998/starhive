/**
 * Metadata-only logging.
 *
 * Relay events may carry route/connection ids, byte counts and stable error
 * codes. They must never carry payload bytes, TLS handshake data, tokens or
 * certificate material; the type below deliberately has no free-form `data`
 * slot, and `createJsonLogger` serialises only these fields.
 *
 * @module @starhive/gateway/logger
 */

import type { GatewayService } from '@starhive/contracts'
import type { RelayErrorCode } from './errors.js'

export type RelayLogEventName =
  | 'listener-start'
  | 'listener-close'
  | 'listener-error'
  | 'connection-open'
  | 'connection-close'
  | 'relay-error'
  | 'reload'
  | 'reload-rejected'
  | 'stop'
  | 'status-start'
  | 'status-stop'
  | 'start-failed'

/** Structured metadata only; `message` is an error/description string. */
export interface RelayLogEvent {
  event: RelayLogEventName
  time?: string
  gatewayId?: string
  routeId?: string
  service?: GatewayService
  connectionId?: number
  bytesIn?: number
  bytesOut?: number
  code?: RelayErrorCode | string
  message?: string
  listeners?: number
  activeConnections?: number
}

export type RelayLogger = (event: RelayLogEvent) => void

/** JSON-lines logger. `write` defaults to stdout (systemd journal captures it). */
export function createJsonLogger(
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  now: () => Date = () => new Date(),
): RelayLogger {
  return (event) => {
    write(JSON.stringify({ ...event, time: event.time ?? now().toISOString() }))
  }
}

/** In-memory logger for tests and for callers that persist metadata elsewhere. */
export function createMemoryLogger(): { logger: RelayLogger; events: RelayLogEvent[] } {
  const events: RelayLogEvent[] = []
  const logger: RelayLogger = (event) => {
    events.push({ ...event })
  }
  return { logger, events }
}

export const noopLogger: RelayLogger = () => {}
