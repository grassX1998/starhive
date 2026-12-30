import {
  createEmptyTailnetPolicyModel,
  type BrokerFeature,
  type BrokerRequestFrame,
} from '@starhive/protocol'
import { describe, expect, it, vi } from 'vitest'

import { assertPeerRequestAuthorized } from '../mesh/peerAuthz.js'
import {
  UPDATE_GUARD_REASON_PREFIXES,
  UpdateGuardError,
  UpdateInProgressError,
  UpdateInvalidError,
} from '../updater.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { dispatchMeshRequest, isMeshRpcOp, type MeshRpcContext } from './meshHandlers.js'
import { dispatchBrokerRequest, type BrokerDispatchContext } from './router.js'

const ACTIVE_DEVICES = new Set(['dev-root', 'dev-member'])

function createWorkspaceStub(): WorkspaceRuntime {
  return {
    canWrite: true,
    isTrusted: true,
    isMember: (id: string) => ACTIVE_DEVICES.has(id),
    isTrustedRole: (id: string) => ACTIVE_DEVICES.has(id),
    getRoleOf: (id: string) => (id === 'dev-root' ? 'root' : id === 'dev-member' ? 'member' : 'revoked'),
    getConfig: () => undefined,
  } as unknown as WorkspaceRuntime
}

function createMeshContext(overrides: Partial<MeshRpcContext> = {}): MeshRpcContext {
  return {
    negotiated: ['mesh.v1', 'agentConfig.v8'] as BrokerFeature[],
    projects: {
      list: vi.fn(() => [
        { path: '/srv/allowed', name: 'allowed', addedAt: 1 },
        { path: '/srv/denied', name: 'denied', addedAt: 2 },
      ]),
      add: vi.fn((path: string) => ({ project: { path, name: 'added', addedAt: 3 } })),
      remove: vi.fn(),
    } as unknown as MeshRpcContext['projects'],
    localUsage: {
      query: vi.fn(async () => [{ ts: 1, inputTokens: 10, outputTokens: 20 }]),
    } as unknown as MeshRpcContext['localUsage'],
    webController: {
      getConfig: vi.fn(() => ({ config: { enabled: true, port: 18080 }, urls: ['http://127.0.0.1:18080'] })),
      setConfig: vi.fn(async () => ({ config: { enabled: false, port: 18080 }, urls: [] })),
    } as unknown as MeshRpcContext['webController'],
    peerDeviceId: 'dev-root',
    peerRole: 'root',
    isRemote: true,
    workspace: createWorkspaceStub(),
    tailnetPolicy: {
      getState: vi.fn(async () => ({ enabled: true, revision: 1 })),
      validate: vi.fn(async () => ({ valid: true, errors: [] })),
      publish: vi.fn(async () => ({ revision: 2 })),
      rollback: vi.fn(async () => ({ revision: 3 })),
      simulate: vi.fn(async () => ({ allowed: true })),
    } as unknown as MeshRpcContext['tailnetPolicy'],
    workspaceAgentConfig: {
      syncSkillSource: vi.fn(async () => ({ ok: true })),
      fetchSkillSourceReadOnly: vi.fn(async () => ({ files: [] })),
      fetchSkillBlob: vi.fn(async () => ({ content: '' })),
    } as unknown as MeshRpcContext['workspaceAgentConfig'],
    updater: {
      startDirect: vi.fn(),
    } as unknown as MeshRpcContext['updater'],
    sudoService: {
      getStatus: vi.fn(async () => ({ enabled: true })),
      exec: vi.fn(async () => ({ exitCode: 0, stdout: 'ok', stderr: '' })),
      listAudit: vi.fn(async () => ({ entries: [] })),
    } as unknown as MeshRpcContext['sudoService'],
    ...overrides,
  }
}

const ADMIN_MESH_FRAMES: Array<{ name: string; frame: BrokerRequestFrame }> = [
  {
    name: 'node.webConfig.set',
    frame: { t: 'req', id: '1', op: 'node.webConfig.set', body: { enabled: false } } as BrokerRequestFrame,
  },
  {
    name: 'tailnet.policy.publish',
    frame: {
      t: 'req',
      id: '2',
      op: 'tailnet.policy.publish',
      body: { model: createEmptyTailnetPolicyModel() },
    } as BrokerRequestFrame,
  },
  {
    name: 'tailnet.policy.rollback',
    frame: {
      t: 'req',
      id: '3',
      op: 'tailnet.policy.rollback',
      body: { targetRevision: 1 },
    } as BrokerRequestFrame,
  },
  {
    name: 'broker.directUpdate',
    frame: {
      t: 'req',
      id: '4',
      op: 'broker.directUpdate',
      body: {
        version: '2.0.0',
        updateId: 'upd-1',
        tgzUrl: 'https://example.invalid/pkg.tgz',
        manifestUrl: 'https://example.invalid/manifest.json',
        sigUrl: 'https://example.invalid/manifest.sig',
      },
    } as BrokerRequestFrame,
  },
  {
    name: 'agentConfig.syncSkillSource',
    frame: {
      t: 'req',
      id: '5',
      op: 'agentConfig.syncSkillSource',
      body: { sourceId: 'src-1' },
    } as BrokerRequestFrame,
  },
  {
    name: 'agentConfig.fetchSkillSource',
    frame: {
      t: 'req',
      id: '6',
      op: 'agentConfig.fetchSkillSource',
      body: { sourceId: 'src-1' },
    } as BrokerRequestFrame,
  },
  {
    name: 'agentConfig.fetchSkillBlob',
    frame: {
      t: 'req',
      id: '7',
      op: 'agentConfig.fetchSkillBlob',
      body: { sha256: 'deadbeef' },
    } as BrokerRequestFrame,
  },
  {
    name: 'sudo.exec',
    frame: {
      t: 'req',
      id: '8',
      op: 'sudo.exec',
      body: { command: 'systemctl status starhive-broker' },
    } as BrokerRequestFrame,
  },
  {
    name: 'sudo.audit',
    frame: {
      t: 'req',
      id: '9',
      op: 'sudo.audit',
      body: { limit: 20 },
    } as BrokerRequestFrame,
  },
]

const READONLY_MESH_FRAMES: Array<{ name: string; frame: BrokerRequestFrame }> = [
  {
    name: 'node.webConfig.get',
    frame: { t: 'req', id: 'r1', op: 'node.webConfig.get', body: {} } as BrokerRequestFrame,
  },
  {
    name: 'tailnet.policy.get',
    frame: { t: 'req', id: 'r2', op: 'tailnet.policy.get', body: {} } as BrokerRequestFrame,
  },
  {
    name: 'tailnet.policy.validate',
    frame: {
      t: 'req',
      id: 'r3',
      op: 'tailnet.policy.validate',
      body: { model: createEmptyTailnetPolicyModel() },
    } as BrokerRequestFrame,
  },
  {
    name: 'tailnet.policy.simulate',
    frame: {
      t: 'req',
      id: 'r4',
      op: 'tailnet.policy.simulate',
      body: { srcNodeId: '1', dstNodeId: '2', port: 443, proto: 'tcp' },
    } as BrokerRequestFrame,
  },
  {
    name: 'sudo.status',
    frame: { t: 'req', id: 'r5', op: 'sudo.status', body: {} } as BrokerRequestFrame,
  },
]

describe('meshHandlers role boundary contract (aligned with peerAuthz)', () => {
  describe('ops matrix across root / member / revoked', () => {
    const cases = ADMIN_MESH_FRAMES.flatMap(({ name, frame }) => [
      { op: name, frame, role: 'root', deviceId: 'dev-root', allowed: true },
      { op: name, frame, role: 'member', deviceId: 'dev-member', allowed: true },
      { op: name, frame, role: 'revoked', deviceId: 'dev-revoked', allowed: false },
    ])

    it.each(cases)('$op by $role ($deviceId) -> allowed=$allowed', async ({ frame, role, deviceId, allowed }) => {
      const ctx = createMeshContext({ peerDeviceId: deviceId, peerRole: role, isRemote: true })
      const peerAuthzCall = () =>
        assertPeerRequestAuthorized({
          frame,
          peerDeviceId: deviceId,
          selfDeviceId: 'dev-self',
          workspace: ctx.workspace ?? null,
        })

      if (allowed) {
        expect(peerAuthzCall).not.toThrow()
        await expect(dispatchMeshRequest(frame, ctx)).resolves.toBeDefined()
      } else {
        expect(peerAuthzCall).toThrowError(expect.objectContaining({ code: 'UNAUTHORIZED' }))
        await expect(dispatchMeshRequest(frame, ctx)).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
      }
    })
  })

  it.each(READONLY_MESH_FRAMES)(
    'allows readonly op $name for active member caller in dispatchMeshRequest',
    async ({ frame }) => {
      const ctx = createMeshContext({ peerDeviceId: 'dev-member', peerRole: 'member', isRemote: true })
      await expect(dispatchMeshRequest(frame, ctx)).resolves.toBeDefined()
    },
  )

  it('rejects revoked sudo.exec and sudo.audit while allowing active member callers', async () => {
    const execFrame = { t: 'req', id: 'l1', op: 'sudo.exec', body: { command: 'id' } } as BrokerRequestFrame
    const auditFrame = { t: 'req', id: 'l2', op: 'sudo.audit', body: { limit: 10 } } as BrokerRequestFrame

    const revokedCtx = createMeshContext({
      peerDeviceId: 'dev-revoked',
      peerRole: 'revoked',
      isRemote: true,
    })
    for (const frame of [execFrame, auditFrame]) {
      expect(() =>
        assertPeerRequestAuthorized({
          frame,
          peerDeviceId: 'dev-revoked',
          selfDeviceId: 'dev-self',
          workspace: revokedCtx.workspace ?? null,
        }),
      ).toThrowError(expect.objectContaining({ code: 'UNAUTHORIZED' }))
      await expect(dispatchMeshRequest(frame, revokedCtx)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      })
    }

    const memberCtx = createMeshContext({
      peerDeviceId: 'dev-member',
      peerRole: 'member',
      isRemote: false,
    })
    await dispatchMeshRequest(execFrame, memberCtx)
    await dispatchMeshRequest(auditFrame, memberCtx)
    expect(memberCtx.sudoService!.exec).toHaveBeenCalledWith(
      { command: 'id' },
      expect.objectContaining({ deviceId: 'dev-member', isRemote: false }),
    )
    expect(memberCtx.sudoService!.listAudit).toHaveBeenCalledWith(10)
  })

  it('enforces feature negotiation, project scope filtering, updater error mapping, and op classification', async () => {
    expect(isMeshRpcOp('projects.list')).toBe(true)
    expect(isMeshRpcOp('tailnet.policy.publish', false)).toBe(false)
    expect(isMeshRpcOp('tailnet.policy.publish', true)).toBe(true)
    expect(isMeshRpcOp('unknown.op', true)).toBe(false)

    // 缺少 mesh.v1
    await expect(
      dispatchMeshRequest(
        { t: 'req', id: 'f1', op: 'projects.list', body: {} } as BrokerRequestFrame,
        createMeshContext({ negotiated: [] }),
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_BY_DEVICE' })

    // 缺少 agentConfig.v8/v6
    await expect(
      dispatchMeshRequest(
        { t: 'req', id: 'f2', op: 'agentConfig.syncSkillSource', body: { sourceId: 's1' } } as BrokerRequestFrame,
        createMeshContext({ negotiated: ['mesh.v1'] }),
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_BY_DEVICE' })

    // projects.list 作用域过滤
    const listRes = (await dispatchMeshRequest(
      { t: 'req', id: 'f3', op: 'projects.list', body: {} } as BrokerRequestFrame,
      createMeshContext({ isProjectAllowed: p => p === '/srv/allowed' }),
    )) as { projects: Array<{ path: string }> }
    expect(listRes.projects.map(p => p.path)).toEqual(['/srv/allowed'])

    // broker.directUpdate 错误码映射
    const updateFrame = {
      t: 'req',
      id: 'f4',
      op: 'broker.directUpdate',
      body: {
        version: '2.0.0',
        updateId: 'upd-1',
        tgzUrl: 'https://example.invalid/pkg.tgz',
        manifestUrl: 'https://example.invalid/manifest.json',
        sigUrl: 'https://example.invalid/manifest.sig',
      },
    } as BrokerRequestFrame
    const ctxInProgress = createMeshContext({
      updater: {
        startDirect: vi.fn(() => {
          throw new UpdateInProgressError('busy')
        }),
      } as unknown as MeshRpcContext['updater'],
    })
    await expect(dispatchMeshRequest(updateFrame, ctxInProgress)).rejects.toMatchObject({ code: 'CONFLICT' })

    const ctxInvalid = createMeshContext({
      updater: {
        startDirect: vi.fn(() => {
          throw new UpdateInvalidError('bad sha')
        }),
      } as unknown as MeshRpcContext['updater'],
    })
    await expect(dispatchMeshRequest(updateFrame, ctxInvalid)).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    // broker.directUpdate 守卫错误码与告警日志映射
    const guardCases = [
      { code: 'BAD_REQUEST' as const, reason: UPDATE_GUARD_REASON_PREFIXES.DOWNGRADE_REJECTED },
      { code: 'CONFLICT' as const, reason: UPDATE_GUARD_REASON_PREFIXES.ALREADY_AT_VERSION },
      { code: 'CONFLICT' as const, reason: UPDATE_GUARD_REASON_PREFIXES.VERSION_MISMATCH },
      { code: 'CONFLICT' as const, reason: UPDATE_GUARD_REASON_PREFIXES.COOLDOWN_ACTIVE },
      { code: 'CONFLICT' as const, reason: UPDATE_GUARD_REASON_PREFIXES.CIRCUIT_OPEN },
    ]
    for (const { code, reason } of guardCases) {
      const warn = vi.fn()
      const guardCtx = createMeshContext({
        logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
        updater: {
          startDirect: vi.fn(() => {
            throw new UpdateGuardError(code, reason, 'guard blocked')
          }),
        } as unknown as MeshRpcContext['updater'],
      })
      await expect(dispatchMeshRequest(updateFrame, guardCtx)).rejects.toMatchObject({
        code,
        message: expect.stringContaining(reason),
      })
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(reason))
    }
  })

  it('fails closed on revoked remote op even when workspace runtime is absent', async () => {
    const ctx = createMeshContext({
      workspace: null,
      peerDeviceId: 'dev-revoked',
      peerRole: 'revoked',
      isRemote: true,
    })
    await expect(
      dispatchMeshRequest(
        { t: 'req', id: 'fc1', op: 'node.webConfig.set', body: { enabled: false } } as BrokerRequestFrame,
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })

  it.each([
    { role: 'root' as const, deviceId: 'dev-root', allowed: true },
    { role: 'member' as const, deviceId: 'dev-member', allowed: true },
    { role: 'revoked' as const, deviceId: 'dev-revoked', allowed: false },
  ])('enforces role boundary on router broker.update for $role ($deviceId) -> allowed=$allowed', async ({ role, deviceId, allowed }) => {
    const frame = {
      t: 'req',
      id: 'bu-1',
      op: 'broker.update',
      body: { updateId: 'upd-1', version: '2.0.0' },
    } as BrokerRequestFrame
    const start = vi.fn()
    const routerCtx = {
      peer: { deviceId, role, isLocal: false },
      updater: { start },
    } as unknown as BrokerDispatchContext
    const ws = createWorkspaceStub()
    const peerAuthzCall = () =>
      assertPeerRequestAuthorized({
        frame,
        peerDeviceId: deviceId,
        selfDeviceId: 'dev-self',
        workspace: ws,
      })

    if (allowed) {
      expect(peerAuthzCall).not.toThrow()
      await expect(dispatchBrokerRequest(frame, routerCtx)).resolves.toEqual({})
      expect(start).toHaveBeenCalledWith({ updateId: 'upd-1', version: '2.0.0' })
    } else {
      expect(peerAuthzCall).toThrowError(expect.objectContaining({ code: 'UNAUTHORIZED' }))
    }
  })

  it('maps UpdateGuardError on router broker.update and logs warn', async () => {
    const warn = vi.fn()
    const routerCtx = {
      peer: { deviceId: 'dev-root', role: 'root', isLocal: false },
      logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
      updater: {
        start: vi.fn(() => {
          throw new UpdateGuardError('BAD_REQUEST', UPDATE_GUARD_REASON_PREFIXES.DOWNGRADE_REJECTED, 'no downgrade')
        }),
      },
    } as unknown as BrokerDispatchContext
    const frame = {
      t: 'req',
      id: 'bu-guard',
      op: 'broker.update',
      body: { updateId: 'upd-down', version: '1.0.0' },
    } as BrokerRequestFrame
    await expect(dispatchBrokerRequest(frame, routerCtx)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining(UPDATE_GUARD_REASON_PREFIXES.DOWNGRADE_REJECTED),
    })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(UPDATE_GUARD_REASON_PREFIXES.DOWNGRADE_REJECTED))
  })
})
