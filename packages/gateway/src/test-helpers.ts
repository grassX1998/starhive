/**
 * Test helpers (not exported from the package entry).
 */

import { createServer as createNetServer, connect, type Server, type Socket } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  gatewayConfigSchema,
  gatewayListenerSchema,
  type GatewayConfig,
  type GatewayLimits,
  type GatewayListener,
  type GatewayService,
} from '@starhive/contracts'
import { createMemoryLogger, type RelayLogEvent } from './logger.js'
import { GatewayRelay, type GatewayRelayOptions } from './relay.js'

export interface TestServer {
  server: Server
  port: number
  host: string
  close(): Promise<void>
}

export async function startTcpServer(
  onSocket: (socket: Socket) => void,
  options: { port?: number } = {},
): Promise<TestServer> {
  const sockets = new Set<Socket>()
  const server = createNetServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    onSocket(socket)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (typeof address !== 'object' || address === null) throw new Error('missing server address')
  return {
    server,
    port: address.port,
    host: '127.0.0.1',
    async close() {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/** Echo backend used by transparency tests. */
export async function startEchoServer(): Promise<TestServer> {
  return startTcpServer((socket) => {
    socket.on('data', (chunk) => socket.write(chunk))
    socket.on('end', () => socket.end())
    socket.on('error', () => undefined)
  })
}

export async function getFreePort(): Promise<number> {
  const server = createNetServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (typeof address !== 'object' || address === null) throw new Error('missing server address')
  const port = address.port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

export function makeListener(
  overrides: Partial<GatewayListener> & Pick<GatewayListener, 'port' | 'target'>,
): GatewayListener {
  const listener: GatewayListener = {
    bind: '127.0.0.1',
    routeId: 'route_test',
    service: 'mtls',
    ...overrides,
  }
  return gatewayListenerSchema.parse(listener)
}

export const DEFAULT_TEST_LIMITS: GatewayLimits = {
  maxConnections: 16,
  perConnectionBufferBytes: 256 * 1024,
  totalBufferBytes: 1024 * 1024,
}

export function makeConfig(
  listeners: GatewayListener[],
  limits: Partial<GatewayLimits> = {},
): GatewayConfig {
  return gatewayConfigSchema.parse({
    schemaVersion: 1,
    gatewayId: 'gw_test',
    listeners,
    limits: { ...DEFAULT_TEST_LIMITS, ...limits },
  })
}

export interface TestRelay {
  relay: GatewayRelay
  config: GatewayConfig
  port: number
  events: RelayLogEvent[]
  close(): Promise<void>
}

/** Start a one-listener relay whose target is `backendPort`. */
export async function startTestRelay(
  backendPort: number,
  options: {
    service?: GatewayService
    listenerPort?: number
    limits?: Partial<GatewayLimits>
    relay?: GatewayRelayOptions
    routeId?: string
  } = {},
): Promise<TestRelay> {
  const port = options.listenerPort ?? (await getFreePort())
  const config = makeConfig(
    [
      makeListener({
        port,
        routeId: options.routeId ?? 'route_test',
        service: options.service ?? 'mtls',
        target: { host: '127.0.0.1', port: backendPort },
      }),
    ],
    options.limits,
  )
  const { logger, events } = createMemoryLogger()
  const relay = new GatewayRelay(config, { ...options.relay, logger })
  await relay.start()
  return {
    relay,
    config,
    port,
    events,
    async close() {
      await relay.stop()
    },
  }
}

/** Connect a client and buffer all response bytes until both sides finish. */
export async function exchange(
  port: number,
  payload: Buffer,
  options: { halfClose?: boolean; timeoutMs?: number } = {},
): Promise<Buffer> {
  const socket = connect({ host: '127.0.0.1', port, allowHalfOpen: true })
  const chunks: Buffer[] = []
  socket.on('data', (chunk) => chunks.push(chunk))
  socket.on('error', () => undefined)
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  for (let offset = 0; offset < payload.length; offset += 64 * 1024) {
    const chunk = payload.subarray(offset, offset + 64 * 1024)
    if (!socket.write(chunk)) await new Promise<void>((resolve) => socket.once('drain', resolve))
  }
  if (options.halfClose !== false) socket.end()
  await Promise.race([
    new Promise<void>((resolve) => socket.once('end', resolve)),
    new Promise<void>((_, reject) =>
      setTimeout(() => reject(new Error('exchange timed out waiting for end')), options.timeoutMs ?? 10_000),
    ),
  ])
  socket.destroy()
  return Buffer.concat(chunks)
}

export async function waitFor(
  predicate: () => boolean,
  description: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${description}`)
}

/**
 * Resolve when the peer is gone: `close`, `end` or `error`. Test sockets are
 * created with `allowHalfOpen: true` so a FIN alone emits `end`, not `close`.
 */
export function waitPeerGone(socket: NodeJS.EventEmitter & { destroyed?: boolean }): Promise<void> {
  return new Promise((resolve) => {
    if (socket.destroyed) {
      resolve()
      return
    }
    const done = (): void => resolve()
    socket.once('close', done)
    socket.once('end', done)
    socket.once('error', done)
  })
}

export async function makeTempHome(prefix = 'starhive-gateway-test-'): Promise<{
  dir: string
  cleanup(): Promise<void>
}> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  return {
    dir,
    async cleanup() {
      await rm(dir, { recursive: true, force: true })
    },
  }
}

export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
