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
  waitFor,
} from './test-utils.js'

describe('device tools and removal', () => {
  it('persists hello.tools and exposes them in DeviceSummary', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        const response = await brokerHello(broker, {
          tools: { codex: false, claude: true },
          home: '/home/tester',
        })
        expect(response.ok).toBe(true)

        const devices = await waitFor(
          async () => {
            const list = await fetchDevices(test.gateway, cookie)
            return list.find(device => device.deviceId === credentials.deviceId && device.tools !== undefined)
          },
          { label: 'device tools in list' },
        )
        expect(devices.tools).toEqual({ codex: false, claude: true })
      } finally {
        broker.close()
      }

      // 离线后仍从持久化行下发 tools（不是仅内存连接态）。
      const offline = await waitFor(
        async () => {
          const list = await fetchDevices(test.gateway, cookie)
          const device = list.find(item => item.deviceId === credentials.deviceId)
          return device?.status === 'offline' ? device : undefined
        },
        { label: 'device offline' },
      )
      expect(offline.tools).toEqual({ codex: false, claude: true })
    } finally {
      await test.cleanup()
    }
  })

  it('removes a device: revokes credentials, disconnects, and pushes device.removed', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      const hello = await brokerHello(broker, { tools: { codex: true, claude: false } })
      expect(hello.ok).toBe(true)
      const ui = await connectUi(test.gateway, cookie)
      try {
        const response = await api(test.gateway, `/api/devices/${credentials.deviceId}`, {
          method: 'DELETE',
          cookie,
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ removed: true })

        const removedEvent = await ui.nextEvent('device.removed')
        expect(removedEvent.body).toEqual({ deviceId: credentials.deviceId })

        expect(await fetchDevices(test.gateway, cookie)).toEqual([])
        await broker.waitClose(2000)

        // 凭据已吊销：旧 secret 不能再建立 broker 连接。
        await expect(connectBroker(test.gateway, credentials)).rejects.toThrow()

        const missing = await api(test.gateway, `/api/devices/${credentials.deviceId}`, {
          method: 'DELETE',
          cookie,
        })
        expect(missing.status).toBe(404)
      } finally {
        ui.close()
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('requires admin authentication and same-origin for removal', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)

      const unauthorized = await api(test.gateway, `/api/devices/${credentials.deviceId}`, {
        method: 'DELETE',
      })
      expect(unauthorized.status).toBe(401)

      const crossOrigin = await api(test.gateway, `/api/devices/${credentials.deviceId}`, {
        method: 'DELETE',
        cookie,
        origin: 'http://evil.example',
      })
      expect(crossOrigin.status).toBe(403)
    } finally {
      await test.cleanup()
    }
  })
})
