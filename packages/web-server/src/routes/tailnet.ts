import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  tailnetPolicyPublishRequestSchema,
  tailnetPolicyPublishResponseSchema,
  tailnetPolicyRollbackRequestSchema,
  tailnetPolicySimulateRequestSchema,
  tailnetPolicySimulateResponseSchema,
  tailnetPolicyStateResponseSchema,
  tailnetPolicyValidateRequestSchema,
  tailnetPolicyValidateResponseSchema,
  type AuthPrincipal,
} from '@starhive/protocol'

import { WebHttpError, parsePayload, readJsonBody, sendJson } from '../http/helpers.js'
import type {
  OnTailnetPolicyPublished,
  PeerRouter,
  WorkspaceRuntimeInfo,
} from '../types.js'

export interface TailnetRouteContext {
  req: IncomingMessage
  res: ServerResponse
  pathname: string
  method: string
  principal: AuthPrincipal
  router: PeerRouter
  workspaceInfo: WorkspaceRuntimeInfo | undefined
  onTailnetPolicyPublished?: OnTailnetPolicyPublished
}

/** 查找集群中具备 `tailnet-admin` 能力的在线节点（优先本机 0 跳，其次任一在线 mTLS Peer）。 */
function findTailnetAdminPeer(router: PeerRouter): string | undefined {
  if (router.selfDeviceId !== undefined && router.hasCap(router.selfDeviceId, 'tailnet-admin')) {
    return router.selfDeviceId
  }
  for (const summary of router.listSummaries()) {
    if (
      summary.status === 'online' &&
      (router.hasCap(summary.deviceId, 'tailnet-admin') ||
        summary.caps?.includes('tailnet-admin') === true)
    ) {
      return summary.deviceId
    }
  }
  return undefined
}

/** 处理 `/api/tailnet/policy*` 路由；命中并找到在线 `tailnet-admin` 节点时返回 `true`。 */
export async function handleTailnetRoutes(ctx: TailnetRouteContext): Promise<boolean> {
  const { req, res, pathname, method, principal, router, workspaceInfo, onTailnetPolicyPublished } = ctx
  if (!pathname.startsWith('/api/tailnet/policy')) return false

  const providerId = findTailnetAdminPeer(router)
  if (providerId === undefined) return false

  if (pathname === '/api/tailnet/policy' && method === 'GET') {
    const state = await router.request(providerId, 'tailnet.policy.get', {})
    sendJson(req, res, 200, tailnetPolicyStateResponseSchema.parse(state))
    return true
  }
  if (pathname === '/api/tailnet/policy/validate' && method === 'POST') {
    const body = parsePayload(tailnetPolicyValidateRequestSchema, await readJsonBody(req))
    const validated = await router.request(providerId, 'tailnet.policy.validate', body)
    sendJson(req, res, 200, tailnetPolicyValidateResponseSchema.parse(validated))
    return true
  }
  if (
    (pathname === '/api/tailnet/policy/publish' && method === 'POST') ||
    (pathname === '/api/tailnet/policy' && method === 'PUT')
  ) {
    if (principal.role === 'untrusted' || workspaceInfo?.canWrite !== true) {
      throw new WebHttpError(
        403,
        'UNAUTHORIZED',
        '当前会话或节点不具备管理写权限，无权修改域内网络策略；请在活跃 Root / Trusted 管理节点执行',
      )
    }
    const body = parsePayload(tailnetPolicyPublishRequestSchema, await readJsonBody(req))
    const published = await router.request(providerId, 'tailnet.policy.publish', body)
    const parsed = tailnetPolicyPublishResponseSchema.parse(published)
    await onTailnetPolicyPublished?.(parsed)
    sendJson(req, res, 200, parsed)
    return true
  }
  if (pathname === '/api/tailnet/policy/rollback' && method === 'POST') {
    if (principal.role === 'untrusted' || workspaceInfo?.canWrite !== true) {
      throw new WebHttpError(
        403,
        'UNAUTHORIZED',
        '当前会话或节点不具备管理写权限，无权回滚域内网络策略；请在活跃 Root / Trusted 管理节点执行',
      )
    }
    const body = parsePayload(tailnetPolicyRollbackRequestSchema, await readJsonBody(req))
    const rolled = await router.request(providerId, 'tailnet.policy.rollback', body)
    const parsed = tailnetPolicyPublishResponseSchema.parse(rolled)
    await onTailnetPolicyPublished?.(parsed)
    sendJson(req, res, 200, parsed)
    return true
  }
  if (pathname === '/api/tailnet/policy/simulate' && method === 'POST') {
    const body = parsePayload(tailnetPolicySimulateRequestSchema, await readJsonBody(req))
    const sim = await router.request(providerId, 'tailnet.policy.simulate', body)
    sendJson(req, res, 200, tailnetPolicySimulateResponseSchema.parse(sim))
    return true
  }
  throw new WebHttpError(405, 'BAD_REQUEST', `method ${method} not allowed`)
}
