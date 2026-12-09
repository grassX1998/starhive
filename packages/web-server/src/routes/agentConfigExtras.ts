import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  agentConfigImportApplyRequestSchema,
  agentConfigImportApplyResponseSchema,
  agentConfigImportScanRequestSchema,
  agentConfigImportScanResponseSchema,
  agentConfigSyncProviderModelsRequestSchema,
  agentConfigSyncProviderModelsResponseSchema,
  type AuthPrincipal,
} from '@starhive/protocol'

import { WebHttpError, parsePayload, readJsonBody, sendJson } from '../http/helpers.js'
import type { WorkspaceRuntimeInfo, ZeroHubWebController } from '../types.js'
import type { MeshUiHub } from '../ui/hub.js'

export interface AgentConfigExtraRouteContext {
  req: IncomingMessage
  res: ServerResponse
  pathname: string
  method: string
  principal: AuthPrincipal
  controller: ZeroHubWebController
  uiHub: MeshUiHub
  workspaceInfo: WorkspaceRuntimeInfo | undefined
}

function assertCanWrite(
  principal: AuthPrincipal,
  info: WorkspaceRuntimeInfo | undefined,
  actionLabel: string,
): void {
  if (principal.role === 'untrusted' || (info !== undefined && !info.canWrite)) {
    throw new WebHttpError(
      403,
      'UNAUTHORIZED',
      `当前节点为非管理角色（untrusted），无权${actionLabel}；请在 Root / Trusted 管理节点执行`,
    )
  }
}

/**
 * 处理 `/api/agent-config/` 下的 Provider 模型同步与配置导入向导路由：
 * - `POST /api/agent-config/providers/sync-models`
 * - `POST /api/agent-config/import/scan`
 * - `POST /api/agent-config/import/apply`
 */
export async function handleAgentConfigExtraRoutes(
  ctx: AgentConfigExtraRouteContext,
): Promise<boolean> {
  const { req, res, pathname, method, principal, controller, uiHub, workspaceInfo } = ctx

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
      assertCanWrite(principal, workspaceInfo, '同步并保存 Provider 模型目录')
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
    assertCanWrite(principal, workspaceInfo, '导入 Agent 配置')
    const body = parsePayload(agentConfigImportApplyRequestSchema, await readJsonBody(req))
    const applied = await controller.applyAgentConfigImport(body)
    const latestRev = controller.getAgentConfig?.().config.rev
    if (latestRev !== undefined) uiHub.agentConfigChanged(latestRev)
    sendJson(req, res, 200, agentConfigImportApplyResponseSchema.parse(applied))
    return true
  }

  return false
}
