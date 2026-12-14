import type { RawData, WebSocket } from 'ws'

import {
  downgradeChatEventImages,
  hasChatLazyV1,
  hasScmV1,
  hasSubtasksV1,
  hasTasksV1,
  hasTasksV2,
  projectChatEventWithoutLazy,
  projectChatFrameToV2,
  projectChatSummaryToV2,
  projectChatSummaryWithoutScm,
  projectChatSummaryWithoutSubtasks,
  projectChatSummaryWithoutTasks,
  projectChatSummaryWithoutTasksV2,
  protocolError,
  type AuthPrincipal,
  type BotDefinition,
  type ChatStreamEvent,
  type ChatSummary,
  type DeviceCap,
  type ProtocolError,
  type UpdateRecord,
} from '@starhive/protocol'

import type { PeerRouter, WebLogger, WorkspaceRuntimeInfo } from '../types.js'

export const WS_OPEN = 1
export const MAX_CHANNEL_ID = 0xffffffff
export const MAX_CHANNEL_SCAN = 100_000

export interface MeshUiHubOptions {
  router: PeerRouter
  listUpdates?: (ids?: readonly string[]) => UpdateRecord[]
  resolveBot?: (botId: string) => BotDefinition | undefined
  listBots?: () => BotDefinition[]
  maxBufferedBytes?: () => number
  pingIntervalMs?: number
  onActivityChange?: (activeClients: number) => void
  logger: WebLogger
}

export interface WatchedFile {
  deviceId: string
  watchId: string
  path: string
}

export interface UiConnectionAuthContext {
  principal: AuthPrincipal
  sessionKey?: string
  resolvePrincipal?: () => AuthPrincipal | undefined
  verifyAuth?: () => boolean
  getWorkspaceInfo?: () => WorkspaceRuntimeInfo | undefined
}

export interface UiConnection {
  ws: WebSocket
  closed: boolean
  alive: boolean
  subscribedAll: boolean
  features: ReadonlySet<string>
  devices: Set<string>
  channels: Set<number>
  watches: Map<string, WatchedFile>
  chats: Set<string>
  chatSubscriptionIds: Map<string, Set<string>>
  truncatedExecs: Set<string>
  principal?: AuthPrincipal
  sessionKey?: string
  resolvePrincipal?: () => AuthPrincipal | undefined
  verifyAuth?: () => boolean
  getWorkspaceInfo?: () => WorkspaceRuntimeInfo | undefined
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

export function chatEventFor(
  conn: { features: ReadonlySet<string> },
  frame: { seq: number; event: ChatStreamEvent; subscriptionId?: string },
): ChatStreamEvent {
  let event = conn.features.has('chat.v3')
    ? frame.event
    : projectChatFrameToV2({
        seq: frame.seq,
        event: frame.event,
        ...(frame.subscriptionId === undefined ? {} : { subscriptionId: frame.subscriptionId }),
      }).event
  if (conn.features.has('chat.v3') && !hasChatLazyV1(conn.features)) {
    event = projectChatEventWithoutLazy(frame.seq, event)
  }
  return conn.features.has('chat.images.v1') ? event : downgradeChatEventImages(event)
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
    op.startsWith('hostAgent.')
  ) {
    return 'chat'
  }
  return undefined
}

export function projectChatSummaryForConn(
  conn: { features: ReadonlySet<string> },
  summary: ChatSummary,
): ChatSummary {
  if (!conn.features.has('chat.v3')) return projectChatSummaryToV2(summary)
  let next = hasTasksV1(conn.features)
    ? hasTasksV2(conn.features)
      ? summary
      : projectChatSummaryWithoutTasksV2(summary)
    : projectChatSummaryWithoutTasks(summary)
  if (!hasScmV1(conn.features)) next = projectChatSummaryWithoutScm(next)
  if (!hasSubtasksV1(conn.features)) next = projectChatSummaryWithoutSubtasks(next)
  return next
}
