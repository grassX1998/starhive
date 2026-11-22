import { describe, expect, it } from 'vitest'

import {
  api,
  brokerHello,
  connectBroker,
  enrollDevice,
  loginCookie,
  startGateway,
  waitDeviceStatus,
} from './test-utils.js'

const SESSION = {
  name: 's1',
  kind: 'shell',
  cwd: '/tmp',
  createdAt: '2026-11-15T00:00:00.000Z',
  pid: 4242,
  attachedClients: 0,
}

describe('session creation gate', () => {
  it('allows shell/claude/codex/opencode, rejects unknown kinds with 400, and gates agy on engines.v2', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(broker)
        await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'online')

        // 未知类型仍返回 400 BAD_REQUEST。
        const rejected = await api(
          test.gateway,
          `/api/devices/${credentials.deviceId}/sessions`,
          { method: 'POST', cookie, body: { kind: 'gemini', cwd: '/tmp' } },
        )
        expect(rejected.status).toBe(400)
        const rejectedBody = (await rejected.json()) as { error: { code: string; message: string } }
        expect(rejectedBody.error.code).toBe('BAD_REQUEST')
        expect(rejectedBody.error.message).toContain('kind')

        // 未协商 engines.v2 的旧 broker 拒绝 agy 会话（501 UNSUPPORTED_BY_DEVICE）。
        const agyUnsupported = await api(
          test.gateway,
          `/api/devices/${credentials.deviceId}/sessions`,
          { method: 'POST', cookie, body: { kind: 'agy', cwd: '/tmp' } },
        )
        expect(agyUnsupported.status).toBe(501)
        const agyBody = (await agyUnsupported.json()) as { error: { code: string } }
        expect(agyBody.error.code).toBe('UNSUPPORTED_BY_DEVICE')

        for (const kind of ['shell', 'claude', 'opencode', 'codex'] as const) {
          const name = `${kind}-1`
          const pending = api(test.gateway, `/api/devices/${credentials.deviceId}/sessions`, {
            method: 'POST',
            cookie,
            body: { kind, cwd: '/tmp', name },
          })
          const create = await broker.nextRequest('session.create')
          expect(create.body).toEqual({ kind, cwd: '/tmp', name })
          broker.sendResponse(create.id, { session: { ...SESSION, kind, name } })
          expect((await pending).status).toBe(200)
        }
      } finally {
        broker.close()
      }

      // 协商了 engines.v1 + engines.v2 的 broker 允许创建 agy 会话。
      const v2Broker = await connectBroker(test.gateway, credentials, ['engines.v1', 'engines.v2'])
      try {
        await brokerHello(v2Broker)
        await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'online')
        const pending = api(test.gateway, `/api/devices/${credentials.deviceId}/sessions`, {
          method: 'POST',
          cookie,
          body: { kind: 'agy', cwd: '/tmp', name: 'agy-1' },
        })
        const create = await v2Broker.nextRequest('session.create')
        expect(create.body).toEqual({ kind: 'agy', cwd: '/tmp', name: 'agy-1' })
        v2Broker.sendResponse(create.id, { session: { ...SESSION, kind: 'agy', name: 'agy-1' } })
        expect((await pending).status).toBe(200)
      } finally {
        v2Broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})
