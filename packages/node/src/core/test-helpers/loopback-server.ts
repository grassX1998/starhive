/**
 * Minimal WS loopback server used only by protocol contract tests.
 *
 * It stands in for control's future `transport` gateway: it records raw frames,
 * can push envelopes to the node, and can drop a connection to exercise reconnect.
 * This is test tooling, not product code.
 *
 * @module @starhive/node/core/test-helpers/loopback-server
 */
import { once } from 'node:events'
import type { IncomingHttpHeaders } from 'node:http'
import { WebSocket, WebSocketServer, type RawData } from 'ws'

export interface LoopbackConnection {
  id: number
  socket: WebSocket
  headers: IncomingHttpHeaders
}

export interface LoopbackFrame {
  connectionId: number
  frame: Record<string, unknown>
  raw: string
}

interface Waiter {
  predicate: (frame: LoopbackFrame) => boolean
  resolve: (frame: LoopbackFrame) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class LoopbackServer {
  readonly frames: LoopbackFrame[] = []
  readonly connections: LoopbackConnection[] = []
  private readonly waiters = new Set<Waiter>()
  private nextConnectionId = 1

  private constructor(private readonly wss: WebSocketServer) {
    wss.on('connection', (socket, request) => {
      const connection: LoopbackConnection = {
        id: this.nextConnectionId++,
        socket,
        headers: request.headers,
      }
      this.connections.push(connection)
      socket.on('message', (data) => this.record(connection.id, data))
    })
  }

  static async start(): Promise<LoopbackServer> {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await once(wss, 'listening')
    return new LoopbackServer(wss)
  }

  get url(): string {
    const address = this.wss.address()
    if (typeof address === 'string') return address
    if (address === null) throw new Error('loopback server is not listening')
    return `ws://127.0.0.1:${address.port}`
  }

  get latestConnection(): LoopbackConnection | undefined {
    return this.connections[this.connections.length - 1]
  }

  get latestSocket(): WebSocket | undefined {
    return this.latestConnection?.socket
  }

  /** Resolve on the first (historical or future) frame matching `predicate`. */
  waitForFrame(
    predicate: (frame: LoopbackFrame) => boolean,
    timeoutMs = 3_000,
  ): Promise<LoopbackFrame> {
    const existing = this.frames.find(predicate)
    if (existing !== undefined) return Promise.resolve(existing)

    return new Promise<LoopbackFrame>((resolve, reject) => {
      const waiter: Waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters.delete(waiter)
          reject(
            new Error(
              `timed out waiting for frame; received: ${JSON.stringify(this.frames.map((entry) => entry.frame))}`,
            ),
          )
        }, timeoutMs),
      }
      this.waiters.add(waiter)
    })
  }

  async waitForConnection(count = 1, timeoutMs = 3_000): Promise<LoopbackConnection> {
    const deadline = Date.now() + timeoutMs
    while (this.connections.length < count) {
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for connection #${count}`)
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const connection = this.connections[count - 1]
    if (connection === undefined) throw new Error(`connection #${count} disappeared`)
    return connection
  }

  /** Send a frame to a connection (default: the most recent one). */
  send(frame: unknown, connection?: LoopbackConnection): void {
    const target = connection ?? this.latestConnection
    if (target === undefined) throw new Error('no connection to send to')
    if (target.socket.readyState !== WebSocket.OPEN) {
      throw new Error(`connection #${target.id} is not open`)
    }
    target.socket.send(JSON.stringify(frame))
  }

  /** Force-drop a connection, as a network failure would. */
  disconnect(connection?: LoopbackConnection): void {
    const target = connection ?? this.latestConnection
    target?.socket.terminate()
  }

  async close(): Promise<void> {
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error('loopback server closed'))
    }
    this.waiters.clear()
    for (const connection of this.connections) connection.socket.terminate()
    await new Promise<void>((resolve) => this.wss.close(() => resolve()))
  }

  private record(connectionId: number, data: RawData): void {
    const raw = rawDataToString(data)
    let frame: Record<string, unknown>
    try {
      frame = JSON.parse(raw) as Record<string, unknown>
    } catch {
      frame = { __unparsed: raw }
    }
    const entry: LoopbackFrame = { connectionId, frame, raw }
    this.frames.push(entry)

    for (const waiter of [...this.waiters]) {
      if (!waiter.predicate(entry)) continue
      this.waiters.delete(waiter)
      clearTimeout(waiter.timer)
      waiter.resolve(entry)
    }
  }
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  return Buffer.from(data).toString('utf8')
}
