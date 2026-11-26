import type { RawData, WebSocket } from 'ws'

import {
  downgradeChatEventImages,
  hasChatLazyV1,
  hasScmV1,
  hasSubtasksV1,
  hasTasksV1,
  projectChatEventWithoutLazy,
  projectChatFrameToV2,
  projectChatSummaryToV2,
  projectChatSummaryWithoutScm,
  projectChatSummaryWithoutSubtasks,
  projectChatSummaryWithoutTasks,
  type ChatStreamEvent,
  type ChatSummary,
  type DeviceCap,
  type UpdateRecord,
} from '@starhive/protocol'

import type { BrokerHub } from '../brokerHub.js'
import type { BrokerConfig } from '../config.js'
import type { Logger } from '../types.js'

export const WS_OPEN = 1
export const MAX_CHANNEL_ID = 0xffffffff
export const MAX_CHANNEL_SCAN = 100_000

export interface UiHubDeps {
  brokerHub: BrokerHub
  getConfig: () => BrokerConfig
  /** resume 时回填升级记录；ids 省略表示最近的记录。 */
  listUpdates: (ids?: string[]) => UpdateRecord[]
  /** UI WS 心跳保活探测周期（ms），默认 25000；<= 0 时关闭。 */
  pingIntervalMs?: number
  logger: Logger
}

export interface WatchedFile {
  deviceId: string
  watchId: string
  path: string
}

export interface UiConnection {
  ws: WebSocket
  closed: boolean
  alive: boolean
  subscribedAll: boolean
  /** WS 升级查询参数协商出的 feature 集合；未协商为空。 */
  features: ReadonlySet<string>
  devices: Set<string>
  channels: Set<number>
  /** 本连接持有的 fs.watch，key = watchKey(deviceId, watchId)。 */
  watches: Map<string, WatchedFile>
  /** 本连接订阅的对话，key = chatKey(deviceId, chatId)。 */
  chats: Set<string>
  /** 本连接为每个对话分配的 subscriptionId（定向回放帧路由用）。 */
  chatSubscriptionIds: Map<string, Set<string>>
  /** 因背压被截断过的 exec，避免重复推送 truncated 标记。 */
  truncatedExecs: Set<string>
}

/** gateway 侧的 watch 登记：同一 watchId 可被多个 UI 连接引用，归零时向 broker 释放。 */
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

/**
 * 按每个 Web 连接投影 chat.event（V1 / chat.lazy.v1）：
 * - 未协商 chat.v3：projectChatFrameToV2 去掉 v3/lazy 字段，不支持的事件投影成同 seq 的 gap；
 * - 已协商 chat.v3 但未协商 chat.lazy.v1：projectChatEventWithoutLazy 剥离 blob 引用并投影 reasoning_start；
 * - 两者皆协商：原样保留。
 * 之后再按 chat.images.v1 降级图片附件。投影产出新对象，不改 broker 广播对象。
 */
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

/** fs.* / git.* / scm.* / chat.* / task.* 的转发前置能力。 */
export function capabilityForOp(op: string): DeviceCap | undefined {
  if (op.startsWith('fs.')) return 'fs'
  if (op.startsWith('git.') || op.startsWith('scm.')) return 'git'
  if (op.startsWith('chat.') || op.startsWith('task.')) return 'chat'
  return undefined
}

/** 按连接协商特性投影 ChatSummary（剥离未协商的 v3 / tasks.v1 / scm.v1 / subtasks.v1 字段）。 */
export function projectChatSummaryForConn(
  conn: { features: ReadonlySet<string> },
  summary: ChatSummary,
): ChatSummary {
  if (!conn.features.has('chat.v3')) return projectChatSummaryToV2(summary)
  let next = hasTasksV1(conn.features) ? summary : projectChatSummaryWithoutTasks(summary)
  if (!hasScmV1(conn.features)) next = projectChatSummaryWithoutScm(next)
  if (!hasSubtasksV1(conn.features)) next = projectChatSummaryWithoutSubtasks(next)
  return next
}
