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
} from '@starhive/protocol'

import type { Auth } from '../../auth.js'
import { TailnetPolicyError, type TailnetPolicyService } from '../../tailnetPolicy.js'
import {
  HttpError,
  assertDto,
  ensureMethod,
  parsePayload,
  readJsonBody,
  requireAdmin,
  requireSameOrigin,
  sendJson,
} from '../helpers.js'

export interface TailnetRouteDeps {
  auth: Auth
  tailnetPolicy?: TailnetPolicyService
}

function mapPolicyError(error: unknown): never {
  if (error instanceof TailnetPolicyError) {
    throw new HttpError(
      error.status,
      error.code === 'UNAVAILABLE' ? 'INTERNAL' : error.code,
      error.message,
    )
  }
  throw error
}

/**
 * 处理 `/api/tailnet/*` 路由；命中返回 `true`。
 */
export async function handleTailnetRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  deps: TailnetRouteDeps,
): Promise<boolean> {
  if (!pathname.startsWith('/api/tailnet/')) return false
  if (deps.tailnetPolicy === undefined) {
    throw new HttpError(503, 'INTERNAL', 'tailnet policy service is not available')
  }

  if (pathname === '/api/tailnet/policy') {
    ensureMethod(method, ['GET', 'PUT'])
    requireAdmin(req, deps.auth)
    if (method === 'GET') {
      const payload = await deps.tailnetPolicy.getState()
      assertDto(tailnetPolicyStateResponseSchema, payload)
      sendJson(res, 200, payload)
      return true
    }
    requireSameOrigin(req)
    const body = parsePayload(tailnetPolicyPublishRequestSchema, await readJsonBody(req))
    try {
      const payload = await deps.tailnetPolicy.publish(body)
      assertDto(tailnetPolicyPublishResponseSchema, payload)
      sendJson(res, 200, payload)
      return true
    } catch (error) {
      mapPolicyError(error)
    }
  }

  if (pathname === '/api/tailnet/policy/validate') {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    requireSameOrigin(req)
    const body = parsePayload(tailnetPolicyValidateRequestSchema, await readJsonBody(req))
    const payload = await deps.tailnetPolicy.validate(body.model)
    assertDto(tailnetPolicyValidateResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  if (pathname === '/api/tailnet/policy/rollback') {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    requireSameOrigin(req)
    const body = parsePayload(tailnetPolicyRollbackRequestSchema, await readJsonBody(req))
    try {
      const payload = await deps.tailnetPolicy.rollback(body)
      assertDto(tailnetPolicyPublishResponseSchema, payload)
      sendJson(res, 200, payload)
      return true
    } catch (error) {
      mapPolicyError(error)
    }
  }

  if (pathname === '/api/tailnet/policy/simulate') {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    requireSameOrigin(req)
    const body = parsePayload(tailnetPolicySimulateRequestSchema, await readJsonBody(req))
    const payload = await deps.tailnetPolicy.simulate(body)
    assertDto(tailnetPolicySimulateResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  return false
}
