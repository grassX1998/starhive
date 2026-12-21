import { Readable } from 'node:stream'

import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it, vi } from 'vitest'

import type { AuthPrincipal } from '@starhive/protocol'

import { WebHttpError } from '../http/helpers.js'
import type { WorkspaceRuntimeInfo, ZeroHubWebController } from '../types.js'
import type { MeshUiHub } from '../ui/hub.js'
import { handleAgentConfigExtraRoutes } from './agentConfigExtras.js'

function makeReq(body: unknown): IncomingMessage {
  const payload = JSON.stringify(body)
  const stream = Readable.from([Buffer.from(payload, 'utf8')]) as unknown as IncomingMessage
  stream.headers = { 'content-type': 'application/json' }
  return stream
}

function makeRes(): { res: ServerResponse; status: () => number; body: () => unknown } {
  let raw = ''
  const mockRes = {
    statusCode: 0,
    setHeader() {
      return mockRes
    },
    writeHead(code: number) {
      mockRes.statusCode = code
      return mockRes
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) raw += chunk.toString()
      return mockRes
    },
  }
  return {
    res: mockRes as unknown as ServerResponse,
    status: () => mockRes.statusCode,
    body: () => (raw.length > 0 ? JSON.parse(raw) : undefined),
  }
}

const principal: AuthPrincipal = {
  kind: 'local-admin',
  id: 'admin-1',
  role: 'admin',
  authMethod: 'token',
}

const validApplyPayload = {
  scanId: 'scan-1',
  selection: { model: true },
  scope: 'global' as const,
  expectedRev: 1,
}

function makeController(): ZeroHubWebController {
  return {
    syncAgentConfigProviderModels: vi.fn(async () => ({
      rev: 2,
      updatedAt: '2026-01-01T00:00:00.000Z',
      changed: true,
      results: [{ providerId: 'openai', ok: true, count: 1 }],
    })),
    scanAgentConfigImport: vi.fn(async () => ({
      scanId: 'scan-1',
      mcp: [],
      skills: [],
      agents: [],
      hooks: [],
      plugins: [],
    })),
    applyAgentConfigImport: vi.fn(async () => ({ ok: true as const })),
    getAgentConfig: vi.fn(() => ({
      config: { rev: 2 },
    })) as unknown as ZeroHubWebController['getAgentConfig'],
  } as unknown as ZeroHubWebController
}

function makeUiHub(): MeshUiHub {
  return {
    agentConfigChanged: vi.fn(),
  } as unknown as MeshUiHub
}

describe('agentConfigExtras write auth fail-closed', () => {
  it('workspaceInfo 为 undefined 时拒绝 persist=true 模型同步与 import/apply（403 UNAUTHORIZED）', async () => {
    const controller = makeController()
    const uiHub = makeUiHub()

    await expect(
      handleAgentConfigExtraRoutes({
        req: makeReq({ providerId: 'openai', persist: true }),
        res: makeRes().res,
        pathname: '/api/agent-config/providers/sync-models',
        method: 'POST',
        principal,
        controller,
        uiHub,
        workspaceInfo: undefined,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'UNAUTHORIZED' } satisfies Partial<WebHttpError>)

    await expect(
      handleAgentConfigExtraRoutes({
        req: makeReq(validApplyPayload),
        res: makeRes().res,
        pathname: '/api/agent-config/import/apply',
        method: 'POST',
        principal,
        controller,
        uiHub,
        workspaceInfo: undefined,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'UNAUTHORIZED' } satisfies Partial<WebHttpError>)

    expect(controller.syncAgentConfigProviderModels).not.toHaveBeenCalled()
    expect(controller.applyAgentConfigImport).not.toHaveBeenCalled()
  })

  it('workspaceInfo 为 undefined 时只读 sync-models(persist=false) 与 import/scan 仍可正常执行', async () => {
    const controller = makeController()
    const uiHub = makeUiHub()

    const syncRes = makeRes()
    const handledSync = await handleAgentConfigExtraRoutes({
      req: makeReq({ providerId: 'openai', persist: false }),
      res: syncRes.res,
      pathname: '/api/agent-config/providers/sync-models',
      method: 'POST',
      principal,
      controller,
      uiHub,
      workspaceInfo: undefined,
    })
    expect(handledSync).toBe(true)
    expect(syncRes.status()).toBe(200)

    const scanRes = makeRes()
    const handledScan = await handleAgentConfigExtraRoutes({
      req: makeReq({ deviceId: 'dev-1' }),
      res: scanRes.res,
      pathname: '/api/agent-config/import/scan',
      method: 'POST',
      principal,
      controller,
      uiHub,
      workspaceInfo: undefined,
    })
    expect(handledScan).toBe(true)
    expect(scanRes.status()).toBe(200)
  })

  it('workspaceInfo.canWrite === true 时允许 persist=true 模型同步与 import/apply', async () => {
    const controller = makeController()
    const uiHub = makeUiHub()
    const writableInfo = { canWrite: true } as WorkspaceRuntimeInfo

    const syncRes = makeRes()
    await handleAgentConfigExtraRoutes({
      req: makeReq({ providerId: 'openai', persist: true }),
      res: syncRes.res,
      pathname: '/api/agent-config/providers/sync-models',
      method: 'POST',
      principal,
      controller,
      uiHub,
      workspaceInfo: writableInfo,
    })
    expect(syncRes.status()).toBe(200)

    const applyRes = makeRes()
    await handleAgentConfigExtraRoutes({
      req: makeReq(validApplyPayload),
      res: applyRes.res,
      pathname: '/api/agent-config/import/apply',
      method: 'POST',
      principal,
      controller,
      uiHub,
      workspaceInfo: writableInfo,
    })
    expect(applyRes.status()).toBe(200)
  })
})
