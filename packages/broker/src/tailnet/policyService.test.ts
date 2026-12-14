import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createEmptyTailnetPolicyModel,
  type DeviceSummary,
  type HeadscaleNodeLike,
  type TailnetPolicyModel,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BrokerRequestError } from '../shared/errors.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import {
  BrokerHeadscaleError,
  type BrokerHeadscaleClient,
  type HeadscalePolicySnapshot,
} from './headscaleClient.js'
import {
  BrokerTailnetPolicyService,
  WORKSPACE_TAILNET_POLICY_KEY,
  type WorkspaceTailnetPolicyRecord,
} from './policyService.js'

const tempDirs: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-tailnet-policy-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const TEST_NODES: HeadscaleNodeLike[] = [
  {
    id: '1',
    name: 'node-root',
    givenName: 'node-root',
    ipAddresses: ['100.64.0.1'],
    online: true,
    tags: ['tag:sh-sys-admin'],
    availableRoutes: [],
    approvedRoutes: [],
    subnetRoutes: [],
  },
  {
    id: '2',
    name: 'node-worker',
    givenName: 'node-worker',
    ipAddresses: ['100.64.0.2'],
    online: true,
    tags: ['tag:sh-sys-worker'],
    availableRoutes: [],
    approvedRoutes: [],
    subnetRoutes: [],
  },
]

const TEST_DEVICES: DeviceSummary[] = [
  {
    deviceId: 'dev-root',
    hostname: 'node-root',
    os: 'linux',
    arch: 'x64',
    version: '1.0.0',
    status: 'online',
    lastSeenAt: '2026-01-01T00:00:00Z',
  },
  {
    deviceId: 'dev-untrusted',
    hostname: 'node-worker',
    os: 'linux',
    arch: 'x64',
    version: '1.0.0',
    status: 'online',
    lastSeenAt: '2026-01-01T00:00:00Z',
  },
]

function makeModel(tagName?: string): TailnetPolicyModel {
  const base = createEmptyTailnetPolicyModel()
  if (tagName === undefined) return base
  return {
    ...base,
    customTags: [{ name: tagName, label: tagName.replace(/^tag:/, '') }],
  }
}

interface TestFixtureOptions {
  withWorkspace?: boolean
  selfIsTrusted?: boolean
  initialSnapshot?: HeadscalePolicySnapshot
}

function createFixture(options: TestFixtureOptions = {}) {
  const root = makeTempRoot()
  let snapshot: HeadscalePolicySnapshot = options.initialSnapshot ?? {
    policy: '',
    updatedAt: null,
    empty: true,
  }
  const configMap = new Map<string, unknown>()

  const clientMock = {
    user: 'starhive',
    listNodes: vi.fn(async () => TEST_NODES),
    getPolicy: vi.fn(async () => snapshot),
    checkPolicy: vi.fn(async () => ({ ok: true as const })),
    setPolicy: vi.fn(async (policy: string) => {
      snapshot = { policy, updatedAt: '2026-01-01T00:00:00Z' }
      return snapshot
    }),
    setNodeTags: vi.fn(async () => undefined),
    approveNodeRoutes: vi.fn(async () => undefined),
  }

  const trustedSet = new Set(['dev-root', 'dev-trusted'])
  const putConfig = vi.fn(async (key: string, value: unknown) => {
    configMap.set(key, value)
  })
  const workspace =
    options.withWorkspace === false
      ? null
      : ({
          isTrusted: options.selfIsTrusted ?? true,
          isTrustedRole: (id: string) => trustedSet.has(id),
          getConfig: <T,>(key: string) => configMap.get(key) as T | undefined,
          putConfig,
        } as unknown as WorkspaceRuntime)

  let tick = Date.parse('2026-01-01T00:00:00Z')
  const service = new BrokerTailnetPolicyService({
    root,
    selfDeviceId: 'dev-root',
    hostname: 'node-root',
    client: clientMock as unknown as BrokerHeadscaleClient,
    listDevices: () => TEST_DEVICES,
    workspace,
    now: () => {
      tick += 1_000
      return new Date(tick)
    },
  })

  return {
    service,
    clientMock,
    putConfig,
    setLiveSnapshot: (next: HeadscalePolicySnapshot) => {
      snapshot = next
    },
    getWorkspacePolicy: () => configMap.get(WORKSPACE_TAILNET_POLICY_KEY) as WorkspaceTailnetPolicyRecord | undefined,
  }
}

describe('BrokerTailnetPolicyService', () => {
  describe('role permission matrix (root / trusted / untrusted)', () => {
    it.each([
      { role: 'root', callerId: 'dev-root', allowed: true },
      { role: 'trusted', callerId: 'dev-trusted', allowed: true },
      { role: 'untrusted', callerId: 'dev-untrusted', allowed: false },
      { role: 'unknown', callerId: 'dev-stranger', allowed: false },
    ])('publish for $role ($callerId) -> allowed=$allowed', async ({ callerId, allowed }) => {
      const { service } = createFixture()
      const promise = service.publish({ model: makeModel('tag:app') }, callerId)
      if (allowed) {
        const res = await promise
        expect(res.revision).toBe(1)
      } else {
        await expect(promise).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
      }
    })

    it.each([
      { role: 'root', callerId: 'dev-root', allowed: true },
      { role: 'trusted', callerId: 'dev-trusted', allowed: true },
      { role: 'untrusted', callerId: 'dev-untrusted', allowed: false },
    ])('rollback for $role ($callerId) -> allowed=$allowed', async ({ callerId, allowed }) => {
      const { service } = createFixture()
      await service.publish({ model: makeModel('tag:v1') }, 'dev-root')
      await service.publish({ model: makeModel('tag:v2') }, 'dev-root')

      const promise = service.rollback({ targetRevision: 1 }, callerId)
      if (allowed) {
        const res = await promise
        expect(res.revision).toBe(3)
      } else {
        await expect(promise).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
      }
    })

    it('allows publish without workspace (standalone mode)', async () => {
      const { service } = createFixture({ withWorkspace: false })
      const res = await service.publish({ model: makeModel('tag:solo') }, 'dev-untrusted')
      expect(res.revision).toBe(1)
    })
  })

  describe('concurrent mutation serialization', () => {
    it('serializes concurrent publish calls and rejects stale expectedRevision after first commits', async () => {
      const { service, clientMock, setLiveSnapshot } = createFixture()
      const events: string[] = []
      let releaseFirst!: () => void
      const firstGate = new Promise<void>(resolve => {
        releaseFirst = resolve
      })

      let callIndex = 0
      clientMock.setPolicy.mockImplementation(async (policy: string) => {
        callIndex += 1
        events.push(`setPolicy:start:${callIndex}`)
        if (callIndex === 1) await firstGate
        setLiveSnapshot({ policy, updatedAt: '2026-01-01T00:00:05Z' })
        events.push(`setPolicy:end:${callIndex}`)
        return { policy, updatedAt: '2026-01-01T00:00:05Z' }
      })

      const p1 = service.publish({ model: makeModel('tag:first'), expectedRevision: 0 }, 'dev-root')
      const p2 = service.publish({ model: makeModel('tag:second'), expectedRevision: 0 }, 'dev-trusted')

      // 等待 p1 进入 setPolicy，验证 p2 尚未触发第二次 setPolicy
      await vi.waitFor(() => expect(events).toEqual(['setPolicy:start:1']))
      releaseFirst()

      const r1 = await p1
      expect(r1.revision).toBe(1)
      await expect(p2).rejects.toMatchObject({ code: 'CONFLICT' })
      expect(events).toEqual(['setPolicy:start:1', 'setPolicy:end:1'])
    })

    it('recovers mutation queue after a failed publish', async () => {
      const { service, clientMock, setLiveSnapshot } = createFixture()
      clientMock.setPolicy
        .mockRejectedValueOnce(new BrokerHeadscaleError('temporary down', 503))
        .mockImplementationOnce(async (policy: string) => {
          const snap = { policy, updatedAt: '2026-01-01T00:00:10Z' }
          setLiveSnapshot(snap)
          return snap
        })

      await expect(service.publish({ model: makeModel('tag:fail') }, 'dev-root')).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
      })
      const ok = await service.publish({ model: makeModel('tag:ok') }, 'dev-root')
      expect(ok.revision).toBe(1)
    })
  })

  describe('driftDetected & controlMode guards', () => {
    it('blocks publish on external drift unless forceOverrideDrift is true', async () => {
      const { service, setLiveSnapshot } = createFixture()
      const first = await service.publish({ model: makeModel('tag:v1') }, 'dev-root')
      expect(first.state.driftDetected).toBe(false)

      // 模拟外部直接修改 Headscale 策略造成漂移
      setLiveSnapshot({
        policy: JSON.stringify({ groups: {}, acls: [{ action: 'accept', src: ['*'], dst: ['*:8445'] }] }),
        updatedAt: '2026-01-01T01:00:00Z',
      })
      const drifted = await service.getState()
      expect(drifted.driftDetected).toBe(true)

      await expect(service.publish({ model: makeModel('tag:v2') }, 'dev-root')).rejects.toMatchObject({
        code: 'CONFLICT',
      })

      const forced = await service.publish(
        { model: makeModel('tag:v2'), forceOverrideDrift: true },
        'dev-root',
      )
      expect(forced.revision).toBe(2)
      expect(forced.state.driftDetected).toBe(false)
    })

    it.each([
      {
        mode: 'file',
        setup: (fx: ReturnType<typeof createFixture>) =>
          fx.setLiveSnapshot({ policy: '{"acls":[]}', updatedAt: null }),
        expectedCode: 'CONFLICT',
      },
      {
        mode: 'unavailable',
        setup: (fx: ReturnType<typeof createFixture>) =>
          fx.clientMock.getPolicy.mockRejectedValue(new Error('connect ECONNREFUSED')),
        expectedCode: 'SERVICE_UNAVAILABLE',
      },
    ])('rejects publish when controlMode is $mode', async ({ setup, expectedCode }) => {
      const fx = createFixture()
      setup(fx)
      await expect(fx.service.publish({ model: makeModel('tag:x') }, 'dev-root')).rejects.toMatchObject({
        code: expectedCode,
      })
    })
  })

  describe('history rollback & workspace sync', () => {
    it('rolls back to target revision even under drift, rejects unknown revision, and syncs NS2 when trusted', async () => {
      const { service, setLiveSnapshot, putConfig, getWorkspacePolicy } = createFixture({
        selfIsTrusted: true,
      })
      const modelV1 = makeModel('tag:alpha')
      const modelV2 = makeModel('tag:beta')
      await service.publish({ model: modelV1, message: 'init alpha' }, 'dev-root')
      await service.publish({ model: modelV2, message: 'switch beta' }, 'dev-root')

      await expect(service.rollback({ targetRevision: 99 }, 'dev-root')).rejects.toThrow(BrokerRequestError)
      await expect(service.rollback({ targetRevision: 99 }, 'dev-root')).rejects.toMatchObject({
        code: 'NOT_FOUND',
      })

      // 外部漂移下回滚应携带 forceOverrideDrift=true 成功恢复 modelV1
      setLiveSnapshot({ policy: '{"acls":[]}', updatedAt: '2026-01-01T02:00:00Z' })
      const rolled = await service.rollback({ targetRevision: 1 }, 'dev-trusted')
      expect(rolled.revision).toBe(3)
      expect(rolled.state.model.customTags).toEqual(modelV1.customTags)
      expect(rolled.state.history.map(h => h.revision)).toEqual([3, 2, 1])
      expect(putConfig).toHaveBeenCalledTimes(3)
      expect(getWorkspacePolicy()?.revision).toBe(3)
    })

    it('skips workspace NS2 write when local node is not trusted', async () => {
      const { service, putConfig } = createFixture({ selfIsTrusted: false })
      const res = await service.publish({ model: makeModel('tag:local') }, 'dev-root')
      expect(res.revision).toBe(1)
      expect(putConfig).not.toHaveBeenCalled()
    })
  })
})
