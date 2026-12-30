import type { RawData, WebSocket } from 'ws'

import {
  protocolError,
  type AuthPrincipal,
  type BotDefinition,
  type DeviceCap,
  type EngineName,
  type ProtocolError,
  type UpdateRecord,
} from '@starhive/protocol'

import type { PeerRouter, WebLogger, WorkspaceRuntimeInfo } from '../types.js'

export const WS_OPEN = 1
export const MAX_CHANNEL_ID = 0xffffffff
export const MAX_CHANNEL_SCAN = 100_000

export type UiConnectionMode = 'fg' | 'bg'

export interface MeshUiHubOptions {
  router: PeerRouter
  listUpdates?: (ids?: readonly string[]) => UpdateRecord[]
  resolveBot?: (botId: string) => BotDefinition | undefined
  listBots?: () => BotDefinition[]
  setBotDefaultEngine?: (botId: string, defaultEngine: EngineName | null) => Promise<BotDefinition>
  maxBufferedBytes?: () => number
  pingIntervalMs?: number
  backgroundPingIntervalMs?: number
  onActivityChange?: (activeClients: number) => void
  logger: WebLogger
}

export interface WatchedFile {
  deviceId: string
  watchId: string
  path: string
}

export interface UiConnectionAuthContext {
  principal?: AuthPrincipal
  sessionKey?: string
  resolvePrincipal?: () => AuthPrincipal | undefined
  verifyAuth?: () => boolean
  getWorkspaceInfo?: () => WorkspaceRuntimeInfo | undefined
  requireWorkspaceWrite?: boolean
  mode?: UiConnectionMode
}

export interface UiConnection {
  ws: WebSocket
  closed: boolean
  alive: boolean
  mode?: UiConnectionMode
  subscribedAll: boolean
  features: ReadonlySet<string>
  devices: Set<string>
  channels: Set<number>
  watches: Map<string, WatchedFile>
  chats: Set<string>
  chatSubscriptionIds: Map<string, Set<string>>
  bots: Set<string>
  truncatedExecs: Set<string>
  principal?: AuthPrincipal
  sessionKey?: string
  resolvePrincipal?: () => AuthPrincipal | undefined
  verifyAuth?: () => boolean
  getWorkspaceInfo?: () => WorkspaceRuntimeInfo | undefined
  requireWorkspaceWrite?: boolean
}

export function isReadOnlyUiConnection(conn: UiConnection): boolean {
  const wsInfo = conn.getWorkspaceInfo?.()
  return conn.requireWorkspaceWrite === true
    ? wsInfo?.canWrite !== true
    : wsInfo !== undefined && !wsInfo.canWrite
}

export interface WatchEntry extends WatchedFile {
  owners: Set<UiConnection>
}

export interface TerminalChannel {
  id: number
  deviceId: string
  session: string
  gen: number
  owner: UiConnection
}

export function asProtocolError(error: unknown): ProtocolError {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    'message' in error &&
    typeof (error as { code: unknown }).code === 'string' &&
    typeof (error as { message: unknown }).message === 'string'
  ) {
    const e = error as { code: ProtocolError['code']; message: string }
    return protocolError(e.code, e.message)
  }
  return protocolError('INTERNAL', error instanceof Error ? error.message : String(error))
}

export function rawDataToBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data))
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}

export function execTruncationKey(deviceId: string, execId: string): string {
  return `${deviceId}\u0000${execId}`
}

export function watchKey(deviceId: string, watchId: string): string {
  return `${deviceId}\u0000${watchId}`
}

export function chatKey(deviceId: string, chatId: string): string {
  return `${deviceId}\u0000${chatId}`
}

export function capabilityForOp(op: string): DeviceCap | undefined {
  if (op.startsWith('fs.')) return 'fs'
  if (op.startsWith('git.') || op.startsWith('scm.')) return 'git'
  if (
    op.startsWith('chat.') ||
    op.startsWith('task.') ||
    op.startsWith('mission.') ||
    op.startsWith('project.') ||
    op.startsWith('hostAgent.memory.')
  ) {
    return 'chat'
  }
  return undefined
}
