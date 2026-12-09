import type { BrokerEvtBody, DeviceSummary } from '@starhive/protocol'

/**
 * `MtlsPeerPool` 多监听者事件订阅接口：
 * 允许 Broker 内部常驻模块（如 Host Agent 跨设备追踪器、集群概览缓存）与 LocalWebService
 * 独立订阅 Peer 连接生命周期与设备级事件流，不再受单一 PeerPoolCallbacks 限制。
 */
export interface PeerPoolEventListener {
  onPeerConnected?(deviceId: string): void
  onPeerDisconnected?(deviceId: string, gen: number): void
  onDeviceChanged?(summary: DeviceSummary): void
  onChatEvent?(deviceId: string, body: BrokerEvtBody<'chat.event'>): void
  onTaskRemoteStatus?(deviceId: string, body: BrokerEvtBody<'task.remoteStatus'>): void
  onHostAgentEvent?(deviceId: string, body: BrokerEvtBody<'hostAgent.event'>): void
  onBotEvent?(deviceId: string, body: BrokerEvtBody<'bot.event'>): void
  onProjectsChanged?(deviceId: string, body: BrokerEvtBody<'projects.changed'>): void
}

export class PeerPoolEventHub {
  private readonly listeners = new Set<PeerPoolEventListener>()

  add(listener: PeerPoolEventListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  emit<K extends keyof PeerPoolEventListener>(
    key: K,
    ...args: Parameters<NonNullable<PeerPoolEventListener[K]>>
  ): void {
    for (const listener of this.listeners) {
      const fn = listener[key] as ((...a: unknown[]) => void) | undefined
      if (fn === undefined) continue
      try {
        fn(...args)
      } catch {
        // 隔离单个监听者异常，防止中断主事件循环
      }
    }
  }

  clear(): void {
    this.listeners.clear()
  }
}
