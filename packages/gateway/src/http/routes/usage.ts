import type { IncomingMessage, ServerResponse } from 'node:http'

import { parseUsageQueryParams, usageQueryResponseSchema } from '@starhive/protocol'

import type { Auth } from '../../auth.js'
import type { UsageService } from '../../usageService.js'
import { HttpError, assertDto, ensureMethod, requireAdmin, sendJson } from '../helpers.js'

export interface UsageRouteDeps {
  auth: Auth
  usage: UsageService
}

/** 处理 `/api/usage` 路由；命中返回 `true`。 */
export function handleUsageRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  deps: UsageRouteDeps,
): boolean {
  if (url.pathname !== '/api/usage') return false

  ensureMethod(method, ['GET'])
  requireAdmin(req, deps.auth)

  const parsed = parseUsageQueryParams(url.searchParams)
  if (!parsed.ok) {
    throw new HttpError(400, 'BAD_REQUEST', parsed.message)
  }

  const payload = deps.usage.query(parsed.filter)
  assertDto(usageQueryResponseSchema, payload)
  sendJson(res, 200, payload)
  return true
}
