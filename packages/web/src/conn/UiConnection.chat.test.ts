import type { ChatEvent, ChatSummary, DeviceSummary } from '@starhive/protocol'
import { FEATURE_QUERY, parseFeatureHeader } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { bytesToBase64 } from './helpers'
import type { ConnectionEvent, SocketLike } from './types'
import { UI_FEATURES, UiConnection } from './UiConnection'

const DEVICE: DeviceSummary = {
  deviceId: 'd-1',
  hostname: 'alpha',
  os: 'Linux',
  arch: 'x86_64',
  version: '0.1.1',
  status: 'online',
  lastSeenAt: '2026-11-21T10:00:00.000Z',
  caps: ['chat'],
}

const CHAT_ID = 'abc123def456'

function summary(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: CHAT_ID,
    engine: 'agy',
    cwd: '/r/project',
    mode: 'bypassPermissions',
    turnState: 'idle',
    pendingApprovals: 0,
    createdAt: '2026-11-21T10:00:00.000Z',
    updatedAt: '2026-11-21T10:00:00.000Z',
    lastSeq: 0,
    ...overrides,
  }
}

class ChatSocket implements SocketLike {
  static instances: ChatSocket[] = []
  readonly url: string
  readyState = 0
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  readonly sent: string[] = []
  private readonly answered = new Set<number>()

  constructor(url: string) {
    this.url = url
    ChatSocket.instances.push(this)
  }

  send(data: string | Uint8Array): void {
    if (typeof data === 'string') this.sent.push(data)
  }

  close(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.(new Event('close') as CloseEvent)
  }

  open(): void {
    this.readyState = 1
    this.onopen?.(new Event('open'))
  }

  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent)
  }

  requests(op?: string): Array<{ t: 'req'; id: number; op: string; body: Record<string, unknown> }> {
    return this.sent
      .map(item => JSON.parse(item) as { t: 'req'; id: number; op: string; body: Record<string, unknown> })
      .filter(frame => op === undefined || frame.op === op)
  }

  pending(op: string): { t: 'req'; id: number; op: string; body: Record<string, unknown> } | undefined {
    return [...this.requests(op)].reverse().find(frame => !this.answered.has(frame.id))
  }

  respond(op: string, body: unknown): void {
    const frame = this.pending(op)
    if (frame === undefined) throw new Error(`no pending request for ${op}`)
    this.answered.add(frame.id)
    this.receive({ t: 'res', id: frame.id, ok: true, body })
  }

  respondTo(id: number, body: unknown): void {
    this.answered.add(id)
    this.receive({ t: 'res', id, ok: true, body })
  }

  event(op: string, body: unknown): void {
    this.receive({ t: 'evt', op, body })
  }
}

function tick(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}

async function connect(): Promise<{ connection: UiConnection; socket: ChatSocket }> {
  ChatSocket.instances = []
  const connection = new UiConnection({
    url: 'ws://test/ws/ui',
    createSocket: url => new ChatSocket(url),
    reconnectBaseMs: 1,
    reconnectMaxMs: 2,
  })
  const events: ConnectionEvent[] = []
  connection.subscribe(event => events.push(event))
  connection.connect()
  const socket = ChatSocket.instances.at(-1)
  if (socket === undefined) throw new Error('socket missing')
  socket.open()
  await tick()
  socket.respond('devices.subscribe', { devices: [DEVICE] })
  await tick()
  return { connection, socket }
}

function textEvent(text: string): ChatEvent {
  return { type: 'text_delta', text }
}

function chatFrame(seq: number, text: string, subscriptionId?: string) {
  return {
    deviceId: 'd-1',
    chatId: CHAT_ID,
    seq,
    event: textEvent(text),
    ...(subscriptionId === undefined ? {} : { subscriptionId }),
  }
}

function chatEvents(events: ConnectionEvent[]) {
  return events.filter(
    (event): event is Extract<ConnectionEvent, { type: 'chat-event' }> => event.type === 'chat-event',
  )
}

describe('UI_FEATURES 协商', () => {
  it('Web 声明 engines.v2（同时带 engines.v1），gateway 读到的第一个 features 参数里就有', () => {
    const parsedUi = parseFeatureHeader(UI_FEATURES)
    expect(parsedUi).toContain('engines.v1')
    expect(parsedUi).toContain('engines.v2')
    ChatSocket.instances = []
    const connection = new UiConnection({
      url: `ws://test/ws/ui?features=${UI_FEATURES}`,
      createSocket: url => new ChatSocket(url),
    })
    connection.connect()
    const socket = ChatSocket.instances.at(-1)
    if (socket === undefined) throw new Error('socket missing')
    const query = new URL(socket.url).searchParams.get(FEATURE_QUERY)
    const parsedQuery = parseFeatureHeader(query)
    expect(parsedQuery).toContain('engines.v1')
    expect(parsedQuery).toContain('engines.v2')
    connection.dispose()
  })
})

describe('UiConnection chat.v3 catalog / blob', () => {
  it('请求 chat.catalog 并原样返回目录', async () => {
    const { connection, socket } = await connect()
    const promise = connection.catalogChat('d-1', CHAT_ID)
    await tick()
    expect(socket.pending('chat.catalog')?.body).toMatchObject({ deviceId: 'd-1', chatId: CHAT_ID })
    const catalog = {
      configRev: 3,
      features: ['chat.v3'],
      commands: [],
      models: [{ id: 'claude-sonnet', contextWindow: 200000 }],
      current: { model: 'claude-sonnet' },
      agents: [],
      skills: [],
      mcp: [],
    }
    socket.respond('chat.catalog', catalog)
    await expect(promise).resolves.toEqual(catalog)
    connection.dispose()
  })

  it('blob 按 ≤512 KiB 分块读取、回报进度，并可用 AbortSignal 取消', async () => {
    const { connection, socket } = await connect()
    const encoder = new TextEncoder()
    const blob = { blobId: 'blob-1', bytes: 6, sha256: 'a'.repeat(64), mime: 'text/plain' }
    const progress: Array<[number, number]> = []
    const promise = connection.fetchChatBlobText('d-1', CHAT_ID, blob, {
      onProgress: (received, total) => progress.push([received, total]),
    })
    await tick()
    expect(socket.pending('chat.blobGet')?.body).toMatchObject({ offset: 0, length: 6 })
    socket.respond('chat.blobGet', { data: bytesToBase64(encoder.encode('abc')), eof: false })
    await tick()
    expect(socket.pending('chat.blobGet')?.body).toMatchObject({ offset: 3, length: 3 })
    socket.respond('chat.blobGet', { data: bytesToBase64(encoder.encode('def')), eof: true })
    await expect(promise).resolves.toBe('abcdef')
    expect(progress).toEqual([
      [3, 6],
      [6, 6],
    ])

    const controller = new AbortController()
    controller.abort()
    await expect(
      connection.fetchChatBlob('d-1', CHAT_ID, blob, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    connection.dispose()
  })
})

describe('UiConnection chat.v3 第二批 op', () => {
  it('sendChatV3 带 clientMessageId、input 与 delivery', async () => {
    const { connection, socket } = await connect()
    const promise = connection.sendChatV3('d-1', CHAT_ID, {
      clientMessageId: 'cm-1',
      input: { kind: 'command', name: 'compact', args: '保留测试' },
      delivery: 'queue',
    })
    await tick()
    expect(socket.pending('chat.send')?.body).toMatchObject({
      deviceId: 'd-1',
      chatId: CHAT_ID,
      clientMessageId: 'cm-1',
      input: { kind: 'command', name: 'compact', args: '保留测试' },
      delivery: 'queue',
    })
    socket.respond('chat.send', {})
    await expect(promise).resolves.toBeUndefined()
    connection.dispose()
  })

  it('chatAnswer 支持逐题答案与取消', async () => {
    const { connection, socket } = await connect()
    const answer = connection.chatAnswer('d-1', CHAT_ID, 'q-1', { answers: { scope: ['login'] } })
    await tick()
    expect(socket.pending('chat.answer')?.body).toEqual({
      deviceId: 'd-1',
      chatId: CHAT_ID,
      requestId: 'q-1',
      answers: { scope: ['login'] },
    })
    socket.respond('chat.answer', {})
    await expect(answer).resolves.toBeUndefined()

    const cancel = connection.chatAnswer('d-1', CHAT_ID, 'q-1', { cancel: true })
    await tick()
    expect(socket.pending('chat.answer')?.body).toEqual({
      deviceId: 'd-1',
      chatId: CHAT_ID,
      requestId: 'q-1',
      cancel: true,
    })
    socket.respond('chat.answer', {})
    await expect(cancel).resolves.toBeUndefined()
    connection.dispose()
  })

  it('chatSetModel 只带提供的可调项', async () => {
    const { connection, socket } = await connect()
    const promise = connection.chatSetModel('d-1', CHAT_ID, {
      model: 'group/main',
      effort: 'high',
      thinking: true,
    })
    await tick()
    expect(socket.pending('chat.setModel')?.body).toEqual({
      deviceId: 'd-1',
      chatId: CHAT_ID,
      model: 'group/main',
      effort: 'high',
      thinking: true,
    })
    socket.respond('chat.setModel', {})
    await expect(promise).resolves.toBeUndefined()
    connection.dispose()
  })

  it('chatQueueEdit 带 version 与 op', async () => {
    const { connection, socket } = await connect()
    const promise = connection.chatQueueEdit('d-1', CHAT_ID, 'cm-1', 3, 'cancel')
    await tick()
    expect(socket.pending('chat.queueEdit')?.body).toEqual({
      deviceId: 'd-1',
      chatId: CHAT_ID,
      clientMessageId: 'cm-1',
      version: 3,
      op: 'cancel',
    })
    socket.respond('chat.queueEdit', {})
    await expect(promise).resolves.toBeUndefined()
    connection.dispose()
  })

  it('approveChat 支持 proposalId、message 与 edited', async () => {
    const { connection, socket } = await connect()
    const promise = connection.approveChat('d-1', CHAT_ID, 'edit-1', 'once', {
      proposalId: 'p-1',
      edited: { proposalId: 'p-1', text: 'new content' },
    })
    await tick()
    expect(socket.pending('chat.approve')?.body).toMatchObject({
      deviceId: 'd-1',
      chatId: CHAT_ID,
      requestId: 'edit-1',
      decision: 'once',
      proposalId: 'p-1',
      edited: { proposalId: 'p-1', text: 'new content' },
    })
    socket.respond('chat.approve', {})
    await expect(promise).resolves.toBeUndefined()

    const reject = connection.approveChat('d-1', CHAT_ID, 'edit-1', 'reject', {
      proposalId: 'p-1',
      message: '先补测试',
    })
    await tick()
    expect(socket.pending('chat.approve')?.body).toMatchObject({
      decision: 'reject',
      proposalId: 'p-1',
      message: '先补测试',
    })
    socket.respond('chat.approve', {})
    await expect(reject).resolves.toBeUndefined()
    connection.dispose()
  })
})

describe('UiConnection chat 订阅屏障', () => {
  it('回执前的实时帧暂存；回放应用到 replayTo 后再合并，重复 seq 不重复', async () => {
    const { connection, socket } = await connect()
    const events: ConnectionEvent[] = []
    connection.subscribe(event => events.push(event))

    const promise = connection.subscribeChat('d-1', CHAT_ID, 0)
    await tick()
    expect(socket.pending('chat.subscribe')?.body).toMatchObject({ deviceId: 'd-1', chatId: CHAT_ID, fromSeq: 0 })

    // 回执前先到实时帧（无 subscriptionId）。
    socket.event('chat.event', chatFrame(1, '一'))
    socket.event('chat.event', chatFrame(2, '二'))
    expect(chatEvents(events)).toHaveLength(0)

    socket.respond('chat.subscribe', {
      subscriptionId: 'sub-1',
      summary: summary({ lastSeq: 3 }),
      replayTo: 3,
    })
    await expect(promise).resolves.toMatchObject({ subscriptionId: 'sub-1', replayTo: 3 })
    // 回执本身不应用事件；回放帧用相同 seq（覆盖暂存），按顺序应用。
    socket.event('chat.event', chatFrame(1, '一', 'sub-1'))
    socket.event('chat.event', chatFrame(2, '二', 'sub-1'))
    socket.event('chat.event', chatFrame(3, '三', 'sub-1'))
    await tick()
    expect(chatEvents(events).map(event => event.seq)).toEqual([1, 2, 3])

    // 实时帧合并；重复/旧 seq 丢弃。
    socket.event('chat.event', chatFrame(4, '四'))
    socket.event('chat.event', chatFrame(4, '四'))
    socket.event('chat.event', chatFrame(3, '三'))
    await tick()
    expect(chatEvents(events).map(event => event.seq)).toEqual([1, 2, 3, 4])
    connection.dispose()
  })

  it('订阅回执给出空回放时直接进入直播并合并暂存帧', async () => {
    const { connection, socket } = await connect()
    const events: ConnectionEvent[] = []
    connection.subscribe(event => events.push(event))

    const promise = connection.subscribeChat('d-1', CHAT_ID, 0)
    await tick()
    socket.event('chat.event', chatFrame(1, '一'))
    socket.respond('chat.subscribe', { subscriptionId: 'sub-1', summary: summary(), replayTo: 0 })
    await promise
    await tick()
    expect(chatEvents(events).map(event => event.seq)).toEqual([1])
    connection.dispose()
  })

  it('跳号触发重新订阅，fromSeq 为已连续应用的 seq 且清空旧 subscriptionId', async () => {
    const { connection, socket } = await connect()
    const events: ConnectionEvent[] = []
    connection.subscribe(event => events.push(event))
    const promise = connection.subscribeChat('d-1', CHAT_ID, 0)
    await tick()
    socket.respond('chat.subscribe', { subscriptionId: 'sub-1', summary: summary(), replayTo: 0 })
    await promise
    socket.event('chat.event', chatFrame(1, '一'))
    await tick()
    socket.event('chat.event', chatFrame(3, '三'))
    await tick()
    await tick()
    const resubscribe = socket.pending('chat.subscribe')
    expect(resubscribe?.body.fromSeq).toBe(1)
    expect(resubscribe?.body.subscriptionId).toBeUndefined()
    // 重新订阅期间收到旧 subscriptionId 的回放帧不得污染新订阅
    socket.event('chat.event', chatFrame(2, '旧回放', 'sub-1'))
    socket.respond('chat.subscribe', { subscriptionId: 'sub-2', summary: summary({ lastSeq: 3 }), replayTo: 3 })
    await tick()
    socket.event('chat.event', chatFrame(2, '二', 'sub-2'))
    socket.event('chat.event', chatFrame(3, '三', 'sub-2'))
    await tick()
    expect(chatEvents(events).map(event => [event.seq, (event.event as { text?: string }).text])).toEqual([
      [1, '一'],
      [2, '二'],
      [3, '三'],
    ])
    connection.dispose()
  })

  it('subscribing 期间收到 seq <= replayTo 的跳号实时帧后再收 ack 和回放帧，不触发重订阅', async () => {
    const { connection, socket } = await connect()
    const events: ConnectionEvent[] = []
    connection.subscribe(event => events.push(event))

    const promise = connection.subscribeChat('d-1', CHAT_ID, 0)
    await tick()
    expect(socket.requests('chat.subscribe')).toHaveLength(1)

    // 服务端在 chat.subscribe 返回前即注册 owner，期间推送了 lastApplied+1 < seq <= replayTo 及 > replayTo 的实时帧
    socket.event('chat.event', chatFrame(3, '实时三'))
    socket.event('chat.event', chatFrame(5, '实时五'))
    expect(chatEvents(events)).toHaveLength(0)

    // ack 置 phase='replaying'，flushChatBuffer 应丢弃 seq <= replayTo 的实时帧而非误判缺口触发重订阅
    socket.respond('chat.subscribe', {
      subscriptionId: 'sub-1',
      summary: summary({ lastSeq: 4 }),
      replayTo: 4,
    })
    await promise
    await tick()
    await tick()
    expect(socket.requests('chat.subscribe')).toHaveLength(1)

    socket.event('chat.event', chatFrame(1, '一', 'sub-1'))
    socket.event('chat.event', chatFrame(2, '二', 'sub-1'))
    socket.event('chat.event', chatFrame(3, '三', 'sub-1'))
    socket.event('chat.event', chatFrame(4, '四', 'sub-1'))
    await tick()
    await tick()

    expect(socket.requests('chat.subscribe')).toHaveLength(1)
    expect(chatEvents(events).map(event => [event.seq, (event.event as { text?: string }).text])).toEqual([
      [1, '一'],
      [2, '二'],
      [3, '三'],
      [4, '四'],
      [5, '实时五'],
    ])
    connection.dispose()
  })

  it('旧代次回执与旧 subscriptionId 的迟到帧不得改状态', async () => {
    const { connection, socket } = await connect()
    const events: ConnectionEvent[] = []
    connection.subscribe(event => events.push(event))

    const first = connection.subscribeChat('d-1', CHAT_ID, 0)
    await tick()
    const firstRequest = socket.pending('chat.subscribe')
    expect(firstRequest).toBeDefined()

    // 同一窗口重新订阅：用新的 fromSeq 重新取屏障。
    const second = connection.subscribeChat('d-1', CHAT_ID, 0)
    await tick()
    const requests = socket.requests('chat.subscribe')
    const secondRequest = requests[1]
    expect(secondRequest).toBeDefined()
    socket.respondTo(firstRequest!.id, { subscriptionId: 'old', summary: summary(), replayTo: 5 })
    await first
    socket.respondTo(secondRequest!.id, { subscriptionId: 'new', summary: summary(), replayTo: 1 })
    await second

    socket.event('chat.event', chatFrame(1, '旧帧', 'old'))
    await tick()
    expect(chatEvents(events)).toHaveLength(0)
    socket.event('chat.event', chatFrame(1, '新帧', 'new'))
    await tick()
    expect(chatEvents(events)).toHaveLength(1)
    expect(chatEvents(events)[0]?.event).toMatchObject({ type: 'text_delta', text: '新帧' })
    connection.dispose()
  })

  it('两个窗口各自使用自己的游标与回放帧互不影响', async () => {
    const a = await connect()
    const b = await connect()

    const eventsA: ConnectionEvent[] = []
    const eventsB: ConnectionEvent[] = []
    a.connection.subscribe(event => eventsA.push(event))
    b.connection.subscribe(event => eventsB.push(event))

    const promiseA = a.connection.subscribeChat('d-1', CHAT_ID, 0)
    const promiseB = b.connection.subscribeChat('d-1', CHAT_ID, 2)
    await tick()
    a.socket.respond('chat.subscribe', { subscriptionId: 'sub-a', summary: summary(), replayTo: 2 })
    b.socket.respond('chat.subscribe', { subscriptionId: 'sub-b', summary: summary({ lastSeq: 4 }), replayTo: 4 })
    await Promise.all([promiseA, promiseB])

    a.socket.event('chat.event', chatFrame(1, 'A1', 'sub-a'))
    a.socket.event('chat.event', chatFrame(2, 'A2', 'sub-a'))
    // B 的回放从 3 开始（fromSeq=2），不应收到 1/2。
    b.socket.event('chat.event', chatFrame(3, 'B3', 'sub-b'))
    b.socket.event('chat.event', chatFrame(4, 'B4', 'sub-b'))
    await tick()
    expect(chatEvents(eventsA).map(event => event.seq)).toEqual([1, 2])
    expect(chatEvents(eventsB).map(event => event.seq)).toEqual([3, 4])
    a.connection.dispose()
    b.connection.dispose()
  })

  it('snapshot 使用 baseSeq 推进游标，随后回放从 baseSeq+1 接续', async () => {
    const { connection, socket } = await connect()
    const events: ConnectionEvent[] = []
    connection.subscribe(event => events.push(event))

    const promise = connection.subscribeChat('d-1', CHAT_ID, 0)
    await tick()
    socket.respond('chat.subscribe', { subscriptionId: 'sub-1', summary: summary(), replayTo: 6 })
    await promise
    socket.event('chat.event', {
      deviceId: 'd-1',
      chatId: CHAT_ID,
      seq: 5,
      subscriptionId: 'sub-1',
      event: {
        type: 'snapshot',
        baseSeq: 5,
        messages: [],
        pending: [],
        turnState: 'idle',
        mode: 'plan',
        truncated: false,
      },
    })
    socket.event('chat.event', chatFrame(6, '六', 'sub-1'))
    socket.event('chat.event', chatFrame(7, '七'))
    await tick()
    expect(chatEvents(events).map(event => event.seq)).toEqual([5, 6, 7])
    expect(chatEvents(events)[0]?.event.type).toBe('snapshot')
    connection.dispose()
  })

  it('重连续传：resume.chats 使用窗口自己的 fromSeq，回执同订阅屏障', async () => {
    const { connection, socket } = await connect()
    const events: ConnectionEvent[] = []
    connection.subscribe(event => events.push(event))

    const promise = connection.subscribeChat('d-1', CHAT_ID, 0)
    await tick()
    socket.respond('chat.subscribe', { subscriptionId: 'sub-1', summary: summary(), replayTo: 0 })
    await promise
    socket.event('chat.event', chatFrame(1, '一'))
    await tick()

    socket.close()
    const second = await new Promise<ChatSocket>((resolve, reject) => {
      const timer = setInterval(() => {
        const last = ChatSocket.instances.at(-1)
        if (last !== undefined && last !== socket) {
          clearInterval(timer)
          resolve(last)
        }
      }, 1)
      setTimeout(() => {
        clearInterval(timer)
        reject(new Error('reconnect timeout'))
      }, 500)
    })
    second.open()
    await tick()
    const resumeFrame = second.pending('resume')
    expect(resumeFrame?.body.chats).toEqual([{ deviceId: 'd-1', chatId: CHAT_ID, fromSeq: 1 }])
    second.respond('resume', {
      devices: [DEVICE],
      updates: [],
      terminals: [],
      chats: [
        {
          deviceId: 'd-1',
          chatId: CHAT_ID,
          subscriptionId: 'sub-2',
          summary: summary({ lastSeq: 2 }),
          replayTo: 2,
        },
      ],
    })
    await tick()
    second.event('chat.event', chatFrame(2, '二', 'sub-2'))
    await tick()
    expect(chatEvents(events).map(event => event.seq)).toEqual([1, 2])
    connection.dispose()
  })

  it('RPC 回执到达前提前抵达的带 subscriptionId 回放帧不丢弃，回执后立即追平并进入 live', async () => {
    const { connection, socket } = await connect()
    const events: ConnectionEvent[] = []
    connection.subscribe(event => events.push(event))

    const promise = connection.subscribeChat('d-1', CHAT_ID, 0)
    await tick()

    // 在 chat.subscribe 响应之前就先收到带 subscriptionId 的回放帧。
    socket.event('chat.event', chatFrame(1, '早到1', 'sub-early'))
    socket.event('chat.event', chatFrame(2, '早到2', 'sub-early'))
    expect(chatEvents(events)).toHaveLength(0)

    socket.respond('chat.subscribe', {
      subscriptionId: 'sub-early',
      summary: summary({ lastSeq: 2 }),
      replayTo: 2,
    })
    await promise
    await tick()

    expect(chatEvents(events).map(event => event.seq)).toEqual([1, 2])
    expect(events.some(event => event.type === 'chat-live')).toBe(true)
    connection.dispose()
  })

  it('遇到永久性日志 seq 断号时有界重订后发出 gap 并收敛到 live，不陷入无限重订', async () => {
    const { connection, socket } = await connect()
    const events: ConnectionEvent[] = []
    connection.subscribe(event => events.push(event))

    const p1 = connection.subscribeChat('d-1', CHAT_ID, 0)
    await tick()
    socket.respond('chat.subscribe', {
      subscriptionId: 'sub-gap',
      summary: summary({ lastSeq: 3 }),
      replayTo: 3,
    })
    await p1

    // seq=1 正常，seq=2 永久缺失，seq=3 触发 2 次有界重订，第 3 次直接发 gap 并推进至 seq=3 收敛 live。
    socket.event('chat.event', chatFrame(1, '一', 'sub-gap'))
    socket.event('chat.event', chatFrame(3, '三', 'sub-gap'))
    await tick()
    await tick()
    // 第 1 次重订
    socket.respond('chat.subscribe', {
      subscriptionId: 'sub-gap',
      summary: summary({ lastSeq: 3 }),
      replayTo: 3,
    })
    await tick()
    socket.event('chat.event', chatFrame(3, '三', 'sub-gap'))
    await tick()
    await tick()
    // 第 2 次重订
    socket.respond('chat.subscribe', {
      subscriptionId: 'sub-gap',
      summary: summary({ lastSeq: 3 }),
      replayTo: 3,
    })
    await tick()
    socket.event('chat.event', chatFrame(3, '三', 'sub-gap'))
    await tick()

    expect(chatEvents(events).some(e => e.event.type === 'gap')).toBe(true)
    expect(chatEvents(events).map(e => e.seq)).toContain(3)
    expect(events.some(event => event.type === 'chat-live')).toBe(true)
    connection.dispose()
  })
})
