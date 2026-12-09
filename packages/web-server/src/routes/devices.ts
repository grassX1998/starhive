import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  FEATURE_HEADER,
  createProjectResponseSchema,
  createSessionRequestSchema,
  createSessionResponseSchema,
  deleteProjectResponseSchema,
  deviceListQuerySchema,
  deviceListResponseSchema,
  execRequestSchema,
  execResponseSchema,
  hasAgentConfigV3,
  hasEnginesV2,
  hasMeshV1,
  killExecResponseSchema,
  killSessionResponseSchema,
  listSessionsResponseSchema,
  nodeWebConfigResponseSchema,
  nodeWebConfigSetBodySchema,
  parseFeatureHeader,
  projectDeviceSummaryWithoutEngineAuth,
  projectDeviceSummaryWithoutMesh,
  projectDeviceSummaryWithoutSystemEngines,
  projectLegacyDeviceSummary,
  projectListResponseSchema,
  projectRequestSchema,
  projectSessionsWithoutSystemEngines,
  type AuthPrincipal,
  type DeviceSummary,
} from '@starhive/protocol'

import {
  WebHttpError,
  formatZodIssues,
  headerValue,
  parsePayload,
  readJsonBody,
  sendJson,
} from '../http/helpers.js'
import type { PeerRouter, WorkspaceRuntimeInfo, ZeroHubWebController } from '../types.js'
import type { MeshUiHub } from '../ui/hub.js'
import { handleDeviceEngineRoutes } from './engines.js'

export interface DeviceRouteContext {
  req: IncomingMessage
  res: ServerResponse
  url: URL
  pathname: string
  method: string
  principal: AuthPrincipal
  router: PeerRouter
  uiHub: MeshUiHub
  workspaceInfo?: WorkspaceRuntimeInfo
  requireWorkspaceWrite?: boolean
  controller?: ZeroHubWebController
}

/** 按 REST 请求头特性协商投影 DeviceSummary，兼容旧版 Web 客户端。 */
export function projectDeviceSummaryForRest(
  req: IncomingMessage,
  device: DeviceSummary,
): DeviceSummary {
  const restFeatures = parseFeatureHeader(headerValue(req, FEATURE_HEADER))
  if (!restFeatures.includes('engines.v1')) {
    return projectLegacyDeviceSummary(device) as unknown as DeviceSummary
  }
  let projected = hasEnginesV2(restFeatures)
    ? device
    : projectDeviceSummaryWithoutSystemEngines(device)
  if (!hasAgentConfigV3(restFeatures)) {
    projected = projectDeviceSummaryWithoutEngineAuth(projected)
  }
  if (!hasMeshV1(restFeatures)) {
    projected = projectDeviceSummaryWithoutMesh(projected)
  }
  return projected
}

function assertCanWriteDevice(ctx: DeviceRouteContext, actionLabel: string): void {
  const isUntrustedPrincipal = ctx.principal.role === 'untrusted'
  const cannotWriteWorkspace = ctx.workspaceInfo !== undefined && !ctx.workspaceInfo.canWrite
  if (isUntrustedPrincipal || cannotWriteWorkspace) {
    throw new WebHttpError(
      403,
      'UNAUTHORIZED',
      `当前会话为非管理角色（untrusted），无权${actionLabel}`,
    )
  }
}

/** 处理 `/api/devices*`、`/api/projects` 与设备级 `sessions`/`exec`/`web-config`/`engines/*` 路由。 */
export async function handleDeviceRoutes(ctx: DeviceRouteContext): Promise<boolean> {
  const { req, res, url, pathname, method, router, uiHub } = ctx

  if (pathname === '/api/devices') {
    if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    const query: Record<string, string> = {}
    for (const [key, value] of url.searchParams) {
      if (key in query) {
        throw new WebHttpError(400, 'BAD_REQUEST', `duplicate query parameter: ${key}`)
      }
      query[key] = value
    }
    const parsedQuery = deviceListQuerySchema.safeParse(query)
    if (!parsedQuery.success) {
      throw new WebHttpError(400, 'BAD_REQUEST', formatZodIssues(parsedQuery.error))
    }
    let devices = router.listSummaries()
    if (parsedQuery.data.status !== undefined) {
      devices = devices.filter(d => d.status === parsedQuery.data.status)
    }
    devices = devices.map(device => projectDeviceSummaryForRest(req, device))
    sendJson(req, res, 200, deviceListResponseSchema.parse({ devices }))
    return true
  }

  if (pathname === '/api/projects') {
    if (method === 'GET') {
      const projects = await router.listProjects()
      sendJson(req, res, 200, projectListResponseSchema.parse({ projects }))
      return true
    }
    if (method === 'POST') {
      assertCanWriteDevice(ctx, '添加项目')
      const body = parsePayload(projectRequestSchema, await readJsonBody(req))
      const project = await router.addProject(body.deviceId, body.path)
      const all = await router.listProjects()
      uiHub.projectsChanged(all)
      sendJson(req, res, 200, createProjectResponseSchema.parse({ project }))
      return true
    }
    if (method === 'DELETE') {
      assertCanWriteDevice(ctx, '移除项目')
      const body = parsePayload(projectRequestSchema, await readJsonBody(req))
      await router.deleteProject(body.deviceId, body.path)
      const all = await router.listProjects()
      uiHub.projectsChanged(all)
      sendJson(req, res, 200, deleteProjectResponseSchema.parse({ ok: true }))
      return true
    }
    throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
  }

  const sessionsMatch = /^\/api\/devices\/([^/]+)\/sessions$/.exec(pathname)
  if (sessionsMatch !== null) {
    const deviceId = decodeURIComponent(sessionsMatch[1] as string)
    if (method === 'GET') {
      const result = await router.request(deviceId, 'session.list', {})
      const restFeatures = parseFeatureHeader(headerValue(req, FEATURE_HEADER))
      const sessions = hasEnginesV2(restFeatures)
        ? result.sessions
        : projectSessionsWithoutSystemEngines(result.sessions)
      sendJson(req, res, 200, listSessionsResponseSchema.parse({ sessions }))
      return true
    }
    if (method === 'POST') {
      assertCanWriteDevice(ctx, '创建终端会话')
      const body = parsePayload(createSessionRequestSchema, await readJsonBody(req))
      if (
        body.kind === 'agy' &&
        !(router.hasFeature(deviceId, 'engines.v1') && router.hasFeature(deviceId, 'engines.v2'))
      ) {
        throw new WebHttpError(501, 'UNSUPPORTED_BY_DEVICE', 'device does not support agy terminal sessions')
      }
      const created = await router.request(deviceId, 'session.create', body)
      sendJson(req, res, 200, createSessionResponseSchema.parse(created))
      return true
    }
    throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
  }

  const sessionKillMatch = /^\/api\/devices\/([^/]+)\/sessions\/([^/]+)$/.exec(pathname)
  if (sessionKillMatch !== null) {
    if (method !== 'DELETE') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    assertCanWriteDevice(ctx, '终止终端会话')
    const deviceId = decodeURIComponent(sessionKillMatch[1] as string)
    const name = decodeURIComponent(sessionKillMatch[2] as string)
    await router.request(deviceId, 'session.kill', { name })
    sendJson(req, res, 200, killSessionResponseSchema.parse({ ok: true }))
    return true
  }

  const execMatch = /^\/api\/devices\/([^/]+)\/exec$/.exec(pathname)
  if (execMatch !== null) {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    assertCanWriteDevice(ctx, '执行远端命令')
    const deviceId = decodeURIComponent(execMatch[1] as string)
    const body = parsePayload(execRequestSchema, await readJsonBody(req))
    const execId = randomUUID()
    await router.startExec(deviceId, execId, { execId, ...body })
    sendJson(req, res, 200, execResponseSchema.parse({ execId }))
    return true
  }

  const execKillMatch = /^\/api\/devices\/([^/]+)\/exec\/([^/]+)\/kill$/.exec(pathname)
  if (execKillMatch !== null) {
    if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    assertCanWriteDevice(ctx, '终止远端命令')
    const deviceId = decodeURIComponent(execKillMatch[1] as string)
    const execId = decodeURIComponent(execKillMatch[2] as string)
    if (!router.hasActiveExec(deviceId, execId)) {
      throw new WebHttpError(404, 'NOT_FOUND', `exec ${execId} not found`)
    }
    await router.request(deviceId, 'exec.kill', { execId })
    sendJson(req, res, 200, killExecResponseSchema.parse({ ok: true }))
    return true
  }

  const webConfigMatch = /^\/api\/devices\/([^/]+)\/web-config$/.exec(pathname)
  if (webConfigMatch !== null) {
    const deviceId = decodeURIComponent(webConfigMatch[1] as string)
    if (method === 'GET') {
      const resBody = await router.request(deviceId, 'node.webConfig.get', {})
      sendJson(req, res, 200, nodeWebConfigResponseSchema.parse(resBody))
      return true
    }
    if (method === 'PUT') {
      if (ctx.principal.role === 'untrusted' || ctx.workspaceInfo?.canWrite !== true) {
        throw new WebHttpError(
          403,
          'UNAUTHORIZED',
          '当前会话或节点不具备管理写权限，无权修改节点 Web 服务配置',
        )
      }
      const body = parsePayload(nodeWebConfigSetBodySchema, await readJsonBody(req))
      const resBody = await router.request(deviceId, 'node.webConfig.set', body)
      sendJson(req, res, 200, nodeWebConfigResponseSchema.parse(resBody))
      return true
    }
    throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
  }

  return handleDeviceEngineRoutes({
    req,
    res,
    pathname,
    method,
    principal: ctx.principal,
    router,
    ...(ctx.workspaceInfo !== undefined ? { workspaceInfo: ctx.workspaceInfo } : {}),
    ...(ctx.requireWorkspaceWrite !== undefined
      ? { requireWorkspaceWrite: ctx.requireWorkspaceWrite }
      : {}),
    ...(ctx.controller !== undefined ? { controller: ctx.controller } : {}),
  })
}
