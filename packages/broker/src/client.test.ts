import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { PROTOCOL_VERSION, type ProtocolError } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { enrollDevice } from './enroll.js'
import { FakeGateway } from './fake-gateway.js'
import { createBroker, expandHomeCwd, type Broker, type ReadyInfo } from './index.js'
import { silentLogger } from './log.js'
import {
  disposeTmuxServer,
  isProcessGroupAlive,
  shellQuote,
  uniqueTmuxSocket,
  waitFor,
} from './test-helpers.js'

interface Context {
  gateway: FakeGateway
  root: string
  tmuxSocket: string
  readyInfos: ReadyInfo[]
}

const brokers: Broker[] = []
const gateways: FakeGateway[] = []
const roots: string[] = []
const sockets: string[] = []

async function setup(): Promise<Context> {
  const gateway = new FakeGateway()
  gateways.push(gateway)
  gateway.helloConfig = { rev: 4, params: { heartbeatIntervalMs: 60_000 } }
  const url = await gateway.start()

  const root = await mkdtemp(join(tmpdir(), 'starhive-broker-client-'))
  roots.push(root)
  const tmuxSocket = uniqueTmuxSocket()
  sockets.push(tmuxSocket)
  await enrollDevice({ gatewayUrl: url, token: gateway.token, root })

  return { gateway, root, tmuxSocket, readyInfos: [] }
}

function startBroker(context: Context, overrides: Parameters<typeof createBroker>[0] = {}): Broker {
  const { timeouts: overrideTimeouts, onReady: overrideOnReady, ...rest } = overrides
  const broker = createBroker({
    root: context.root,
    tmuxSocket: context.tmuxSocket,
    logger: silentLogger,
    ...rest,
    timeouts: {
      reconnectMinMs: 60,
      reconnectMaxMs: 500,
      requestTimeoutMs: 1_000,
      ...overrideTimeouts,
    },
    onReady: info => {
      context.readyInfos.push(info)
      overrideOnReady?.(info)
    },
  })
  brokers.push(broker)
  return broker
}

afterEach(async () => {
  for (const broker of brokers.splice(0)) await broker.stop().catch(() => undefined)
  for (const gateway of gateways.splice(0)) await gateway.stop().catch(() => undefined)
  for (const socket of sockets.splice(0)) await disposeTmuxServer(socket)
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('session cwd expansion', () => {
  it('expands ~ and ~/... but leaves ~user untouched', () => {
    expect(expandHomeCwd('~', '/home/test')).toBe('/home/test')
    expect(expandHomeCwd('~/projects/starhive', '/home/test')).toBe(
      '/home/test/projects/starhive',
    )
    expect(expandHomeCwd('~other/x', '/home/test')).toBe('~other/x')
    expect(expandHomeCwd('/tmp', '/home/test')).toBe('/tmp')
  })
})

describe('BrokerClient', () => {
  it('hello 被接受后触发 ready；config.update 改变心跳周期并回 config.applied', async () => {
    const context = await setup()
    const broker = startBroker(context)
    await broker.start()

    const connection = await context.gateway.waitForConnection()
    const hello = await connection.waitForHello()

    expect(hello.protocol).toBe(PROTOCOL_VERSION)
    expect(hello.version.length).toBeGreaterThan(0)
    expect(hello.hostname.length).toBeGreaterThan(0)
    expect(hello.os.length).toBeGreaterThan(0)
    expect(hello.arch.length).toBeGreaterThan(0)
    expect(hello.home).toBe(homedir())

    await waitFor(() => context.readyInfos[0], 2_000, 'ready callback')
    expect(context.readyInfos[0]).toEqual({ connGen: 1, configRev: 4 })
    await connection.waitForEvent(
      'config.applied',
      frame => frame.op === 'config.applied' && frame.body.rev === 4,
    )
    expect(connection.heartbeatBodies).toHaveLength(0)

    await connection.request('config.update', { rev: 5, params: { heartbeatIntervalMs: 80 } })
    await connection.waitForEvent(
      'config.applied',
      frame => frame.op === 'config.applied' && frame.body.rev === 5,
    )
    await connection.waitForHeartbeats(3, 2_000)

    const first = connection.heartbeatBodies[0]
    expect(first).toBeDefined()
    expect(first?.metrics.cpuLoad.load1).toBeGreaterThanOrEqual(0)
    expect(first?.metrics.mem.totalBytes).toBeGreaterThan(0)
    expect(first?.metrics.mem.usedBytes).toBeGreaterThanOrEqual(0)
    expect(first?.metrics.disk.totalBytes).toBeGreaterThanOrEqual(0)
    expect(first?.metrics.uptimeSec).toBeGreaterThanOrEqual(0)

    const times = connection.heartbeatTimes.slice(0, 3)
    for (let index = 1; index < times.length; index += 1) {
      const gap = (times[index] as number) - (times[index - 1] as number)
      expect(gap).toBeGreaterThanOrEqual(40)
      expect(gap).toBeLessThan(1_000)
    }
  })

  it('断线后按指数退避重连并重新发 hello', async () => {
    const context = await setup()
    context.gateway.helloConfig = { rev: 1, params: { heartbeatIntervalMs: 60_000 } }
    const broker = startBroker(context, {
      timeouts: { reconnectMinMs: 120, reconnectMaxMs: 120, requestTimeoutMs: 1_000 },
      random: () => 0.5,
    })
    await broker.start()

    const first = await context.gateway.waitForConnection(0)
    await first.waitForHello()

    const closedAt = Date.now()
    first.close()
    const second = await context.gateway.waitForConnection(1, 3_000)
    await second.waitForHello()
    const elapsed = Date.now() - closedAt

    expect(elapsed).toBeGreaterThanOrEqual(110)
    expect(broker.deviceId).toBe(context.gateway.deviceId)
  })

  it('WS 断开时按进程组杀掉进行中的 exec', async () => {
    const context = await setup()
    const broker = startBroker(context, {
      timeouts: {
        reconnectMinMs: 60_000,
        reconnectMaxMs: 60_000,
        requestTimeoutMs: 2_000,
        execKillGraceMs: 50,
      },
    })
    await broker.start()

    const connection = await context.gateway.waitForConnection()
    await connection.waitForHello()

    const pgidFile = join(context.root, 'exec.pgid')
    await connection.request('exec.start', {
      execId: 'sleep-30',
      cmd: `echo $$ > ${shellQuote(pgidFile)}; exec sleep 30`,
    })

    const pgid = await waitFor(
      async () => {
        try {
          const parsed = Number.parseInt((await readFile(pgidFile, 'utf8')).trim(), 10)
          return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
        } catch {
          return undefined
        }
      },
      2_000,
      'exec pgid file',
    )
    expect(isProcessGroupAlive(pgid)).toBe(true)

    connection.terminate()
    await waitFor(() => !isProcessGroupAlive(pgid), 3_000, 'exec process group exit')
  })

  it('PROTOCOL_UNSUPPORTED 触发长退避并回调（供 launcher 判定回滚）', async () => {
    const context = await setup()
    context.gateway.rejectHello('PROTOCOL_UNSUPPORTED', 'protocol out of range')
    const rejected: ProtocolError[] = []
    const broker = startBroker(context, {
      timeouts: {
        reconnectMinMs: 20,
        reconnectMaxMs: 500,
        handshakeFatalBackoffMs: 180,
        requestTimeoutMs: 1_000,
      },
      random: () => 0.5,
      onHandshakeRejected: error => rejected.push(error),
    })
    await broker.start()

    const first = await context.gateway.waitForConnection(0)
    await first.waitForClose(2_000)
    await waitFor(() => rejected[0], 2_000, 'handshake rejection callback')
    expect(rejected[0]?.code).toBe('PROTOCOL_UNSUPPORTED')

    const closedAt = Date.now()
    const second = await context.gateway.waitForConnection(1, 3_000)
    await second.waitForHello()
    expect(Date.now() - closedAt).toBeGreaterThanOrEqual(150)
  })
})
