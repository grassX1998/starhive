import type { UpdateRecord } from '@starhive/protocol'

import { isApiError } from '../api/client'
import { detectHostKind } from '../lib/clientBridge'

export interface BootstrapRetryState {
  attempt: number
  retrying: boolean
  nextRetryAt: number | null
  lastError: string
}

export const INITIAL_BOOTSTRAP_RETRY: BootstrapRetryState = {
  attempt: 0,
  retrying: false,
  nextRetryAt: null,
  lastError: '',
}

export const RECONNECT_AUTH_PROBE_MIN_INTERVAL_MS = 4_000
export const DESKTOP_BOOTSTRAP_RETRY_BASE_MS = 500
export const DESKTOP_BOOTSTRAP_RETRY_MAX_MS = 5_000

export function isManagedShell(): boolean {
  const kind = detectHostKind()
  if (kind === 'desktop' || kind === 'android') return true
  return (
    typeof window !== 'undefined' &&
    (window as { starhiveDesktop?: unknown }).starhiveDesktop !== undefined
  )
}

export function isTransientDesktopBootstrapError(error: unknown): boolean {
  if (isApiError(error)) {
    return error.status === 502 || error.status === 503 || error.status === 504 || error.status === 0
  }
  return true
}

export function isTerminalUpdateStatus(status: UpdateRecord['status']): boolean {
  return (
    status === 'succeeded' ||
    status === 'rolled_back' ||
    status === 'failed' ||
    status === 'halted' ||
    status === 'unknown'
  )
}

export function updateNotifyKey(
  update: Pick<UpdateRecord, 'updateId' | 'target' | 'from' | 'to' | 'status'>,
): string {
  if (update.status !== 'succeeded') {
    return `${update.target}\u0000${update.from}\u0000${update.to}\u0000${update.status}`
  }
  return `${update.updateId}\u0000${update.status}`
}

export function hasActiveGatewayUpdate(updates: readonly UpdateRecord[]): boolean {
  return updates.some(
    update =>
      update.target === 'gateway' &&
      (update.status === 'pending' || update.status === 'running'),
  )
}
