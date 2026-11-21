import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { statSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { emptyAgentConfig } from './agentConfigStore.js'
import {
  api,
  brokerHello,
  connectBroker,
  enrollDevice,
  loginCookie,
  startGateway,
  waitDeviceStatus,
} from './test-utils.js'

const FILE_BYTES = Buffer.from('abc', 'utf8')
const FILE_SHA = createHash('sha256').update(FILE_BYTES).digest('hex')

function scanBody(scanId: string) {
  return {
    scanId,
    model: {
      name: 'magpie',
      baseUrl: 'https://api.anthropic.com',
      needsSecret: true,
      defaultModels: { claude: 'claude-test' },
    },
    instructions: { text: 'global instructions' },
    skills: [
      {
        id: 's1',
        name: '部署 Skill',
        description: '',
        body: 'inline body',
        files: [{ path: 'a.sh', size: FILE_BYTES.byteLength, sha256: FILE_SHA, executable: true }],
      },
    ],
    mcp: [
      {
        id: 'm1',
        name: '本地 MCP',
        transport: {
          type: 'stdio',
          command: 'npx',
          args: ['server'],
          env: [
            { key: 'TOKEN', value: { needsSecret: true } },
            { key: 'MODE', value: { literal: 'dev' } },
          ],
        },
      },
    ],
    agents: [],
    plugins: [{ name: 'some-plugin', skipped: true }],
    hooks: [],
  }
}

async function getAgentConfig(gateway: Parameters<typeof api>[0], cookie: string): Promise<any> {
  const response = await api(gateway, '/api/agent-config', { cookie })
  expect(response.status).toBe(200)
  return response.json()
}

describe('agent config import', () => {
  it('scans a device, pulls referenced blobs, and merges a global import once', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, ['agentConfig.v1'])
      try {
        await brokerHello(broker)
        await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'online')

        const scanPromise = api(test.gateway, '/api/agent-config/import/scan', {
          method: 'POST',
          cookie,
          body: { deviceId: credentials.deviceId },
        })
        const scanReq = await broker.nextRequest('agentConfig.scan')
        expect(scanReq.body).toEqual({})
        broker.sendResponse(scanReq.id, scanBody('scan-1'))

        // gateway 会按 blob 引用拉取附件并落盘。
        const blobReq = await broker.nextRequest('agentConfig.scanBlobGet')
        expect(blobReq.body).toMatchObject({ scanId: 'scan-1', sha256: FILE_SHA, offset: 0 })
        broker.sendResponse(blobReq.id, {
          data: FILE_BYTES.toString('base64'),
          eof: true,
          totalSize: FILE_BYTES.byteLength,
        })

        const scanResponse = await scanPromise
        expect(scanResponse.status).toBe(200)
        expect((await scanResponse.json()) as any).toMatchObject({ scanId: 'scan-1' })
        expect(statSync(join(test.root, 'state', 'agent-blobs', FILE_SHA)).size).toBe(3)

        const conflict = await api(test.gateway, '/api/agent-config/import/apply', {
          method: 'POST',
          cookie,
          body: {
            scanId: 'scan-1',
            selection: { skills: [{ id: 's1' }] },
            scope: 'global',
            expectedRev: 7,
          },
        })
        expect(conflict.status).toBe(409)
        expect(await conflict.json()).toEqual({ error: 'CONFLICT', rev: 0 })

        const apply = await api(test.gateway, '/api/agent-config/import/apply', {
          method: 'POST',
          cookie,
          body: {
            scanId: 'scan-1',
            selection: {
              model: true,
              instructions: true,
              skills: [{ id: 's1' }],
              mcp: [{ id: 'm1' }],
            },
            scope: 'global',
            expectedRev: 0,
          },
        })
        expect(apply.status).toBe(200)
        expect(await apply.json()).toEqual({ ok: true })

        const stored = await getAgentConfig(test.gateway, cookie)
        expect(stored.config.rev).toBe(1)
        expect(stored.config.model).toMatchObject({
          name: 'magpie',
          keySecret: { secretId: 'model' },
        })
        expect(stored.config.instructions.text).toBe('global instructions')
        expect(stored.config.skills[0]).toMatchObject({ id: 's1', name: '部署 Skill' })
        const env = stored.config.mcp[0].transport.env
        expect(env.MODE).toEqual({ literal: 'dev' })
        expect(env.TOKEN.secret.secretId).toMatch(/^imp-/)
        // 导入的密钥只有占位，未设置。
        expect(stored.secrets[env.TOKEN.secret.secretId]).toEqual({ set: false })

        // 发出 apply 后 broker 会收到新的配置投递。
        const delivery = await broker.nextRequest('agentConfig.apply')
        broker.sendResponse(delivery.id, {})

        const again = await api(test.gateway, '/api/agent-config/import/apply', {
          method: 'POST',
          cookie,
          body: {
            scanId: 'scan-1',
            selection: { skills: [{ id: 's1' }] },
            scope: 'global',
            expectedRev: 1,
          },
        })
        expect(again.status).toBe(400)
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('writes device-scoped imports as overrides and onlyDevice entries', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, ['agentConfig.v1'])
      try {
        await brokerHello(broker)
        await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'online')

        const scanPromise = api(test.gateway, '/api/agent-config/import/scan', {
          method: 'POST',
          cookie,
          body: { deviceId: credentials.deviceId },
        })
        const scanReq = await broker.nextRequest('agentConfig.scan')
        broker.sendResponse(scanReq.id, scanBody('scan-2'))
        const blobReq = await broker.nextRequest('agentConfig.scanBlobGet')
        broker.sendResponse(blobReq.id, {
          data: FILE_BYTES.toString('base64'),
          eof: true,
          totalSize: FILE_BYTES.byteLength,
        })
        await scanPromise

        const apply = await api(test.gateway, '/api/agent-config/import/apply', {
          method: 'POST',
          cookie,
          body: {
            scanId: 'scan-2',
            selection: {
              model: true,
              instructions: true,
              skills: [{ id: 's1' }],
            },
            scope: { deviceId: credentials.deviceId },
            expectedRev: 0,
          },
        })
        expect(apply.status).toBe(200)

        const stored = await getAgentConfig(test.gateway, cookie)
        const override = stored.config.deviceOverrides[credentials.deviceId]
        expect(override.model.mode).toBe('custom')
        expect(override.model.fields.baseUrl).toBe('https://api.anthropic.com')
        expect(override.instructions).toMatchObject({
          mode: 'custom',
          fields: { operation: 'replace', text: 'global instructions' },
        })
        expect(stored.config.skills[0].onlyDevice).toBe(credentials.deviceId)

        const delivery = await broker.nextRequest('agentConfig.apply')
        broker.sendResponse(delivery.id, {})
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('expires scanIds after 10 minutes', async () => {
    let now = Date.UTC(2026, 10, 21, 12, 0, 0)
    const test = await startGateway({ clock: () => now })
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, ['agentConfig.v1'])
      try {
        await brokerHello(broker)
        await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'online')
        const scanPromise = api(test.gateway, '/api/agent-config/import/scan', {
          method: 'POST',
          cookie,
          body: { deviceId: credentials.deviceId },
        })
        const scanReq = await broker.nextRequest('agentConfig.scan')
        broker.sendResponse(scanReq.id, {
          scanId: 'scan-exp',
          skills: [],
          mcp: [],
          agents: [],
          plugins: [],
          hooks: [],
        })
        await scanPromise

        now += 11 * 60 * 1000
        const apply = await api(test.gateway, '/api/agent-config/import/apply', {
          method: 'POST',
          cookie,
          body: {
            scanId: 'scan-exp',
            selection: {},
            scope: 'global',
            expectedRev: 0,
          },
        })
        expect(apply.status).toBe(400)
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})

describe('model connectivity test', () => {
  it('uses the configured baseUrl and key without any proxy', async () => {
    const requests: { url?: string; headers: Record<string, any>; body: string }[] = []
    const server: Server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', chunk => chunks.push(chunk as Buffer))
      request.on('end', () => {
        requests.push({
          url: request.url,
          headers: request.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
        response.statusCode = 200
        response.setHeader('content-type', 'application/json')
        response.end('{"ok":true}')
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no test port')
    const port = address.port

    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const config = {
        ...emptyAgentConfig(),
        model: {
          name: 'local',
          baseUrl: `http://127.0.0.1:${port}`,
          keySecret: { secretId: 'model' },
          defaultModels: { claude: 'claude-test' },
        },
      }
      expect(
        (
          await api(test.gateway, '/api/agent-config', {
            method: 'PUT',
            cookie,
            body: { rev: 0, config },
          })
        ).status,
      ).toBe(200)
      await api(test.gateway, '/api/agent-config/secrets/model', {
        method: 'PUT',
        cookie,
        body: { value: 'sk-local-test' },
      })

      const response = await api(test.gateway, '/api/agent-config/model-test', {
        method: 'POST',
        cookie,
        body: {},
      })
      expect(response.status).toBe(200)
      const result = (await response.json()) as any
      expect(result.ok).toBe(true)
      expect(result.latencyMs).toBeGreaterThanOrEqual(0)

      expect(requests).toHaveLength(1)
      expect(requests[0]?.url).toBe('/v1/messages')
      expect(requests[0]?.headers['x-api-key']).toBe('sk-local-test')
      expect(requests[0]?.headers.authorization).toBe('Bearer sk-local-test')
      expect(JSON.parse(requests[0]?.body ?? '{}')).toMatchObject({
        model: 'claude-test',
        max_tokens: 1,
      })
    } finally {
      await test.cleanup()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('forwards model-test to a device only when agentConfig.v1 was negotiated', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const legacy = await connectBroker(test.gateway, credentials)
      await brokerHello(legacy)
      await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'online')
      const rejected = await api(test.gateway, '/api/agent-config/model-test', {
        method: 'POST',
        cookie,
        body: { deviceId: credentials.deviceId },
      })
      expect(rejected.status).toBe(501)
      legacy.close()

      const broker = await connectBroker(test.gateway, credentials, ['agentConfig.v1'])
      try {
        await brokerHello(broker)
        await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'online')
        const pending = api(test.gateway, '/api/agent-config/model-test', {
          method: 'POST',
          cookie,
          body: { deviceId: credentials.deviceId },
        })
        const request = await broker.nextRequest('agentConfig.modelTest')
        broker.sendResponse(request.id, { ok: true, latencyMs: 12 })
        const response = await pending
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ ok: true, latencyMs: 12 })
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})
