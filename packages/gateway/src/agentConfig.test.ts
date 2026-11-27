import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { FEATURE_HEADER } from '@starhive/protocol'

import { emptyAgentConfig } from './agentConfigStore.js'
import {
  api,
  brokerHello,
  connectBroker,
  enrollDevice,
  loginCookie,
  startGateway,
  waitDeviceStatus,
  waitFor,
} from './test-utils.js'

const SENTINEL = 'SENTINEL-SECRET-9f4c2d'

function configBody(overrides: Record<string, unknown> = {}) {
  return { ...emptyAgentConfig(), ...overrides }
}

async function getAgentConfig(gateway: Parameters<typeof api>[0], cookie: string): Promise<any> {
  const response = await api(gateway, '/api/agent-config', { cookie })
  expect(response.status).toBe(200)
  return response.json()
}

async function receiveApply(broker: Awaited<ReturnType<typeof connectBroker>>): Promise<any> {
  const request = await broker.nextRequest('agentConfig.apply')
  broker.sendResponse(request.id, {})
  return request.body
}

describe('agent config REST', () => {
  it('returns an empty config rev 0 when no file exists', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const body = await getAgentConfig(test.gateway, cookie)
      expect(body.config.rev).toBe(0)
      expect(body.secrets.model).toEqual({ set: false })
      expect(body.devices).toEqual({})
    } finally {
      await test.cleanup()
    }
  })

  it('saves configs atomically with optimistic rev and reports conflicts', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const first = await api(test.gateway, '/api/agent-config', {
        method: 'PUT',
        cookie,
        body: { rev: 0, config: configBody() },
      })
      expect(first.status).toBe(200)
      const firstBody = (await first.json()) as { rev: number; updatedAt: string }
      expect(firstBody.rev).toBe(1)

      const conflict = await api(test.gateway, '/api/agent-config', {
        method: 'PUT',
        cookie,
        body: { rev: 0, config: configBody() },
      })
      expect(conflict.status).toBe(409)
      expect(await conflict.json()).toEqual({ error: 'CONFLICT', rev: 1 })

      const mode = statSync(join(test.root, 'state', 'agent-config.json')).mode & 0o777
      expect(mode).toBe(0o600)
      const stored = await getAgentConfig(test.gateway, cookie)
      expect(stored.config.rev).toBe(1)
    } finally {
      await test.cleanup()
    }
  })

  it('rejects invalid overrides with 400 before writing', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const config = configBody({
        deviceOverrides: {
          'dev-1': {
            model: { mode: 'custom', fields: { keySecret: 'sk-plaintext' } },
          },
        },
      })
      const response = await api(test.gateway, '/api/agent-config', {
        method: 'PUT',
        cookie,
        body: { rev: 0, config },
      })
      expect(response.status).toBe(400)
      const body = (await response.json()) as { error: { code: string } }
      expect(body.error.code).toBe('BAD_REQUEST')
      expect((await getAgentConfig(test.gateway, cookie)).config.rev).toBe(0)
    } finally {
      await test.cleanup()
    }
  })

  it('keeps secrets at 0600 and never echoes them in responses or logs', async () => {
    const logs: string[] = []
    const logger = {
      info: (message: string) => logs.push(message),
      warn: (message: string) => logs.push(message),
      error: (message: string) => logs.push(message),
    }
    const test = await startGateway({ logger })
    try {
      const cookie = await loginCookie(test.gateway)
      const put = await api(test.gateway, '/api/agent-config/secrets/model', {
        method: 'PUT',
        cookie,
        body: { value: SENTINEL },
      })
      expect(put.status).toBe(200)
      expect((await put.json()) as any).toMatchObject({ set: true })

      const mode = statSync(join(test.root, 'state', 'agent-secrets.json')).mode & 0o777
      expect(mode).toBe(0o600)

      const response = await api(test.gateway, '/api/agent-config', { cookie })
      const text = await response.text()
      expect(text).not.toContain(SENTINEL)
      expect(JSON.parse(text).secrets.model).toEqual({ set: true, updatedAt: expect.any(String) })
      expect(logs.join('\n')).not.toContain(SENTINEL)

      const deleted = await api(test.gateway, '/api/agent-config/secrets/model', {
        method: 'DELETE',
        cookie,
      })
      expect(await deleted.json()).toEqual({ set: false })
      expect((await getAgentConfig(test.gateway, cookie)).secrets.model).toEqual({ set: false })
    } finally {
      await test.cleanup()
    }
  })
})

describe('agent config compatibility reader', () => {
  it('reads future fields leniently and preserves unknown fields when saving', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-agent-config-'))
    const stateDir = join(root, 'state')
    mkdirSync(stateDir, { recursive: true })
    const configFile = join(stateDir, 'agent-config.json')
    const base = emptyAgentConfig()
    const stored = {
      ...base,
      rev: 5,
      updatedAt: '2026-11-22T00:00:00.000Z',
      futureTopLevel: { kept: true },
      model: { ...base.model, models: { claude: [{ id: 'future-model' }] } },
    }
    writeFileSync(configFile, `${JSON.stringify(stored, null, 2)}\n`)
    const test = await startGateway({ root })
    try {
      const cookie = await loginCookie(test.gateway)
      const body = await getAgentConfig(test.gateway, cookie)
      expect(body.config.rev).toBe(5)
      expect(body.config.model.name).toBe(base.model.name)

      const put = await api(test.gateway, '/api/agent-config', {
        method: 'PUT',
        cookie,
        body: {
          rev: body.config.rev,
          config: {
            ...body.config,
            model: { ...body.config.model, name: '回滚后保存' },
          },
        },
      })
      expect(put.status).toBe(200)
      expect(((await put.json()) as { rev: number }).rev).toBe(6)

      const onDisk = JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, any>
      expect(onDisk.rev).toBe(6)
      expect(onDisk.model.name).toBe('回滚后保存')
      expect(onDisk.model.models).toEqual({ claude: [{ id: 'future-model' }] })
      expect(onDisk.futureTopLevel).toEqual({ kept: true })
    } finally {
      await test.cleanup()
    }
  })

  it('backs up a structurally invalid file and never overwrites it with an empty config', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-agent-config-'))
    const stateDir = join(root, 'state')
    mkdirSync(stateDir, { recursive: true })
    const configFile = join(stateDir, 'agent-config.json')
    const corrupt = `${JSON.stringify({ rev: 'not-a-number', model: {} }, null, 2)}\n`
    writeFileSync(configFile, corrupt)
    const test = await startGateway({ root })
    try {
      const cookie = await loginCookie(test.gateway)
      const body = await getAgentConfig(test.gateway, cookie)
      expect(body.config.rev).toBe(0)

      expect(readFileSync(configFile, 'utf8')).toBe(corrupt)
      const backups = readdirSync(stateDir).filter(name =>
        name.startsWith('agent-config.json.corrupt-'),
      )
      expect(backups).toHaveLength(1)
      expect(readFileSync(join(stateDir, backups[0] as string), 'utf8')).toBe(corrupt)
    } finally {
      await test.cleanup()
    }
  })
})

describe('agent config delivery', () => {
  it('delivers apply with referenced secrets and advances appliedRev only for the current delivery', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, ['agentConfig.v1'])
      try {
        await brokerHello(broker)
        await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'online')

        const put = await api(test.gateway, '/api/agent-config', {
          method: 'PUT',
          cookie,
          body: { rev: 0, config: configBody() },
        })
        expect(put.status).toBe(200)
        const firstApply = await receiveApply(broker)
        expect(firstApply.config.rev).toBe(1)
        expect(firstApply.config.deviceId).toBe(credentials.deviceId)
        expect(firstApply.secrets).toEqual({})

        await api(test.gateway, '/api/agent-config/secrets/model', {
          method: 'PUT',
          cookie,
          body: { value: SENTINEL },
        })
        const secretApply = await receiveApply(broker)
        expect(secretApply.secrets).toEqual({ model: SENTINEL })
        expect(secretApply.config.rev).toBe(1)

        broker.sendEvent('agentConfig.applied', {
          deliveryId: secretApply.deliveryId,
          rev: 1,
          ok: true,
        })
        const applied = await waitFor(
          async () => {
            const body = await getAgentConfig(test.gateway, cookie)
            const status = body.devices[credentials.deviceId]
            return status?.appliedRev === 1 ? status : undefined
          },
          { label: 'appliedRev 1' },
        )
        expect(applied.pendingRev).toBeUndefined()

        // 再次保存生成新 delivery；旧 deliveryId 的 applied 必须被忽略。
        const secondPut = await api(test.gateway, '/api/agent-config', {
          method: 'PUT',
          cookie,
          body: { rev: 1, config: configBody() },
        })
        expect(secondPut.status).toBe(200)
        const secondApply = await receiveApply(broker)
        expect(secondApply.config.rev).toBe(2)
        expect(secondApply.deliveryId).not.toBe(secretApply.deliveryId)

        broker.sendEvent('agentConfig.applied', {
          deliveryId: firstApply.deliveryId,
          rev: 1,
          ok: true,
        })
        await new Promise(resolve => setTimeout(resolve, 100))
        expect((await getAgentConfig(test.gateway, cookie)).devices[credentials.deviceId].appliedRev).toBe(1)

        broker.sendEvent('agentConfig.applied', {
          deliveryId: secondApply.deliveryId,
          rev: 2,
          ok: true,
        })
        const advanced = await waitFor(
          async () => {
            const body = await getAgentConfig(test.gateway, cookie)
            const status = body.devices[credentials.deviceId]
            return status?.appliedRev === 2 ? status : undefined
          },
          { label: 'appliedRev 2' },
        )
        expect(advanced.error).toBeUndefined()
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('records a delivery error and never advances appliedRev when the broker reports failure', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, ['agentConfig.v1'])
      try {
        await brokerHello(broker)
        await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'online')
        await api(test.gateway, '/api/agent-config', {
          method: 'PUT',
          cookie,
          body: { rev: 0, config: configBody() },
        })
        const apply = await receiveApply(broker)
        broker.sendEvent('agentConfig.applied', {
          deliveryId: apply.deliveryId,
          rev: 1,
          ok: false,
          error: { kind: 'auth', message: '密钥无效' },
        })
        const status = await waitFor(
          async () => {
            const body = await getAgentConfig(test.gateway, cookie)
            const value = body.devices[credentials.deviceId]
            return value?.error === undefined ? undefined : value
          },
          { label: 'delivery error' },
        )
        expect(status.appliedRev).toBeUndefined()
        expect(status.error).toEqual({ kind: 'auth', message: '密钥无效' })
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('ignores applied frames from a stale connection generation', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const first = await connectBroker(test.gateway, credentials, ['agentConfig.v1'])
      await brokerHello(first)
      await api(test.gateway, '/api/agent-config', {
        method: 'PUT',
        cookie,
        body: { rev: 0, config: configBody() },
      })
      const firstApply = await receiveApply(first)
      first.close()
      await new Promise(resolve => setTimeout(resolve, 50))

      const second = await connectBroker(test.gateway, credentials, ['agentConfig.v1'])
      try {
        await brokerHello(second)
        // broker 上线会重发当前配置。
        const secondApply = await receiveApply(second)
        expect(secondApply.deliveryId).not.toBe(firstApply.deliveryId)

        second.sendEvent('agentConfig.applied', {
          deliveryId: firstApply.deliveryId,
          rev: 1,
          ok: true,
        })
        await new Promise(resolve => setTimeout(resolve, 100))
        const body = await getAgentConfig(test.gateway, cookie)
        expect(body.devices[credentials.deviceId].appliedRev).toBeUndefined()

        second.sendEvent('agentConfig.applied', {
          deliveryId: secondApply.deliveryId,
          rev: 1,
          ok: true,
        })
        await waitFor(
          async () => {
            const current = await getAgentConfig(test.gateway, cookie)
            return current.devices[credentials.deviceId]?.appliedRev === 1 ? true : undefined
          },
          { label: 'appliedRev after reconnect' },
        )
      } finally {
        second.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})

describe('agent config blobs', () => {
  it('serves blobGet only for blobs referenced by the current delivery', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const credentials = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, credentials, ['agentConfig.v1'])
      try {
        await brokerHello(broker)
        await waitDeviceStatus(test.gateway, cookie, credentials.deviceId, 'online')

        const file = Buffer.from('#!/bin/sh\necho hi\n', 'utf8')
        const upload = await api(test.gateway, '/api/agent-config/skills/skill-1/files', {
          method: 'POST',
          cookie,
          body: {
            relativePath: 'run.sh',
            dataBase64: file.toString('base64'),
            executable: true,
          },
        })
        expect(upload.status).toBe(200)
        const uploaded = (await upload.json()) as { file: any }
        expect(uploaded.file.size).toBe(file.byteLength)
        expect(uploaded.file.sha256).toBe(createHash('sha256').update(file).digest('hex'))
        const blobMode =
          statSync(join(test.root, 'state', 'agent-blobs', uploaded.file.sha256)).mode & 0o777
        expect(blobMode).toBe(0o600)

        const config = configBody({
          skills: [
            {
              id: 'skill-1',
              name: '部署',
              description: '',
              body: 'inline',
              files: [uploaded.file],
              engines: {
                claude: { enabled: true },
                codex: { enabled: true },
                opencode: { enabled: true },
              },
            },
          ],
        })
        await api(test.gateway, '/api/agent-config', {
          method: 'PUT',
          cookie,
          body: { rev: 0, config },
        })
        await receiveApply(broker)

        broker.sendRequest('blob-1', 'agentConfig.blobGet', {
          sha256: uploaded.file.sha256,
          offset: 0,
          length: 512 * 1024,
        })
        const response = await broker.nextResponse('blob-1')
        expect(response.ok).toBe(true)
        expect(Buffer.from(response.body.data, 'base64')).toEqual(file)
        expect(response.body).toMatchObject({ eof: true, totalSize: file.byteLength })

        // 不属于当前投递引用的 sha256 一律拒绝。
        broker.sendRequest('blob-2', 'agentConfig.blobGet', {
          sha256: '0'.repeat(64),
          offset: 0,
          length: 1024,
        })
        const denied = await broker.nextResponse('blob-2')
        expect(denied.ok).toBe(false)
        expect(denied.error.code).toBe('NOT_FOUND')
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('rejects oversized skill upload bodies with 413 and bad paths with 400', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const oversized = await api(test.gateway, '/api/agent-config/skills/skill-1/files', {
        method: 'POST',
        cookie,
        body: {
          relativePath: 'big.bin',
          dataBase64: 'A'.repeat(8 * 1024 * 1024),
        },
      })
      expect(oversized.status).toBe(413)

      const traversal = await api(test.gateway, '/api/agent-config/skills/skill-1/files', {
        method: 'POST',
        cookie,
        body: { relativePath: '../evil.sh', dataBase64: 'YQ==' },
      })
      expect(traversal.status).toBe(400)
    } finally {
      await test.cleanup()
    }
  })
})

describe('agentConfig.v2 模型目录投影', () => {
  const models = {
    claude: [{ id: 'group/main', label: 'main', efforts: ['low', 'high'], thinking: true, contextWindow: 200000 }],
    opencode: [{ id: 'group/main' }],
  }

  function modelConfig() {
    return configBody({
      model: { ...emptyAgentConfig().model, models },
    })
  }

  async function getWithFeatures(
    gateway: Parameters<typeof api>[0],
    cookie: string,
    features: string[],
  ): Promise<any> {
    const response = await api(gateway, '/api/agent-config', {
      cookie,
      headers: { [FEATURE_HEADER]: features.join(',') },
    })
    expect(response.status).toBe(200)
    return response.json()
  }

  it('projects models out of the Web GET unless agentConfig.v2 is declared', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const seed = await api(test.gateway, '/api/agent-config', {
        method: 'PUT',
        cookie,
        headers: { [FEATURE_HEADER]: 'agentConfig.v2' },
        body: { rev: 0, config: modelConfig() },
      })
      expect(seed.status).toBe(200)

      const legacy = await getAgentConfig(test.gateway, cookie)
      expect(legacy.config.model.models).toBeUndefined()
      expect(legacy.config.model.defaultModels).toEqual(emptyAgentConfig().model.defaultModels)

      const modern = await getWithFeatures(test.gateway, cookie, ['agentConfig.v2'])
      expect(modern.config.model.models).toEqual(models)
    } finally {
      await test.cleanup()
    }
  })

  it('preserves existing models when a legacy Web saves the config', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      await api(test.gateway, '/api/agent-config', {
        method: 'PUT',
        cookie,
        headers: { [FEATURE_HEADER]: 'agentConfig.v2' },
        body: { rev: 0, config: modelConfig() },
      })

      const legacy = await getAgentConfig(test.gateway, cookie)
      expect(legacy.config.model.models).toBeUndefined()
      const saved = await api(test.gateway, '/api/agent-config', {
        method: 'PUT',
        cookie,
        body: {
          rev: legacy.config.rev,
          config: { ...legacy.config, model: { ...legacy.config.model, name: '旧页面保存' } },
        },
      })
      expect(saved.status).toBe(200)

      const modern = await getWithFeatures(test.gateway, cookie, ['agentConfig.v2'])
      expect(modern.config.model.name).toBe('旧页面保存')
      expect(modern.config.model.models).toEqual(models)
    } finally {
      await test.cleanup()
    }
  })

  it('delivers apply with models only to brokers that negotiated agentConfig.v2', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const legacyCredentials = await enrollDevice(test.gateway, cookie)
      const modernCredentials = await enrollDevice(test.gateway, cookie)
      const legacyBroker = await connectBroker(test.gateway, legacyCredentials, ['agentConfig.v1'])
      const modernBroker = await connectBroker(test.gateway, modernCredentials, [
        'agentConfig.v1',
        'agentConfig.v2',
      ])
      try {
        await brokerHello(legacyBroker)
        await brokerHello(modernBroker)
        await waitDeviceStatus(test.gateway, cookie, legacyCredentials.deviceId, 'online')
        await waitDeviceStatus(test.gateway, cookie, modernCredentials.deviceId, 'online')

        await api(test.gateway, '/api/agent-config', {
          method: 'PUT',
          cookie,
          headers: { [FEATURE_HEADER]: 'agentConfig.v2' },
          body: { rev: 0, config: modelConfig() },
        })

        const legacyApply = await receiveApply(legacyBroker)
        expect(legacyApply.config.model.models).toBeUndefined()
        expect(legacyApply.config.model.defaultModels).toEqual(
          emptyAgentConfig().model.defaultModels,
        )

        const modernApply = await receiveApply(modernBroker)
        expect(modernApply.config.model.models).toEqual(models)
      } finally {
        legacyBroker.close()
        modernBroker.close()
      }
    } finally {
      await test.cleanup()
    }
  })
})

describe('agentConfig.v3 多 Provider / 订阅鉴权 / probeAuth 兼容与隔离', () => {
  it('按 agentConfig.v3 投影 Web GET/PUT 并只向 v3 broker 下发多 Provider 与对应密钥', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      await api(test.gateway, '/api/agent-config/secrets/magpie-key', {
        method: 'PUT',
        cookie,
        body: { value: 'SECRET-MAGPIE' },
      })
      await api(test.gateway, '/api/agent-config/secrets/alt-key', {
        method: 'PUT',
        cookie,
        body: { value: 'SECRET-ALT' },
      })

      const legacyCreds = await enrollDevice(test.gateway, cookie)
      const v3Creds = await enrollDevice(test.gateway, cookie)
      const legacyBroker = await connectBroker(test.gateway, legacyCreds, [
        'agentConfig.v1',
        'agentConfig.v2',
        'engines.v1',
        'engines.v2',
      ])
      const v3Broker = await connectBroker(test.gateway, v3Creds, [
        'agentConfig.v1',
        'agentConfig.v2',
        'agentConfig.v3',
        'engines.v1',
        'engines.v2',
      ])

      try {
        await brokerHello(legacyBroker)
        await brokerHello(v3Broker)
        await waitDeviceStatus(test.gateway, cookie, legacyCreds.deviceId, 'online')
        await waitDeviceStatus(test.gateway, cookie, v3Creds.deviceId, 'online')

        const v3Config = configBody({
          providers: [
            {
              id: 'magpie',
              name: 'magpie',
              baseUrl: 'https://magpie.example',
              keySecret: { secretId: 'magpie-key' },
            },
            {
              id: 'alt',
              name: 'Alt Provider',
              baseUrl: 'https://alt.example',
              keySecret: { secretId: 'alt-key' },
            },
          ],
          engineAuth: {
            claude: { mode: 'provider', providerId: 'magpie', defaultModel: 'group/claude' },
            codex: { mode: 'subscription' },
            opencode: { mode: 'provider', providerId: 'alt', defaultModel: 'group/opencode' },
          },
        })
        const putRes = await api(test.gateway, '/api/agent-config', {
          method: 'PUT',
          cookie,
          headers: { [FEATURE_HEADER]: 'agentConfig.v2,engines.v1,engines.v2,agentConfig.v3' },
          body: { rev: 0, config: v3Config },
        })
        expect(putRes.status).toBe(200)

        // 旧版 Web 看不到 providers/engineAuth，保存也不破坏它们
        const oldGet = await api(test.gateway, '/api/agent-config', {
          cookie,
          headers: { [FEATURE_HEADER]: 'agentConfig.v2,engines.v1,engines.v2' },
        })
        const oldJson = (await oldGet.json()) as any
        expect(oldJson.config.providers).toBeUndefined()
        expect(oldJson.config.engineAuth).toBeUndefined()

        const oldSave = await api(test.gateway, '/api/agent-config', {
          method: 'PUT',
          cookie,
          headers: { [FEATURE_HEADER]: 'agentConfig.v2,engines.v1,engines.v2' },
          body: {
            rev: oldJson.config.rev,
            config: { ...oldJson.config, instructions: { text: 'edited-by-v2' } },
          },
        })
        expect(oldSave.status).toBe(200)

        const v3Get = await api(test.gateway, '/api/agent-config', {
          cookie,
          headers: { [FEATURE_HEADER]: 'agentConfig.v2,engines.v1,engines.v2,agentConfig.v3' },
        })
        const v3Json = (await v3Get.json()) as any
        expect(v3Json.config.providers).toHaveLength(2)
        expect(v3Json.config.engineAuth.claude.mode).toBe('provider')
        expect(v3Json.config.engineAuth.codex.mode).toBe('subscription')

        // v2 broker 收到时不带 providers / engineAuth 且不带未被引用的 SECRET-ALT
        const legacyApply = await receiveApply(legacyBroker)
        expect(legacyApply.config.providers).toBeUndefined()
        expect(legacyApply.secrets['alt-key']).toBeUndefined()

        // v3 broker 收到完整 providers / engineAuth 与 alt-key
        const v3Apply = await receiveApply(v3Broker)
        expect(v3Apply.config.providers).toHaveLength(2)
        expect(v3Apply.secrets['alt-key']).toBe('SECRET-ALT')
      } finally {
        legacyBroker.close()
        v3Broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('POST /api/devices/:id/engines/probe-auth 触发探测并在非 v3 请求头下裁剪 auth', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const creds = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, creds, [
        'engines.v1',
        'engines.v2',
        'agentConfig.v3',
      ])
      try {
        await brokerHello(broker)
        await waitDeviceStatus(test.gateway, cookie, creds.deviceId, 'online')

        // 回应 broker 收到 engines.probeAuth 请求
        const probeTask = api(test.gateway, `/api/devices/${creds.deviceId}/engines/probe-auth`, {
          method: 'POST',
          cookie,
          headers: { [FEATURE_HEADER]: 'engines.v1,engines.v2,agentConfig.v3' },
          body: {},
        })
        const req = await broker.nextRequest('engines.probeAuth')
        broker.sendResponse(req.id, {
          engines: {
            claude: { status: 'ready', activeVersion: '2.1.330', auth: { loggedIn: true, account: 'alice@example.com', source: 'host-credentials' } },
            codex: { status: 'ready', activeVersion: '0.162.1', auth: { loggedIn: false } },
            opencode: { status: 'ready', activeVersion: '1.10.2', auth: { loggedIn: false } },
            agy: { status: 'ready', activeVersion: '1.5.14', auth: { loggedIn: true, account: 'g@example.com', source: 'host-oauth' } },
          },
        })

        const probeRes = await probeTask
        expect(probeRes.status).toBe(200)
        const probeJson = (await probeRes.json()) as any
        expect(probeJson.engines.claude.auth?.account).toBe('alice@example.com')

        // 非 v3 请求头看不到 auth，v3 可见
        const v2Devices = await (
          await api(test.gateway, '/api/devices', {
            cookie,
            headers: { [FEATURE_HEADER]: 'engines.v1,engines.v2' },
          })
        ).json() as any
        expect(v2Devices.devices[0].engines.claude.auth).toBeUndefined()

        const v3Devices = await (
          await api(test.gateway, '/api/devices', {
            cookie,
            headers: { [FEATURE_HEADER]: 'engines.v1,engines.v2,agentConfig.v3' },
          })
        ).json() as any
        expect(v3Devices.devices[0].engines.claude.auth).toEqual({
          loggedIn: true,
          account: 'alice@example.com',
          source: 'host-credentials',
        })
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('POST/GET /api/devices/:id/engines/*/login/* 完整转发托管网页登录并同步登录态', async () => {
    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const creds = await enrollDevice(test.gateway, cookie)
      const broker = await connectBroker(test.gateway, creds, [
        'engines.v1',
        'engines.v2',
        'agentConfig.v3',
      ])
      try {
        await brokerHello(broker)
        await waitDeviceStatus(test.gateway, cookie, creds.deviceId, 'online')

        const now = Date.now()
        const startTask = api(
          test.gateway,
          `/api/devices/${creds.deviceId}/engines/codex/login/start`,
          {
            method: 'POST',
            cookie,
            headers: { [FEATURE_HEADER]: 'engines.v1,engines.v2,agentConfig.v3' },
            body: { method: 'device' },
          },
        )
        const startReq = await broker.nextRequest('engines.loginStart')
        expect(startReq.body).toEqual({ engine: 'codex', method: 'device' })
        broker.sendResponse(startReq.id, {
          session: {
            sessionId: 'sess-codex-1',
            engine: 'codex',
            method: 'device',
            status: 'awaiting_browser',
            authUrl: 'https://auth.openai.com/codex/device',
            userCode: '55RE-U8ULF',
            needsInput: false,
            startedAt: now,
            updatedAt: now,
          },
        })
        const startRes = await startTask
        expect(startRes.status).toBe(200)
        const startJson = (await startRes.json()) as any
        expect(startJson.session.userCode).toBe('55RE-U8ULF')

        const submitTask = api(
          test.gateway,
          `/api/devices/${creds.deviceId}/engines/login/sess-codex-1/submit`,
          {
            method: 'POST',
            cookie,
            headers: { [FEATURE_HEADER]: 'engines.v1,engines.v2,agentConfig.v3' },
            body: { input: 'code-123' },
          },
        )
        const submitReq = await broker.nextRequest('engines.loginSubmit')
        expect(submitReq.body).toEqual({ sessionId: 'sess-codex-1', input: 'code-123' })
        broker.sendResponse(submitReq.id, {
          session: {
            sessionId: 'sess-codex-1',
            engine: 'codex',
            method: 'device',
            status: 'submitting',
            needsInput: false,
            startedAt: now,
            updatedAt: now + 10,
          },
        })
        expect((await submitTask).status).toBe(200)

        const pollTask = api(
          test.gateway,
          `/api/devices/${creds.deviceId}/engines/login/sess-codex-1`,
          {
            method: 'GET',
            cookie,
            headers: { [FEATURE_HEADER]: 'engines.v1,engines.v2,agentConfig.v3' },
          },
        )
        const pollReq = await broker.nextRequest('engines.loginPoll')
        expect(pollReq.body).toEqual({ sessionId: 'sess-codex-1' })
        broker.sendResponse(pollReq.id, {
          session: {
            sessionId: 'sess-codex-1',
            engine: 'codex',
            method: 'device',
            status: 'succeeded',
            needsInput: false,
            auth: { loggedIn: true, account: 'bob@openai.example', source: 'host-auth-json' },
            startedAt: now,
            updatedAt: now + 20,
          },
          engines: {
            claude: { status: 'ready', activeVersion: '2.1.330', auth: { loggedIn: false } },
            codex: {
              status: 'ready',
              activeVersion: '0.172.0',
              auth: { loggedIn: true, account: 'bob@openai.example', source: 'host-auth-json' },
            },
            opencode: { status: 'ready', activeVersion: '2.4.2', auth: { loggedIn: false } },
            agy: { status: 'ready', activeVersion: '1.5.18', auth: { loggedIn: false } },
          },
        })
        const pollRes = await pollTask
        expect(pollRes.status).toBe(200)
        const pollJson = (await pollRes.json()) as any
        expect(pollJson.session.status).toBe('succeeded')
        expect(pollJson.engines.codex.auth?.account).toBe('bob@openai.example')

        // 校验 gateway 已持久化最新登录态
        const devicesJson = (await (
          await api(test.gateway, '/api/devices', {
            cookie,
            headers: { [FEATURE_HEADER]: 'engines.v1,engines.v2,agentConfig.v3' },
          })
        ).json()) as any
        expect(devicesJson.devices[0].engines.codex.auth?.account).toBe('bob@openai.example')
      } finally {
        broker.close()
      }
    } finally {
      await test.cleanup()
    }
  })

  it('POST /api/agent-config/providers/sync-models 同步 /v1/models 落盘、幂等、草稿与脱敏', async () => {
    let failUpstream = false
    const upstream = createServer((req, res) => {
      if (req.url === '/v1/models') {
        if (failUpstream) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: `bad key ${SENTINEL}` }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            data: [
              {
                id: 'group/main',
                display_name: 'main',
                context_window: 1000000,
                reasoning: true,
                reasoning_levels: ['high'],
                pricing: { prompt: '0.000004', completion: '0.00002' },
              },
              {
                id: 'group/oracle',
                display_name: 'oracle',
              },
            ],
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', () => resolve()))
    const port = (upstream.address() as { port: number }).port
    const baseUrl = `http://127.0.0.1:${port}`

    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      await api(test.gateway, '/api/agent-config/secrets/magpie-key', {
        method: 'PUT',
        cookie,
        body: { value: SENTINEL },
      })
      const putRes = await api(test.gateway, '/api/agent-config', {
        method: 'PUT',
        cookie,
        body: {
          rev: 0,
          config: configBody({
            model: {
              name: 'magpie',
              baseUrl,
              keySecret: { secretId: 'magpie-key' },
              defaultModels: { claude: 'group/main', codex: 'group/main', opencode: 'group/main' },
            },
          }),
        },
      })
      expect(putRes.status).toBe(200)

      // 1. 首次落盘同步：自动物化 providers 与三引擎目录并升 rev
      const sync1 = await api(test.gateway, '/api/agent-config/providers/sync-models', {
        method: 'POST',
        cookie,
        body: {},
      })
      expect(sync1.status).toBe(200)
      const body1 = (await sync1.json()) as any
      expect(body1.changed).toBe(true)
      expect(body1.rev).toBe(2)
      expect(body1.results).toHaveLength(1)
      expect(body1.results[0]).toMatchObject({ providerId: 'magpie', ok: true, count: 2 })

      const cfgAfterRes = await api(test.gateway, '/api/agent-config', {
        cookie,
        headers: { [FEATURE_HEADER]: 'agentConfig.v2,agentConfig.v3' },
      })
      expect(cfgAfterRes.status).toBe(200)
      const cfgAfter = (await cfgAfterRes.json()) as any
      expect(cfgAfter.config.providers).toHaveLength(1)
      expect(cfgAfter.config.providers[0].models.claude).toHaveLength(2)
      expect(cfgAfter.config.providers[0].models.codex[0].pricing).toEqual({
        inputPer1M: 4,
        outputPer1M: 20,
      })

      // 2. 二次同步幂等：不再升 rev
      const sync2 = await api(test.gateway, '/api/agent-config/providers/sync-models', {
        method: 'POST',
        cookie,
        body: { providerId: 'magpie' },
      })
      expect(sync2.status).toBe(200)
      const body2 = (await sync2.json()) as any
      expect(body2.changed).toBe(false)
      expect(body2.rev).toBe(2)

      // 3. 草稿模式 persist: false 不改配置、返回 models
      const syncDraft = await api(test.gateway, '/api/agent-config/providers/sync-models', {
        method: 'POST',
        cookie,
        body: { providerId: 'custom-p', baseUrl, secretId: 'magpie-key', persist: false },
      })
      expect(syncDraft.status).toBe(200)
      const bodyDraft = (await syncDraft.json()) as any
      expect(bodyDraft.changed).toBe(false)
      expect(bodyDraft.results[0].models).toHaveLength(2)

      // 4. 上游错误响应中的密钥必须脱敏
      failUpstream = true
      const syncErr = await api(test.gateway, '/api/agent-config/providers/sync-models', {
        method: 'POST',
        cookie,
        body: { providerId: 'magpie', persist: false },
      })
      expect(syncErr.status).toBe(200)
      const errText = await syncErr.text()
      expect(errText).not.toContain(SENTINEL)
      expect(JSON.parse(errText).results[0]).toMatchObject({
        ok: false,
        error: expect.stringContaining('[redacted]'),
      })
    } finally {
      await new Promise<void>(resolve => upstream.close(() => resolve()))
      await test.cleanup()
    }
  })
})
