import { FS_CHUNK_BYTES } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import {
  UiConnection,
  base64ToBytes,
  bytesToBase64,
  type ConnectionEvent,
  type SocketLike,
} from './UiConnection'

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

