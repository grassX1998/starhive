import { randomBytes, createHash } from 'node:crypto'
import { once } from 'node:events'
import { connect, type Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { GatewayRelay } from './relay.js'
import { createMemoryLogger } from './logger.js'
import {
  exchange,
  getFreePort,
  makeConfig,
  makeListener,
  startEchoServer,
  startTcpServer,
  startTestRelay,
  waitFor,
  waitPeerGone,
  withTimeout,
} from './test-helpers.js'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function deferredCleanup(...fns: Array<() => Promise<void>>): void {
  cleanups.push(...fns)
}

function connectClient(port: number): Socket {
  const socket = connect({ host: '127.0.0.1', port, allowHalfOpen: true })
  socket.on('error', () => undefined)
  return socket
}

describe('transparent byte relay', () => {
  it('streams a large payload byte-for-byte and logs metadata only', async () => {
    const backend = await startEchoServer()
    const relay = await startTestRelay(backend.port)
    deferredCleanup(relay.close, backend.close)

    const canary = 'STARHIVE_TRAFFIC_CANARY_7f3c9a'
    const payload = Buffer.concat([Buffer.from(canary, 'utf8'), randomBytes(4 * 1024 * 1024)])
    const echoed = await exchange(relay.port, payload)

    expect(echoed.length).toBe(payload.length)
    expect(echoed.equals(payload)).toBe(true)

    const snapshot = relay.relay.snapshot()
    expect(snapshot.totals.bytesIn).toBe(payload.length)
    expect(snapshot.totals.bytesOut).toBe(payload.length)
    expect(snapshot.totals.errors).toBe(0)
    expect(JSON.stringify(relay.events)).not.toContain(canary)
    expect(relay.events.some((event) => event.event === 'connection-close')).toBe(true)
  })

  it('propagates half-close so the backend can answer after the client FIN', async () => {
    const received: Buffer[] = []
    const backend = await startTcpServer((socket) => {
      socket.on('data', (chunk) => received.push(chunk))
      socket.on('end', () => {
        const body = Buffer.concat(received)
        socket.end(`response:${body.length}:${createHash('sha256').update(body).digest('hex')}`)
      })
      socket.on('error', () => undefined)
    })
    const relay = await startTestRelay(backend.port)
    deferredCleanup(relay.close, backend.close)

    const payload = Buffer.from('half-close request', 'utf8')
    const response = await exchange(relay.port, payload)
    const expected = `response:${payload.length}:${createHash('sha256').update(payload).digest('hex')}`
    expect(response.toString('utf8')).toBe(expected)
  })

  it('tears down the backend leg on an abrupt client reset', async () => {
    const backendSockets: Socket[] = []
    const backend = await startTcpServer((socket) => {
      backendSockets.push(socket)
      socket.on('data', () => undefined)
      socket.on('error', () => undefined)
    })
    const relay = await startTestRelay(backend.port)
    deferredCleanup(relay.close, backend.close)

    const client = connectClient(relay.port)
    await once(client, 'connect')
    client.write('partial')
    await waitFor(() => backendSockets.length === 1, 'backend connection')
    const backendSocket = backendSockets[0]!
    const backendClosed = waitPeerGone(backendSocket)
    client.resetAndDestroy()
    await withTimeout(backendClosed, 3_000, 'backend leg close')
    await waitFor(() => relay.relay.snapshot().totals.active === 0, 'relay active count to drop')

    const listener = relay.relay.snapshot().listeners[0]!
    expect(listener.errorCounts.PEER_RESET).toBe(1)
  })

  it('closes only the affected connection when the backend is unreachable, then recovers after restart', async () => {
    const backendPort = await getFreePort()
    const relay = await startTestRelay(backendPort)
    deferredCleanup(relay.close)

    const failing = connectClient(relay.port)
    await withTimeout(waitPeerGone(failing), 3_000, 'unreachable backend close')
    failing.destroy()
    expect(relay.relay.snapshot().listeners[0]!.errorCounts.BACKEND_UNREACHABLE).toBe(1)

    const backend = await startTcpServer(
      (socket) => {
        socket.on('data', (chunk) => socket.write(chunk))
        socket.on('end', () => socket.end())
        socket.on('error', () => undefined)
      },
      { port: backendPort },
    )
    deferredCleanup(backend.close)

    const echoed = await exchange(relay.port, Buffer.from('recovered'))
    expect(echoed.toString('utf8')).toBe('recovered')
    expect(relay.relay.snapshot().totals.errors).toBe(1)
  })

  it('applies service-specific idle timeouts (bootstrap short, mtls tolerant)', async () => {
    const bootstrapBackend = await startEchoServer()
    const mtlsBackend = await startEchoServer()
    const bootstrapPort = await getFreePort()
    const mtlsPort = await getFreePort()
    const { logger } = createMemoryLogger()
    const config = makeConfig([
      makeListener({
        port: bootstrapPort,
        routeId: 'route_boot',
        service: 'bootstrap',
        target: { host: '127.0.0.1', port: bootstrapBackend.port },
      }),
      makeListener({
        port: mtlsPort,
        routeId: 'route_mtls',
        service: 'mtls',
        target: { host: '127.0.0.1', port: mtlsBackend.port },
      }),
    ])
    const relay = new GatewayRelay(config, { logger, idleTimeouts: { bootstrap: 80, mtls: 600 } })
    await relay.start()
    deferredCleanup(() => relay.stop(), bootstrapBackend.close, mtlsBackend.close)

    const bootstrapClient = connectClient(bootstrapPort)
    await withTimeout(waitPeerGone(bootstrapClient), 3_000, 'bootstrap idle close')
    bootstrapClient.destroy()

    const mtlsClient = connectClient(mtlsPort)
    await once(mtlsClient, 'connect')
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(mtlsClient.destroyed).toBe(false)
    mtlsClient.destroy()

    await waitFor(() => {
      const listener = relay.snapshot().listeners.find((entry) => entry.routeId === 'route_boot')
      return listener?.errorCounts.IDLE_TIMEOUT === 1
    }, 'bootstrap IDLE_TIMEOUT counter')
  })

  it('rejects connections above maxConnections and accepts again after one closes', async () => {
    const backend = await startEchoServer()
    const relay = await startTestRelay(backend.port, { limits: { maxConnections: 1 } })
    deferredCleanup(relay.close, backend.close)

    const first = connectClient(relay.port)
    await once(first, 'connect')
    await waitFor(() => relay.relay.snapshot().totals.active === 1, 'first connection active')

    const second = connectClient(relay.port)
    await withTimeout(waitPeerGone(second), 3_000, 'over-limit close')
    second.destroy()
    expect(relay.relay.snapshot().listeners[0]!.errorCounts.LIMIT_MAX_CONNECTIONS).toBe(1)

    first.destroy()
    await waitFor(() => relay.relay.snapshot().totals.active === 0, 'first connection release')

    const echoed = await exchange(relay.port, Buffer.from('after-limit'))
    expect(echoed.toString('utf8')).toBe('after-limit')
  })

  it('stop() disconnects every active relay connection and closes the listener', async () => {
    const backend = await startEchoServer()
    const relay = await startTestRelay(backend.port)
    deferredCleanup(relay.close, backend.close)

    const client = connectClient(relay.port)
    await once(client, 'connect')
    client.write('in-flight')
    await waitFor(() => relay.relay.snapshot().totals.active === 1, 'active connection')

    const closed = waitPeerGone(client)
    await relay.relay.stop()
    await withTimeout(closed, 3_000, 'client close on relay stop')
    client.destroy()
    expect(relay.relay.snapshot().started).toBe(false)
    const stopped = relay.events.find(
      (event) => event.event === 'connection-close' && event.code === 'RELAY_STOPPED',
    )
    expect(stopped).toBeDefined()

    const refused = connectClient(relay.port)
    const refusal = await Promise.race([
      new Promise<'error'>((resolve) => refused.once('error', () => resolve('error'))),
      new Promise<'close'>((resolve) => refused.once('close', () => resolve('close'))),
    ])
    expect(refusal).toBe('error')
  })
})
