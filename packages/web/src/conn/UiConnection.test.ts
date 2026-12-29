import { base64ToBytes, bytesToBase64 } from './helpers'
import type { ConnectionEvent, SocketLike } from './types'
import { FS_CHUNK_BYTES, encodeTerminalFrame, uiOps } from '@starhive/protocol'
import { describe, expect, it, vi } from 'vitest'

import { terminalKey } from '../state/terminalKey'
import {
  UiConnection, defaultSocketFactory } from './UiConnection'

class TestSocket implements SocketLike {
  static instances: TestSocket[] = []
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
    TestSocket.instances.push(this)
  }

  send(data: string | Uint8Array): void {
    if (typeof data === 'string') this.sent.push(data)
  }

  close(): void {
    if (this.readyState === 3) return
    this.readyState = 3
    this.onclose?.(new Event('close') as CloseEvent)
  }

  serverClose(): void {
    this.close()
  }

  open(): void {
    this.readyState = 1
    this.onopen?.(new Event('open'))
  }

  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent)
  }

  receiveRaw(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent)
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

  fail(op: string, code: string, message = 'failed'): void {
    const frame = this.pending(op)
    if (frame === undefined) throw new Error(`no pending request for ${op}`)
    this.answered.add(frame.id)
    this.receive({ t: 'res', id: frame.id, ok: false, error: { code, message } })
  }

  /** 按请求 id 回应，用于构造「同一 op 多条在途请求」的迟到/乱序场景。 */
  respondTo(id: number, body: unknown): void {
    this.answered.add(id)
    this.receive({ t: 'res', id, ok: true, body })
  }

  failTo(id: number, code: string, message = 'failed'): void {
    this.answered.add(id)
    this.receive({ t: 'res', id, ok: false, error: { code, message } })
  }

  event(op: string, body: unknown): void {
    this.receive({ t: 'evt', op, body })
  }
}

const DEVICE = {
  deviceId: 'd-1',
  hostname: 'alpha',
  os: 'Linux',
  arch: 'x86_64',
  version: '0.1.1',
  status: 'online' as const,
  lastSeenAt: '2026-11-15T10:00:00.000Z',
  caps: ['fs', 'git', 'chat'] as const,
}

async function connect(): Promise<{ connection: UiConnection; socket: TestSocket }> {
  const connection = new UiConnection({
    url: 'ws://test/ws/ui',
    createSocket: url => new TestSocket(url),
    reconnectBaseMs: 1,
    reconnectMaxMs: 2,
  })
  connection.connect()
  const socket = TestSocket.instances.at(-1)
  if (socket === undefined) throw new Error('socket missing')
  socket.open()
  await tick()
  socket.respond('devices.subscribe', { devices: [DEVICE] })
  await tick()
  return { connection, socket }
}

function tick(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0))
}

async function waitForRequest(socket: TestSocket, op: string): Promise<void> {
  for (let index = 0; index < 50; index += 1) {
    if (socket.pending(op) !== undefined) return
    await tick()
  }
  throw new Error(`request ${op} was not sent`)
}

describe('base64 与 UTF-8', () => {
  it('编码解码保留多字节字符', () => {
    const text = '你好，世界🙂 café'
    const bytes = new TextEncoder().encode(text)
    expect(new TextDecoder().decode(base64ToBytes(bytesToBase64(bytes)))).toBe(text)
  })
})

describe('UiConnection fs/git', () => {
  it('分块读取时跨块的多字节字符不丢', async () => {
    const { connection, socket } = await connect()
    const text = '第一行：你好🙂\n第二行：世界 café\n'
    const bytes = new TextEncoder().encode(text)
    // 故意从多字节字符中间切开。
    const cut = 8
    const first = bytes.subarray(0, cut)
    const second = bytes.subarray(cut)
    const promise = connection.readFile('d-1', '/r/a.txt')
    await waitForRequest(socket, 'fs.read')
    socket.respond('fs.read', {
      data: bytesToBase64(first),
      eof: false,
      totalSize: bytes.byteLength,
    })
    await waitForRequest(socket, 'fs.read')
    socket.respond('fs.read', {
      data: bytesToBase64(second),
      eof: true,
      totalSize: bytes.byteLength,
    })
    await expect(promise).resolves.toEqual({ content: text, totalSize: bytes.byteLength })
    expect(socket.requests('fs.read').map(frame => frame.body.offset)).toEqual([0, cut])
    connection.dispose()
  })

  it('三步写入：writeBegin → 多块 writeChunk → writeCommit，按 UTF-8 字节还原', async () => {
    const { connection, socket } = await connect()
    const text = '中'.repeat(Math.ceil(FS_CHUNK_BYTES / 3) + 50)
    const bytes = new TextEncoder().encode(text)
    const promise = connection.writeFile('d-1', '/r/a.txt', text, null)
    await waitForRequest(socket, 'fs.writeBegin')
    const begin = socket.pending('fs.writeBegin')
    expect(begin?.body).toMatchObject({
      deviceId: 'd-1',
      path: '/r/a.txt',
      baseSha256: null,
      size: bytes.byteLength,
    })
    socket.respond('fs.writeBegin', { uploadId: 'u-1' })
    await waitForRequest(socket, 'fs.writeChunk')
    socket.respond('fs.writeChunk', {})
    await waitForRequest(socket, 'fs.writeChunk')
    socket.respond('fs.writeChunk', {})
    await waitForRequest(socket, 'fs.writeCommit')
    socket.respond('fs.writeCommit', { sha256: 'b'.repeat(64), mtimeMs: 123 })
    await expect(promise).resolves.toEqual({ sha256: 'b'.repeat(64), mtimeMs: 123 })

    const chunks = socket.requests('fs.writeChunk')
    expect(chunks.length).toBeGreaterThan(1)
    const merged = new Uint8Array(bytes.byteLength)
    let written = 0
    for (const chunk of chunks) {
      const data = base64ToBytes(String(chunk.body.data))
      merged.set(data, Number(chunk.body.offset))
      written += data.byteLength
    }
    expect(written).toBe(bytes.byteLength)
    expect(new TextDecoder().decode(merged)).toBe(text)
    connection.dispose()
  })

  it('writeCommit 冲突时 abort 上传并抛出 CONFLICT', async () => {
    const { connection, socket } = await connect()
    const promise = connection.writeFile('d-1', '/r/a.txt', 'x', 'a'.repeat(64))
    await waitForRequest(socket, 'fs.writeBegin')
    socket.respond('fs.writeBegin', { uploadId: 'u-2' })
    await waitForRequest(socket, 'fs.writeChunk')
    socket.respond('fs.writeChunk', {})
    await waitForRequest(socket, 'fs.writeCommit')
    socket.fail('fs.writeCommit', 'CONFLICT', 'sha mismatch')
    await expect(promise).rejects.toMatchObject({ code: 'CONFLICT' })
    await waitForRequest(socket, 'fs.writeAbort')
    expect(socket.pending('fs.writeAbort')?.body).toEqual({ deviceId: 'd-1', uploadId: 'u-2' })
    connection.dispose()
  })

  it('git.diffBase 分块拼接', async () => {
    const { connection, socket } = await connect()
    const text = 'diff --git a/x b/x\n+你好\n'
    const bytes = new TextEncoder().encode(text)
    const promise = connection.gitDiffBase('d-1', '/r', 'x', 'HEAD')
    await waitForRequest(socket, 'git.diffBase')
    socket.respond('git.diffBase', {
      data: bytesToBase64(bytes.subarray(0, 10)),
      eof: false,
      totalSize: bytes.byteLength,
    })
    await waitForRequest(socket, 'git.diffBase')
    socket.respond('git.diffBase', {
      data: bytesToBase64(bytes.subarray(10)),
      eof: true,
      totalSize: bytes.byteLength,
    })
    await expect(promise).resolves.toBe(text)
    connection.dispose()
  })
})

describe('UiConnection resume 与 watch', () => {
  it('断线重连后重申 watch 并接收 fs.changed', async () => {
    const { connection, socket } = await connect()
    const events: ConnectionEvent[] = []
    connection.subscribe(event => events.push(event))

    const watchPromise = connection.watchFile('d-1', '/r/a.txt')
    await waitForRequest(socket, 'fs.watch')
    socket.respond('fs.watch', { watchId: 'w-1' })
    await expect(watchPromise).resolves.toBe('w-1')

    socket.serverClose()
    await new Promise(resolve => setTimeout(resolve, 10))
    const second = TestSocket.instances.at(-1)
    if (second === undefined || second === socket) throw new Error('socket did not reconnect')
    second.open()
    await waitForRequest(second, 'resume')
    expect(second.pending('resume')?.body.watches).toEqual([{ deviceId: 'd-1', path: '/r/a.txt' }])
    second.respond('resume', {
      devices: [DEVICE],
      updates: [],
      terminals: [],
      watches: [{ deviceId: 'd-1', path: '/r/a.txt', watchId: 'w-2' }],
    })
    await tick()

    second.event('fs.changed', {
      deviceId: 'd-1',
      watchId: 'w-2',
      path: '/r/a.txt',
      kind: 'modified',
    })
    const changed = events.find(event => event.type === 'fs-changed')
    expect(changed).toMatchObject({ deviceId: 'd-1', path: '/r/a.txt', kind: 'modified' })
    connection.dispose()
  })
})

const SESSION = 's-1'

function registerTerminal(connection: UiConnection): string {
  const key = terminalKey('d-1', SESSION)
  connection.addTerminal({ key, deviceId: 'd-1', session: SESSION, cols: 80, rows: 24 })
  connection.attachTerminal(key)
  return key
}

async function reopen(socket: TestSocket): Promise<TestSocket> {
  socket.serverClose()
  for (let index = 0; index < 100; index += 1) {
    await new Promise(resolve => setTimeout(resolve, 1))
    const next = TestSocket.instances.at(-1)
    if (next !== undefined && next !== socket) {
      next.open()
      await waitForRequest(next, 'resume')
      return next
    }
  }
  throw new Error('socket did not reconnect')
}

describe('终端 attach 代次', () => {
  it('快速关闭并重开同一会话：迟到的 term.open 成功被关闭，不覆盖新实例', async () => {
    const { connection, socket } = await connect()
    const events: ConnectionEvent[] = []
    connection.subscribe(event => events.push(event))

    const key = registerTerminal(connection)
    await waitForRequest(socket, 'term.open')
    const firstOpen = socket.pending('term.open')
    if (firstOpen === undefined) throw new Error('first term.open missing')

    connection.removeTerminal(key, true)
    registerTerminal(connection)
    await waitForRequest(socket, 'term.open')
    const opens = socket.requests('term.open')
    expect(opens).toHaveLength(2)
    const secondOpen = opens[1]
    if (secondOpen === undefined) throw new Error('second term.open missing')

    socket.respondTo(firstOpen.id, { channel: 2 })
    await tick()
    expect(socket.requests('term.close').map(frame => frame.body.channel)).toEqual([2])
    expect(
      events
        .filter(event => event.type === 'terminal' && event.key === key)
        .some(event => event.type === 'terminal' && event.status === 'ok'),
    ).toBe(false)

    socket.respondTo(secondOpen.id, { channel: 3 })
    await tick()
    const statuses = events
      .filter((event): event is Extract<ConnectionEvent, { type: 'terminal' }> =>
        event.type === 'terminal' && event.key === key,
      )
      .map(event => ({ status: event.status, channel: event.channel }))
    expect(statuses.at(-1)).toEqual({ status: 'ok', channel: 3 })
    connection.dispose()
  })

  it('term.open 在途时连续 resize：绑定 channel 后补发最终尺寸，且只发给当前代次', async () => {
    const { connection, socket } = await connect()
    const key = registerTerminal(connection)
    await waitForRequest(socket, 'term.open')
    const open = socket.pending('term.open')
    if (open === undefined) throw new Error('term.open missing')

    connection.resizeTerminal(key, 100, 30)
    connection.resizeTerminal(key, 120, 40)
    await tick()
    expect(socket.requests('term.resize')).toHaveLength(0)

    socket.respondTo(open.id, { channel: 5 })
    await waitForRequest(socket, 'term.resize')
    expect(socket.requests('term.resize').map(frame => frame.body)).toEqual([
      { channel: 5, cols: 120, rows: 40 },
    ])
    connection.dispose()
  })

  it('打开期间被新代次取代：旧响应只归还 channel，不补发 resize', async () => {
    const { connection, socket } = await connect()
    const key = registerTerminal(connection)
    await waitForRequest(socket, 'term.open')
    const open = socket.pending('term.open')
    if (open === undefined) throw new Error('term.open missing')

    connection.resizeTerminal(key, 120, 40)
    connection.detachTerminal(key)
    registerTerminal(connection)
    await waitForRequest(socket, 'term.open')

    socket.respondTo(open.id, { channel: 5 })
    await tick()
    expect(socket.requests('term.resize')).toHaveLength(0)
    expect(socket.requests('term.close').map(frame => frame.body.channel)).toEqual([5])
    connection.dispose()
  })

  it('迟到失败不得把新实例标为断线', async () => {
    const { connection, socket } = await connect()
    const events: ConnectionEvent[] = []
    connection.subscribe(event => events.push(event))

    const key = registerTerminal(connection)
    await waitForRequest(socket, 'term.open')
    const firstOpen = socket.pending('term.open')
    if (firstOpen === undefined) throw new Error('first term.open missing')

    connection.removeTerminal(key, true)
    registerTerminal(connection)
    await waitForRequest(socket, 'term.open')
    const secondOpen = socket.requests('term.open')[1]
    if (secondOpen === undefined) throw new Error('second term.open missing')

    socket.failTo(firstOpen.id, 'BROKER_DISCONNECTED', 'old attempt failed')
    await tick()
    expect(
      events
        .filter(event => event.type === 'terminal' && event.key === key)
        .some(event => event.type === 'terminal' && event.status === 'offline'),
    ).toBe(false)

    socket.respondTo(secondOpen.id, { channel: 4 })
    await tick()
    const last = events
      .filter((event): event is Extract<ConnectionEvent, { type: 'terminal' }> =>
        event.type === 'terminal' && event.key === key,
      )
      .at(-1)
    expect(last).toMatchObject({ status: 'ok', channel: 4 })
    connection.dispose()
  })

  it('resume 在途期间关闭终端：迟到成功被关闭', async () => {
    const { connection, socket } = await connect()
    const key = registerTerminal(connection)
    await waitForRequest(socket, 'term.open')
    socket.respond('term.open', { channel: 1 })
    await tick()

    const second = await reopen(socket)
    expect(second.pending('resume')?.body.terminals).toEqual([
      { deviceId: 'd-1', session: SESSION, cols: 80, rows: 24 },
    ])
    connection.removeTerminal(key, true)

    second.respond('resume', {
      devices: [DEVICE],
      updates: [],
      terminals: [{ deviceId: 'd-1', session: SESSION, channel: 9 }],
    })
    await tick()
    expect(second.requests('term.close').map(frame => frame.body.channel)).toContain(9)
    connection.dispose()
  })

  it('resume 在途期间重开同一会话：迟到失败不影响新实例', async () => {
    const { connection, socket } = await connect()
    const events: ConnectionEvent[] = []
    connection.subscribe(event => events.push(event))
    const key = registerTerminal(connection)
    await waitForRequest(socket, 'term.open')
    socket.respond('term.open', { channel: 1 })
    await tick()

    const second = await reopen(socket)
    connection.removeTerminal(key, true)
    registerTerminal(connection)
    await waitForRequest(second, 'term.open')

    second.respond('resume', {
      devices: [DEVICE],
      updates: [],
      terminals: [],
      failedTerminals: [
        { deviceId: 'd-1', session: SESSION, error: { code: 'NOT_FOUND', message: 'gone' } },
      ],
    })
    await tick()
    expect(
      events
        .filter(event => event.type === 'terminal' && event.key === key)
        .some(event => event.type === 'terminal' && event.status === 'gone'),
    ).toBe(false)

    second.respond('term.open', { channel: 7 })
    await tick()
    const last = events
      .filter((event): event is Extract<ConnectionEvent, { type: 'terminal' }> =>
        event.type === 'terminal' && event.key === key,
      )
      .at(-1)
    expect(last).toMatchObject({ status: 'ok', channel: 7 })
    connection.dispose()
  })

  it('slow_consumer 之后 attachTerminal 不自动重开', async () => {
    const { connection, socket } = await connect()
    const key = registerTerminal(connection)
    await waitForRequest(socket, 'term.open')
    socket.respond('term.open', { channel: 1 })
    await tick()

    socket.event('term.closed', { channel: 1, reason: 'slow_consumer' })
    await tick()
    connection.attachTerminal(key)
    await tick()
    expect(socket.requests('term.open')).toHaveLength(1)
    connection.dispose()
  })
})

describe('fs watch 引用计数', () => {
  it('两个消费者共享同一路径：先关一个不发 unwatch，末个关闭发带 deviceId 的 unwatch', async () => {
    const { connection, socket } = await connect()

    const first = connection.watchFile('d-1', '/r/a.txt')
    const second = connection.watchFile('d-1', '/r/a.txt')
    await waitForRequest(socket, 'fs.watch')
    expect(socket.requests('fs.watch')).toHaveLength(1)
    socket.respond('fs.watch', { watchId: 'w-1' })
    await expect(first).resolves.toBe('w-1')
    await expect(second).resolves.toBe('w-1')

    await connection.unwatchFile('d-1', '/r/a.txt')
    await tick()
    expect(socket.requests('fs.unwatch')).toHaveLength(0)

    await connection.unwatchFile('d-1', '/r/a.txt')
    await waitForRequest(socket, 'fs.unwatch')
    const frame = socket.pending('fs.unwatch')
    expect(uiOps['fs.unwatch'].body.parse(frame?.body)).toEqual({
      deviceId: 'd-1',
      watchId: 'w-1',
    })
    connection.dispose()
  })

  it('在途 watch 迟到成功但已无消费者时立即释放', async () => {
    const { connection, socket } = await connect()

    const promise = connection.watchFile('d-1', '/r/a.txt')
    await waitForRequest(socket, 'fs.watch')
    await connection.unwatchFile('d-1', '/r/a.txt')
    expect(socket.requests('fs.unwatch')).toHaveLength(0)

    socket.respond('fs.watch', { watchId: 'w-9' })
    await expect(promise).resolves.toBe('w-9')
    await waitForRequest(socket, 'fs.unwatch')
    const frame = socket.pending('fs.unwatch')
    expect(uiOps['fs.unwatch'].body.parse(frame?.body)).toEqual({
      deviceId: 'd-1',
      watchId: 'w-9',
    })
    connection.dispose()
  })
})


const PROJECT = { deviceId: 'd-1', path: '/srv/app', addedAt: '2026-11-20T00:00:00.000Z' }

async function connectTestUi(): Promise<{ connection: UiConnection; socket: TestSocket }> {
  const connection = new UiConnection({
    url: 'ws://test/ws/ui',
    createSocket: url => new TestSocket(url),
    reconnectBaseMs: 1,
    reconnectMaxMs: 2,
  })
  connection.connect()
  const socket = TestSocket.instances.at(-1)
  if (socket === undefined) throw new Error('socket missing')
  socket.open()
  await tick()
  socket.respond('devices.subscribe', { devices: [DEVICE] })
  await tick()
  return { connection, socket }
}

describe('UiConnection 项目推送', () => {
  it('projects 推送走全量列表事件与 subscribeProjects', async () => {
    const { connection, socket } = await connectTestUi()
    const received: unknown[] = []
    const events: ConnectionEvent[] = []
    const off = connection.subscribeProjects(projects => received.push(projects))
    connection.subscribe(event => events.push(event))

    socket.event('projects', { projects: [PROJECT] })
    await tick()

    expect(received).toEqual([[PROJECT]])
    expect(events.find(event => event.type === 'projects')).toEqual({
      type: 'projects',
      projects: [PROJECT],
    })

    off()
    socket.event('projects', { projects: [] })
    await tick()
    expect(received).toEqual([[PROJECT]])
    connection.dispose()
  })
})

describe('终端帧保序、首帧缓冲与 resize 去重', () => {
  it('defaultSocketFactory 将 WebSocket.binaryType 设为 arraybuffer', () => {
    const OriginalWebSocket = globalThis.WebSocket
    let createdBinaryType: string | undefined
    class FakeWebSocket {
      binaryType = 'blob'
      constructor(public readonly url: string) {
        createdBinaryType = this.binaryType
      }
      set binaryTypeValue(v: string) {
        this.binaryType = v
      }
    }
    ;(globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket
    try {
      const ws = defaultSocketFactory('ws://test/ws/ui') as unknown as FakeWebSocket
      expect(createdBinaryType).toBe('blob')
      expect(ws.binaryType).toBe('arraybuffer')
    } finally {
      ;(globalThis as { WebSocket: unknown }).WebSocket = OriginalWebSocket
    }
  })

  it('兜底收到异步 Blob 时按接收顺序串行交付，不被快 resolve 的后帧超车', async () => {
    const { connection, socket } = await connect()
    const key = registerTerminal(connection)
    await waitForRequest(socket, 'term.open')
    socket.respond('term.open', { channel: 1 })
    await tick()

    const received: string[] = []
    const decoder = new TextDecoder()
    connection.subscribeTerminalData(key, data => received.push(decoder.decode(data)))

    const frame1 = encodeTerminalFrame(1, new TextEncoder().encode('FIRST'))
    const frame2 = encodeTerminalFrame(1, new TextEncoder().encode('SECOND'))
    const toBuffer = (bytes: Uint8Array): ArrayBuffer => {
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      return copy.buffer
    }
    const buf1 = toBuffer(frame1)
    const buf2 = toBuffer(frame2)

    let resolveFirst!: (buf: ArrayBuffer) => void
    const slowBlob = new Blob([buf1])
    slowBlob.arrayBuffer = () =>
      new Promise<ArrayBuffer>(resolve => {
        resolveFirst = resolve
      })
    const fastBlob = new Blob([buf2])
    fastBlob.arrayBuffer = () => Promise.resolve(buf2)

    socket.receiveRaw(slowBlob)
    socket.receiveRaw(fastBlob)
    await tick()
    // 第一帧尚未解包完时，后到的第二帧不得抢先交付。
    expect(received).toEqual([])

    resolveFirst(buf1)
    await tick()
    expect(received).toEqual(['FIRST', 'SECOND'])
    connection.dispose()
  })

  it('term.open 响应到达前收到的首屏二进制帧会被暂存并在绑定后按序回放', async () => {
    const { connection, socket } = await connect()
    const key = registerTerminal(connection)
    const received: string[] = []
    const decoder = new TextDecoder()
    connection.subscribeTerminalData(key, data => received.push(decoder.decode(data)))

    await waitForRequest(socket, 'term.open')
    // 模拟 tmux attach 在 term.open 响应回到前端之前就推来 alt-screen 与首屏帧。
    socket.receiveRaw(encodeTerminalFrame(7, new TextEncoder().encode('\u001b[?1049h')))
    socket.receiveRaw(encodeTerminalFrame(7, new TextEncoder().encode('SCREEN')))
    expect(received).toEqual([])

    socket.respond('term.open', { channel: 7 })
    await tick()
    expect(received).toEqual(['\u001b[?1049h', 'SCREEN'])
    connection.dispose()
  })

  it('resume 响应到达前收到的首屏二进制帧会在 applyResume 后按序回放', async () => {
    const { connection, socket } = await connect()
    const key = registerTerminal(connection)
    const received: string[] = []
    const decoder = new TextDecoder()
    connection.subscribeTerminalData(key, data => received.push(decoder.decode(data)))

    await waitForRequest(socket, 'term.open')
    socket.respond('term.open', { channel: 1 })
    await tick()

    const second = await reopen(socket)
    // resume 响应尚未返回，但新通道 9 的首屏帧已提前到达。
    second.receiveRaw(encodeTerminalFrame(9, new TextEncoder().encode('\u001b[?1049hRESUMED')))
    expect(received).toEqual([])

    second.respond('resume', {
      devices: [DEVICE],
      updates: [],
      terminals: [{ deviceId: 'd-1', session: SESSION, channel: 9 }],
    })
    await tick()
    expect(received).toEqual(['\u001b[?1049hRESUMED'])
    connection.dispose()
  })

  it('resizeTerminal 过滤未变化的尺寸，仅变化或 force:true 时发送 term.resize', async () => {
    const { connection, socket } = await connect()
    const key = registerTerminal(connection)
    await waitForRequest(socket, 'term.open')
    socket.respond('term.open', { channel: 3 })
    await tick()

    // 与 open 时的 80x24 相同，不应发送冗余 resize。
    connection.resizeTerminal(key, 80, 24)
    await tick()
    expect(socket.requests('term.resize')).toHaveLength(0)

    // 尺寸变化时发送一次；重复同尺寸再次跳过。
    connection.resizeTerminal(key, 120, 30)
    connection.resizeTerminal(key, 120, 30)
    await tick()
    expect(socket.requests('term.resize').map(frame => frame.body)).toEqual([
      { channel: 3, cols: 120, rows: 30 },
    ])

    // focus 夺回控制权传 force:true 时即便尺寸相同也要上报。
    connection.resizeTerminal(key, 120, 30, { force: true })
    await tick()
    expect(socket.requests('term.resize')).toHaveLength(2)
    connection.dispose()
  })

  it('首次握手连续失败（从未打开过）时在 attempt >= 1 触发 onReconnectFailed 以启动鉴权探针', async () => {
    let failedCalls = 0
    const created: TestSocket[] = []
    const connection = new UiConnection({
      url: 'ws://test/ws/ui',
      createSocket: url => {
        const s = new TestSocket(url)
        created.push(s)
        return s
      },
      reconnectBaseMs: 5,
      reconnectMaxMs: 10,
      onReconnectFailed: () => {
        failedCalls += 1
      },
    })

    connection.connect()
    expect(created).toHaveLength(1)
    // 第一次连接握手前即关闭（如 401）：attempt === 0，尚不触发探针，安排退避重试。
    created[0]!.serverClose()
    expect(failedCalls).toBe(0)

    // 等待第 2 次握手创建后再次失败（attempt === 1，hasOpened 仍为 false）：必须触发 onReconnectFailed！
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(created.length).toBeGreaterThanOrEqual(2)
    created[1]!.serverClose()
    expect(failedCalls).toBe(1)

    connection.dispose()
  })
})

describe('UiConnection handleForegroundResume', () => {
  it('idle 态建连，reconnecting 态清退避并立刻重连', () => {
    const created: TestSocket[] = []
    const states: string[] = []
    const connection = new UiConnection({
      url: 'ws://test/ws/ui',
      createSocket: url => {
        const s = new TestSocket(url)
        created.push(s)
        return s
      },
      reconnectBaseMs: 60_000,
      reconnectMaxMs: 60_000,
    })
    connection.subscribe(ev => {
      if (ev.type === 'state') states.push(ev.state)
    })

    // idle -> 立刻建连
    connection.handleForegroundResume()
    expect(created).toHaveLength(1)
    expect(connection.state).toBe('connecting')

    // 断连进入 60s 退避
    created[0]!.serverClose()
    expect(connection.state).toBe('reconnecting')

    // 前台恢复：取消 60s 退避立刻创建新 socket
    connection.handleForegroundResume()
    expect(created).toHaveLength(2)
    expect(connection.state).toBe('connecting')
    expect(states.slice(-2)).toEqual(['reconnecting', 'connecting'])

    connection.dispose()
  })

  it('open 态防重入探活：健康连接保持不断开并刷新设备列表', async () => {
    const { connection, socket } = await connect()
    const deviceEvents: unknown[] = []
    connection.subscribe(ev => {
      if (ev.type === 'devices') deviceEvents.push(ev.devices)
    })

    const beforeCount = TestSocket.instances.length
    const beforeSubCount = socket.requests('devices.subscribe').length

    // 连续调用两次：仅发出 1 次探活请求（防重入）
    connection.handleForegroundResume(500)
    connection.handleForegroundResume(500)
    expect(socket.requests('devices.subscribe')).toHaveLength(beforeSubCount + 1)

    socket.respond('devices.subscribe', { devices: [DEVICE] })
    await tick()

    expect(TestSocket.instances).toHaveLength(beforeCount)
    expect(connection.state).toBe('open')
    expect(deviceEvents).toHaveLength(1)
    connection.dispose()
  })

  it('open 态半开僵尸连接探活超时时立刻踢断 socket 并 0ms 重连', async () => {
    const created: TestSocket[] = []
    const connection = new UiConnection({
      url: 'ws://test/ws/ui',
      createSocket: url => {
        const s = new TestSocket(url)
        created.push(s)
        return s
      },
      reconnectBaseMs: 60_000,
      reconnectMaxMs: 60_000,
    })
    connection.connect()
    created[0]!.open()
    await tick()
    created[0]!.respond('devices.subscribe', { devices: [DEVICE] })
    await tick()

    // 探活不回应，20ms 后超时应立刻踢断旧 socket 并 0ms 创建新 socket
    connection.handleForegroundResume(20)
    await new Promise(resolve => setTimeout(resolve, 45))

    expect(created[0]!.readyState).toBe(3)
    expect(created).toHaveLength(2)
    expect(connection.state).toBe('connecting')

    // 新 socket 打开后自动走 resume 恢复
    created[1]!.open()
    await tick()
    expect(created[1]!.pending('resume')).toBeDefined()
    connection.dispose()
  })

  it('connecting 态耗时未超 1500ms 不打断，超过 1500ms 时强制 forceReconnectNow() 0ms 重试', () => {
    vi.useFakeTimers()
    try {
      const created: TestSocket[] = []
      const connection = new UiConnection({
        url: 'ws://test/ws/ui',
        createSocket: url => {
          const s = new TestSocket(url)
          created.push(s)
          return s
        },
        reconnectBaseMs: 60_000,
        reconnectMaxMs: 60_000,
      })

      connection.connect()
      expect(created).toHaveLength(1)
      expect(connection.state).toBe('connecting')

      // 仅耗时 1000ms：不打断正在握手的 socket
      vi.advanceTimersByTime(1_000)
      connection.handleForegroundResume()
      expect(created).toHaveLength(1)
      expect(created[0]!.readyState).toBe(0)

      // 累计耗时 1501ms：强制踢断旧 socket 并 0ms 创建新 socket
      vi.advanceTimersByTime(501)
      connection.handleForegroundResume()
      expect(created[0]!.readyState).toBe(3)
      expect(created).toHaveLength(2)
      expect(connection.state).toBe('connecting')

      connection.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('open 态默认轻量探活超时收紧至 2000ms', async () => {
    vi.useFakeTimers()
    try {
      const created: TestSocket[] = []
      const connection = new UiConnection({
        url: 'ws://test/ws/ui',
        createSocket: url => {
          const s = new TestSocket(url)
          created.push(s)
          return s
        },
        reconnectBaseMs: 60_000,
        reconnectMaxMs: 60_000,
      })
      connection.connect()
      created[0]!.open()
      await Promise.resolve()
      created[0]!.respond('devices.subscribe', { devices: [DEVICE] })
      await Promise.resolve()

      // 不传参走默认 2000ms 探活超时
      connection.handleForegroundResume()
      vi.advanceTimersByTime(1_999)
      expect(created).toHaveLength(1)
      expect(connection.state).toBe('open')

      vi.advanceTimersByTime(1)
      expect(created[0]!.readyState).toBe(3)
      expect(created).toHaveLength(2)
      expect(connection.state).toBe('connecting')

      connection.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
