import { describe, expect, it } from 'vitest'

import { BROKER_FEATURES, FEATURE_HEADER } from '@starhive/protocol'

import { emptyAgentConfig } from './agentConfigStore.js'
import {
  api,
  brokerHello,
  connectBroker,
  connectUi,
  enrollDevice,
  fetchDevices,
  loginCookie,
  startGateway,
  waitDeviceStatus,
} from './test-utils.js'

const ENGINES = {
  claude: { status: 'ready', activeVersion: '2.1.330' },
  codex: { status: 'missing' },
  opencode: { status: 'installing', targetVersion: '2.2.1', progress: 0.4 },
} as const

function enginesHeader(): Record<string, string> {
  return { [FEATURE_HEADER]: 'engines.v1' }
}

describe('broker feature negotiation', () => {
  it('echoes the negotiated intersection in the 101 response header', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, [
        'engines.v1',
        'unknown.feature',
      ])
      try {
        expect(broker.upgradeHeaders[FEATURE_HEADER]).toBe('engines.v1')
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('keeps old brokers unnegotiated when they send no feature header', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        expect(broker.upgradeHeaders[FEATURE_HEADER]).toBeUndefined()
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('ignores engines reported by a broker that did not negotiate engines.v1', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        // 旧 broker 不应发 engines；即便发了，gateway 也不读新字段。
        await brokerHello(broker, { protocol: 2, caps: ['fs'], engines: ENGINES })
        await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'online')

        const devices = await fetchDevices(test.gateway, cookie)
        expect(devices[0].engines).toBeUndefined()
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('persists negotiated engines and exposes them only behind engines.v1', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, ['engines.v1', 'chat.v2'])
      try {
        await brokerHello(broker, { protocol: 2, caps: ['fs', 'git', 'chat'], engines: ENGINES })
        await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'online')

        const withFeature = await api(test.gateway, '/api/devices', {
          cookie,
          headers: enginesHeader(),
        })
        const withBody = (await withFeature.json()) as { devices: any[] }
        expect(withBody.devices[0].engines).toEqual(ENGINES)

        const withoutFeature = await api(test.gateway, '/api/devices', { cookie })
        const withoutBody = (await withoutFeature.json()) as { devices: any[] }
        expect(withoutBody.devices[0].engines).toBeUndefined()
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('refuses to send agentConfig ops to an unnegotiated broker', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(broker)
        const config = emptyAgentConfig()
        const put = await api(test.gateway, '/api/agent-config', {
          method: 'PUT',
          cookie,
          body: { rev: 0, config },
        })
        expect(put.status).toBe(200)
        await expect(broker.nextRequest('agentConfig.apply', 150)).rejects.toThrow(/timed out/)
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('rejects all known features only when both sides agree', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, [...BROKER_FEATURES])
      try {
        expect(broker.upgradeHeaders[FEATURE_HEADER]).toBe(BROKER_FEATURES.join(','))
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})

describe('UI feature projection', () => {
  it('projects devices and device.status to legacy shape without engines.v1', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, ['engines.v1'])
      const legacyUi = await connectUi(test.gateway, cookie)
      const newUi = await connectUi(test.gateway, cookie, test.gateway.url, ['engines.v1'])
      try {
        await brokerHello(broker, { protocol: 2, caps: ['fs'], engines: ENGINES })
        await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'online')

        legacyUi.sendRequest('legacy-sub', 'devices.subscribe', {})
        const legacy = await legacyUi.nextResponse('legacy-sub')
        expect(legacy.body.devices[0].engines).toBeUndefined()

        newUi.sendRequest('new-sub', 'devices.subscribe', {})
        const fresh = await newUi.nextResponse('new-sub')
        expect(fresh.body.devices[0].engines).toEqual(ENGINES)

        // 触发一次 device.status（heartbeat 会重算摘要）。
        broker.sendRequest('hb-1', 'heartbeat', {
          metrics: {
            cpuLoad: { load1: 0.1, load5: 0.1, load15: 0.1 },
            mem: { totalBytes: 1, usedBytes: 1 },
            disk: { totalBytes: 1, usedBytes: 1 },
            uptimeSec: 1,
          },
          engines: ENGINES,
        })
        await broker.nextResponse('hb-1')
        const legacyStatus = await legacyUi.nextEvent('device.status')
        expect(legacyStatus.body.device.engines).toBeUndefined()
        const newStatus = await newUi.nextEvent('device.status')
        expect(newStatus.body.device.engines).toEqual(ENGINES)
      } finally {
        broker.close()
        legacyUi.close()
        newUi.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('sends new UI events only to connections that negotiated their feature', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, [
        'chat.v2',
        'agentConfig.v1',
        'engines.v1',
      ])
      const legacyUi = await connectUi(test.gateway, cookie)
      const newUi = await connectUi(test.gateway, cookie, test.gateway.url, [
        'chat.v2',
        'agentConfig.v1',
        'engines.v1',
      ])
      try {
        await brokerHello(broker, { protocol: 2, caps: ['fs', 'chat'] })

        // chats.changed：只有新连接接收。
        newUi.sendRequest('create', 'chat.create', {
          deviceId: credentials.deviceId,
          engine: 'claude',
          cwd: '/repo',
        })
        const createReq = await broker.nextRequest('chat.create')
        broker.sendResponse(createReq.id, { chatId: 'abcdef012345' })
        await newUi.nextResponse('create')
        expect((await newUi.nextEvent('chats.changed')).body).toEqual({
          deviceId: credentials.deviceId,
        })
        await expect(legacyUi.nextEvent('chats.changed', 150)).rejects.toThrow(/timed out/)

        // engines.status：只有新连接接收。
        broker.sendEvent('engines.status', { engines: ENGINES })
        expect((await newUi.nextEvent('engines.status')).body).toEqual({
          deviceId: credentials.deviceId,
          engines: ENGINES,
        })
        await expect(legacyUi.nextEvent('engines.status', 150)).rejects.toThrow(/timed out/)
        // auto 策略会对缺失的 codex 下发 ensure；应答避免请求悬挂。
        const ensure = await broker.nextRequest('engines.ensure')
        broker.sendResponse(ensure.id, {})

        // agentConfig.changed：PUT 配置后只有新连接接收。
        const put = await api(test.gateway, '/api/agent-config', {
          method: 'PUT',
          cookie,
          body: { rev: 0, config: emptyAgentConfig() },
        })
        expect(put.status).toBe(200)
        expect((await newUi.nextEvent('agentConfig.changed')).body).toEqual({ rev: 1 })
        await expect(legacyUi.nextEvent('agentConfig.changed', 150)).rejects.toThrow(/timed out/)
        const apply = await broker.nextRequest('agentConfig.apply')
        broker.sendResponse(apply.id, {})
      } finally {
        broker.close()
        legacyUi.close()
        newUi.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})
