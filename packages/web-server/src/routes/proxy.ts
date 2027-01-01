import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  ERROR_CODES,
  webProxyBatchHealthResponseSchema,
  webProxyConfigTargetsResponseSchema,
  webProxyTargetDeleteResponseSchema,
  webProxyTargetIdSchema,
  webProxyTargetUpsertRequestSchema,
  webProxyTargetUpsertResponseSchema,
  webProxyTargetsResponseSchema,
  type ErrorCode,
} from '@starhive/protocol'

import {
  WebHttpError,
  parsePayload,
  readJsonBody,
  requireSameOrigin,
  sendJson,
  statusForCode,
} from '../http/helpers.js'
import type { ProxyAuthCache } from '../proxy/proxyAuthCache.js'
import {
  probeAllProxyTargetsHealth,
  probeProxyTargetHealth,
  resolveProxyTargets,
  toPublicProxyTarget,
  type ProxyTargetEntryInput,
} from '../proxy/reverseProxy.js'
import type { WorkspaceRuntimeInfo, ZeroHubWebController } from '../types.js'

export interface ProxyApiRouteContext {
  req: IncomingMessage
  res: ServerResponse
  pathname: string
  method: string
  isTls?: boolean
  getProxyTargets?: () => readonly ProxyTargetEntryInput[]
  workspaceInfo?: WorkspaceRuntimeInfo
  controller?: ZeroHubWebController
  authCache?: ProxyAuthCache
}

const HEALTH_PATH_RE = /^\/api\/proxy\/targets\/([a-z0-9][a-z0-9-]{0,47})\/health$/
const CONFIG_TARGET_PATH_RE = /^\/api\/proxy\/config\/targets\/([^/]+)$/

function assertCanWriteProxyConfig(ctx: ProxyApiRouteContext, actionLabel: string): void {
  if (ctx.workspaceInfo?.canWrite !== true) {
    throw new WebHttpError(
      403,
      'UNAUTHORIZED',
      `当前节点不是活跃入域成员，无权${actionLabel}`,
    )
  }
}

function mapProxyConfigError(error: unknown): never {
  if (error instanceof WebHttpError) throw error
  const err = error as { code?: string; message?: string }
  const code = err?.code
  const message = err?.message ?? String(error)
  if (
    code === 'UNAUTHORIZED' ||
    code === 'ACTIVE_MEMBER_REQUIRED' ||
    code === 'NOT_A_MEMBER' ||
    code === 'TRUSTED_DEVICE_REQUIRED' ||
    code === 'ROOT_KEY_REQUIRED'
  ) {
    throw new WebHttpError(403, 'UNAUTHORIZED', message)
  }
  if (code === 'DEVICE_REVOKED') {
    throw new WebHttpError(409, 'CONFLICT', message)
  }
  const normalizedCode: ErrorCode =
    code !== undefined && (ERROR_CODES as readonly string[]).includes(code)
      ? (code as ErrorCode)
      : 'INTERNAL'
  throw new WebHttpError(statusForCode(normalizedCode), normalizedCode, message)
}

export async function handleProxyApiRoutes(ctx: ProxyApiRouteContext): Promise<boolean> {
  const { req, res, pathname, method, getProxyTargets, controller, authCache } = ctx

  if (pathname === '/api/proxy/targets') {
    if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    const resolved = resolveProxyTargets(getProxyTargets?.())
    const targets = [...resolved.values()].map(toPublicProxyTarget)
    sendJson(req, res, 200, webProxyTargetsResponseSchema.parse({ targets }))
    return true
  }

  if (pathname === '/api/proxy/targets/health') {
    if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    const resolved = resolveProxyTargets(getProxyTargets?.())
    const batch = await probeAllProxyTargetsHealth([...resolved.values()], {
      ...(req.headers.cookie !== undefined ? { cookieHeader: req.headers.cookie } : {}),
      ...(authCache !== undefined ? { authCache } : {}),
    })
    sendJson(req, res, 200, webProxyBatchHealthResponseSchema.parse(batch))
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

  if (pathname === '/api/proxy/config/targets') {
    if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    assertCanWriteProxyConfig(ctx, '查看集群反代目标配置')
    if (controller?.listProxyConfigTargets === undefined) {
      throw new WebHttpError(501, 'UNSUPPORTED_BY_DEVICE', 'proxy config registry is unavailable on this node')
    }
    try {
      const payload = controller.listProxyConfigTargets()
      sendJson(req, res, 200, webProxyConfigTargetsResponseSchema.parse(payload))
      return true
    } catch (error) {
      mapProxyConfigError(error)
    }
  }

  const configMatch = CONFIG_TARGET_PATH_RE.exec(pathname)
  if (configMatch !== null) {
    let rawId: string
    try {
      rawId = decodeURIComponent(configMatch[1]!)
    } catch {
      throw new WebHttpError(400, 'BAD_REQUEST', 'invalid proxy target id encoding')
    }
    const parsedId = webProxyTargetIdSchema.safeParse(rawId)
    if (!parsedId.success) {
      throw new WebHttpError(400, 'BAD_REQUEST', 'invalid proxy target id')
    }
    const targetId = parsedId.data

    if (method === 'PUT') {
      requireSameOrigin(req, ctx.isTls)
      assertCanWriteProxyConfig(ctx, '写入集群反代目标配置')
      if (controller?.upsertProxyConfigTarget === undefined) {
        throw new WebHttpError(501, 'UNSUPPORTED_BY_DEVICE', 'proxy target upsert is unavailable on this node')
      }
      const body = parsePayload(webProxyTargetUpsertRequestSchema, await readJsonBody(req))
      if (body.id !== undefined && body.id !== targetId) {
        throw new WebHttpError(400, 'BAD_REQUEST', 'body.id does not match path parameter id')
      }
      try {
        const target = await controller.upsertProxyConfigTarget(targetId, body)
        sendJson(req, res, 200, webProxyTargetUpsertResponseSchema.parse({ target }))
        return true
      } catch (error) {
        mapProxyConfigError(error)
      }
    }

    if (method === 'DELETE') {
      requireSameOrigin(req, ctx.isTls)
      assertCanWriteProxyConfig(ctx, '删除集群反代目标配置')
      if (controller?.deleteProxyConfigTarget === undefined) {
        throw new WebHttpError(501, 'UNSUPPORTED_BY_DEVICE', 'proxy target delete is unavailable on this node')
      }
      try {
        const result = await controller.deleteProxyConfigTarget(targetId)
        sendJson(req, res, 200, webProxyTargetDeleteResponseSchema.parse(result))
        return true
      } catch (error) {
        mapProxyConfigError(error)
      }
    }

    throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
  }

  return false
}
