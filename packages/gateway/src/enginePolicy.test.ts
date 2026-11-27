import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { ENGINE_LOCK } from '@starhive/protocol'

import {
  api,
  brokerHello,
  connectBroker,
  enrollDevice,
  loginCookie,
  startGateway,
  waitDeviceStatus,
} from './test-utils.js'

const LINUX = 'linux-x64' as const

describe('engine policy and status', () => {
  it('defaults to auto with all engines missing', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const response = await api(test.gateway, `/api/devices/${credentials.deviceId}/engines`, {
        cookie,
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        policy: 'auto',
        engines: {
          claude: { status: 'missing' },
          codex: { status: 'missing' },
          opencode: { status: 'missing' },
        },
      })
    } finally {
      await test.cleanup()
    }
  })

  it('auto-dispatches engines.ensure on hello for missing or mismatched engines (including agy on engines.v2)', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, ['engines.v1', 'engines.v2'])
      try {
        await brokerHello(broker, {
          protocol: 2,
          engines: {
            claude: { status: 'ready', activeVersion: ENGINE_LOCK.claude[LINUX].version },
            codex: { status: 'missing' },
            opencode: {
              status: 'installing',
              targetVersion: ENGINE_LOCK.opencode[LINUX].version,
            },
            agy: { status: 'missing' },
          },
        })
        const first = await broker.nextRequest('engines.ensure')
        const second = await broker.nextRequest('engines.ensure')
        broker.sendResponse(first.id, {})
        broker.sendResponse(second.id, {})
        const dispatched = [first.body, second.body].sort((a, b) =>
          String(a.engine).localeCompare(String(b.engine)),
        )
        expect(dispatched).toEqual([
          { engine: 'agy', version: ENGINE_LOCK.agy[LINUX].version },
          { engine: 'codex', version: ENGINE_LOCK.codex[LINUX].version },
        ])
        await expect(broker.nextRequest('engines.ensure', 150)).rejects.toThrow(/timed out/)

        await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'online')
        const engines = await api(test.gateway, `/api/devices/${credentials.deviceId}/engines`, {
          cookie,
        })
        const body = (await engines.json()) as any
        expect(body.engines.claude).toEqual({
          status: 'ready',
          activeVersion: ENGINE_LOCK.claude[LINUX].version,
        })
        expect(body.engines.opencode.status).toBe('installing')
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('merges concurrent ensure requests for the same target', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      // manual 策略避免 auto 干扰；ensure 仍可用于手动安装/重试。
      const setPolicy = await api(
        test.gateway,
        `/api/devices/${credentials.deviceId}/engines/policy`,
        { method: 'PUT', cookie, body: { policy: 'manual' } },
      )
      expect(await setPolicy.json()).toEqual({ policy: 'manual' })

      const broker = await connectBroker(test.gateway, credentials, ['engines.v1'])
      try {
        await brokerHello(broker, {
          protocol: 2,
          engines: {
            claude: { status: 'missing' },
            codex: { status: 'missing' },
            opencode: { status: 'missing' },
          },
        })

        const first = api(test.gateway, `/api/devices/${credentials.deviceId}/engines/codex/ensure`, {
          method: 'POST',
          cookie,
          body: {},
        })
        const request = await broker.nextRequest('engines.ensure')
        expect(request.body).toEqual({
          engine: 'codex',
          version: ENGINE_LOCK.codex[LINUX].version,
        })

        const second = api(test.gateway, `/api/devices/${credentials.deviceId}/engines/codex/ensure`, {
          method: 'POST',
          cookie,
          body: {},
        })
        await expect(broker.nextRequest('engines.ensure', 150)).rejects.toThrow(/timed out/)

        broker.sendResponse(request.id, {})
        const [firstResponse, secondResponse] = await Promise.all([first, second])
        expect(firstResponse.status).toBe(200)
        expect(secondResponse.status).toBe(200)
        expect(await firstResponse.json()).toEqual({
          engine: 'codex',
          version: ENGINE_LOCK.codex[LINUX].version,
        })
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('rejects ensure for unnegotiated brokers and persists the policy across restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-engine-policy-'))
    const first = await startGateway({ root })
    const credentials = await (async () => {
      const cookie = await loginCookie(first.gateway)
      const enrolled = await enrollDevice(first.gateway, cookie)
      const setPolicy = await api(first.gateway, `/api/devices/${enrolled.deviceId}/engines/policy`, {
        method: 'PUT',
        cookie,
        body: { policy: 'off' },
      })
      expect(setPolicy.status).toBe(200)
      return enrolled
    })()
    await first.gateway.close()

    const second = await startGateway({ root })
    try {
      const cookie = await loginCookie(second.gateway)
      const engines = await api(second.gateway, `/api/devices/${credentials.deviceId}/engines`, {
        cookie,
      })
      expect(((await engines.json()) as any).policy).toBe('off')

      const broker = await connectBroker(second.gateway, credentials)
      try {
        await brokerHello(broker)
        await waitDeviceStatus(second.gateway, cookie, credentials.deviceId, 'online')
        const ensure = await api(
          second.gateway,
          `/api/devices/${credentials.deviceId}/engines/claude/ensure`,
          { method: 'POST', cookie, body: {} },
        )
        expect(ensure.status).toBe(501)
      } finally {
        broker.close()
      }
    } finally {
      await second.cleanup()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
