import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  createProjectResponseSchema,
  createSessionRequestSchema,
  createSessionResponseSchema,
  deleteProjectResponseSchema,
  deviceEngineLoginCancelResponseSchema,
  deviceEngineLoginPollResponseSchema,
  deviceEngineLoginStartRequestSchema,
  deviceEngineLoginStartResponseSchema,
  deviceEngineLoginSubmitRequestSchema,
  deviceEngineLoginSubmitResponseSchema,
  deviceEnginesProbeAuthResponseSchema,
  deviceEnginesResponseSchema,
  deviceListQuerySchema,
  deviceListResponseSchema,
  ENGINE_NAMES,
  engineEnsureRequestSchema,
  engineEnsureResponseSchema,
  enginePolicyUpdateRequestSchema,
  enginePolicyUpdateResponseSchema,
  engineSystemUpdateRequestSchema,
  engineSystemUpdateResponseSchema,
  execRequestSchema,
  execResponseSchema,
  FEATURE_HEADER,
  formatIssues,
  hasAgentConfigV3,
  hasEnginesV2,
  hasMeshV1,
  killExecResponseSchema,
  killSessionResponseSchema,
  listSessionsResponseSchema,
  nodeWebConfigResponseSchema,
  nodeWebConfigSetBodySchema,
  parseFeatureHeader,
  projectDeviceEnginesResponseWithoutAuth,
  projectDeviceEnginesResponseWithoutSystemEngines,
  projectDeviceSummaryWithoutEngineAuth,
  projectDeviceSummaryWithoutMesh,
  projectDeviceSummaryWithoutSystemEngines,
  projectEngineStatusMapWithoutAuth,
  projectEngineStatusMapWithoutSystemEngines,
  projectLegacyDeviceSummary,
  projectListResponseSchema,
  projectRequestSchema,
  projectSessionsWithoutSystemEngines,
  removeDeviceResponseSchema,
  renameDeviceRequestSchema,
  renameDeviceResponseSchema,
  type DeviceSummary,
  type EngineName,
} from '@starhive/protocol'

import type { Auth } from '../../auth.js'
import type { AuthorityService } from '../../authority.js'
import type { BrokerHub } from '../../brokerHub.js'
import type { EngineService } from '../../engineService.js'
import type { NetService } from '../../net.js'
import { normalizeProjectPath, projectDto, projectDtos } from '../../projects.js'
import type { Store } from '../../store.js'
import type { Clock, Logger } from '../../types.js'
import type { UiHub } from '../../uiHub.js'
import {
  HttpError,
  assertDto,
  decodeParam,
  ensureMethod,
  headerValue,
  parsePayload,
  readJsonBody,
  requireAdmin,
  restHasAgentConfigV3,
  restHasEnginesV2,
  sendJson,
} from '../helpers.js'

export interface DeviceRouteDeps {
  auth: Auth
  store: Store
  brokerHub: BrokerHub
  uiHub: UiHub
  engines: EngineService
  net?: NetService
  authority?: AuthorityService
  logger: Logger
  clock: Clock
}

function projectDeviceSummaryForRest(req: IncomingMessage, device: DeviceSummary): DeviceSummary {
  // B2：REST 新字段仅在请求头声明 engines.v1 时返回（旧 Web 不认识 engines）。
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

/**
 * 处理 `/api/devices*` 与 `/api/projects` 路由；命中返回 `true`。
 */
export async function handleDeviceRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  deps: DeviceRouteDeps,
): Promise<boolean> {
  const pathname = url.pathname

  if (pathname === '/api/devices') {
    ensureMethod(method, ['GET'])
    requireAdmin(req, deps.auth)
    const query: Record<string, string> = {}
    for (const [key, value] of url.searchParams) {
      if (key in query) {
        throw new HttpError(400, 'BAD_REQUEST', `duplicate query parameter: ${key}`)
      }
      query[key] = value
    }
    const parsedQuery = deviceListQuerySchema.safeParse(query)
    if (!parsedQuery.success) {
      throw new HttpError(400, 'BAD_REQUEST', formatIssues(parsedQuery.error))
    }
    let devices = deps.brokerHub.listSummaries()
    if (parsedQuery.data.status !== undefined) {
      devices = devices.filter(device => device.status === parsedQuery.data.status)
    }
    devices = devices.map(device => projectDeviceSummaryForRest(req, device))
    const payload = { devices }
    assertDto(deviceListResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  if (pathname === '/api/projects') {
    ensureMethod(method, ['GET', 'POST', 'DELETE'])
    requireAdmin(req, deps.auth)
    if (method === 'GET') {
      const payload = { projects: projectDtos(deps.store.listProjects()) }
      assertDto(projectListResponseSchema, payload)
      sendJson(res, 200, payload)
      return true
    }
    const body = parsePayload(projectRequestSchema, await readJsonBody(req))
    const path = normalizeProjectPath(body.path)
    if (method === 'POST') {
      if (deps.store.getDevice(body.deviceId) === undefined) {
        throw new HttpError(404, 'NOT_FOUND', `unknown device ${body.deviceId}`)
      }
      // 幂等：已存在时 addProject 返回原记录（addedAt 不变）。
      const project = projectDto(deps.store.addProject(body.deviceId, path, deps.clock()))
      if (deps.brokerHub.isOnline(body.deviceId) && deps.brokerHub.hasFeature(body.deviceId, 'mesh.v1')) {
        void deps.brokerHub.request(body.deviceId, 'projects.add', { path }).catch(() => undefined)
      }
      deps.uiHub.projectsChanged(projectDtos(deps.store.listProjects()))
      const payload = { project }
      assertDto(createProjectResponseSchema, payload)
      sendJson(res, 200, payload)
      return true
    }
    // 只解除项目归属，不碰会话/对话；不存在也返回 ok。
    deps.store.deleteProject(body.deviceId, path)
    if (deps.brokerHub.isOnline(body.deviceId) && deps.brokerHub.hasFeature(body.deviceId, 'mesh.v1')) {
      void deps.brokerHub.request(body.deviceId, 'projects.remove', { path }).catch(() => undefined)
    }
    deps.uiHub.projectsChanged(projectDtos(deps.store.listProjects()))
    const payload = { ok: true as const }
    assertDto(deleteProjectResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  const deviceMatch = /^\/api\/devices\/([^/]+)$/.exec(pathname)
  if (deviceMatch !== null) {
    ensureMethod(method, ['PATCH', 'DELETE'])
    requireAdmin(req, deps.auth)
    const deviceId = decodeParam(deviceMatch[1] as string)
    if (method === 'PATCH') {
      const existing = deps.store.getDevice(deviceId)
      if (existing === undefined) {
        throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
      }
      const body = parsePayload(renameDeviceRequestSchema, await readJsonBody(req))
      const trimmed = body.name === null ? '' : body.name.trim()
      const customName =
        trimmed.length === 0 || trimmed === existing.hostname ? null : trimmed
      deps.store.setDeviceDisplayName(deviceId, customName)
      const summary = deps.brokerHub.getSummary(deviceId)
      if (summary === undefined) {
        throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
      }
      deps.uiHub.deviceStatus(summary)
      deps.authority?.notifyDirectoryChanged()
      const payload = {
        device: projectDeviceSummaryForRest(req, summary),
        systemHostname: existing.hostname,
        customName,
      }
      assertDto(renameDeviceResponseSchema, payload)
      sendJson(res, 200, payload)
      return true
    }
    if (!deps.store.deleteDevice(deviceId)) {
      throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
    }
    deps.authority?.onDeviceRevoked(deviceId, 'removed_by_admin')
    deps.brokerHub.removeDevice(deviceId)
    deps.uiHub.deviceRemoved(deviceId)
    deps.uiHub.projectsChanged(projectDtos(deps.store.listProjects()))
    if (deps.net !== undefined) {
      void deps.net.removeDeviceNode(deviceId).catch(error => {
        deps.logger.warn(`tailnet node cleanup failed for device ${deviceId}: ${String(error)}`)
      })
    }
    const payload = { removed: true as const }
    assertDto(removeDeviceResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  const execMatch = /^\/api\/devices\/([^/]+)\/exec$/.exec(pathname)
  if (execMatch !== null) {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    const deviceId = decodeParam(execMatch[1] as string)
    if (deps.store.getDevice(deviceId) === undefined) {
      throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
    }
    const body = parsePayload(execRequestSchema, await readJsonBody(req))
    if (!deps.brokerHub.isOnline(deviceId)) {
      throw new HttpError(409, 'BROKER_DISCONNECTED', `device ${deviceId} is offline`)
    }
    const execId = randomUUID()
    await deps.brokerHub.startExec(deviceId, execId, { execId, ...body })
    const payload = { execId }
    assertDto(execResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  const execKillMatch = /^\/api\/devices\/([^/]+)\/exec\/([^/]+)\/kill$/.exec(pathname)
  if (execKillMatch !== null) {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    const deviceId = decodeParam(execKillMatch[1] as string)
    const execId = decodeParam(execKillMatch[2] as string)
    if (deps.store.getDevice(deviceId) === undefined) {
      throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
    }
    if (!deps.brokerHub.isOnline(deviceId)) {
      throw new HttpError(409, 'BROKER_DISCONNECTED', `device ${deviceId} is offline`)
    }
    if (!deps.brokerHub.hasActiveExec(deviceId, execId)) {
      throw new HttpError(404, 'NOT_FOUND', `exec ${execId} is not running on ${deviceId}`)
    }
    await deps.brokerHub.request(deviceId, 'exec.kill', { execId })
    const payload = { ok: true as const }
    assertDto(killExecResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  const enginePolicyMatch = /^\/api\/devices\/([^/]+)\/engines\/policy$/.exec(pathname)
  if (enginePolicyMatch !== null) {
    ensureMethod(method, ['PUT'])
    requireAdmin(req, deps.auth)
    const deviceId = decodeParam(enginePolicyMatch[1] as string)
    if (deps.store.getDevice(deviceId) === undefined) {
      throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
    }
    const body = parsePayload(enginePolicyUpdateRequestSchema, await readJsonBody(req))
    const payload = deps.engines.setPolicy(deviceId, body.policy)
    assertDto(enginePolicyUpdateResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  const engineEnsureMatch = /^\/api\/devices\/([^/]+)\/engines\/([^/]+)\/ensure$/.exec(pathname)
  if (engineEnsureMatch !== null) {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    const deviceId = decodeParam(engineEnsureMatch[1] as string)
    const engine = decodeParam(engineEnsureMatch[2] as string)
    if (deps.store.getDevice(deviceId) === undefined) {
      throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
    }
    // 全部四引擎统一由 Broker 托管安装。
    if (!(ENGINE_NAMES as readonly string[]).includes(engine)) {
      throw new HttpError(404, 'NOT_FOUND', `unknown engine ${engine}`)
    }
    parsePayload(engineEnsureRequestSchema, (await readJsonBody(req)) ?? {})
    const payload = await deps.engines.ensure(deviceId, engine as EngineName)
    assertDto(engineEnsureResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  const engineSystemUpdateMatch = /^\/api\/devices\/([^/]+)\/engines\/([^/]+)\/update$/.exec(pathname)
  if (engineSystemUpdateMatch !== null) {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    const deviceId = decodeParam(engineSystemUpdateMatch[1] as string)
    const engine = decodeParam(engineSystemUpdateMatch[2] as string)
    if (deps.store.getDevice(deviceId) === undefined) {
      throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
    }
    if (!(ENGINE_NAMES as readonly string[]).includes(engine)) {
      throw new HttpError(404, 'NOT_FOUND', `unknown system engine ${engine}`)
    }
    parsePayload(engineSystemUpdateRequestSchema, (await readJsonBody(req)) ?? {})
    const payload = await deps.engines.updateSystem(deviceId, engine as EngineName)
    assertDto(engineSystemUpdateResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  const engineProbeAuthMatch = /^\/api\/devices\/([^/]+)\/engines\/probe-auth$/.exec(pathname)
  if (engineProbeAuthMatch !== null) {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    const deviceId = decodeParam(engineProbeAuthMatch[1] as string)
    const probed = await deps.engines.probeAuth(deviceId)
    let engines = restHasEnginesV2(req)
      ? probed.engines
      : projectEngineStatusMapWithoutSystemEngines(probed.engines)
    if (!restHasAgentConfigV3(req)) {
      engines = projectEngineStatusMapWithoutAuth(engines)
    }
    const payload = { engines }
    assertDto(deviceEnginesProbeAuthResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  const engineLoginStartMatch = /^\/api\/devices\/([^/]+)\/engines\/([^/]+)\/login\/start$/.exec(pathname)
  if (engineLoginStartMatch !== null) {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    const deviceId = decodeParam(engineLoginStartMatch[1] as string)
    const engine = decodeParam(engineLoginStartMatch[2] as string)
    if (deps.store.getDevice(deviceId) === undefined) {
      throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
    }
    if (!(ENGINE_NAMES as readonly string[]).includes(engine)) {
      throw new HttpError(404, 'NOT_FOUND', `unknown engine ${engine}`)
    }
    const body = parsePayload(deviceEngineLoginStartRequestSchema, (await readJsonBody(req)) ?? {})
    const payload = await deps.engines.startLogin(deviceId, engine as EngineName, body.method)
    assertDto(deviceEngineLoginStartResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  const engineLoginSubmitMatch = /^\/api\/devices\/([^/]+)\/engines\/login\/([^/]+)\/submit$/.exec(pathname)
  if (engineLoginSubmitMatch !== null) {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    const deviceId = decodeParam(engineLoginSubmitMatch[1] as string)
    const sessionId = decodeParam(engineLoginSubmitMatch[2] as string)
    const body = parsePayload(deviceEngineLoginSubmitRequestSchema, (await readJsonBody(req)) ?? {})
    const payload = await deps.engines.submitLogin(deviceId, sessionId, body.input)
    assertDto(deviceEngineLoginSubmitResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  const engineLoginCancelMatch = /^\/api\/devices\/([^/]+)\/engines\/login\/([^/]+)\/cancel$/.exec(pathname)
  if (engineLoginCancelMatch !== null) {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    const deviceId = decodeParam(engineLoginCancelMatch[1] as string)
    const sessionId = decodeParam(engineLoginCancelMatch[2] as string)
    const payload = await deps.engines.cancelLogin(deviceId, sessionId)
    assertDto(deviceEngineLoginCancelResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  const engineLoginPollMatch = /^\/api\/devices\/([^/]+)\/engines\/login\/([^/]+)$/.exec(pathname)
  if (engineLoginPollMatch !== null) {
    ensureMethod(method, ['GET'])
    requireAdmin(req, deps.auth)
    const deviceId = decodeParam(engineLoginPollMatch[1] as string)
    const sessionId = decodeParam(engineLoginPollMatch[2] as string)
    const polled = await deps.engines.pollLogin(deviceId, sessionId)
    let engines = polled.engines
    if (engines !== undefined) {
      if (!restHasEnginesV2(req)) {
        engines = projectEngineStatusMapWithoutSystemEngines(engines)
      }
      if (!restHasAgentConfigV3(req)) {
        engines = projectEngineStatusMapWithoutAuth(engines)
      }
    }
    const payload = {
      session: polled.session,
      ...(engines !== undefined ? { engines } : {}),
    }
    assertDto(deviceEngineLoginPollResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  const deviceEnginesMatch = /^\/api\/devices\/([^/]+)\/engines$/.exec(pathname)
  if (deviceEnginesMatch !== null) {
    ensureMethod(method, ['GET'])
    requireAdmin(req, deps.auth)
    const deviceId = decodeParam(deviceEnginesMatch[1] as string)
    if (deps.store.getDevice(deviceId) === undefined) {
      throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
    }
    const full = deps.engines.getResponse(deviceId)
    // A4：未声明 engines.v2 的 Web 看不到系统引擎 agy。
    let payload = restHasEnginesV2(req)
      ? full
      : projectDeviceEnginesResponseWithoutSystemEngines(full)
    if (!restHasAgentConfigV3(req)) {
      payload = projectDeviceEnginesResponseWithoutAuth(payload)
    }
    assertDto(deviceEnginesResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  const sessionsMatch = /^\/api\/devices\/([^/]+)\/sessions$/.exec(pathname)
  if (sessionsMatch !== null) {
    ensureMethod(method, ['GET', 'POST'])
    requireAdmin(req, deps.auth)
    const deviceId = decodeParam(sessionsMatch[1] as string)
    if (deps.store.getDevice(deviceId) === undefined) {
      throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
    }
    if (!deps.brokerHub.isOnline(deviceId)) {
      throw new HttpError(409, 'BROKER_DISCONNECTED', `device ${deviceId} is offline`)
    }
    if (method === 'GET') {
      const result = await deps.brokerHub.request(deviceId, 'session.list', {})
      const restFeatures = parseFeatureHeader(headerValue(req, FEATURE_HEADER))
      const sessions = hasEnginesV2(restFeatures)
        ? result.sessions
        : projectSessionsWithoutSystemEngines(result.sessions)
      const payload = { sessions }
      assertDto(listSessionsResponseSchema, payload)
      sendJson(res, 200, payload)
      return true
    }
    const body = parsePayload(createSessionRequestSchema, await readJsonBody(req))
    if (
      body.kind === 'agy' &&
      !(
        deps.brokerHub.hasFeature(deviceId, 'engines.v1') &&
        deps.brokerHub.hasFeature(deviceId, 'engines.v2')
      )
    ) {
      throw new HttpError(
        501,
        'UNSUPPORTED_BY_DEVICE',
        'device does not support agy terminal sessions',
      )
    }
    const result = await deps.brokerHub.request(deviceId, 'session.create', body)
    const payload = { session: result.session }
    assertDto(createSessionResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  const webConfigMatch = /^\/api\/devices\/([^/]+)\/web-config$/.exec(pathname)
  if (webConfigMatch !== null) {
    ensureMethod(method, ['GET', 'PUT'])
    requireAdmin(req, deps.auth)
    const deviceId = decodeParam(webConfigMatch[1] as string)
    if (deps.store.getDevice(deviceId) === undefined) {
      throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
    }
    if (!deps.brokerHub.isOnline(deviceId)) {
      throw new HttpError(409, 'BROKER_DISCONNECTED', `device ${deviceId} is offline`)
    }
    if (!deps.brokerHub.hasFeature(deviceId, 'mesh.v1')) {
      throw new HttpError(
        501,
        'UNSUPPORTED_BY_DEVICE',
        'device does not support mesh.v1 local web configuration',
      )
    }
    if (method === 'GET') {
      const result = await deps.brokerHub.request(deviceId, 'node.webConfig.get', {})
      assertDto(nodeWebConfigResponseSchema, result)
      sendJson(res, 200, result)
      return true
    }
    const body = parsePayload(nodeWebConfigSetBodySchema, await readJsonBody(req))
    const result = await deps.brokerHub.request(deviceId, 'node.webConfig.set', body)
    assertDto(nodeWebConfigResponseSchema, result)
    const row = deps.store.getDevice(deviceId)
    if (row !== undefined) {
      deps.store.updateDeviceHello(deviceId, {
        hostname: row.hostname,
        version: row.version,
        os: row.os,
        arch: row.arch,
        lastSeenAt: new Date(deps.clock()).toISOString(),
        webEnabled: result.config.enabled,
        webBind: result.config.bind,
        webPort: result.config.port,
      })
    }
    deps.authority?.notifyDirectoryChanged()
    sendJson(res, 200, result)
    return true
  }

  const sessionMatch = /^\/api\/devices\/([^/]+)\/sessions\/([^/]+)$/.exec(pathname)
  if (sessionMatch !== null) {
    ensureMethod(method, ['DELETE'])
    requireAdmin(req, deps.auth)
    const deviceId = decodeParam(sessionMatch[1] as string)
    const name = decodeParam(sessionMatch[2] as string)
    if (deps.store.getDevice(deviceId) === undefined) {
      throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
    }
    if (!deps.brokerHub.isOnline(deviceId)) {
      throw new HttpError(409, 'BROKER_DISCONNECTED', `device ${deviceId} is offline`)
    }
    await deps.brokerHub.request(deviceId, 'session.kill', { name })
    const payload = { ok: true as const }
    assertDto(killSessionResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  return false
}
