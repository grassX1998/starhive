import { request as httpRequest } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { createGateway } from './index.js'
import { silentLogger } from './types.js'
import {
  ADMIN_TOKEN,
  api,
  connectUi,
  createJoinToken,
  enrollDevice,
  login,
  loginCookie,
  prepareWebDir,
  startGateway,
  TEST_HOSTNAME,
  wsUrl,
  WsClient,
} from './test-utils.js'

describe('admin auth', () => {
  it('logs in with the admin token and sets an HttpOnly SameSite=Strict cookie', async () => {
    const test = await startGateway()
    try {
      const { response, cookie } = await login(test.gateway)
      expect(response.status).toBe(200)
      expect(cookie).toMatch(/^starhive_session=/)
      const setCookie = response.headers.getSetCookie().join('; ')
      expect(setCookie).toContain('HttpOnly')
      expect(setCookie).toContain('SameSite=Strict')
      expect(setCookie).toContain('Max-Age=43200')

      const body = (await response.json()) as { expiresAt: string }
      expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.now())

      const devices = await api(test.gateway, '/api/devices', { cookie })
      expect(devices.status).toBe(200)
    } finally {
      await test.cleanup()
    }
  })

  it('rejects a wrong admin token without issuing a cookie', async () => {
    const test = await startGateway()
    try {
      const { response, cookie } = await login(test.gateway, 'wrong-token')
      expect(response.status).toBe(401)
      expect(cookie).toBe('')
      expect(response.headers.getSetCookie()).toEqual([])
    } finally {
      await test.cleanup()
    }
  })

  it('rejects write APIs whose Origin does not match Host', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const response = await api(test.gateway, '/api/join-tokens', {
        method: 'POST',
        cookie,
        origin: 'http://evil.example',
        body: {},
      })
      expect(response.status).toBe(403)
    } finally {
      await test.cleanup()
    }
  })

  it('rejects /ws/ui when Origin does not match Host', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      await expect(
        WsClient.connect(wsUrl(test.gateway, '/ws/ui'), {
          cookie,
          origin: 'http://evil.example',
        }),
      ).rejects.toThrow(/403/)
      await expect(
        connectUi(test.gateway, 'starhive_session=not-a-real-session'),
      ).rejects.toThrow(/401/)
    } finally {
      await test.cleanup()
    }
  })

  it('invalidates the cookie after logout', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const logout = await api(test.gateway, '/api/logout', { method: 'POST', cookie })
      expect(logout.status).toBe(200)
      const devices = await api(test.gateway, '/api/devices', { cookie })
      expect(devices.status).toBe(401)
    } finally {
      await test.cleanup()
    }
  })
})

describe('join tokens and enrollment', () => {
  it('consumes a join token exactly once (second enroll is 401)', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const { token } = await createJoinToken(test.gateway, cookie)
      const enrollBody = {
        token,
        hostname: TEST_HOSTNAME,
        os: 'linux',
        arch: 'x64',
        version: '0.1.0',
        protocol: 1,
      }

      const first = await api(test.gateway, '/api/enroll', { method: 'POST', body: enrollBody })
      expect(first.status).toBe(200)
      const enrolled = (await first.json()) as { deviceId: string; deviceSecret: string }
      expect(enrolled.deviceId).not.toBe('')
      expect(enrolled.deviceSecret).not.toBe('')

      const second = await api(test.gateway, '/api/enroll', { method: 'POST', body: enrollBody })
      expect(second.status).toBe(401)
    } finally {
      await test.cleanup()
    }
  })

  it('rejects an expired join token', async () => {
    let now = Date.now()
    const test = await startGateway({ clock: () => now })
    try {
      const cookie = await loginCookie(test.gateway)
      const { token } = await createJoinToken(test.gateway, cookie, 1000)
      now += 2000

      const response = await api(test.gateway, '/api/enroll', {
        method: 'POST',
        body: {
          token,
          hostname: TEST_HOSTNAME,
          os: 'linux',
          arch: 'x64',
          version: '0.1.0',
          protocol: 1,
        },
      })
      expect(response.status).toBe(401)
    } finally {
      await test.cleanup()
    }
  })

  it('stores only the sha256 of the device secret', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)

      const db = new DatabaseSync(join(test.root, 'state', 'gateway.db'))
      try {
        const row = db
          .prepare('SELECT secret_hash FROM devices WHERE id = ?')
          .get(credentials.deviceId) as { secret_hash: string } | undefined
        expect(row).toBeDefined()
        expect(row?.secret_hash).toMatch(/^[0-9a-f]{64}$/)
        expect(row?.secret_hash).not.toBe(credentials.deviceSecret)
      } finally {
        db.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('rejects a broker connection with the wrong device secret', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      await expect(
        WsClient.connect(wsUrl(test.gateway, '/ws/broker'), {
          authorization: `Bearer ${credentials.deviceId}.wrong-secret`,
        }),
      ).rejects.toThrow(/401/)
    } finally {
      await test.cleanup()
    }
  })
})

describe('listen and static assets', () => {
  it('refuses to listen on a non-loopback address without TLS', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-gateway-'))
    try {
      await expect(
        createGateway({ root, host: '0.0.0.0', port: 0, adminToken: ADMIN_TOKEN, logger: silentLogger }),
      ).rejects.toThrow(/non-loopback/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('serves a placeholder page when the web dir is missing', async () => {
    const test = await startGateway()
    try {
      const response = await fetch(`${test.gateway.url}/`)
      expect(response.status).toBe(200)
      expect(await response.text()).toContain('starhive gateway')
    } finally {
      await test.cleanup()
    }
  })

  it('serves assets, SPA fallback, and blocks path traversal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-gateway-'))
    const webDir = prepareWebDir(root)
    const test = await startGateway({ root, webDir })
    try {
      const asset = await fetch(`${test.gateway.url}/assets/app.js`)
      expect(asset.status).toBe(200)
      expect(await asset.text()).toContain('console.log')

      const spa = await fetch(`${test.gateway.url}/devices/abc`)
      expect(spa.status).toBe(200)
      expect(await spa.text()).toContain('test-spa')

      const missing = await fetch(`${test.gateway.url}/missing.js`)
      expect(missing.status).toBe(404)

      const traversal = await rawGet(test.gateway.url, '/..%2f..%2fetc%2fpasswd')
      expect(traversal.status).toBe(400)
      expect(traversal.body).not.toContain('root:')
    } finally {
      await test.cleanup()
    }
  })
})

function rawGet(base: string, path: string): Promise<{ status: number; body: string }> {
  const url = new URL(base)
  return new Promise((resolveGet, rejectGet) => {
    const req = httpRequest(
      { host: url.hostname, port: url.port, path, method: 'GET' },
      response => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => {
          resolveGet({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', rejectGet)
    req.end()
  })
}
