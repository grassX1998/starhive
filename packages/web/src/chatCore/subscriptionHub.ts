import type {
  ChatEngine,
  ChatStreamEvent,
  ChatSummary,
} from '@starhive/protocol'

import { getPersistentCache } from '../cache'
import { ConnectionError } from '../conn/types'
import type { UiConnection } from '../conn/UiConnection'
import { CHAT_UI } from '../copy'
import { createRafScheduler, type RafScheduler } from '../lib/rafBatcher'
import { chatReducer, createChatState } from '../state/chatStore'
import type { ChatAction, ChatState } from '../state/chat/types'
import { readCachedStandardChat, standardChatCacheKey, writeCachedStandardChat } from './cache'
import type { ChatLoadPhase, UnifiedChatError } from './types'

/** 回放期间渐进刷新周期（ms）：长对话回放时边收边渲染，不再囤积至 chat-live 才首屏展示。 */
const REPLAY_PROGRESSIVE_FLUSH_MS = 48
/** 订阅发起后仍无任何消息且未收到 chat-live 时的尾页快路径触发延迟（ms）。 */
const FAST_TAIL_DELAY_MS = 160
/** 单次订阅无响应的兜底超时（ms）：避免网络异常或旧节点卡死导致永久转圈。 */
const SUBSCRIBE_TIMEOUT_MS = 12_000
const LATEST_HISTORY_BEFORE_SEQ = 2_147_483_647
const FAST_TAIL_LIMIT_TURNS = 12

export interface SharedChatSnapshot {
  readonly state: ChatState
  readonly synced: boolean
  readonly reconnected: boolean
  readonly loadPhase: ChatLoadPhase
  readonly subscribeError: UnifiedChatError | null
  readonly loadingOlderHistory: boolean
}

export interface ChannelSubscriber {
  onUpdate: (snapshot: SharedChatSnapshot) => void
  onCatalogChanged?: () => void
  onNotice?: (message: string) => void
}

function describeSubscribeError(error: unknown): UnifiedChatError {
  if (error instanceof ConnectionError) {
    return {
      code: error.code,
      message: error.message || '同步任务会话失败',
      retryable: error.code !== 'PROTOCOL_UNSUPPORTED' && error.code !== 'UNSUPPORTED_BY_DEVICE',
    }
  }
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const rec = error as { code?: unknown; message?: unknown }
    return {
      ...(typeof rec.code === 'string' ? { code: rec.code } : {}),
      message: typeof rec.message === 'string' && rec.message.length > 0 ? rec.message : '同步任务会话失败',
      retryable: true,
    }
  }
  return {
    message: error instanceof Error && error.message ? error.message : '同步任务会话失败',
    retryable: true,
  }
}

function supportsStreamingSubscribe(connection: UiConnection): boolean {
  return (
    typeof connection.subscribe === 'function' &&
    typeof connection.subscribeChat === 'function' &&
    typeof connection.unsubscribeChat === 'function'
  )
}

/**
 * 单个 `(UiConnection, deviceId, chatId)` 的引用计数共享通道：
 * - 多视图（工作区 ChatSession + 设备总控任务预览 + SubtaskViewer）共享同一实时订阅与 reducer 状态；
 * - 任一视图卸载不会误退订其他仍在使用该会话的视图；
 * - 首次冷启动如订阅较慢，自动并发拉取尾部最近若干轮（chat.history）秒出内容，随后无闪烁衔接实时流；
 * - 回放期间按时间片渐进刷新，并带超时看门狗与显式失败重试，杜绝永久卡在「正在同步…」。
 */
export class SharedChatChannel {
  private readonly subscribers = new Set<ChannelSubscriber>()
  private state: ChatState
  private previewState: ChatState | null = null
  private synced = false
  private reconnected = false
  private subscribeError: UnifiedChatError | null = null
  private loadingOlderHistory = false
  private connectionOpen = false
  private deviceOnline = false
  private subscribedOnWire = false
  private unsubConnEvents: (() => void) | null = null
  private replaying = false
  private replayBuffer: Array<{ seq: number; event: ChatStreamEvent }> = []
  private replayCatalogChanged = false
  private replayFlushTimer: ReturnType<typeof setTimeout> | null = null
  private liveEventBuffer: Array<{ seq: number; event: ChatStreamEvent }> = []
  private liveCatalogChanged = false
  private readonly liveFlushScheduler: RafScheduler
  private fastTailTimer: ReturnType<typeof setTimeout> | null = null
  private subscribeWatchdogTimer: ReturnType<typeof setTimeout> | null = null
  private fastTailFetched = false
  private idbHydrated = false
  private idbHydratePromise: Promise<void> | null = null
  private subscribeGen = 0
  private snapshotCache: SharedChatSnapshot

  constructor(
    private readonly connection: UiConnection,
    private readonly deviceId: string,
    private readonly chatId: string,
    private readonly engine: ChatEngine,
    initialSummary: ChatSummary,
    private readonly onReleaseEmpty: () => void,
  ) {
    const cached = readCachedStandardChat(connection, deviceId, chatId, engine)
    if (cached !== undefined) this.idbHydrated = true
    this.state =
      cached ??
      createChatState({
        deviceId,
        chatId,
        engine,
        summary: initialSummary,
      })
    this.liveFlushScheduler = createRafScheduler(() => {
      this.flushLiveEvents()
    })
    this.snapshotCache = this.computeSnapshot()
    if (!this.idbHydrated && getPersistentCache().isAvailable()) {
      this.idbHydratePromise = this.hydrateFromIdb()
    }
  }

  private async hydrateFromIdb(): Promise<void> {
    try {
      const persisted = await getPersistentCache().readChatSnapshot(
        this.deviceId,
        this.chatId,
        this.engine,
      )
      this.idbHydrated = true
      if (persisted === null) return
      if (this.synced || this.state.items.length > 0 || this.state.lastSeq >= persisted.lastSeq) {
        return
      }
      this.state = {
        ...this.state,
        ...(persisted.summary !== undefined ? { summary: persisted.summary } : {}),
        items: persisted.items,
        lastSeq: persisted.lastSeq,
        ...(persisted.historyBeforeSeq !== undefined
          ? { historyBeforeSeq: persisted.historyBeforeSeq }
          : {}),
        turnState: persisted.turnState,
      }
      this.emitUpdate()
    } catch {
      this.idbHydrated = true
    } finally {
      this.idbHydratePromise = null
    }
  }

  getSnapshot(): SharedChatSnapshot {
    return this.snapshotCache
  }

  getLastSeq(): number {
    const lastLive = this.liveEventBuffer[this.liveEventBuffer.length - 1]?.seq ?? 0
    return Math.max(this.state.lastSeq, lastLive)
  }

  attach(
    subscriber: ChannelSubscriber,
    opts: { connectionOpen: boolean; deviceOnline: boolean; summary: ChatSummary },
  ): () => void {
    const wasEmpty = this.subscribers.size === 0
    this.subscribers.add(subscriber)
    if (wasEmpty) {
      this.bindConnectionEvents()
    }
    this.updateConnectivity(opts.connectionOpen, opts.deviceOnline, opts.summary)
    return () => {
      this.subscribers.delete(subscriber)
      if (this.subscribers.size === 0) {
        this.teardown()
        this.onReleaseEmpty()
      }
    }
  }

  updateConnectivity(
    connectionOpen: boolean,
    deviceOnline: boolean,
    summary?: ChatSummary,
  ): void {
    let summaryChanged = false
    if (summary !== undefined && this.state.summary === undefined) {
      this.state = { ...this.state, summary }
      summaryChanged = true
    }
    const prevOnline = this.connectionOpen && this.deviceOnline
    const nextOnline = connectionOpen && deviceOnline
    const connChanged = this.connectionOpen !== connectionOpen || this.deviceOnline !== deviceOnline
    this.connectionOpen = connectionOpen
    this.deviceOnline = deviceOnline

    if (!nextOnline) {
      this.flushLiveEvents()
      if (prevOnline) this.reconnected = true
      const hadLiveOrWire = this.synced || this.subscribedOnWire
      this.synced = false
      this.subscribedOnWire = false
      this.clearAsyncTimers()
      if (connChanged || hadLiveOrWire || summaryChanged) this.emitUpdate()
      return
    }

    if (!this.subscribedOnWire) {
      this.startSync()
    } else if (connChanged || summaryChanged) {
      this.emitUpdate()
    }
  }

  dispatch(action: ChatAction): void {
    this.flushLiveEvents()
    this.state = chatReducer(this.state, action)
    if (this.state.items.length > 0) this.previewState = null
    writeCachedStandardChat(this.connection, this.state)
    this.emitUpdate()
  }

  retrySync(): void {
    if (!this.connectionOpen || !this.deviceOnline) return
    this.subscribeError = null
    this.fastTailFetched = false
    this.subscribedOnWire = false
    this.startSync()
  }

  async loadOlderHistory(): Promise<void> {
    const effective = this.effectiveState()
    const beforeSeq = effective.historyBeforeSeq
    if (
      beforeSeq === undefined ||
      !this.connectionOpen ||
      !this.deviceOnline ||
      this.loadingOlderHistory ||
      typeof this.connection.chatHistory !== 'function'
    ) {
      return
    }
    this.loadingOlderHistory = true
    this.emitUpdate()
    try {
      const page = await this.connection.chatHistory(this.deviceId, this.chatId, { beforeSeq })
      const action: ChatAction = {
        type: 'prepend-history',
        events: page.events,
        hasMore: page.hasMore,
        ...(page.nextBeforeSeq === undefined ? {} : { nextBeforeSeq: page.nextBeforeSeq }),
      }
      if (this.previewState !== null && this.state.items.length === 0) {
        this.previewState = chatReducer(this.previewState, action)
      } else {
        this.state = chatReducer(this.state, action)
        writeCachedStandardChat(this.connection, this.state)
      }
    } catch (error) {
      if (
        error instanceof ConnectionError &&
        (error.code === 'UNSUPPORTED_BY_DEVICE' || error.code === 'PROTOCOL_UNSUPPORTED')
      ) {
        const endAction: ChatAction = { type: 'prepend-history', events: [], hasMore: false }
        if (this.previewState !== null && this.state.items.length === 0) {
          this.previewState = chatReducer(this.previewState, endAction)
        } else {
          this.state = chatReducer(this.state, endAction)
        }
      } else {
        this.notify(CHAT_UI.historyLoadFailed)
      }
    } finally {
      this.loadingOlderHistory = false
      this.emitUpdate()
    }
  }

  private effectiveState(): ChatState {
    if (this.state.items.length === 0 && this.previewState !== null) {
      return {
        ...this.previewState,
        ...(this.state.summary !== undefined ? { summary: this.state.summary } : {}),
      }
    }
    return this.state
  }

  private computeLoadPhase(effective: ChatState): ChatLoadPhase {
    if (!this.connectionOpen || !this.deviceOnline) return 'offline'
    if (this.synced) return 'live'
    if (this.subscribeError !== null) {
      if (
        this.subscribeError.code === 'PROTOCOL_UNSUPPORTED' ||
        this.subscribeError.code === 'UNSUPPORTED_BY_DEVICE'
      ) {
        return 'unsupported'
      }
      return effective.items.length > 0 ? 'stale-revalidating' : 'error'
    }
    return effective.items.length > 0 ? 'stale-revalidating' : 'loading'
  }

  private computeSnapshot(): SharedChatSnapshot {
    const effective = this.effectiveState()
    return {
      state: effective,
      synced: this.synced,
      reconnected: this.reconnected,
      loadPhase: this.computeLoadPhase(effective),
      subscribeError: this.subscribeError,
      loadingOlderHistory: this.loadingOlderHistory,
    }
  }

  private emitUpdate(): void {
    this.snapshotCache = this.computeSnapshot()
    for (const sub of [...this.subscribers]) {
      sub.onUpdate(this.snapshotCache)
    }
  }

  private notify(message: string): void {
    const first = this.subscribers.values().next().value
    first?.onNotice?.(message)
  }

  private notifyCatalogChanged(): void {
    for (const sub of [...this.subscribers]) {
      sub.onCatalogChanged?.()
    }
  }

  private bindConnectionEvents(): void {
    if (typeof this.connection.subscribe !== 'function') return
    this.unsubConnEvents = this.connection.subscribe(event => {
      if (event.type === 'chat-event' && event.deviceId === this.deviceId && event.chatId === this.chatId) {
        if (this.replaying) {
          this.replayBuffer.push({ seq: event.seq, event: event.event })
          if (event.event.type === 'catalog_changed') this.replayCatalogChanged = true
          this.scheduleProgressiveReplayFlush()
          return
        }
        this.liveEventBuffer.push({ seq: event.seq, event: event.event })
        if (event.event.type === 'catalog_changed') this.liveCatalogChanged = true
        if (this.shouldFlushLiveImmediately(event.event)) {
          this.flushLiveEvents()
        } else {
          this.liveFlushScheduler.schedule()
        }
        return
      }
      if (
        event.type === 'chat-subscribed' &&
        event.deviceId === this.deviceId &&
        event.chatId === this.chatId
      ) {
        this.flushLiveEvents()
        this.state = chatReducer(this.state, { type: 'summary', summary: event.summary })
        const needsReplay = event.replayTo > this.state.lastSeq
        this.replaying = needsReplay
        this.replayBuffer = []
        this.replayCatalogChanged = false
        this.synced = false
        this.subscribeError = null
        this.emitUpdate()
        return
      }
      if (event.type === 'chat-live' && event.deviceId === this.deviceId && event.chatId === this.chatId) {
        this.flushReplay(true)
        this.clearAsyncTimers()
        this.synced = true
        this.subscribeError = null
        this.previewState = null
        writeCachedStandardChat(this.connection, this.state)
        this.emitUpdate()
        return
      }
      if (
        event.type === 'chat-subscribe-failed' &&
        event.deviceId === this.deviceId &&
        event.chatId === this.chatId
      ) {
        this.flushReplay(true)
        this.clearAsyncTimers()
        this.subscribedOnWire = false
        this.subscribeError = describeSubscribeError(event.error)
        this.emitUpdate()
        this.notify(CHAT_UI.listFailed)
      }
    })
  }

  private scheduleProgressiveReplayFlush(): void {
    if (this.replayFlushTimer !== null) return
    this.replayFlushTimer = setTimeout(() => {
      this.replayFlushTimer = null
      this.flushReplay(false)
      this.emitUpdate()
    }, REPLAY_PROGRESSIVE_FLUSH_MS)
  }

  private flushReplay(finish: boolean): void {
    if (this.replayFlushTimer !== null) {
      clearTimeout(this.replayFlushTimer)
      this.replayFlushTimer = null
    }
    if (finish) this.replaying = false
    const buffered = this.replayBuffer
    if (buffered.length > 0) {
      this.replayBuffer = []
      this.state = chatReducer(this.state, { type: 'batch-events', events: buffered })
      if (this.state.items.length > 0) this.previewState = null
      writeCachedStandardChat(this.connection, this.state)
    }
    if (finish && this.replayCatalogChanged) {
      this.replayCatalogChanged = false
      this.notifyCatalogChanged()
    }
  }

  private startSync(): void {
    const gen = ++this.subscribeGen
    this.synced = false
    this.subscribeError = null
    this.clearAsyncTimers()

    if (!supportsStreamingSubscribe(this.connection)) {
      // 仅具备 chat.history 的精简连接（如部分只读场景/单测）直接走尾部历史拉取。
      void this.fetchFastTail(gen, true)
      this.emitUpdate()
      return
    }

    this.subscribedOnWire = true
    this.emitUpdate()

    const sendSubscribe = (): void => {
      if (this.subscribeGen !== gen || !this.subscribedOnWire) return
      void this.connection.subscribeChat(this.deviceId, this.chatId, this.state.lastSeq).catch(err => {
        if (this.subscribeGen !== gen) return
        this.subscribedOnWire = false
        this.clearAsyncTimers()
        this.subscribeError = describeSubscribeError(err)
        // 订阅失败时若尚无内容，仍尝试读取一次尾页历史做只读兜底。
        if (this.state.items.length === 0 && this.previewState === null) {
          void this.fetchFastTail(gen, false)
        }
        this.emitUpdate()
        this.notify(CHAT_UI.listFailed)
      })
    }

    if (this.idbHydratePromise !== null) {
      void this.idbHydratePromise.then(sendSubscribe)
    } else {
      sendSubscribe()
    }

    // 若首次冷拉（无缓存内容），短延迟后并发拉取最近若干轮尾页实现秒开预览。
    if (
      this.state.items.length === 0 &&
      this.previewState === null &&
      !this.fastTailFetched &&
      typeof this.connection.chatHistory === 'function'
    ) {
      this.fastTailTimer = setTimeout(() => {
        this.fastTailTimer = null
        if (this.subscribeGen !== gen || this.synced || this.state.items.length > 0) return
        void this.fetchFastTail(gen, false)
      }, FAST_TAIL_DELAY_MS)
    }

    // 兜底看门狗：若订阅长时间未收敛至 live，自动报可重试错误，杜绝永久卡死。
    this.subscribeWatchdogTimer = setTimeout(() => {
      this.subscribeWatchdogTimer = null
      if (this.subscribeGen !== gen || this.synced) return
      this.flushReplay(false)
      if (this.state.items.length > 0 || this.previewState !== null) {
        this.synced = true
        this.emitUpdate()
        return
      }
      this.subscribedOnWire = false
      this.subscribeError = {
        code: 'TIMEOUT',
        message: '同步会话超时，请点击重试',
        retryable: true,
      }
      this.emitUpdate()
    }, SUBSCRIBE_TIMEOUT_MS)
  }

  private async fetchFastTail(gen: number, markLiveOnDone: boolean): Promise<void> {
    if (typeof this.connection.chatHistory !== 'function') {
      if (markLiveOnDone && this.subscribeGen === gen) {
        this.subscribeError = {
          code: 'PROTOCOL_UNSUPPORTED',
          message: '当前连接不支持读取会话历史',
          retryable: false,
        }
        this.emitUpdate()
      }
      return
    }
    this.fastTailFetched = true
    try {
      const page = await this.connection.chatHistory(this.deviceId, this.chatId, {
        beforeSeq: LATEST_HISTORY_BEFORE_SEQ,
        limitTurns: FAST_TAIL_LIMIT_TURNS,
      })
      if (this.subscribeGen !== gen) return
      if (this.synced && !markLiveOnDone) return
      const base = createChatState({
        deviceId: this.deviceId,
        chatId: this.chatId,
        engine: this.engine,
        ...(this.state.summary !== undefined ? { summary: this.state.summary } : {}),
      })
      const replayed = chatReducer(base, {
        type: 'batch-events',
        events: page.events,
      })
      const folded: ChatState = {
        ...replayed,
        historyBeforeSeq: page.hasMore ? page.nextBeforeSeq : undefined,
      }
      if (markLiveOnDone) {
        this.state = folded
        this.previewState = null
        this.synced = true
        this.subscribeError = null
        writeCachedStandardChat(this.connection, this.state)
      } else if (this.state.items.length === 0 && folded.items.length > 0) {
        this.previewState = folded
      }
      this.emitUpdate()
    } catch (err) {
      if (this.subscribeGen !== gen) return
      if (markLiveOnDone) {
        this.subscribeError = describeSubscribeError(err)
        this.emitUpdate()
      }
    }
  }

  private shouldFlushLiveImmediately(event: ChatStreamEvent): boolean {
    return (
      event.type !== 'text_delta' &&
      event.type !== 'reasoning_delta' &&
      event.type !== 'tool_output'
    )
  }

  private flushLiveEvents(): void {
    this.liveFlushScheduler.cancel()
    const buffered = this.liveEventBuffer
    const catalogChanged = this.liveCatalogChanged
    if (buffered.length === 0) return
    this.liveEventBuffer = []
    this.liveCatalogChanged = false
    this.state = chatReducer(this.state, { type: 'batch-events', events: buffered })
    if (this.state.items.length > 0) this.previewState = null
    writeCachedStandardChat(this.connection, this.state)
    this.subscribeError = null
    this.emitUpdate()
    if (catalogChanged) this.notifyCatalogChanged()
  }

  private clearAsyncTimers(): void {
    this.liveFlushScheduler.cancel()
    if (this.replayFlushTimer !== null) {
      clearTimeout(this.replayFlushTimer)
      this.replayFlushTimer = null
    }
    if (this.fastTailTimer !== null) {
      clearTimeout(this.fastTailTimer)
      this.fastTailTimer = null
    }
    if (this.subscribeWatchdogTimer !== null) {
      clearTimeout(this.subscribeWatchdogTimer)
      this.subscribeWatchdogTimer = null
    }
  }

  private teardown(): void {
    this.subscribeGen += 1
    this.clearAsyncTimers()
    this.replaying = false
    this.replayBuffer = []
    this.replayCatalogChanged = false
    this.liveEventBuffer = []
    this.liveCatalogChanged = false
    if (this.unsubConnEvents !== null) {
      this.unsubConnEvents()
      this.unsubConnEvents = null
    }
    if (this.subscribedOnWire && typeof this.connection.unsubscribeChat === 'function') {
      this.subscribedOnWire = false
      void this.connection.unsubscribeChat(this.deviceId, this.chatId).catch(() => undefined)
    }
  }
}

const channelsByConnection = new WeakMap<UiConnection, Map<string, SharedChatChannel>>()

function channelMapFor(connection: UiConnection): Map<string, SharedChatChannel> {
  let map = channelsByConnection.get(connection)
  if (map === undefined) {
    map = new Map()
    channelsByConnection.set(connection, map)
  }
  return map
}

/** 获取或创建引用计数的共享会话订阅通道。 */
export function acquireSharedChatChannel(
  connection: UiConnection,
  deviceId: string,
  chatId: string,
  engine: ChatEngine,
  summary: ChatSummary,
): SharedChatChannel {
  const map = channelMapFor(connection)
  const key = standardChatCacheKey(deviceId, chatId)
  let channel = map.get(key)
  if (channel === undefined) {
    channel = new SharedChatChannel(connection, deviceId, chatId, engine, summary, () => {
      if (map.get(key) === channel) map.delete(key)
    })
    map.set(key, channel)
  }
  return channel
}
