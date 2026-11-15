import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  api,
  brokerHello,
  connectBroker,
  connectUi,
  enrollDevice,
  fetchDevices,
  loginCookie,
  startGateway,
  TEST_HOSTNAME,
  waitDeviceStatus,
  waitFor,
} from './test-utils.js'

const SESSION = {
  name: 's1',
  kind: 'shell',
  cwd: '/tmp',
  createdAt: '2026-11-15T00:00:00.000Z',
  pid: 4242,
  attachedClients: 0,
}

async function startExec(
  gateway: Parameters<typeof api>[0],
  cookie: string,
  deviceId: string,
  cmd = 'echo hi',
) {
  return api(gateway, `/api/devices/${deviceId}/exec`, {
    method: 'POST',
    cookie,
    body: { cmd },
  })
}

describe('broker connection lifecycle', () => {
  it('enrolls, connects, sends hello, and becomes online', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        const hello = await brokerHello(broker, {
          version: '1.2.3',
          hostname: TEST_HOSTNAME,
          os: 'linux',
          arch: 'x64',
        })
        expect(hello.ok).toBe(true)
        expect(hello.body.connGen).toBeGreaterThan(0)
        expect(hello.body.config.rev).toBe(0)
        expect(hello.body.config.params.heartbeatIntervalMs).toBe(5000)

        const device = await waitDeviceStatus(
          test.gateway,
          cookie,
          credentials.deviceId,
          'online',
        )
        expect(device.version).toBe('1.2.3')
        expect(device.hostname).toBe(TEST_HOSTNAME)
        expect(device.protocol).toBe(1)

        broker.sendRequest('hb-1', 'heartbeat', {
          metrics: {
            cpuLoad: { load1: 0.5, load5: 0.4, load15: 0.3 },
            mem: { totalBytes: 1000, usedBytes: 400 },
            disk: { totalBytes: 2000, usedBytes: 500 },
            uptimeSec: 123,
          },
        })
        await broker.nextResponse('hb-1')
        const withMetrics = await waitFor(
          async () => {
            const devices = await fetchDevices(test.gateway, cookie)
            const found = devices.find(item => item.deviceId === credentials.deviceId)
            return found?.metrics === undefined ? undefined : found
          },
          { label: 'metrics' },
        )
        expect(withMetrics.metrics.mem.usedBytes).toBe(400)
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('persists hello.home and keeps exposing it after the device goes offline', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(broker, { home: '/home/test' })
        const online = await waitDeviceStatus(
          test.gateway,
          cookie,
          credentials.deviceId,
          'online',
        )
        expect(online.home).toBe('/home/test')
      } finally {
        broker.close()
      }
      const offline = await waitDeviceStatus(
        test.gateway,
        cookie,
        credentials.deviceId,
        'offline',
      )
      expect(offline.home).toBe('/home/test')
    } finally {
      await test.cleanup()
    }
  })

  it('rejects a protocol version outside the supported range', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        broker.sendRequest('hello-x', 'hello', {
          protocol: 99,
          version: '0.1.0',
          hostname: TEST_HOSTNAME,
          os: 'linux',
          arch: 'x64',
        })
        const response = await broker.nextResponse('hello-x')
        expect(response.ok).toBe(false)
        expect(response.error.code).toBe('PROTOCOL_UNSUPPORTED')
        expect(await broker.waitClose()).toBe(4003)
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('marks the device offline after the heartbeat timeout', async () => {
    const test = await startGateway({
      config: { onlineTimeoutMs: 150, heartbeatIntervalMs: 50 },
      timeouts: { heartbeatCheckIntervalMs: 20 },
    })
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(broker)
        await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'online')
        expect(await broker.waitClose(2000)).toBe(4000)
        await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'offline')
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('kicks the old connection on reconnect and fails its pending request', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const ui = await connectUi(test.gateway, cookie)
      const first = await connectBroker(test.gateway, credentials)
      try {
        const firstHello = await brokerHello(first)

        ui.sendRequest('open-1', 'term.open', {
          deviceId: credentials.deviceId,
          session: 's1',
          cols: 80,
          rows: 24,
        })
        const termOpen = await first.nextRequest('term.open')
        first.sendResponse(termOpen.id, {})
        const openResponse = await ui.nextResponse('open-1')
        const channel = openResponse.body.channel as number

        // 不回复 exec.start，让请求挂在旧连接上。
        const execPromise = startExec(test.gateway, cookie, credentials.deviceId)
        await first.nextRequest('exec.start')

        const second = await connectBroker(test.gateway, credentials)
        try {
          const secondHello = await brokerHello(second)
          expect(secondHello.body.connGen).not.toBe(firstHello.body.connGen)
          expect(await first.waitClose()).toBe(4001)

          const execResponse = await execPromise
          expect(execResponse.status).toBe(409)
          const execBody = (await execResponse.json()) as { error: { code: string } }
          expect(execBody.error.code).toBe('BROKER_DISCONNECTED')

          const closed = await ui.nextEvent('term.closed')
          expect(closed.body.channel).toBe(channel)
          expect(closed.body.reason).toBe('broker_offline')
        } finally {
          second.close()
        }
      } finally {
        first.close()
        ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('fails pending requests, in-flight exec, and channels when the broker disconnects', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const ui = await connectUi(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(broker)

        ui.sendRequest('open-1', 'term.open', {
          deviceId: credentials.deviceId,
          session: 's1',
          cols: 80,
          rows: 24,
        })
        const termOpen = await broker.nextRequest('term.open')
        broker.sendResponse(termOpen.id, {})
        const channel = (await ui.nextResponse('open-1')).body.channel as number

        const execPromise = startExec(test.gateway, cookie, credentials.deviceId)
        const execStart = await broker.nextRequest('exec.start')
        broker.sendResponse(execStart.id, { execId: execStart.body.execId })
        const execResponse = await execPromise
        expect(execResponse.status).toBe(200)
        const execId = ((await execResponse.json()) as { execId: string }).execId

        broker.close()

        const exit = await ui.nextEvent('exec.exit')
        expect(exit.body.deviceId).toBe(credentials.deviceId)
        expect(exit.body.execId).toBe(execId)
        expect(exit.body.code).toBeNull()
        expect(exit.body.signal).toBeNull()
        expect(exit.body.reason).toBe('broker_offline')

        const closed = await ui.nextEvent('term.closed')
        expect(closed.body.channel).toBe(channel)
        expect(closed.body.reason).toBe('broker_offline')

        await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'offline')
      } finally {
        broker.close()
        ui.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})

describe('session REST forwarding', () => {
  it('forwards session.list / session.create / session.kill', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(broker)

        const listPromise = api(
          test.gateway,
          `/api/devices/${credentials.deviceId}/sessions`,
          { cookie },
        )
        const listReq = await broker.nextRequest('session.list')
        broker.sendResponse(listReq.id, { sessions: [SESSION] })
        const listResponse = await listPromise
        expect(listResponse.status).toBe(200)
        const listed = (await listResponse.json()) as { sessions: unknown[] }
        expect(listed.sessions).toHaveLength(1)

        const createPromise = api(
          test.gateway,
          `/api/devices/${credentials.deviceId}/sessions`,
          {
            method: 'POST',
            cookie,
            body: { kind: 'shell', cwd: '/tmp', name: 's1' },
          },
        )
        const createReq = await broker.nextRequest('session.create')
        broker.sendResponse(createReq.id, { session: SESSION })
        const createResponse = await createPromise
        expect(createResponse.status).toBe(200)
        expect(((await createResponse.json()) as { session: { name: string } }).session.name).toBe(
          's1',
        )

        const killPromise = api(
          test.gateway,
          `/api/devices/${credentials.deviceId}/sessions/s1`,
          { method: 'DELETE', cookie },
        )
        const killReq = await broker.nextRequest('session.kill')
        expect(killReq.body).toEqual({ name: 's1' })
        broker.sendResponse(killReq.id, {})
        const killResponse = await killPromise
        expect(killResponse.status).toBe(200)
        expect(await killResponse.json()).toEqual({ ok: true })
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})

describe('config push and reload', () => {
  it('pushes config.update, records applied rev, and reloads config from disk', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(broker)

        const putPromise = api(test.gateway, '/api/config', {
          method: 'PUT',
          cookie,
          body: { params: { heartbeatIntervalMs: 1234 } },
        })
        const update = await broker.nextRequest('config.update')
        expect(update.body.rev).toBe(1)
        expect(update.body.params.heartbeatIntervalMs).toBe(1234)
        broker.sendResponse(update.id, {})
        broker.sendEvent('config.applied', { rev: 1 })

        const putResponse = await putPromise
        expect(putResponse.status).toBe(200)
        expect(((await putResponse.json()) as { rev: number }).rev).toBe(1)

        const device = await waitFor(
          async () => {
            const devices = await fetchDevices(test.gateway, cookie)
            const found = devices.find(item => item.deviceId === credentials.deviceId)
            return found?.configRev === undefined ? undefined : found
          },
          { label: 'configRev applied' },
        )
        expect(device.configRev).toBe(1)

        writeFileSync(
          join(test.root, 'state', 'config.json'),
          `${JSON.stringify({ rev: 9, params: { heartbeatIntervalMs: 4321 } }, null, 2)}\n`,
        )
        const reloadPromise = api(test.gateway, '/api/config/reload', {
          method: 'POST',
          cookie,
        })
        const reloadUpdate = await broker.nextRequest('config.update')
        expect(reloadUpdate.body.rev).toBe(9)
        expect(reloadUpdate.body.params.heartbeatIntervalMs).toBe(4321)
        broker.sendResponse(reloadUpdate.id, {})

        const reloadResponse = await reloadPromise
        expect(reloadResponse.status).toBe(200)
        expect(((await reloadResponse.json()) as { rev: number }).rev).toBe(9)

        const getConfig = await api(test.gateway, '/api/config', { cookie })
        expect(((await getConfig.json()) as { rev: number }).rev).toBe(9)
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})
