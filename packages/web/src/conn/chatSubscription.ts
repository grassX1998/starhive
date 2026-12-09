import type {
  ChatStreamEvent,
  ChatSubscribeResponse,
  ChatSummary,
  UiReqBody,
  UiResBody,
} from '@starhive/protocol'

import { asError } from './helpers'
import { ConnectionError, type ConnChannelHost } from './types'

function chatKey(deviceId: string, chatId: string): string {
  return `${deviceId}\u0000${chatId}`
}

interface ChatFrame {
  deviceId: string
  chatId: string
  seq: number
  event: ChatStreamEvent
  subscriptionId?: string
}

/** 同一 lastApplied 上因跳号最多自动重订次数；超过后视为日志永久缺口并收敛到 live。 */
const MAX_GAP_RESUBSCRIBES = 2
/** 回放阶段单次无进展看门狗超时（ms）：防止尾帧丢失导致永久卡在 replaying。 */
const REPLAY_STALL_TIMEOUT_MS = 8_000

/**
 * 单个对话订阅的回放屏障（B3）。
 *
 * 回执前收到的实时帧与提前到达的回放帧按 seq/subscriptionId 暂存；回放应用到 replayTo 后
 * 合并实时帧。重复/旧 seq 丢弃，跳号触发有界重订，超时自动兜底；旧代次（gen）的迟到帧不改状态。
 */
interface ChatSubscriptionEntry {
  deviceId: string
  chatId: string
  /** 已连续应用的最后一条 seq；resume.chats / 重新订阅都以它为 fromSeq。 */
  lastApplied: number
  subscriptionId: string | null
  replayTo: number
  phase: 'idle' | 'subscribing' | 'replaying' | 'live'
  /** 每次（重新）订阅递增；回执与帧只接受当前代次。 */
  gen: number
  connGen: number
  summary: ChatSummary | null
  buffered: Map<number, ChatFrame>
  /** RPC 回执到达前提前抵达的带 subscriptionId 回放帧，按 subscriptionId 暂存。 */
  earlyReplay: Map<string, ChatFrame[]>
  resubscribeTimer: ReturnType<typeof setTimeout> | null
  replayStallTimer: ReturnType<typeof setTimeout> | null
  replayStallRetries: number
  gapResubscribeSeq: number
  gapResubscribeCount: number
}

/** 带回放屏障、提前帧暂存、跳号收敛与断线重连恢复的对话订阅状态机。 */
export class ChatSubscriptionManager {
  private readonly chatSubs = new Map<string, ChatSubscriptionEntry>()

  constructor(private readonly host: ConnChannelHost) {}

  dispose(): void {
    for (const entry of this.chatSubs.values()) {
      this.clearTimers(entry)
    }
    this.chatSubs.clear()
  }

  resetOnClose(): void {
    for (const entry of this.chatSubs.values()) {
      this.clearTimers(entry)
      entry.buffered.clear()
      entry.earlyReplay.clear()
      entry.subscriptionId = null
      entry.replayTo = 0
      entry.replayStallRetries = 0
      entry.gapResubscribeCount = 0
      entry.phase = 'idle'
    }
  }

  collectForResume(connGen: number): {
    chatGenerations: Map<string, number>
    chats: NonNullable<UiReqBody<'resume'>['chats']>
  } {
    const chatGenerations = new Map<string, number>()
    const chats: NonNullable<UiReqBody<'resume'>['chats']> = []
    for (const entry of this.chatSubs.values()) {
      this.clearTimers(entry)
      entry.buffered.clear()
      entry.earlyReplay.clear()
      entry.subscriptionId = null
      entry.replayTo = 0
      entry.replayStallRetries = 0
      entry.gapResubscribeCount = 0
      entry.phase = 'subscribing'
      entry.connGen = connGen
      const gen = ++entry.gen
      chatGenerations.set(chatKey(entry.deviceId, entry.chatId), gen)
      chats.push({ deviceId: entry.deviceId, chatId: entry.chatId, fromSeq: entry.lastApplied })
    }
    return { chatGenerations, chats }
  }

  applyResume(
    body: UiResBody<'resume'>,
    connGen: number,
    chatGenerations: Map<string, number>,
  ): void {
    for (const chat of body.chats ?? []) {
      const key = chatKey(chat.deviceId, chat.chatId)
      const entry = this.chatSubs.get(key)
      if (entry === undefined) continue
      if (entry.gen !== chatGenerations.get(key)) continue
      if (entry.connGen !== connGen || connGen !== this.host.connGen()) continue
      this.acceptChatAck(entry, {
        subscriptionId: chat.subscriptionId,
        summary: chat.summary,
        replayTo: chat.replayTo,
      })
    }

    for (const failed of body.failedChats ?? []) {
      const key = chatKey(failed.deviceId, failed.chatId)
      const entry = this.chatSubs.get(key)
      if (entry === undefined) continue
      if (entry.gen !== chatGenerations.get(key)) continue
      entry.phase = 'idle'
      entry.subscriptionId = null
      this.host.emit({
        type: 'chat-subscribe-failed',
        deviceId: entry.deviceId,
        chatId: entry.chatId,
        error: failed.error,
      })
    }
  }

  failResume(connGen: number): void {
    for (const entry of this.chatSubs.values()) {
      if (entry.connGen !== connGen || entry.phase !== 'subscribing') continue
      entry.phase = 'idle'
      this.host.emit({
        type: 'chat-subscribe-failed',
        deviceId: entry.deviceId,
        chatId: entry.chatId,
        error: { code: 'INTERNAL', message: 'resume failed' },
      })
    }
  }

  release(deviceId: string, chatId: string): void {
    const entry = this.chatSubs.get(chatKey(deviceId, chatId))
    if (entry !== undefined) this.releaseChatEntry(entry)
  }

  async subscribeChat(
    deviceId: string,
    chatId: string,
    fromSeq: number,
  ): Promise<ChatSubscribeResponse> {
    const key = chatKey(deviceId, chatId)
    let entry = this.chatSubs.get(key)
    if (entry === undefined) {
      entry = {
        deviceId,
        chatId,
        lastApplied: fromSeq,
        subscriptionId: null,
        replayTo: 0,
        phase: 'idle',
        gen: 0,
        connGen: this.host.connGen(),
        summary: null,
        buffered: new Map(),
        earlyReplay: new Map(),
        resubscribeTimer: null,
        replayStallTimer: null,
        replayStallRetries: 0,
        gapResubscribeSeq: -1,
        gapResubscribeCount: 0,
      }
      this.chatSubs.set(key, entry)
    }
    return this.startChatSubscribe(entry, fromSeq, true)
  }

  async unsubscribeChat(deviceId: string, chatId: string): Promise<void> {
    this.release(deviceId, chatId)
    if (!this.host.isOpen()) return
    await this.host.request('chat.unsubscribe', { deviceId, chatId })
  }

  handleChatEvent(payload: unknown): void {
    const body = payload as {
      deviceId: string
      chatId: string
      seq: number
      event: ChatStreamEvent
      subscriptionId?: string
    }
    const entry = this.chatSubs.get(chatKey(body.deviceId, body.chatId))
    if (entry === undefined || entry.connGen !== this.host.connGen()) return
    const frame: ChatFrame = body
    if (body.subscriptionId !== undefined) {
      if (entry.phase === 'subscribing' && entry.subscriptionId === null) {
        this.bufferEarlyReplayFrame(entry, body.subscriptionId, frame)
        return
      }
      if (entry.subscriptionId === null || entry.subscriptionId !== body.subscriptionId) return
      if (entry.phase === 'subscribing') {
        this.bufferChatFrame(entry, frame)
        return
      }
      this.applyChatFrame(entry, frame)
      return
    }
    if (entry.phase !== 'live') {
      this.bufferChatFrame(entry, frame)
      return
    }
    this.applyChatFrame(entry, frame)
  }

  private clearTimers(entry: ChatSubscriptionEntry): void {
    if (entry.resubscribeTimer !== null) {
      clearTimeout(entry.resubscribeTimer)
      entry.resubscribeTimer = null
    }
    if (entry.replayStallTimer !== null) {
      clearTimeout(entry.replayStallTimer)
      entry.replayStallTimer = null
    }
  }

  private releaseChatEntry(entry: ChatSubscriptionEntry): void {
    this.clearTimers(entry)
    entry.buffered.clear()
    entry.earlyReplay.clear()
    const key = chatKey(entry.deviceId, entry.chatId)
    if (this.chatSubs.get(key) === entry) this.chatSubs.delete(key)
  }

  private startChatSubscribe(
    entry: ChatSubscriptionEntry,
    fromSeq: number,
    reset: boolean,
  ): Promise<ChatSubscribeResponse> {
    if (!this.host.isOpen()) {
      return Promise.reject(new ConnectionError('INTERNAL', 'connection is not open'))
    }
    this.clearTimers(entry)
    if (reset) {
      entry.lastApplied = fromSeq
      entry.replayTo = 0
      entry.summary = null
      entry.replayStallRetries = 0
      entry.gapResubscribeSeq = -1
      entry.gapResubscribeCount = 0
    }
    entry.subscriptionId = null
    entry.buffered.clear()
    entry.earlyReplay.clear()
    const gen = ++entry.gen
    entry.connGen = this.host.connGen()
    entry.phase = 'subscribing'
    const body: UiReqBody<'chat.subscribe'> = {
      deviceId: entry.deviceId,
      chatId: entry.chatId,
      fromSeq: entry.lastApplied,
    }
    return this.host.request('chat.subscribe', body).then(
      response => {
        if (this.isCurrentChatEntry(entry, gen)) this.acceptChatAck(entry, response)
        return response
      },
      (error: unknown) => {
        if (this.isCurrentChatEntry(entry, gen)) {
          this.clearTimers(entry)
          entry.phase = 'idle'
          entry.subscriptionId = null
          this.host.emit({
            type: 'chat-subscribe-failed',
            deviceId: entry.deviceId,
            chatId: entry.chatId,
            error: asError(error),
          })
        }
        throw error
      },
    )
  }

  private isCurrentChatEntry(entry: ChatSubscriptionEntry, gen: number): boolean {
    return (
      this.chatSubs.get(chatKey(entry.deviceId, entry.chatId)) === entry &&
      entry.gen === gen &&
      entry.connGen === this.host.connGen() &&
      this.host.isOpen()
    )
  }

  private acceptChatAck(entry: ChatSubscriptionEntry, response: ChatSubscribeResponse): void {
    entry.subscriptionId = response.subscriptionId
    entry.summary = response.summary
    entry.replayTo = response.replayTo
    entry.phase = entry.lastApplied >= response.replayTo ? 'live' : 'replaying'
    this.host.emit({
      type: 'chat-subscribed',
      deviceId: entry.deviceId,
      chatId: entry.chatId,
      subscriptionId: response.subscriptionId,
      summary: response.summary,
      replayTo: response.replayTo,
    })
    const early = entry.earlyReplay.get(response.subscriptionId)
    entry.earlyReplay.clear()
    if (early !== undefined && early.length > 0) {
      for (const frame of early) {
        this.bufferChatFrame(entry, frame)
      }
    }
    if (entry.phase === 'live') {
      this.markChatLive(entry)
    } else {
      this.armReplayStallWatchdog(entry)
    }
    this.flushChatBuffer(entry)
  }

  private markChatLive(entry: ChatSubscriptionEntry): void {
    if (entry.replayStallTimer !== null) {
      clearTimeout(entry.replayStallTimer)
      entry.replayStallTimer = null
    }
    entry.replayStallRetries = 0
    this.host.emit({ type: 'chat-live', deviceId: entry.deviceId, chatId: entry.chatId })
  }

  private bufferEarlyReplayFrame(
    entry: ChatSubscriptionEntry,
    subscriptionId: string,
    frame: ChatFrame,
  ): void {
    let list = entry.earlyReplay.get(subscriptionId)
    if (list === undefined) {
      if (entry.earlyReplay.size >= 4) {
        const oldestKey = entry.earlyReplay.keys().next().value
        if (oldestKey !== undefined) entry.earlyReplay.delete(oldestKey)
      }
      list = []
      entry.earlyReplay.set(subscriptionId, list)
    }
    if (list.length < 2048) list.push(frame)
  }

  private bufferChatFrame(entry: ChatSubscriptionEntry, frame: ChatFrame): void {
    entry.buffered.set(frame.seq, frame)
    if (entry.buffered.size > 2048) {
      const oldest = entry.buffered.keys().next().value
      if (oldest !== undefined) entry.buffered.delete(oldest)
    }
  }

  private applyChatFrame(entry: ChatSubscriptionEntry, frame: ChatFrame): void {
    if (frame.event.type === 'snapshot') {
      if (frame.event.baseSeq <= entry.lastApplied && frame.seq <= entry.lastApplied) return
      entry.lastApplied = Math.max(entry.lastApplied, frame.seq, frame.event.baseSeq)
      entry.gapResubscribeCount = 0
      this.host.emit({
        type: 'chat-event',
        deviceId: entry.deviceId,
        chatId: entry.chatId,
        seq: frame.seq,
        event: frame.event,
      })
      this.finishChatFrame(entry)
      return
    }
    if (frame.seq <= entry.lastApplied) return
    if (frame.seq !== entry.lastApplied + 1) {
      if (entry.gapResubscribeSeq === entry.lastApplied) {
        entry.gapResubscribeCount += 1
      } else {
        entry.gapResubscribeSeq = entry.lastApplied
        entry.gapResubscribeCount = 1
      }
      if (entry.gapResubscribeCount <= MAX_GAP_RESUBSCRIBES) {
        this.scheduleChatResubscribe(entry)
        return
      }
      // 连续重试仍存在 seq 缺口（例如日志坏行被跳过）：提示缺口后继续推进游标，避免永久死循环卡死。
      entry.gapResubscribeCount = 0
      this.host.emit({
        type: 'chat-event',
        deviceId: entry.deviceId,
        chatId: entry.chatId,
        seq: frame.seq - 1,
        event: {
          type: 'gap',
          reason: 'sequence_gap',
          fromSeq: entry.lastApplied + 1,
          toSeq: frame.seq - 1,
        },
      })
    }
    entry.lastApplied = frame.seq
    entry.gapResubscribeCount = 0
    this.host.emit({
      type: 'chat-event',
      deviceId: entry.deviceId,
      chatId: entry.chatId,
      seq: frame.seq,
      event: frame.event,
    })
    this.finishChatFrame(entry)
  }

  private finishChatFrame(entry: ChatSubscriptionEntry): void {
    if (entry.phase !== 'replaying') return
    if (entry.lastApplied >= entry.replayTo) {
      entry.phase = 'live'
      this.markChatLive(entry)
      this.flushChatBuffer(entry)
      return
    }
    this.armReplayStallWatchdog(entry)
  }

  private armReplayStallWatchdog(entry: ChatSubscriptionEntry): void {
    if (entry.replayStallTimer !== null) clearTimeout(entry.replayStallTimer)
    const gen = entry.gen
    const connGen = entry.connGen
    entry.replayStallTimer = setTimeout(() => {
      entry.replayStallTimer = null
      if (!this.isCurrentChatEntry(entry, gen) || entry.connGen !== connGen) return
      if (entry.phase !== 'replaying') return
      if (entry.replayStallRetries < 1) {
        entry.replayStallRetries += 1
        entry.buffered.clear()
        void this.startChatSubscribe(entry, entry.lastApplied, false).catch(() => undefined)
        return
      }
      // 回放重试后仍未能追平 replayTo：不再无限阻塞 UI，切换至 live 并冲洗后续实时帧。
      entry.phase = 'live'
      this.markChatLive(entry)
      this.flushChatBuffer(entry)
    }, REPLAY_STALL_TIMEOUT_MS)
  }

  private flushChatBuffer(entry: ChatSubscriptionEntry): void {
    if (entry.buffered.size === 0) return
    const frames = [...entry.buffered.values()].sort((left, right) => left.seq - right.seq)
    for (const frame of frames) {
      if (entry.buffered.get(frame.seq) !== frame) continue
      if (entry.phase === 'replaying' && frame.subscriptionId === undefined) {
        if (frame.seq <= entry.replayTo) {
          // 回放阶段会由带 subscriptionId 的回放帧覆盖 <= replayTo，避免将早到实时帧误判为缺口。
          entry.buffered.delete(frame.seq)
          continue
        }
        break
      }
      if (
        entry.phase === 'replaying' &&
        frame.seq > entry.replayTo &&
        frame.event.type !== 'snapshot'
      ) {
        break
      }
      if (frame.event.type === 'snapshot') {
        if (frame.event.baseSeq <= entry.lastApplied && frame.seq <= entry.lastApplied) {
          entry.buffered.delete(frame.seq)
          continue
        }
      } else if (frame.seq <= entry.lastApplied) {
        entry.buffered.delete(frame.seq)
        continue
      } else if (frame.seq !== entry.lastApplied + 1) {
        if (entry.gapResubscribeSeq === entry.lastApplied) {
          entry.gapResubscribeCount += 1
        } else {
          entry.gapResubscribeSeq = entry.lastApplied
          entry.gapResubscribeCount = 1
        }
        if (entry.gapResubscribeCount <= MAX_GAP_RESUBSCRIBES) {
          this.scheduleChatResubscribe(entry)
          return
        }
        entry.gapResubscribeCount = 0
        this.host.emit({
          type: 'chat-event',
          deviceId: entry.deviceId,
          chatId: entry.chatId,
          seq: frame.seq - 1,
          event: {
          type: 'gap',
          reason: 'sequence_gap',
          fromSeq: entry.lastApplied + 1,
          toSeq: frame.seq - 1,
        },
        })
      }
      entry.buffered.delete(frame.seq)
      this.applyChatFrame(entry, frame)
      if (entry.phase === 'subscribing') return
    }
  }

  private scheduleChatResubscribe(entry: ChatSubscriptionEntry): void {
    if (entry.resubscribeTimer !== null) return
    entry.resubscribeTimer = setTimeout(() => {
      entry.resubscribeTimer = null
      if (!this.host.isOpen()) return
      if (this.chatSubs.get(chatKey(entry.deviceId, entry.chatId)) !== entry) return
      entry.buffered.clear()
      void this.startChatSubscribe(entry, entry.lastApplied, false).catch(() => undefined)
    }, 0)
  }
}
