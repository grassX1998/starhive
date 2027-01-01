import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  discoverNodeProjectsRequestSchema,
  discoverNodeProjectsResultSchema,
  incubateScenarioBotsRequestSchema,
  incubateScenarioBotsResultSchema,
  onboardRemoteNodeRequestSchema,
  onboardRemoteNodeResultSchema,
  remoteNodeProbeResultSchema,
  sshCredentialSubmitInputSchema,
  sshCredentialTicketResponseSchema,
  sshTargetInputSchema,
} from '@starhive/protocol'

import { WebHttpError, parsePayload, readJsonBody, sendJson } from '../http/helpers.js'
import type { WorkspaceRuntimeInfo, ZeroHubWebController } from '../types.js'
import type { MeshUiHub } from '../ui/hub.js'

export interface OnboardingRouteContext {
  req: IncomingMessage
  res: ServerResponse
  pathname: string
  method: string
  controller: ZeroHubWebController
  uiHub: MeshUiHub
  workspaceInfo: WorkspaceRuntimeInfo | undefined
  assertCanWrite: (actionLabel: string) => void
}

function assertIsRoot(
  ctx: OnboardingRouteContext,
  actionLabel: string,
  unauthorizedMessage: string,
): void {
  ctx.assertCanWrite(actionLabel)
  if (ctx.workspaceInfo?.role !== 'root') {
    throw new WebHttpError(403, 'UNAUTHORIZED', unauthorizedMessage)
  }
}

/**
 * Vibe Onboarding REST 路由：
 * - `POST /api/onboarding/ssh-credential`（仅 Root）：提交内存态一次性 SSH 凭据，返回 ticketId（零落盘、零日志）
 * - `POST /api/onboarding/probe`（仅 Root）：只读 SSH 探测目标机器
 * - `POST /api/onboarding/deploy`（仅 Root）：签发 Member Bundle 并远端部署入域
 * - `POST /api/onboarding/discover`（活跃成员；含 `sshTarget` 时仅 Root）：盘点节点项目并推荐 Scenario Bot
 * - `POST /api/onboarding/incubate`（活跃成员）：一键批量孵化 Scenario Bot + 初始 Flow
 */
export async function handleOnboardingRoutes(ctx: OnboardingRouteContext): Promise<boolean> {
  const { req, res, pathname, method, controller, uiHub } = ctx
  if (!pathname.startsWith('/api/onboarding/')) return false
  if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')

  if (pathname === '/api/onboarding/ssh-credential') {
    assertIsRoot(ctx, '提交临时 SSH 凭据', '仅 Root 管理节点有权提交 SSH 纳管凭据')
    if (controller.issueOnboardingSshCredential === undefined) {
      throw new WebHttpError(501, 'UNSUPPORTED_BY_DEVICE', 'onboarding credential store is unavailable')
    }
    const input = parsePayload(sshCredentialSubmitInputSchema, await readJsonBody(req))
    const ticket = controller.issueOnboardingSshCredential(input)
    sendJson(req, res, 200, sshCredentialTicketResponseSchema.parse(ticket))
    return true
  }

  if (pathname === '/api/onboarding/probe') {
    assertIsRoot(ctx, '探测远端节点', '仅 Root 管理节点有权探测远端 SSH 节点')
    if (controller.probeOnboardingNode === undefined) {
      throw new WebHttpError(501, 'UNSUPPORTED_BY_DEVICE', 'onboarding probe is unavailable')
    }
    const input = parsePayload(sshTargetInputSchema, await readJsonBody(req))
    const result = await controller.probeOnboardingNode(input)
    sendJson(req, res, 200, remoteNodeProbeResultSchema.parse(result))
    return true
  }

  if (pathname === '/api/onboarding/deploy') {
    assertIsRoot(ctx, '纳管并部署远端节点', '仅 Root 管理节点有权签发 Member Bundle 并纳管新设备')
    if (controller.onboardRemoteNode === undefined) {
      throw new WebHttpError(501, 'UNSUPPORTED_BY_DEVICE', 'onboarding deploy is unavailable')
    }
    const input = parsePayload(onboardRemoteNodeRequestSchema, await readJsonBody(req))
    const result = await controller.onboardRemoteNode(input)
    sendJson(req, res, 200, onboardRemoteNodeResultSchema.parse(result))
    return true
  }

  if (pathname === '/api/onboarding/discover') {
    ctx.assertCanWrite('盘点节点项目')
    if (controller.discoverOnboardingProjects === undefined) {
      throw new WebHttpError(501, 'UNSUPPORTED_BY_DEVICE', 'onboarding discover is unavailable')
    }
    const input = parsePayload(discoverNodeProjectsRequestSchema, await readJsonBody(req))
    if (input.sshTarget !== undefined && ctx.workspaceInfo?.role !== 'root') {
      throw new WebHttpError(403, 'UNAUTHORIZED', '仅 Root 管理节点有权通过 SSH 探测盘点远端节点')
    }
    const result = await controller.discoverOnboardingProjects(input)
    sendJson(req, res, 200, discoverNodeProjectsResultSchema.parse(result))
    return true
  }

  if (pathname === '/api/onboarding/incubate') {
    ctx.assertCanWrite('一键孵化 Scenario Bot')
    if (controller.incubateOnboardingBots === undefined) {
      throw new WebHttpError(501, 'UNSUPPORTED_BY_DEVICE', 'onboarding incubate is unavailable')
    }
    const input = parsePayload(incubateScenarioBotsRequestSchema, await readJsonBody(req))
    const result = await controller.incubateOnboardingBots(input)
    if (controller.listBots !== undefined) {
      uiHub.botsChanged(controller.listBots())
    }
    sendJson(req, res, 200, incubateScenarioBotsResultSchema.parse(result))
    return true
  }

  return false
}
