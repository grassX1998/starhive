import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { connect, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { startTcpServer, startTestRelay, waitFor, withTimeout } from './test-helpers.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/**
 * Backend that stops reading for a while (simulating a slow receiver), then
 * echoes everything back. The pause is long enough that the relay must apply
 * backpressure instead of queueing the whole payload in memory.
 */
async function startSlowEchoServer(pauseMs: number): Promise<{
  port: number
  close(): Promise<void>
}> {
  const server = await startTcpServer((socket) => {
    socket.pause()
    socket.on('error', () => undefined)
    setTimeout(() => {
      socket.on('data', (chunk) => socket.write(chunk))
      socket.on('end', () => socket.end())
      socket.resume()
    }, pauseMs)
  })
  cleanups.push(server.close)
  return { port: server.port, close: server.close }
}

function connectClient(port: number, onData: (chunk: Buffer) => void): Socket {
  const socket = connect({ host: '127.0.0.1', port, allowHalfOpen: true })
  socket.on('data', onData)
  socket.on('error', () => undefined)
  return socket
}

describe('relay buffer limits', () => {
  it('bounds buffered bytes with backpressure and still delivers 8 MiB intact', async () => {
    const backend = await startSlowEchoServer(700)
    const relay = await startTestRelay(backend.port, {
      limits: {
        maxConnections: 4,
        perConnectionBufferBytes: 4096,
        totalBufferBytes: 4096,
      },
    })
    cleanups.push(relay.close)

    const chunks: Buffer[] = []
    const client = connectClient(relay.port, (chunk) => chunks.push(chunk))
    await once(client, 'connect')

    const payload = randomBytes(8 * 1024 * 1024)
    const sending = (async () => {
      for (let offset = 0; offset < payload.length; offset += 64 * 1024) {
        const chunk = payload.subarray(offset, offset + 64 * 1024)
        if (!client.write(chunk)) await once(client, 'drain')
      }
      client.end()
    })()

    await waitFor(
      () => relay.events.some((event) => event.code === 'LIMIT_BUFFER'),
      'LIMIT_BUFFER metadata event',
      8_000,
    )
    const during = relay.relay.snapshot()
    // The stream-level buffer must stay far below the 8 MiB payload.
    expect(during.bufferedBytes).toBeLessThan(1024 * 1024)
    expect(during.totals.active).toBe(1)

    await sending
    await withTimeout(once(client, 'end'), 20_000, 'echo end after slow receiver resumes')
    client.destroy()

    const echoed = Buffer.concat(chunks)
    expect(echoed.length).toBe(payload.length)
    expect(echoed.equals(payload)).toBe(true)
    expect(relay.relay.snapshot().totals.errors).toBe(0)
  })

  it('keeps the aggregate buffer bounded with two slow senders', async () => {
    const backend = await startSlowEchoServer(700)
    const relay = await startTestRelay(backend.port, {
      limits: {
        maxConnections: 4,
        perConnectionBufferBytes: 8192,
        totalBufferBytes: 8192,
      },
    })
    cleanups.push(relay.close)

    const payload = randomBytes(6 * 1024 * 1024)
    const startSender = async (): Promise<{ sent: Promise<void>; chunks: Buffer[] }> => {
      const chunks: Buffer[] = []
      const client = connectClient(relay.port, (chunk) => chunks.push(chunk))
      await once(client, 'connect')
      const sent = (async () => {
        for (let offset = 0; offset < payload.length; offset += 64 * 1024) {
          const chunk = payload.subarray(offset, offset + 64 * 1024)
          if (!client.write(chunk)) await once(client, 'drain')
        }
        client.end()
        await withTimeout(once(client, 'end'), 20_000, 'sender end')
        client.destroy()
      })()
      return { sent, chunks }
    }

    const first = await startSender()
    const second = await startSender()
    await waitFor(
      () => relay.events.filter((event) => event.code === 'LIMIT_BUFFER').length >= 2,
      'LIMIT_BUFFER for both connections',
      10_000,
    )
    const during = relay.relay.snapshot()
    expect(during.bufferedBytes).toBeLessThan(4 * 1024 * 1024)

    await Promise.all([first.sent, second.sent])
    for (const result of [first, second]) {
      const received = Buffer.concat(result.chunks)
      expect(received.length).toBe(payload.length)
      expect(received.equals(payload)).toBe(true)
    }
  })
})
