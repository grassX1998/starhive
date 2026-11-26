import type { BrokerFeature, DeviceSummary, SubtaskCreateResponse } from '@starhive/protocol'
import { describe, expect, it, vi } from 'vitest'

import { createMeshClusterTransport, type MeshSubtaskPeerPool } from './subtaskTransport.js'

function makeSummary(deviceId: string, hostname: string, status: 'online' | 'offline' = 'online'): DeviceSummary {
  return {
    deviceId,
    hostname,
    os: 'linux',
    arch: 'x64',
    version: '0.3.0',
    status,
    lastSeenAt: '2026-11-26T00:00:00.000Z',
  }
}

function makeFakePool(options: {
  summaries: DeviceSummary[]
  onlineIds?: Set<string>
  connectableIds?: Set<string>
  featuresByPeer?: Record<string, BrokerFeature[]>
  onRequest?: (deviceId: string, op: string, body: unknown) => Promise<unknown>
}): MeshSubtaskPeerPool {
  const online = new Set(options.onlineIds ?? [])
  const connectable = new Set(options.connectableIds ?? [])
  const summaryMap = new Map(options.summaries.map(item => [item.deviceId, item]))
  return {
    listSummaries: () => options.summaries,
    getSummary: id => summaryMap.get(id),
    isOnline: id => online.has(id),
    hasFeature: (id, feature) =>
      online.has(id) && (options.featuresByPeer?.[id]?.includes(feature) ?? false),
    ensureConnected: async id => {
      if (online.has(id)) return true
      if (connectable.has(id)) {
        online.add(id)
        return true
      }
      return false
    },
    request: async (deviceId, op, body) => {
      if (options.onRequest === undefined) throw new Error('unexpected request')
      return (await options.onRequest(deviceId, op, body)) as never
    },
  }
}

describe('createMeshClusterTransport', () => {
  it('discovers local + mTLS P2P peer projects with zero gateway dependency', async () => {
    const requestSpy = vi.fn(async (deviceId: string, op: string) => {
      expect(op).toBe('projects.list')
      if (deviceId === 'dev-b') {
        return { projects: [{ path: '/srv/backend', addedAt: '2026-11-25T00:00:00.000Z' }] }
      }
      return { projects: [] }
    })
    const pool = makeFakePool({
      summaries: [makeSummary('dev-b', 'glu-research', 'offline')],
      connectableIds: new Set(['dev-b']),
      featuresByPeer: { 'dev-b': ['mesh.v1', 'subtasks.v1'] },
      onRequest: requestSpy,
    })

    const transport = createMeshClusterTransport({
      selfNodeId: 'dev-a',
      getSelfHostname: () => 'glu-server',
      listLocalProjects: () => [{ path: '/srv/starhive', addedAt: '2026-11-25T00:00:00.000Z' }],
      getPeerPool: () => pool,
      // 模拟无网关连接
      fallbackGateway: {
        hasSubtasks: () => false,
        listProjects: vi.fn(async () => []),
        callNode: vi.fn(async () => ({})),
      },
    })

    const projects = await transport.listClusterProjects()
    expect(projects).toEqual([
      { nodeId: 'dev-a', hostname: 'glu-server', online: true, path: '/srv/starhive', name: 'starhive' },
      { nodeId: 'dev-b', hostname: 'glu-research', online: true, path: '/srv/backend', name: 'backend' },
    ])
    expect(requestSpy).toHaveBeenCalledWith('dev-b', 'projects.list', {})
  })

  it('calls remote peer directly over mTLS P2P when peer is reachable and supports subtasks.v1', async () => {
    const mockRes: SubtaskCreateResponse = {
      linkId: 'sub_123456',
      chatId: 'subchat00001',
      worktree: { path: '/wt/sub', branch: 'task/sub', baseBranch: 'main' },
      reused: false,
    }
    const peerRequest = vi.fn(async () => mockRes)
    const gatewayCall = vi.fn(async () => ({}))
    const pool = makeFakePool({
      summaries: [makeSummary('dev-b', 'glu-research', 'offline')],
      connectableIds: new Set(['dev-b']),
      featuresByPeer: { 'dev-b': ['mesh.v1', 'chat.v3', 'tasks.v1', 'subtasks.v1'] },
      onRequest: peerRequest,
    })

    const transport = createMeshClusterTransport({
      selfNodeId: 'dev-a',
      getSelfHostname: () => 'glu-server',
      listLocalProjects: () => [],
      getPeerPool: () => pool,
      fallbackGateway: {
        hasSubtasks: () => true,
        listProjects: async () => [],
        callNode: gatewayCall,
      },
    })

    const result = await transport.callNode('dev-b', 'subtask.create', { title: 'sync api' })
    expect(result).toEqual(mockRes)
    expect(peerRequest).toHaveBeenCalledWith('dev-b', 'subtask.create', { title: 'sync api' })
    expect(gatewayCall).not.toHaveBeenCalled()
  })

  it('falls back to stateless gateway relay when target node is not in mesh directory', async () => {
    const gatewayCall = vi.fn(async () => ({ dispatched: true }))
    const pool = makeFakePool({ summaries: [] })

    const transport = createMeshClusterTransport({
      selfNodeId: 'dev-a',
      getSelfHostname: () => 'glu-server',
      listLocalProjects: () => [],
      getPeerPool: () => pool,
      fallbackGateway: {
        hasSubtasks: () => true,
        listProjects: async () => [],
        callNode: gatewayCall,
      },
    })

    const result = await transport.callNode('legacy-dev', 'subtask.dispatch', { chatId: 'subchat00001' })
    expect(result).toEqual({ dispatched: true })
    expect(gatewayCall).toHaveBeenCalledWith('legacy-dev', 'subtask.dispatch', { chatId: 'subchat00001' })
  })

  it('rejects clearly when mTLS peer is connected but lacks subtasks.v1', async () => {
    const pool = makeFakePool({
      summaries: [makeSummary('dev-old', 'old-box', 'online')],
      onlineIds: new Set(['dev-old']),
      featuresByPeer: { 'dev-old': ['mesh.v1', 'chat.v3', 'tasks.v1'] },
    })

    const transport = createMeshClusterTransport({
      selfNodeId: 'dev-a',
      getSelfHostname: () => 'glu-server',
      listLocalProjects: () => [],
      getPeerPool: () => pool,
    })

    await expect(transport.callNode('dev-old', 'subtask.detail', { chatId: 'subchat00001' })).rejects.toThrow(
      /未协商 subtasks\.v1/,
    )
  })
})
