import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  agentConfigImportApplyRequestSchema,
  agentConfigImportApplyResponseSchema,
  agentConfigImportScanRequestSchema,
  agentConfigImportScanResponseSchema,
  agentConfigSyncProviderModelsRequestSchema,
  agentConfigSyncProviderModelsResponseSchema,
  agentConfigSystemEngineUpdateRequestSchema,
  agentConfigSystemEngineUpdateResponseSchema,
  engineAutoUpdateRunRequestSchema,
  engineAutoUpdateRunResponseSchema,
  engineAutoUpdateStatusResponseSchema,
  engineVersionsCheckResponseSchema,
  engineVersionsPutRequestSchema,
  engineVersionsPutResponseSchema,
} from '@starhive/protocol'

import { WebHttpError, parsePayload, readJsonBody, sendJson } from '../http/helpers.js'
import type { PeerRouter, WorkspaceRuntimeInfo, ZeroHubWebController } from '../types.js'
import type { MeshUiHub } from '../ui/hub.js'

export interface AgentConfigExtraRouteContext {
  req: IncomingMessage
  res: ServerResponse
  url: URL
  pathname: string
  method: string
  controller: ZeroHubWebController
  router: PeerRouter
  uiHub: MeshUiHub
  workspaceInfo: WorkspaceRuntimeInfo | undefined
}

function assertCanWrite(info: WorkspaceRuntimeInfo | undefined, actionLabel: string): void {
  if (info !== undefined && !info.canWrite) {
    throw new WebHttpError(
      403,
      'UNAUTHORIZED',
      `当前节点为非管理角色（untrusted），无权${actionLabel}；请在 Root / Trusted 管理节点执行`,
    )
  }
}

/**
 * 处理 `/api/agent-config/` 下的扩展操作路由：
 * - `POST /api/agent-config/providers/sync-models`
 * - `POST /api/agent-config/import/scan`
 * - `POST /api/agent-config/import/apply`
 * - `POST /api/agent-config/engines/system-update`
 * - `GET  /api/agent-config/engines/check-updates`
 * - `PUT  /api/agent-config/engines/versions`
 * - `GET  /api/agent-config/engines/auto-update`
 * - `POST /api/agent-config/engines/auto-update/run`
 */
export async function handleAgentConfigExtraRoutes(
  ctx: AgentConfigExtraRouteContext,
): Promise<boolean> {
  const { req, res, pathname, method, controller, uiHub, workspaceInfo } = ctx

  if (
    pathname === '/api/agent-config/providers/sync-models' &&
    controller.syncAgentConfigProviderModels !== undefined
  ) {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    const body = parsePayload(
      agentConfigSyncProviderModelsRequestSchema,
      (await readJsonBody(req)) ?? {},
    )
    if (body.persist === true) {
      assertCanWrite(workspaceInfo, '同步并保存 Provider 模型目录')
    }
    const result = await controller.syncAgentConfigProviderModels(body)
    if (result.changed && result.rev !== undefined) {
      uiHub.agentConfigChanged(result.rev)
    }
    sendJson(req, res, 200, agentConfigSyncProviderModelsResponseSchema.parse(result))
    return true
  }

  if (pathname === '/api/agent-config/import/scan' && controller.scanAgentConfigImport !== undefined) {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    const body = parsePayload(agentConfigImportScanRequestSchema, await readJsonBody(req))
    const scan = await controller.scanAgentConfigImport(body.deviceId)
    sendJson(req, res, 200, agentConfigImportScanResponseSchema.parse(scan))
    return true
  }

  if (
    pathname === '/api/agent-config/import/apply' &&
    controller.applyAgentConfigImport !== undefined
  ) {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    assertCanWrite(workspaceInfo, '导入 Agent 配置')
    const body = parsePayload(agentConfigImportApplyRequestSchema, await readJsonBody(req))
    const applied = await controller.applyAgentConfigImport(body)
    const latestRev = controller.getAgentConfig?.().config.rev
    if (latestRev !== undefined) uiHub.agentConfigChanged(latestRev)
    sendJson(req, res, 200, agentConfigImportApplyResponseSchema.parse(applied))
    return true
  }

  if (
    pathname === '/api/agent-config/engines/system-update' &&
    controller.updateSystemEngineAll !== undefined
  ) {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    assertCanWrite(workspaceInfo, '批量更新设备引擎')
    const body = parsePayload(agentConfigSystemEngineUpdateRequestSchema, await readJsonBody(req))
    const result = await controller.updateSystemEngineAll(body)
    sendJson(req, res, 200, agentConfigSystemEngineUpdateResponseSchema.parse(result))
    return true
  }

  if (
    pathname === '/api/agent-config/engines/check-updates' &&
    controller.checkEngineUpdates !== undefined
  ) {
    if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    const result = await controller.checkEngineUpdates()
    sendJson(req, res, 200, engineVersionsCheckResponseSchema.parse(result))
    return true
  }

  if (
    pathname === '/api/agent-config/engines/versions' &&
    controller.updateEngineVersions !== undefined
  ) {
    if (method !== 'PUT') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    assertCanWrite(workspaceInfo, '修改引擎目标版本')
    const body = parsePayload(engineVersionsPutRequestSchema, await readJsonBody(req))
    const result = await controller.updateEngineVersions(body)
    uiHub.agentConfigChanged(result.rev)
    sendJson(req, res, 200, engineVersionsPutResponseSchema.parse(result))
    return true
  }

  if (
    pathname === '/api/agent-config/engines/auto-update' &&
    controller.getEngineAutoUpdateStatus !== undefined
  ) {
    if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    const status = controller.getEngineAutoUpdateStatus()
    sendJson(req, res, 200, engineAutoUpdateStatusResponseSchema.parse(status))
    return true
  }

  if (
    pathname === '/api/agent-config/engines/auto-update/run' &&
    controller.runEngineAutoUpdate !== undefined
  ) {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    assertCanWrite(workspaceInfo, '手动触发引擎自动更新')
    const body = parsePayload(engineAutoUpdateRunRequestSchema, (await readJsonBody(req)) ?? {})
    const result = await controller.runEngineAutoUpdate(body)
    const latestRev = controller.getAgentConfig?.().config.rev
    if (latestRev !== undefined) uiHub.agentConfigChanged(latestRev)
    sendJson(req, res, 200, engineAutoUpdateRunResponseSchema.parse(result))
    return true
  }

  return false
}
