import { randomUUID } from 'node:crypto'

import {
  hasEnginesV2,
  isSystemEngine,
  protocolError,
  type BrokerEvtBody,
  type BrokerReqBody,
  type BrokerResBody,
  type DeviceCap,
  type UiEvtBody,
  type UiEvtOp,
} from '@starhive/protocol'

import type { PeerRouter } from '../types.js'
import { chatEventFor, chatKey, watchKey, type UiConnection, type WatchEntry } from './types.js'

export interface SubscriptionManagerDeps {
  router: PeerRouter
  connections: Set<UiConnection>
  requireCapability: (deviceId: string, cap: DeviceCap) => void
  withClientProto: (
    conn: UiConnection,
    deviceId: string,
    op: string,
    body: Record<string, unknown>,
  ) => Record<string, unknown>
  sendEvent: <T extends UiEvtOp>(conn: UiConnection, op: T, body: UiEvtBody<T>) => void
}

/** 管理 fs.watch 与 chat.subscribe 订阅引用计数、定向回放路由与断线清理。 */
export class UiSubscriptionManager {
  private readonly watches = new Map<string, WatchEntry>()
  private readonly chatSubscriptions = new Map<string, Set<UiConnection>>()
  private readonly subscriptionOwners = new Map<string, UiConnection>()

  constructor(private readonly deps: SubscriptionManagerDeps) {}

  clear(): void {
    this.watches.clear()
    this.chatSubscriptions.clear()
    this.subscriptionOwners.clear()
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
        event: chatEventFor(owner, {
          seq: body.seq,
          event: body.event,
          subscriptionId: body.subscriptionId,
        }),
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
        event: chatEventFor(conn, { seq: body.seq, event: body.event }),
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
      const response = await this.deps.router.request(
        deviceId,
        'chat.subscribe',
        this.deps.withClientProto(conn, deviceId, 'chat.subscribe', {
          chatId,
          fromSeq,
          subscriptionId,
        }) as BrokerReqBody<'chat.subscribe'>,
      )
      if (conn.closed || !conn.chats.has(key)) {
        this.unregisterSubscription(conn, key, subscriptionId)
        if (!this.chatSubscriptions.has(key) && this.deps.router.isOnline(deviceId)) {
          void this.deps.router
            .request(
              deviceId,
              'chat.unsubscribe',
              this.deps.withClientProto(conn, deviceId, 'chat.unsubscribe', {
                chatId,
              }) as BrokerReqBody<'chat.unsubscribe'>,
            )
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
      .request(
        deviceId,
        'chat.unsubscribe',
        this.deps.withClientProto(conn, deviceId, 'chat.unsubscribe', {
          chatId,
        }) as BrokerReqBody<'chat.unsubscribe'>,
      )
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
  }
}
