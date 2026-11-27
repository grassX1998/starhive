import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createEmptyTailnetPolicyModel, type TailnetNodeView } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { BrokerEventBus } from './broker/events.js'
import { BrokerHub } from './brokerHub.js'
import type { TailnetConfig } from './config.js'
import { HeadscaleClient } from './headscale.js'
import { Store } from './store.js'
import {
  checkRouteDanger,
  compileTailnetPolicy,
  detectRelayConverged,
  simulateTailnetConnectivity,
  TailnetPolicyError,
  TailnetPolicyService,
} from './tailnetPolicy.js'
import type { Logger } from './types.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

const silentLogger: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

const SAMPLE_NODES: TailnetNodeView[] = [
  {
    nodeId: '1',
    hostname: 'magpie',
    givenName: 'magpie',
    hostAlias: 'magpie',
    ipAddresses: ['100.64.0.1'],
    primaryIp: '100.64.0.1',
    dnsName: 'magpie.hive.internal',
    online: true,
    kind: 'relay',
    sysTags: ['tag:starhive-relay'],
    customTags: [],
    availableRoutes: [],
    exitNodeAdvertised: false,
    exitNodeApproved: false,
  },
  {
    nodeId: '3',
    hostname: 'glu-server',
    givenName: 'glu-server',
    hostAlias: 'glu-server',
    ipAddresses: ['100.64.0.3'],
    primaryIp: '100.64.0.3',
    dnsName: 'glu-server.hive.internal',
    online: true,
    kind: 'hub',
    sysTags: ['tag:starhive-hub'],
    customTags: [],
    availableRoutes: [],
    exitNodeAdvertised: false,
    exitNodeApproved: false,
  },
  {
    nodeId: '4',
    deviceId: 'dev-research',
    hostname: 'glu-research',
    givenName: 'glu-research',
    hostAlias: 'glu-research',
    ipAddresses: ['100.64.0.4'],
    primaryIp: '100.64.0.4',
    dnsName: 'glu-research.hive.internal',
    online: true,
    kind: 'device',
    sysTags: ['tag:starhive-device'],
    customTags: ['tag:role-gpu'],
    availableRoutes: [
      { cidr: '192.168.50.0/24', approved: false, danger: false },
      { cidr: '10.156.217.0/24', approved: false, danger: true, dangerReason: 'ZeroTier 冲突' },
    ],
    exitNodeAdvertised: false,
    exitNodeApproved: false,
  },
  {
    nodeId: '5',
    deviceId: 'dev-mac',
    hostname: 'grassdemacbook-air',
    givenName: 'grassdemacbook-air',
    hostAlias: 'grassdemacbook-air',
    ipAddresses: ['100.64.0.5'],
    primaryIp: '100.64.0.5',
    dnsName: 'grassdemacbook-air.hive.internal',
    online: true,
    kind: 'device',
    sysTags: ['tag:starhive-device'],
    customTags: ['tag:role-personal'],
    availableRoutes: [],
    exitNodeAdvertised: false,
    exitNodeApproved: false,
  },
]

describe('tailnetPolicy compiler & simulator', () => {
  it('compiles system baseline with converged relay icmp rule and device exposures', () => {
    const model = {
      ...createEmptyTailnetPolicyModel(),
      customTags: [
        { name: 'tag:role-gpu', label: 'GPU' },
        { name: 'tag:role-personal', label: '个人终端' },
      ],
      nodePolicies: {
        '4': {
          customTags: ['tag:role-gpu'],
          exposures: [
            {
              id: 'ex-1',
              name: 'vLLM',
              ports: '8000',
              proto: 'tcp' as const,
              sources: ['tag:role-personal'],
              enabled: true,
            },
          ],
          routes: {
            '192.168.50.0/24': { approved: true, allowedSources: ['tag:role-personal'] },
          },
          exitNodeApproved: false,
          exitNodeSources: [],
        },
        '5': {
          customTags: ['tag:role-personal'],
          exposures: [],
          routes: {},
          exitNodeApproved: false,
          exitNodeSources: [],
        },
      },
    }

    const compiled = compileTailnetPolicy({
      model,
      nodes: SAMPLE_NODES,
      user: 'starhive',
    })

    expect(compiled.errors).toEqual([])
    expect(detectRelayConverged(compiled.serialized)).toBe(true)
    expect(compiled.policy.tagOwners['tag:role-gpu']).toEqual(['starhive@'])
    expect(compiled.policy.hosts['glu-research']).toBe('100.64.0.4')
    expect(
      compiled.policy.acls.some(
        r => r.src.includes('tag:starhive-relay') && r.proto === 'icmp',
      ),
    ).toBe(true)
    expect(
      compiled.policy.acls.some(
        r => r.proto === 'tcp' && r.src.includes('tag:role-personal') && r.dst.includes('glu-research:8000'),
      ),
    ).toBe(true)
    expect(compiled.policy.tests?.some(t => t.src === 'magpie' && t.deny?.includes('glu-research:22'))).toBe(
      true,
    )
  })

  it('blocks dangerous conflicting subnet routes and unsafe raw relay rules', () => {
    expect(checkRouteDanger('100.64.0.0/10').danger).toBe(true)
    expect(checkRouteDanger('10.156.217.0/24').danger).toBe(true)
    expect(checkRouteDanger('192.168.50.0/24').danger).toBe(false)

    const model = {
      ...createEmptyTailnetPolicyModel(),
      nodePolicies: {
        '4': {
          customTags: [],
          exposures: [],
          routes: {
            '10.156.217.0/24': { approved: true, allowedSources: ['tag:starhive-admin'] },
          },
          exitNodeApproved: true,
          exitNodeSources: [],
        },
      },
      rawAppendAcls: [
        { action: 'accept' as const, src: ['tag:starhive-relay'], dst: ['tag:starhive-device:*'] },
      ],
    }

    const compiled = compileTailnetPolicy({
      model,
      nodes: SAMPLE_NODES,
      user: 'starhive',
    })
    expect(compiled.errors.some(e => e.includes('10.156.217.0/24'))).toBe(true)
    expect(compiled.errors.some(e => e.includes('出口节点'))).toBe(true)
    expect(compiled.errors.some(e => e.includes('中继最小权限基线'))).toBe(true)
  })

  it('simulates connectivity accurately across baseline, exposures, and relay isolation', () => {
    const model = {
      ...createEmptyTailnetPolicyModel(),
      customTags: [{ name: 'tag:role-personal', label: '个人' }],
      nodePolicies: {
        '4': {
          customTags: [],
          exposures: [
            {
              id: 'ex-1',
              name: 'vLLM',
              ports: '8000-8002',
              proto: 'tcp' as const,
              sources: ['tag:role-personal'],
              enabled: true,
            },
          ],
          routes: {},
          exitNodeApproved: false,
          exitNodeSources: [],
        },
        '5': {
          customTags: ['tag:role-personal'],
          exposures: [],
          routes: {},
          exitNodeApproved: false,
          exitNodeSources: [],
        },
      },
    }

    expect(
      simulateTailnetConnectivity({
        model,
        nodes: SAMPLE_NODES,
        srcNodeId: '5',
        dstNodeId: '4',
        port: 8001,
        proto: 'tcp',
      }).allowed,
    ).toBe(true)

    expect(
      simulateTailnetConnectivity({
        model,
        nodes: SAMPLE_NODES,
        srcNodeId: '5',
        dstNodeId: '4',
        port: 8888,
        proto: 'tcp',
      }).allowed,
    ).toBe(false)

    // Mesh baseline 8445 allowed
    expect(
      simulateTailnetConnectivity({
        model,
        nodes: SAMPLE_NODES,
        srcNodeId: '5',
        dstNodeId: '4',
        port: 8445,
        proto: 'tcp',
      }).allowed,
    ).toBe(true)

    // Relay blocked from accessing device SSH
    const relayRes = simulateTailnetConnectivity({
      model,
      nodes: SAMPLE_NODES,
      srcNodeId: '1',
      dstNodeId: '4',
      port: 22,
      proto: 'tcp',
    })
    expect(relayRes.allowed).toBe(false)
    expect(relayRes.matchedRule).toContain('中继')
  })
})

describe('TailnetPolicyService lifecycle', () => {
  async function createHarness(mode: 'database' | 'file') {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-tp-'))
    const apiKeyFile = join(dir, 'api-key')
    writeFileSync(apiKeyFile, 'secret-key\n', { mode: 0o600 })
    const store = new Store(join(dir, 'gateway.db'))
    store.migrate()
    cleanups.push(() => {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    })

    let livePolicy = JSON.stringify({
      acls: [{ action: 'accept', src: ['tag:starhive-relay'], dst: ['tag:starhive-device:*'] }],
    })
    let updatedAt: string | null = mode === 'database' ? '2026-11-27T01:00:00Z' : null
    const tagUpdates: Array<{ nodeId: string; tags: string[] }> = []
    const routeUpdates: Array<{ nodeId: string; routes: string[] }> = []

    const server = createServer((req, res) => {
      let text = ''
      req.on('data', chunk => (text += chunk.toString('utf8')))
      req.on('end', () => {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const body = text === '' ? undefined : (JSON.parse(text) as Record<string, unknown>)
        res.setHeader('content-type', 'application/json')
        if (req.method === 'GET' && url.pathname === '/api/v1/node') {
          res.end(
            JSON.stringify({
              nodes: [
                {
                  id: '3',
                  name: 'glu-server',
                  givenName: 'glu-server',
                  ipAddresses: ['100.64.0.3'],
                  online: true,
                  tags: ['tag:starhive-hub'],
                },
                {
                  id: '4',
                  name: 'glu-research',
                  givenName: 'glu-research',
                  ipAddresses: ['100.64.0.4'],
                  online: true,
                  tags: ['tag:starhive-device'],
                  availableRoutes: ['192.168.50.0/24'],
                  approvedRoutes: [],
                },
              ],
            }),
          )
          return
        }
        if (req.method === 'GET' && url.pathname === '/api/v1/policy') {
          res.end(JSON.stringify({ policy: livePolicy, updatedAt }))
          return
        }
        if (req.method === 'POST' && url.pathname === '/api/v1/policy/check') {
          res.end('{}')
          return
        }
        if (req.method === 'PUT' && url.pathname === '/api/v1/policy') {
          if (mode === 'file') {
            res.statusCode = 500
            res.end(JSON.stringify({ message: "update is disabled for modes other than 'database'" }))
            return
          }
          livePolicy = String(body?.policy ?? '')
          updatedAt = '2026-11-27T02:00:00Z'
          res.end(JSON.stringify({ policy: livePolicy, updatedAt }))
          return
        }
        const tagMatch = /^\/api\/v1\/node\/([^/]+)\/tags$/.exec(url.pathname)
        if (req.method === 'POST' && tagMatch !== null) {
          tagUpdates.push({ nodeId: tagMatch[1] as string, tags: (body?.tags as string[]) ?? [] })
          res.end('{}')
          return
        }
        const routeMatch = /^\/api\/v1\/node\/([^/]+)\/approve_routes$/.exec(url.pathname)
        if (req.method === 'POST' && routeMatch !== null) {
          routeUpdates.push({
            nodeId: routeMatch[1] as string,
            routes: (body?.routes as string[]) ?? [],
          })
          res.end('{}')
          return
        }
        res.statusCode = 404
        res.end('{}')
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    const addr = server.address()
    if (addr === null || typeof addr === 'string') throw new Error('bind failed')
    const apiUrl = `http://127.0.0.1:${addr.port}`

    const brokerHub = new BrokerHub({
      store,
      getConfig: () => ({ rev: 0, params: {} }),
      clock: () => 1700000000000,
      logger: silentLogger,
      requestTimeoutMs: 2000,
      heartbeatCheckIntervalMs: 60_000,
      ...new BrokerEventBus().toBrokerHubCallbacks(),
    })
    cleanups.push(() => brokerHub.close())

    const client = new HeadscaleClient({ apiUrl, apiKeyFile, user: 'starhive' })
    const tailnetConfig: TailnetConfig = {
      controlUrl: 'https://control.hive.internal:8444',
      apiUrl,
      apiKeyFile,
      user: 'starhive',
      bootstrapPin: 'sha256//AAAA',
      controlHost: 'control.hive.internal',
      entries: [{ name: 'magpie', publicIp: '1.2.3.4' }],
      hubTailnetUrl: 'https://100.64.0.3:8443',
      hubPin: 'sha256//BBBB',
      tailscalePackage: 'tailscale.tgz',
      deviceTag: 'tag:starhive-device',
      adminTag: 'tag:starhive-admin',
    }
    const service = new TailnetPolicyService({
      store,
      brokerHub,
      getTailnetConfig: () => tailnetConfig,
      getHeadscaleClient: () => client,
      clock: () => 1700000000000,
      logger: silentLogger,
    })

    return {
      service,
      tagUpdates,
      routeUpdates,
      setLivePolicy: (next: string) => {
        livePolicy = next
      },
    }
  }

  it('publishes policy, syncs tags & routes, detects drift, and rolls back cleanly', async () => {
    const { service, tagUpdates, routeUpdates, setLivePolicy } = await createHarness('database')

    const initial = await service.getState()
    expect(initial.controlMode).toBe('database')
    expect(initial.relayConverged).toBe(false)

    const nextModel = {
      ...initial.model,
      customTags: [{ name: 'tag:role-gpu', label: 'GPU 算力' }],
      nodePolicies: {
        ...initial.model.nodePolicies,
        '4': {
          customTags: ['tag:role-gpu'],
          exposures: [
            {
              id: 'ex-vllm',
              name: 'vLLM',
              ports: '8000',
              proto: 'tcp' as const,
              sources: ['tag:starhive-device'],
              enabled: true,
            },
          ],
          routes: {
            '192.168.50.0/24': { approved: true, allowedSources: ['tag:starhive-device'] },
          },
          exitNodeApproved: false,
          exitNodeSources: [],
        },
      },
    }

    const published = await service.publish({
      model: nextModel,
      message: '首次收敛中继并开放 vLLM',
    })
    expect(published.revision).toBe(1)
    expect(published.state.relayConverged).toBe(true)
    expect(published.state.driftDetected).toBe(false)
    expect(tagUpdates).toEqual([{ nodeId: '4', tags: ['tag:starhive-device', 'tag:role-gpu'] }])
    expect(routeUpdates).toEqual([{ nodeId: '4', routes: ['192.168.50.0/24'] }])

    // 模拟外部 CLI 修改策略触发漂移检测
    setLivePolicy('{"acls":[]}')
    const drifted = await service.getState()
    expect(drifted.driftDetected).toBe(true)
    await expect(service.publish({ model: nextModel })).rejects.toBeInstanceOf(TailnetPolicyError)

    // 回滚到 v1 可自动覆盖漂移并创建 v2
    const rolledBack = await service.rollback({ targetRevision: 1 })
    expect(rolledBack.revision).toBe(2)
    expect(rolledBack.state.driftDetected).toBe(false)
  })

  it('treats headscale file mode as read-only and blocks publish with 409', async () => {
    const { service } = await createHarness('file')
    const state = await service.getState()
    expect(state.controlMode).toBe('file')
    await expect(service.publish({ model: state.model })).rejects.toMatchObject({
      status: 409,
      code: 'CONFLICT',
    })
  })
})
