import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  webProxyTargetsResponseSchema,
  type WebProxyTarget,
} from '@starhive/protocol'

import { WebHttpError, sendJson } from '../http/helpers.js'
import type { ProxyAuthCache } from '../proxy/proxyAuthCache.js'
import {
  probeProxyTargetHealth,
  resolveProxyTargets,
  toPublicProxyTarget,
} from '../proxy/reverseProxy.js'

export interface ProxyApiRouteContext {
  req: IncomingMessage
  res: ServerResponse
  pathname: string
  method: string
  getProxyTargets?: () => readonly WebProxyTarget[]
  authCache?: ProxyAuthCache
}

const HEALTH_PATH_RE = /^\/api\/proxy\/targets\/([a-z0-9][a-z0-9-]{0,47})\/health$/

export async function handleProxyApiRoutes(ctx: ProxyApiRouteContext): Promise<boolean> {
  const { req, res, pathname, method, getProxyTargets, authCache } = ctx

  if (pathname === '/api/proxy/targets') {
    if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    const resolved = resolveProxyTargets(getProxyTargets?.())
    const targets = [...resolved.values()].map(toPublicProxyTarget)
    sendJson(req, res, 200, webProxyTargetsResponseSchema.parse({ targets }))
    return true
  }

  const healthMatch = HEALTH_PATH_RE.exec(pathname)
  if (healthMatch !== null) {
    if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    const targetId = healthMatch[1]!
    const resolved = resolveProxyTargets(getProxyTargets?.())
    const target = resolved.get(targetId)
    if (target === undefined) {
      throw new WebHttpError(404, 'NOT_FOUND', `unknown proxy target "${targetId}"`)
    }
    const health = await probeProxyTargetHealth(target, undefined, req.headers.cookie, authCache)
    sendJson(req, res, 200, health)
    return true
  }

  return false
}
