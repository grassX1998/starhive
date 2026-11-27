import { MAX_DEVICE_NAME_CHARS } from '@starhive/protocol'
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

  it('renames a device, persists across broker hello reconnects, broadcasts status, and resets to default', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      const hello = await brokerHello(broker, { hostname: TEST_HOSTNAME })
      expect(hello.ok).toBe(true)

      const ui = await connectUi(test.gateway, cookie)
      try {
        const dirBeforeRes = await api(test.gateway, '/api/directory', { method: 'GET', cookie })
        expect(dirBeforeRes.status).toBe(200)
        const dirBefore = JSON.parse(((await dirBeforeRes.json()) as { payload: string }).payload) as {
          epoch: number
          devices: Array<{ deviceId: string; hostname: string }>
        }
        expect(dirBefore.devices[0]?.hostname).toBe(TEST_HOSTNAME)

        // 重命名设备（前后空格自动裁剪）
        const renameRes = await api(test.gateway, `/api/devices/${credentials.deviceId}`, {
          method: 'PATCH',
          cookie,
          body: { name: '  生产主节点  ' },
        })
        expect(renameRes.status).toBe(200)
        const renamedBody = (await renameRes.json()) as {
          device: { deviceId: string; hostname: string }
          systemHostname: string
          customName: string | null
        }
        expect(renamedBody.device.hostname).toBe('生产主节点')
        expect(renamedBody.systemHostname).toBe(TEST_HOSTNAME)
        expect(renamedBody.customName).toBe('生产主节点')

        const statusEvent = await ui.nextEvent('device.status')
        expect(statusEvent.body.device.hostname).toBe('生产主节点')

        // Peer 目录应同步更新名称并递增 epoch
        const dirAfterRes = await api(test.gateway, '/api/directory', { method: 'GET', cookie })
        expect(dirAfterRes.status).toBe(200)
        const dirAfter = JSON.parse(((await dirAfterRes.json()) as { payload: string }).payload) as {
          epoch: number
          devices: Array<{ deviceId: string; hostname: string }>
        }
        expect(dirAfter.epoch).toBeGreaterThan(dirBefore.epoch)
        expect(dirAfter.devices[0]?.hostname).toBe('生产主节点')

        // 断开并重新连接上报 OS 原始 hostname，自定义名称不应被覆盖
        broker.close()
        await waitFor(
          async () => {
            const list = await fetchDevices(test.gateway, cookie)
            return list[0]?.status === 'offline' ? list[0] : undefined
          },
          { label: 'device offline after close' },
        )

        const reconnected = await connectBroker(test.gateway, credentials)
        try {
          const hello2 = await brokerHello(reconnected, { hostname: 'os-renamed-host' })
          expect(hello2.ok).toBe(true)

          const afterReconnect = await waitFor(
            async () => {
              const list = await fetchDevices(test.gateway, cookie)
              return list[0]?.status === 'online' ? list[0] : undefined
            },
            { label: 'device online after reconnect' },
          )
          expect(afterReconnect.hostname).toBe('生产主节点')

          // 传 null 清除自定义名称，应恢复为最新上报的系统主机名 os-renamed-host
          const resetRes = await api(test.gateway, `/api/devices/${credentials.deviceId}`, {
            method: 'PATCH',
            cookie,
            body: { name: null },
          })
          expect(resetRes.status).toBe(200)
          const resetBody = (await resetRes.json()) as {
            device: { hostname: string }
            systemHostname: string
            customName: string | null
          }
          expect(resetBody.device.hostname).toBe('os-renamed-host')
          expect(resetBody.systemHostname).toBe('os-renamed-host')
          expect(resetBody.customName).toBeNull()
        } finally {
          reconnected.close()
        }

        // 离线状态同样允许重命名
        await waitFor(
          async () => {
            const list = await fetchDevices(test.gateway, cookie)
            return list[0]?.status === 'offline' ? list[0] : undefined
          },
          { label: 'device offline before offline rename' },
        )
        const offlineRename = await api(test.gateway, `/api/devices/${credentials.deviceId}`, {
          method: 'PATCH',
          cookie,
          body: { name: '离线开发机' },
        })
        expect(offlineRename.status).toBe(200)
        expect(((await offlineRename.json()) as { device: { hostname: string } }).device.hostname).toBe(
          '离线开发机',
        )
      } finally {
        ui.close()
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('validates auth, origin, existence, and name format on rename', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)

      expect(
        (
          await api(test.gateway, `/api/devices/${credentials.deviceId}`, {
            method: 'PATCH',
            body: { name: 'x' },
          })
        ).status,
      ).toBe(401)

      expect(
        (
          await api(test.gateway, `/api/devices/${credentials.deviceId}`, {
            method: 'PATCH',
            cookie,
            origin: 'http://evil.example',
            body: { name: 'x' },
          })
        ).status,
      ).toBe(403)

      expect(
        (
          await api(test.gateway, '/api/devices/non-existent-id', {
            method: 'PATCH',
            cookie,
            body: { name: 'x' },
          })
        ).status,
      ).toBe(404)

      expect(
        (
          await api(test.gateway, `/api/devices/${credentials.deviceId}`, {
            method: 'PATCH',
            cookie,
            body: { name: 'a'.repeat(MAX_DEVICE_NAME_CHARS + 1) },
          })
        ).status,
      ).toBe(400)

      expect(
        (
          await api(test.gateway, `/api/devices/${credentials.deviceId}`, {
            method: 'PATCH',
            cookie,
            body: { name: 'bad\nname' },
          })
        ).status,
      ).toBe(400)
    } finally {
      await test.cleanup()
    }
  })
})
