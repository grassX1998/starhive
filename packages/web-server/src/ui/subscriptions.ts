import { randomUUID } from 'node:crypto'

import {
  hasBotV1,
  hasEnginesV2,
  isSystemEngine,
  protocolError,
  type BrokerEvtBody,
  type BrokerResBody,
  type DeviceCap,
  type HostAgentStreamEvent,
  type UiEvtBody,
  type UiEvtOp,
} from '@starhive/protocol'

import type { PeerRouter } from '../types.js'
import { chatKey, watchKey, type UiConnection, type WatchEntry } from './types.js'

export interface SubscriptionManagerDeps {
  router: PeerRouter
  connections: Set<UiConnection>
  requireCapability: (deviceId: string, cap: DeviceCap) => void
  sendEvent: <T extends UiEvtOp>(conn: UiConnection, op: T, body: UiEvtBody<T>) => void
}

/**
 * `bot.event` 服务端分级下发策略（编译期穷举所有 `HostAgentStreamEvent['type']`）：
 * - `broadcast`：低频全局摘要/状态/急件事件，广播至全部协商 `bot.v1` 的前端连接，保障侧栏未读/运行徽标与全局待决策计数口径；
 * - `subscribed`：高频流式正文与单 Bot 工作区事件，仅定向转发至已订阅该 `botId` 的前端连接。
 */
const BOT_EVENT_DELIVERY_TIER: Readonly<Record<HostAgentStreamEvent['type'], 'broadcast' | 'subscribed'>> = {
  summary_updated: 'broadcast',
  turn_start: 'broadcast',
  turn_end: 'broadcast',
  state_board: 'broadcast',
  context_cleared: 'broadcast',
  text_delta: 'subscribed',
  reasoning_delta: 'subscribed',
  tool_start: 'subscribed',
  tool_end: 'subscribed',
  entry_appended: 'subscribed',
  turn_retrying: 'subscribed',
  error: 'subscribed',
  queue: 'subscribed',
  crons_changed: 'subscribed',
  flows_changed: 'subscribed',
  triggers_changed: 'subscribed',
  ui_pages_changed: 'subscribed',
  ui_data_changed: 'subscribed',
  ideas_changed: 'subscribed',
}

export function isBroadcastBotEvent(event: HostAgentStreamEvent): boolean {
  return BOT_EVENT_DELIVERY_TIER[event.type] === 'broadcast'
}

/** 管理 fs.watch、chat.subscribe 与 bot.rpc(subscribe) 订阅引用计数、定向路由与断线清理。 */
export class UiSubscriptionManager {
  private readonly watches = new Map<string, WatchEntry>()
  private readonly chatSubscriptions = new Map<string, Set<UiConnection>>()
  private readonly subscriptionOwners = new Map<string, UiConnection>()
  private readonly botSubscriptions = new Map<string, Set<UiConnection>>()
  private readonly botSubTokens = new WeakMap<UiConnection, Map<string, number>>()
  private botSubSeq = 0

  constructor(private readonly deps: SubscriptionManagerDeps) {}

  clear(): void {
    this.watches.clear()
    this.chatSubscriptions.clear()
    this.subscriptionOwners.clear()
    this.botSubscriptions.clear()
  }

  botEvent(hostDeviceId: string, body: BrokerEvtBody<'bot.event'>): void {
    if (isBroadcastBotEvent(body.event)) {
      for (const conn of this.deps.connections) {
        if (conn.closed || !hasBotV1(conn.features)) continue
        this.deps.sendEvent(conn, 'bot.event', {
          botId: body.botId,
          hostDeviceId,
          event: body.event,
        })
      }
      return
    }
    const owners = this.botSubscriptions.get(body.botId)
    if (owners === undefined || owners.size === 0) return
    for (const conn of owners) {
      if (conn.closed || !hasBotV1(conn.features)) continue
      this.deps.sendEvent(conn, 'bot.event', {
        botId: body.botId,
        hostDeviceId,
        event: body.event,
      })
    }
  }

  async subscribeBot(
    conn: UiConnection,
    hostDeviceId: string,
    botId: string,
    payload?: Record<string, unknown>,
  ): Promise<unknown> {
    if (conn.closed) {
      throw protocolError('BROKER_DISCONNECTED', 'ui connection closed')
    }
    const hadBot = conn.bots.has(botId)
    // 必须在发起 RPC 前登记订阅，避免高速/本地节点在 RPC 回执前推送的流式帧被静默丢弃。
    const token = this.addBotOwner(conn, botId)
    try {
      const response = await this.deps.router.request(hostDeviceId, 'bot.rpc', {
        botId,
        action: 'subscribe',
        ...(payload !== undefined ? { payload } : {}),
      })
      if (conn.closed || !conn.bots.has(botId)) {
        this.releaseBotLocal(conn, botId)
        if (!this.botSubscriptions.has(botId) && this.deps.router.isOnline(hostDeviceId)) {
          void this.deps.router
            .request(hostDeviceId, 'bot.rpc', { botId, action: 'unsubscribe' })
            .catch(() => {
              // 补偿退订失败时忽略。
            })
        }
        throw protocolError('BROKER_DISCONNECTED', 'ui connection closed or unsubscribed during bot.subscribe')
      }
      return response
    } catch (error) {
      if (!hadBot && this.botSubTokens.get(conn)?.get(botId) === token) {
        this.releaseBotLocal(conn, botId)
      }
      throw error
    }
  }

  async unsubscribeBot(
    conn: UiConnection,
    hostDeviceId: string,
    botId: string,
    payload?: Record<string, unknown>,
  ): Promise<unknown> {
    this.releaseBotLocal(conn, botId)
    if (this.botSubscriptions.has(botId) || !this.deps.router.isOnline(hostDeviceId)) {
      return {}
    }
    return this.deps.router.request(hostDeviceId, 'bot.rpc', {
      botId,
      action: 'unsubscribe',
      ...(payload !== undefined ? { payload } : {}),
    })
  }

  releaseBotLocal(conn: UiConnection, botId: string): void {
    conn.bots.delete(botId)
    const tokens = this.botSubTokens.get(conn)
    if (tokens !== undefined) {
      tokens.delete(botId)
      if (tokens.size === 0) this.botSubTokens.delete(conn)
    }
    const owners = this.botSubscriptions.get(botId)
    if (owners === undefined) return
    owners.delete(conn)
    if (owners.size === 0) {
      this.botSubscriptions.delete(botId)
    }
  }

  private addBotOwner(conn: UiConnection, botId: string): number {
    const token = ++this.botSubSeq
    conn.bots.add(botId)
    let tokens = this.botSubTokens.get(conn)
    if (tokens === undefined) {
      tokens = new Map()
      this.botSubTokens.set(conn, tokens)
    }
    tokens.set(botId, token)
    let owners = this.botSubscriptions.get(botId)
    if (owners === undefined) {
      owners = new Set()
      this.botSubscriptions.set(botId, owners)
    }
    owners.add(conn)
    return token
  }

  fsChanged(deviceId: string, body: BrokerEvtBody<'fs.changed'>): void {
    const key = watchKey(deviceId, body.watchId)
    for (const conn of this.deps.connections) {
      if (!conn.watches.has(key)) continue
      this.deps.sendEvent(conn, 'fs.changed', {
        deviceId,
        watchId: body.watchId,
        path: body.path,
        kind: body.kind,
      })
    }
  }

  chatEvent(deviceId: string, body: BrokerEvtBody<'chat.event'>): void {
    const key = chatKey(deviceId, body.chatId)
    if (body.subscriptionId !== undefined) {
      const owner = this.subscriptionOwners.get(body.subscriptionId)
      if (owner === undefined || owner.closed) return
      if (!owner.features.has('chat.v2') || !owner.chats.has(key)) return
      this.deps.sendEvent(owner, 'chat.event', {
        deviceId,
        chatId: body.chatId,
        seq: body.seq,
        event: body.event,
        subscriptionId: body.subscriptionId,
      })
      return
    }
    for (const conn of this.deps.connections) {
      if (!conn.features.has('chat.v2')) continue
      if (!conn.chats.has(key)) continue
      this.deps.sendEvent(conn, 'chat.event', {
        deviceId,
        chatId: body.chatId,
        seq: body.seq,
        event: body.event,
      })
    }
  }

  async openWatch(conn: UiConnection, deviceId: string, path: string): Promise<string> {
    if (conn.closed) {
      throw protocolError('BROKER_DISCONNECTED', 'ui connection closed')
    }
    this.deps.requireCapability(deviceId, 'fs')
    const { watchId } = await this.deps.router.request(deviceId, 'fs.watch', { path })
    if (conn.closed) {
      const key = watchKey(deviceId, watchId)
      if (!this.watches.has(key) && this.deps.router.isOnline(deviceId)) {
        void this.deps.router.request(deviceId, 'fs.unwatch', { watchId }).catch(() => {
          // 补偿清理失败时忽略（peer 可能已离线）。
        })
      }
      throw protocolError('BROKER_DISCONNECTED', 'ui connection closed during fs.watch')
    }
    this.registerWatch(conn, deviceId, watchId, path)
    return watchId
  }

  findWatch(conn: UiConnection, deviceId: string, path: string): string | undefined {
    for (const info of conn.watches.values()) {
      if (info.deviceId === deviceId && info.path === path) return info.watchId
    }
    return undefined
  }

  private registerWatch(
    conn: UiConnection,
    deviceId: string,
    watchId: string,
    path: string,
  ): void {
    const key = watchKey(deviceId, watchId)
    let entry = this.watches.get(key)
    if (entry === undefined) {
      entry = { deviceId, watchId, path, owners: new Set() }
      this.watches.set(key, entry)
    }
    entry.owners.add(conn)
    conn.watches.set(key, { deviceId, watchId, path })
  }

  releaseWatch(conn: UiConnection, key: string, notifyPeer: boolean): void {
    if (!conn.watches.has(key)) return
    conn.watches.delete(key)
    const entry = this.watches.get(key)
    if (entry === undefined) return
    entry.owners.delete(conn)
    if (entry.owners.size > 0) return
    this.watches.delete(key)
    if (!notifyPeer || !this.deps.router.isOnline(entry.deviceId)) return
    void this.deps.router.request(entry.deviceId, 'fs.unwatch', { watchId: entry.watchId }).catch(() => {
      // peer 已离线时引用已随连接清理。
    })
  }

  async subscribeChat(
    conn: UiConnection,
    deviceId: string,
    chatId: string,
    fromSeq: number,
  ): Promise<BrokerResBody<'chat.subscribe'>> {
    if (conn.closed) {
      throw protocolError('BROKER_DISCONNECTED', 'ui connection closed')
    }
    this.deps.requireCapability(deviceId, 'chat')
    const key = chatKey(deviceId, chatId)
    const hadChat = conn.chats.has(key)
    this.addChatOwner(conn, key)
    const subscriptionId = randomUUID()
    // 必须在发起 RPC 前登记 subscriptionId，避免本地/高速节点回放帧先于 RPC 回执到达而被静默丢弃。
    this.registerSubscription(conn, key, subscriptionId)
    try {
      const response = await this.deps.router.request(deviceId, 'chat.subscribe', {
        chatId,
        fromSeq,
        subscriptionId,
      })
      if (conn.closed || !conn.chats.has(key)) {
        this.unregisterSubscription(conn, key, subscriptionId)
        if (!this.chatSubscriptions.has(key) && this.deps.router.isOnline(deviceId)) {
          void this.deps.router
            .request(deviceId, 'chat.unsubscribe', { chatId })
            .catch(() => {
              // 补偿退订失败时忽略。
            })
        }
        throw protocolError('BROKER_DISCONNECTED', 'ui connection closed during chat.subscribe')
      }
      if (isSystemEngine(response.summary.engine) && !hasEnginesV2(conn.features)) {
        this.removeChatOwner(conn, key, true)
        throw protocolError(
          'PROTOCOL_UNSUPPORTED',
          `UI did not negotiate engines.v2 (chat engine ${response.summary.engine})`,
        )
      }
      if (response.subscriptionId !== subscriptionId) {
        this.unregisterSubscription(conn, key, subscriptionId)
        this.registerSubscription(conn, key, response.subscriptionId)
      }
      return response
    } catch (error) {
      this.unregisterSubscription(conn, key, subscriptionId)
      if (!hadChat && conn.chats.has(key)) this.removeChatOwner(conn, key, false)
      throw error
    }
  }

  private registerSubscription(
    conn: UiConnection,
    key: string,
    subscriptionId: string,
  ): void {
    let ids = conn.chatSubscriptionIds.get(key)
    if (ids === undefined) {
      ids = new Set()
      conn.chatSubscriptionIds.set(key, ids)
    }
    ids.add(subscriptionId)
    this.subscriptionOwners.set(subscriptionId, conn)
  }

  private unregisterSubscription(
    conn: UiConnection,
    key: string,
    subscriptionId: string,
  ): void {
    const ids = conn.chatSubscriptionIds.get(key)
    if (ids !== undefined) {
      ids.delete(subscriptionId)
      if (ids.size === 0) conn.chatSubscriptionIds.delete(key)
    }
    if (this.subscriptionOwners.get(subscriptionId) === conn) {
      this.subscriptionOwners.delete(subscriptionId)
    }
  }

  private clearSubscriptions(conn: UiConnection, key: string): void {
    const ids = conn.chatSubscriptionIds.get(key)
    if (ids === undefined) return
    for (const id of ids) {
      if (this.subscriptionOwners.get(id) === conn) this.subscriptionOwners.delete(id)
    }
    conn.chatSubscriptionIds.delete(key)
  }

  unsubscribeChat(conn: UiConnection, deviceId: string, chatId: string): void {
    const key = chatKey(deviceId, chatId)
    if (!conn.chats.has(key)) return
    this.removeChatOwner(conn, key, true)
  }

  private addChatOwner(conn: UiConnection, key: string): void {
    conn.chats.add(key)
    let owners = this.chatSubscriptions.get(key)
    if (owners === undefined) {
      owners = new Set()
      this.chatSubscriptions.set(key, owners)
    }
    owners.add(conn)
  }

  removeChatOwner(conn: UiConnection, key: string, notifyPeer: boolean): void {
    conn.chats.delete(key)
    this.clearSubscriptions(conn, key)
    const owners = this.chatSubscriptions.get(key)
    if (owners === undefined) return
    owners.delete(conn)
    if (owners.size > 0) return
    this.chatSubscriptions.delete(key)
    if (!notifyPeer) return
    const separator = key.indexOf('\u0000')
    const deviceId = key.slice(0, separator)
    const chatId = key.slice(separator + 1)
    if (!this.deps.router.isOnline(deviceId)) return
    void this.deps.router
      .request(deviceId, 'chat.unsubscribe', { chatId })
      .catch(() => {
        // peer 已离线时订阅已随连接清理。
      })
  }

  dropDeviceWatches(deviceId: string): void {
    const prefix = `${deviceId}\u0000`
    for (const conn of this.deps.connections) {
      for (const key of [...conn.watches.keys()]) {
        if (!key.startsWith(prefix)) continue
        conn.watches.delete(key)
        const entry = this.watches.get(key)
        if (entry === undefined) continue
        entry.owners.delete(conn)
        if (entry.owners.size === 0) this.watches.delete(key)
      }
    }
  }

  dropDeviceChatSubscriptions(deviceId: string): void {
    const prefix = `${deviceId}\u0000`
    for (const conn of this.deps.connections) {
      for (const key of [...conn.chats]) {
        if (!key.startsWith(prefix)) continue
        conn.chats.delete(key)
        this.clearSubscriptions(conn, key)
        const owners = this.chatSubscriptions.get(key)
        if (owners === undefined) continue
        owners.delete(conn)
        if (owners.size === 0) this.chatSubscriptions.delete(key)
      }
      for (const [key, ids] of [...conn.chatSubscriptionIds]) {
        if (!key.startsWith(prefix)) continue
        for (const id of ids) {
          if (this.subscriptionOwners.get(id) === conn) this.subscriptionOwners.delete(id)
        }
        conn.chatSubscriptionIds.delete(key)
      }
    }
  }

  dropConnection(conn: UiConnection): void {
    for (const key of [...conn.watches.keys()]) {
      this.releaseWatch(conn, key, true)
    }
    for (const key of [...conn.chats]) {
      this.removeChatOwner(conn, key, true)
    }
    for (const [key] of [...conn.chatSubscriptionIds]) {
      this.clearSubscriptions(conn, key)
    }
    for (const botId of [...conn.bots]) {
      this.releaseBotLocal(conn, botId)
    }
  }
}
