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
  it('only allows shell for new sessions and returns a clear 400 for agent kinds', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials)
      try {
        await brokerHello(broker)
        await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'online')

        for (const kind of ['claude', 'codex', 'opencode']) {
          const rejected = await api(
            test.gateway,
            `/api/devices/${credentials.deviceId}/sessions`,
            { method: 'POST', cookie, body: { kind, cwd: '/tmp' } },
          )
          expect(rejected.status).toBe(400)
          const body = (await rejected.json()) as { error: { code: string; message: string } }
          expect(body.error.code).toBe('BAD_REQUEST')
          expect(body.error.message).toContain('kind')
        }

        const pending = api(test.gateway, `/api/devices/${credentials.deviceId}/sessions`, {
          method: 'POST',
          cookie,
          body: { kind: 'shell', cwd: '/tmp', name: 's1' },
        })
        const create = await broker.nextRequest('session.create')
        expect(create.body).toEqual({ kind: 'shell', cwd: '/tmp', name: 's1' })
        broker.sendResponse(create.id, { session: SESSION })
        expect((await pending).status).toBe(200)
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})
