import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  botArchiveResponseSchema,
  botListResponseSchema,
  botUpsertInputSchema,
  botUpsertResponseSchema,
  type AuthPrincipal,
} from '@starhive/protocol'

import { WebHttpError, parsePayload, readJsonBody, sendJson } from '../http/helpers.js'
import type { WorkspaceRuntimeInfo, ZeroHubWebController } from '../types.js'
import type { MeshUiHub } from '../ui/hub.js'

export interface BotRouteContext {
  req: IncomingMessage
  res: ServerResponse
  pathname: string
  method: string
  principal: AuthPrincipal
  controller: ZeroHubWebController
  uiHub: MeshUiHub
  workspaceInfo: WorkspaceRuntimeInfo | undefined
  assertCanWrite: (actionLabel: string) => void
}

function broadcastBotsChanged(controller: ZeroHubWebController, uiHub: MeshUiHub): void {
  if (controller.listBots === undefined) return
  const snapshot = controller.listBots()
  uiHub.botsChanged(snapshot)
}

/**
 * 处理 Scenario Bot 注册表管理 REST 路由：
 * - `GET /api/bots`：列出 NS2 权威 Bot 定义；
 * - `POST /api/bots`：创建或更新 Scenario Bot（含宿主设备选择与迁移）；
 * - `DELETE /api/bots/:botId`：归档 Scenario Bot。
 */
export async function handleBotRoutes(ctx: BotRouteContext): Promise<boolean> {
  const { req, res, pathname, method, controller, uiHub } = ctx

  if (pathname === '/api/bots') {
    if (controller.listBots === undefined) {
      throw new WebHttpError(501, 'UNSUPPORTED_BY_DEVICE', 'bot registry is unavailable on this node')
    }
    if (method === 'GET') {
      sendJson(req, res, 200, botListResponseSchema.parse(controller.listBots()))
      return true
    }
    if (method === 'POST') {
      ctx.assertCanWrite('创建或编辑 Scenario Bot')
      if (controller.upsertBot === undefined) {
        throw new WebHttpError(501, 'UNSUPPORTED_BY_DEVICE', 'bot upsert is unavailable')
      }
      const input = parsePayload(botUpsertInputSchema, await readJsonBody(req))
      const bot = await controller.upsertBot(input)
      broadcastBotsChanged(controller, uiHub)
      sendJson(req, res, 200, botUpsertResponseSchema.parse({ bot }))
      return true
    }
    throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
  }

  const botMatch = /^\/api\/bots\/([^/]+)$/.exec(pathname)
  if (botMatch !== null) {
    const botId = decodeURIComponent(botMatch[1] as string)
    if (method === 'DELETE') {
      ctx.assertCanWrite('归档 Scenario Bot')
      if (controller.archiveBot === undefined) {
        throw new WebHttpError(501, 'UNSUPPORTED_BY_DEVICE', 'bot archive is unavailable')
      }
      const bot = await controller.archiveBot(botId)
      broadcastBotsChanged(controller, uiHub)
      sendJson(req, res, 200, botArchiveResponseSchema.parse({ bot }))
      return true
    }
    throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
  }

  return false
}
