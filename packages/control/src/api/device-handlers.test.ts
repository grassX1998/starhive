/**
 * Dispatcher wiring for the WP08 device governance endpoints.
 *
 * The domain behavior is covered by `devices/api.test.ts`; here we only prove
 * the RPC adapter routes each logical endpoint to the governance port and keeps
 * the legacy `devices/list` fallback for adapters without it.
 */
import { describe, expect, it, vi } from 'vitest'
import type { Principal } from '@starhive/contracts'
import type { DeviceApiPort } from '../devices/index.js'
import { createStarhiveApiHandler, type StarhiveApiDeps } from './handlers.js'

const PRINCIPAL: Principal = { kind: 'web_user', userId: 'web' }
const SIGNAL = new AbortController().signal

function makeOps(): DeviceApiPort {
  return {
    sshTargets: vi.fn(() => ({ targets: [] })),
    list: vi.fn(() => []),
    get: vi.fn(() => ({ id: 'dev_x' })),
    enroll: vi.fn(() => ({ deviceId: 'dev_x', enrollmentId: 'enr_x', operationId: 'op_x' })),
    enrollRef: vi.fn(() => ({ deviceId: 'dev_x', enrollmentId: 'enr_x', operationId: 'op_x' })),
    credentialsSet: vi.fn(() => ({ deviceId: 'dev_x', revision: 1, authMode: 'password' as const })),
    credentialsClear: vi.fn(() => ({ deviceId: 'dev_x', cleared: true })),
    manifests: vi.fn(() => ({ manifests: [], defaultId: 'default' })),
    approve: vi.fn(() => ({ id: 'dev_x' })),
    reject: vi.fn(() => ({ id: 'dev_x' })),
    revoke: vi.fn(() => ({ id: 'dev_x' })),
    deploymentGet: vi.fn(() => ({ id: 'op_x' })),
    deploymentRetry: vi.fn(() => ({ id: 'op_x' })),
    deploymentUpgrade: vi.fn(() => ({ id: 'op_x' })),
    deploymentRollback: vi.fn(() => ({ id: 'op_x' })),
    deploymentUninstall: vi.fn(() => ({ id: 'op_x' })),
    rotateIdentity: vi.fn(() => ({ id: 'op_x' })),
    metrics: vi.fn(() => ({ latest: null, samples: [] })),
    toolsStatus: vi.fn(() => ({ tools: [], refreshed: false })),
    workspaceRoots: vi.fn(() => ({ home: null, roots: [] })),
    workspaceList: vi.fn(() => ({ workspaces: [] })),
    workspaceSelect: vi.fn(() => {
      throw Object.assign(new Error('pending'), { code: 'NOT_IMPLEMENTED', details: {} })
    }),
    fsList: vi.fn(() => {
      throw Object.assign(new Error('pending'), { code: 'NOT_IMPLEMENTED', details: {} })
    }),
    agentList: vi.fn(() => {
      throw Object.assign(new Error('pending'), { code: 'NOT_IMPLEMENTED', details: {} })
    }),
    agentCreate: vi.fn(() => {
      throw Object.assign(new Error('pending'), { code: 'NOT_IMPLEMENTED', details: {} })
    }),
    agentGet: vi.fn(() => {
      throw Object.assign(new Error('pending'), { code: 'NOT_IMPLEMENTED', details: {} })
    }),
    agentRename: vi.fn(() => {
      throw Object.assign(new Error('pending'), { code: 'NOT_IMPLEMENTED', details: {} })
    }),
    agentTerminate: vi.fn(() => {
      throw Object.assign(new Error('pending'), { code: 'NOT_IMPLEMENTED', details: {} })
    }),
  }
}

function makeDeps(deviceOps?: DeviceApiPort): StarhiveApiDeps {
  return {
    devices: {
      list: () => [],
      get: () => undefined,
      getMetrics: () => ({ latest: null, samples: [] }),
    },
    ...(deviceOps === undefined ? {} : { deviceOps }),
  } as unknown as StarhiveApiDeps
}

describe('WP08 dispatcher wiring', () => {
  it('routes every governance endpoint to the device ops port', async () => {
    const ops = makeOps()
    const handler = createStarhiveApiHandler(makeDeps(ops), { principal: PRINCIPAL })

    const cases: [string, Record<string, unknown>][] = [
      ['ssh/targets', {}],
      ['devices/list', { includePending: true }],
      ['devices/get', { deviceId: 'dev_x' }],
      ['devices/enroll', { requestKey: 'k' }],
      ['devices/enroll-ref', { requestKey: 'k', sshTargetRef: 'local' }],
      ['devices/credentials/set', { requestKey: 'k', deviceId: 'dev_x', password: 'p' }],
      ['devices/credentials/clear', { deviceId: 'dev_x' }],
      ['devices/manifests', {}],
      ['devices/approve', { requestKey: 'k', deviceId: 'dev_x' }],
      ['devices/reject', { requestKey: 'k', deviceId: 'dev_x' }],
      ['devices/revoke', { requestKey: 'k', deviceId: 'dev_x' }],
      ['deployments/get', { operationId: 'op_x' }],
      ['deployments/retry', { requestKey: 'k', operationId: 'op_x' }],
      ['deployments/upgrade', { requestKey: 'k', deviceId: 'dev_x' }],
      ['deployments/rollback', { requestKey: 'k', deviceId: 'dev_x' }],
      ['deployments/uninstall', { requestKey: 'k', deviceId: 'dev_x' }],
      ['devices/rotate-identity', { requestKey: 'k', deviceId: 'dev_x' }],
      ['devices/metrics', { deviceId: 'dev_x' }],
      ['devices/tools-status', { deviceId: 'dev_x' }],
      ['workspaces/roots', { deviceId: 'dev_x' }],
      ['workspaces/list', { deviceId: 'dev_x' }],
      ['workspaces/select', { deviceId: 'dev_x', path: '/tmp' }],
      ['fs/list', { deviceId: 'dev_x', path: '/tmp' }],
      ['agents/sessions/list', { deviceId: 'dev_x', workspaceId: 'ws_x' }],
      ['agents/sessions/create', { requestKey: 'k', deviceId: 'dev_x', workspaceId: 'ws_x' }],
      ['agents/sessions/get', { operationId: 'op_x' }],
      ['agents/sessions/rename', { requestKey: 'k', instanceId: 'ins_x' }],
      ['agents/sessions/terminate', { requestKey: 'k', instanceId: 'ins_x' }],
    ]

    for (const [endpoint, payload] of cases) {
      const result = await handler(endpoint, payload, SIGNAL, undefined)
      if (endpoint.includes('workspaces/select') || endpoint.startsWith('fs/') || endpoint.includes('agents/sessions/')) {
        expect(result).toMatchObject({ ok: false, error: { code: 'NOT_IMPLEMENTED' } })
      } else {
        expect(result.ok).toBe(true)
      }
    }
    expect(ops.enroll).toHaveBeenCalledWith({ requestKey: 'k' })
    expect(ops.enrollRef).toHaveBeenCalledWith({ requestKey: 'k', sshTargetRef: 'local' })
    expect(ops.credentialsSet).toHaveBeenCalledWith({
      requestKey: 'k',
      deviceId: 'dev_x',
      password: 'p',
    })
    expect(ops.credentialsClear).toHaveBeenCalledWith({ deviceId: 'dev_x' })
    expect(ops.list).toHaveBeenCalledWith({ includePending: true })
  })

  it('keeps the legacy devices/list when the governance port is absent', async () => {
    const handler = createStarhiveApiHandler(makeDeps(), { principal: PRINCIPAL })
    const result = await handler('devices/list', {}, SIGNAL, undefined)
    expect(result).toEqual({ ok: true, value: [] })

    const missing = await handler('devices/get', { deviceId: 'dev_x' }, SIGNAL, undefined)
    expect(missing).toMatchObject({ ok: false, error: { code: 'not_configured' } })
  })
})
