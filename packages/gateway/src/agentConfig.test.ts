import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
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
