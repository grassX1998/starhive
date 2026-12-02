import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  desktopAttachLocalRequestSchema,
  desktopPairImportBundleRequestSchema,
  desktopPairStartRequestSchema,
  desktopStatusResponseSchema,
  type AuthPrincipal,
} from '@starhive/protocol'

import { WebHttpError, parsePayload, readJsonBody, sendJson } from '../http/helpers.js'
import type { DesktopPairingController } from '../types.js'

export interface DesktopRouteContext {
  req: IncomingMessage
  res: ServerResponse
  pathname: string
  method: string
  principal: AuthPrincipal
  controller: DesktopPairingController
}

/**
 * 桌面/移动宿主本地配对与本机节点挂载路由（仅允许 `desktop-ipc` 主进程凭据访问）。
 */
export async function handleDesktopRoutes(ctx: DesktopRouteContext): Promise<boolean> {
  const { req, res, pathname, method, principal, controller } = ctx
  if (!pathname.startsWith('/api/desktop/')) return false

  if (principal.authMethod !== 'desktop-ipc') {
    throw new WebHttpError(403, 'UNAUTHORIZED', 'desktop routes require desktop-ipc session')
  }

  if (pathname === '/api/desktop/status') {
    if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    sendJson(req, res, 200, desktopStatusResponseSchema.parse(controller.getStatus()))
    return true
  }

  if (pathname === '/api/desktop/pair/start') {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    const body = parsePayload(desktopPairStartRequestSchema, await readJsonBody(req, 64 * 1024))
    const status = await controller.startPairing(body)
    sendJson(req, res, 200, desktopStatusResponseSchema.parse(status))
    return true
  }

  if (pathname === '/api/desktop/pair/cancel') {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    const status = await controller.cancelPairing()
    sendJson(req, res, 200, desktopStatusResponseSchema.parse(status))
    return true
  }

  if (pathname === '/api/desktop/pair/import-bundle') {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    const body = parsePayload(
      desktopPairImportBundleRequestSchema,
      await readJsonBody(req, 4 * 1024 * 1024),
    )
    const status = await controller.importBundle(body)
    sendJson(req, res, 200, desktopStatusResponseSchema.parse(status))
    return true
  }

  if (pathname === '/api/desktop/local-broker/attach') {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    if (controller.attachLocalBroker === undefined) {
      throw new WebHttpError(404, 'NOT_FOUND', 'local broker attach is not supported')
    }
    const body = parsePayload(
      desktopAttachLocalRequestSchema,
      (await readJsonBody(req, 16 * 1024)) ?? {},
    )
    const status = await controller.attachLocalBroker(body)
    sendJson(req, res, 200, desktopStatusResponseSchema.parse(status))
    return true
  }

  throw new WebHttpError(404, 'NOT_FOUND', `unknown desktop route: ${method} ${pathname}`)
}
