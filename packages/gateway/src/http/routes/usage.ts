import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  engineNameSchema,
  formatIssues,
  usageAuthModeSchema,
  usageQueryResponseSchema,
  usageRangeSchema,
} from '@starhive/protocol'

import type { Auth } from '../../auth.js'
import type { UsageQueryFilter, UsageService } from '../../usageService.js'
import { HttpError, assertDto, ensureMethod, requireAdmin, sendJson } from '../helpers.js'

const ALLOWED_KEYS = new Set(['range', 'deviceId', 'projectPath', 'engine', 'authMode'])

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

  const seen = new Set<string>()
  const filter: UsageQueryFilter = {}
  for (const [key, rawValue] of url.searchParams) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new HttpError(400, 'BAD_REQUEST', `unknown query parameter: ${key}`)
    }
    if (seen.has(key)) {
      throw new HttpError(400, 'BAD_REQUEST', `duplicate query parameter: ${key}`)
    }
    seen.add(key)
    const value = rawValue.trim()
    if (value.length === 0) continue

    if (key === 'range') {
      const parsed = usageRangeSchema.safeParse(value)
      if (!parsed.success) throw new HttpError(400, 'BAD_REQUEST', formatIssues(parsed.error))
      filter.range = parsed.data
    } else if (key === 'engine') {
      const parsed = engineNameSchema.safeParse(value)
      if (!parsed.success) throw new HttpError(400, 'BAD_REQUEST', formatIssues(parsed.error))
      filter.engine = parsed.data
    } else if (key === 'authMode') {
      const parsed = usageAuthModeSchema.safeParse(value)
      if (!parsed.success) throw new HttpError(400, 'BAD_REQUEST', formatIssues(parsed.error))
      filter.authMode = parsed.data
    } else if (key === 'deviceId') {
      filter.deviceId = value
    } else if (key === 'projectPath') {
      filter.projectPath = value
    }
  }

  const payload = deps.usage.query(filter)
  assertDto(usageQueryResponseSchema, payload)
  sendJson(res, 200, payload)
  return true
}
