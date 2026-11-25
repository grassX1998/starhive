import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  artifactListResponseSchema,
  artifactUploadRequestSchema,
  artifactUploadResponseSchema,
  autoUpdateSetRequestSchema,
  autoUpdateSetResponseSchema,
  configResponseSchema,
  configUpdateRequestSchema,
  createUpdateRequestSchema,
  formatIssues,
  githubReleasesResponseSchema,
  githubSyncRequestSchema,
  githubSyncResponseSchema,
  releaseSourceUpdateRequestSchema,
  releaseSourceUpdateResponseSchema,
  updateListResponseSchema,
  updateResponseSchema,
  updatesQuerySchema,
} from '@starhive/protocol'

import type { Auth } from '../../auth.js'
import type { BrokerHub } from '../../brokerHub.js'
import type { ConfigManager } from '../../config.js'
import type { InstallArtifactKind } from '../../install-script.js'
import { artifactInfo, type HubArtifactKind, type ReleasesHub } from '../../releases.js'
import type { AutoUpdateOrchestrator } from '../../releases/autoUpdater.js'
import type { GitHubReleaseSyncService } from '../../releases/githubSync.js'
import {
  HttpError,
  MAX_ARTIFACT_BODY_BYTES,
  assertDto,
  decodeBase64Field,
  decodeParam,
  ensureMethod,
  parsePayload,
  parsePlatformQuery,
  readJsonBody,
  requireAdmin,
  requireDeviceOrAdmin,
  requireDeviceOrJoin,
  sendFile,
  sendJson,
} from '../helpers.js'

export interface ReleasesRouteDeps {
  auth: Auth
  config: ConfigManager
  brokerHub: BrokerHub
  releases: ReleasesHub
  githubSync?: GitHubReleaseSyncService
  autoUpdater?: AutoUpdateOrchestrator
}

/**
 * 处理 `/api/updates*`、`/api/artifacts*`、`/api/install/*` 与 `/api/config*` 路由；命中返回 `true`。
 */
export async function handleReleasesAndConfigRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  deps: ReleasesRouteDeps,
): Promise<boolean> {
  const pathname = url.pathname

  if (pathname === '/api/updates') {
    ensureMethod(method, ['GET', 'POST'])
    requireAdmin(req, deps.auth)
    if (method === 'POST') {
      const body = parsePayload(createUpdateRequestSchema, await readJsonBody(req))
      const update = await deps.releases.requestUpdate(body.target, body.version)
      const payload = { update }
      assertDto(updateResponseSchema, payload)
      sendJson(res, 200, payload)
      return true
    }
    const rawQuery: Record<string, string> = {}
    for (const [key, value] of url.searchParams) {
      if (key in rawQuery) {
        throw new HttpError(400, 'BAD_REQUEST', `duplicate query parameter: ${key}`)
      }
      rawQuery[key] = value
    }
    const query: Record<string, unknown> = { ...rawQuery }
    if (rawQuery.limit !== undefined) {
      const limit = Number(rawQuery.limit)
      if (!Number.isInteger(limit) || limit <= 0) {
        throw new HttpError(400, 'BAD_REQUEST', `invalid limit: ${rawQuery.limit}`)
      }
      query.limit = limit
    }
    const parsedQuery = updatesQuerySchema.safeParse(query)
    if (!parsedQuery.success) {
      throw new HttpError(400, 'BAD_REQUEST', formatIssues(parsedQuery.error))
    }
    const payload = { updates: deps.releases.listUpdates(parsedQuery.data) }
    assertDto(updateListResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  const updateMatch = /^\/api\/updates\/([^/]+)$/.exec(pathname)
  if (updateMatch !== null) {
    ensureMethod(method, ['GET'])
    requireAdmin(req, deps.auth)
    const updateId = decodeParam(updateMatch[1] as string)
    const update = deps.releases.getUpdate(updateId)
    if (update === undefined) {
      throw new HttpError(404, 'NOT_FOUND', `unknown update ${updateId}`)
    }
    const payload = { update }
    assertDto(updateResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  if (pathname === '/api/artifacts') {
    ensureMethod(method, ['GET', 'POST'])
    requireAdmin(req, deps.auth)
    if (method === 'GET') {
      const artifacts = deps.releases.listArtifacts().map(artifactInfo)
      const payload = { artifacts }
      assertDto(artifactListResponseSchema, payload)
      sendJson(res, 200, payload)
      return true
    }
    const body = parsePayload(
      artifactUploadRequestSchema,
      await readJsonBody(req, MAX_ARTIFACT_BODY_BYTES),
    )
    const artifact = await deps.releases.uploadArtifact({
      tgz: decodeBase64Field(body.tgzBase64, 'tgzBase64'),
      manifestBytes: decodeBase64Field(body.manifestBase64, 'manifestBase64'),
      signature: body.signature,
    })
    // 新制品可能改变每台设备的 updateAvailable；立即重算并推送，同时评估自动更新。
    deps.brokerHub.refreshSummaries()
    deps.autoUpdater?.scheduleEvaluate('artifact_uploaded')
    const payload = { artifact: artifactInfo(artifact) }
    assertDto(artifactUploadResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  if (pathname === '/api/releases/github' && deps.githubSync !== undefined) {
    ensureMethod(method, ['GET'])
    requireAdmin(req, deps.auth)
    const payload = deps.githubSync.getState()
    assertDto(githubReleasesResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  if (pathname === '/api/releases/source' && deps.githubSync !== undefined) {
    ensureMethod(method, ['PUT'])
    requireAdmin(req, deps.auth)
    const body = parsePayload(releaseSourceUpdateRequestSchema, await readJsonBody(req))
    const source = deps.githubSync.updateSource(body)
    const payload = { source }
    assertDto(releaseSourceUpdateResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  if (pathname === '/api/releases/sync' && deps.githubSync !== undefined) {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    const body = parsePayload(githubSyncRequestSchema, (await readJsonBody(req)) ?? {})
    const payload = await deps.githubSync.sync(body)
    assertDto(githubSyncResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  if (pathname === '/api/releases/auto-update' && deps.autoUpdater !== undefined) {
    ensureMethod(method, ['PUT'])
    requireAdmin(req, deps.auth)
    const body = parsePayload(autoUpdateSetRequestSchema, await readJsonBody(req))
    const autoUpdate = deps.autoUpdater.setTargetAutoUpdate(body.target, body.enabled)
    const payload = { autoUpdate }
    assertDto(autoUpdateSetResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  const installDownloadMatch = /^\/api\/install\/(runtime|launcher|broker)(?:\/(manifest|signature))?$/.exec(
    pathname,
  )
  if (installDownloadMatch !== null) {
    ensureMethod(method, ['GET'])
    requireDeviceOrJoin(req, deps.auth)
    const kind = installDownloadMatch[1] as InstallArtifactKind
    const platform = parsePlatformQuery(url)
    const artifact = deps.releases.latestArtifact(kind as HubArtifactKind, platform)
    if (artifact === undefined) {
      throw new HttpError(404, 'NOT_FOUND', `${kind} artifact is not available for ${platform}`)
    }
    const part = installDownloadMatch[2]
    if (part === 'manifest') {
      await sendFile(res, artifact.manifestPath, 'application/json; charset=utf-8')
      return true
    }
    if (part === 'signature') {
      await sendFile(res, artifact.signaturePath, 'text/plain; charset=utf-8')
      return true
    }
    await sendFile(res, artifact.tgzPath, 'application/gzip')
    return true
  }

  const artifactDownloadMatch = /^\/api\/artifacts\/broker\/([^/]+)(?:\/(manifest|signature))?$/.exec(
    pathname,
  )
  if (artifactDownloadMatch !== null) {
    ensureMethod(method, ['GET'])
    requireDeviceOrAdmin(req, deps.auth)
    const version = decodeParam(artifactDownloadMatch[1] as string)
    const platform = parsePlatformQuery(url)
    const artifact = deps.releases.getArtifact('broker', version, platform)
    if (artifact === undefined) {
      throw new HttpError(
        404,
        'NOT_FOUND',
        `broker artifact ${version} is not available for ${platform}`,
      )
    }
    const part = artifactDownloadMatch[2]
    if (part === 'manifest') {
      await sendFile(res, artifact.manifestPath, 'application/json; charset=utf-8')
      return true
    }
    if (part === 'signature') {
      await sendFile(res, artifact.signaturePath, 'text/plain; charset=utf-8')
      return true
    }
    await sendFile(res, artifact.tgzPath, 'application/gzip')
    return true
  }

  if (pathname === '/api/config') {
    ensureMethod(method, ['GET', 'PUT'])
    requireAdmin(req, deps.auth)
    if (method === 'GET') {
      const payload = deps.config.get()
      assertDto(configResponseSchema, payload)
      sendJson(res, 200, payload)
      return true
    }
    const body = parsePayload(configUpdateRequestSchema, await readJsonBody(req))
    const payload = deps.config.update(body.params)
    assertDto(configResponseSchema, payload)
    deps.brokerHub.broadcastConfig()
    sendJson(res, 200, payload)
    return true
  }

  if (pathname === '/api/config/reload') {
    ensureMethod(method, ['POST'])
    requireAdmin(req, deps.auth)
    const result = deps.config.reload()
    if (result.changed) deps.brokerHub.broadcastConfig()
    assertDto(configResponseSchema, result.config)
    sendJson(res, 200, result.config)
    return true
  }

  return false
}
