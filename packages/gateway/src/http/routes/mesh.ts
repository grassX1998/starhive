import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  certBootstrapRequestSchema,
  certIssueResponseSchema,
  certRenewRequestSchema,
  projectsListResponseSchema,
  signedPeerDirectorySchema,
} from '@starhive/protocol'

import {
  ADMIN_COOKIE_NAME,
  parseCookie,
  parseDeviceAuthorization,
  type Auth,
} from '../../auth.js'
import type { AuthorityService } from '../../authority.js'
import type { Store } from '../../store.js'
import {
  HttpError,
  assertDto,
  ensureMethod,
  parsePayload,
  readJsonBody,
  sendJson,
  sendPem,
} from '../helpers.js'

export interface MeshRouteDeps {
  auth: Auth
  store: Store
  authority?: AuthorityService
}

function authenticateDeviceForRenew(
  req: IncomingMessage,
  pathname: string,
  auth: Auth,
  authority: AuthorityService,
): string | undefined {
  const certDeviceId = authority.verifyCertProof(
    req.headers.authorization,
    req.method ?? 'POST',
    pathname,
  )
  if (certDeviceId !== undefined) return certDeviceId

  const credentials = parseDeviceAuthorization(req.headers.authorization)
  if (credentials !== undefined) {
    const device = auth.verifyDevice(credentials.deviceId, credentials.secret)
    if (device !== undefined) return device.id
  }
  return undefined
}

/**
 * 处理 mesh.v1 控制面路由：
 * - `GET  /api/authority/public-key`（公开 Ed25519 公钥 PEM）
 * - `POST /api/certs/bootstrap`（存量设备 Bearer 无感领证）
 * - `POST /api/certs/renew`（设备证书证明或 Bearer 续签）
 * - `GET  /api/directory`（签名 Peer 目录，支持 `?sinceEpoch=<n>` 返回 304）
 */
export async function handleMeshRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  deps: MeshRouteDeps,
): Promise<boolean> {
  const pathname = url.pathname
  const authority = deps.authority

  if (pathname === '/api/authority/public-key') {
    ensureMethod(method, ['GET', 'HEAD'])
    if (authority === undefined) {
      throw new HttpError(404, 'NOT_FOUND', 'authority is not enabled')
    }
    sendPem(req, res, authority.publicKeyPem)
    return true
  }

  if (pathname === '/api/certs/bootstrap') {
    ensureMethod(method, ['POST'])
    if (authority === undefined) {
      throw new HttpError(404, 'NOT_FOUND', 'authority is not enabled')
    }
    const credentials = parseDeviceAuthorization(req.headers.authorization)
    const device =
      credentials === undefined
        ? undefined
        : deps.auth.verifyDevice(credentials.deviceId, credentials.secret)
    if (device === undefined) {
      throw new HttpError(401, 'UNAUTHORIZED', 'invalid device credentials')
    }
    const body = parsePayload(certBootstrapRequestSchema, await readJsonBody(req))
    let issued
    try {
      issued = authority.issueDeviceCert({
        deviceId: device.id,
        csrPem: body.csrPem,
        ...(body.tailnetIp !== undefined ? { tailnetIp: body.tailnetIp } : {}),
        ...(body.tailnetName !== undefined ? { tailnetName: body.tailnetName } : {}),
        ...(body.peerPort !== undefined ? { peerPort: body.peerPort } : {}),
        ...(body.webEnabled !== undefined ? { webEnabled: body.webEnabled } : {}),
        ...(body.webBind !== undefined ? { webBind: body.webBind } : {}),
        ...(body.webPort !== undefined ? { webPort: body.webPort } : {}),
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (msg.includes('revoked')) throw new HttpError(403, 'UNAUTHORIZED', msg)
      throw new HttpError(400, 'BAD_REQUEST', msg)
    }
    assertDto(certIssueResponseSchema, issued)
    sendJson(res, 200, issued, { compress: false })
    return true
  }

  if (pathname === '/api/certs/renew') {
    ensureMethod(method, ['POST'])
    if (authority === undefined) {
      throw new HttpError(404, 'NOT_FOUND', 'authority is not enabled')
    }
    const deviceId = authenticateDeviceForRenew(req, pathname, deps.auth, authority)
    if (deviceId === undefined) {
      throw new HttpError(401, 'UNAUTHORIZED', 'invalid device authentication')
    }
    const body = parsePayload(certRenewRequestSchema, await readJsonBody(req))
    let issued
    try {
      issued = authority.issueDeviceCert({
        deviceId,
        csrPem: body.csrPem,
        ...(body.tailnetIp !== undefined ? { tailnetIp: body.tailnetIp } : {}),
        ...(body.tailnetName !== undefined ? { tailnetName: body.tailnetName } : {}),
        ...(body.peerPort !== undefined ? { peerPort: body.peerPort } : {}),
        ...(body.webEnabled !== undefined ? { webEnabled: body.webEnabled } : {}),
        ...(body.webBind !== undefined ? { webBind: body.webBind } : {}),
        ...(body.webPort !== undefined ? { webPort: body.webPort } : {}),
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (msg.includes('revoked')) throw new HttpError(403, 'UNAUTHORIZED', msg)
      throw new HttpError(400, 'BAD_REQUEST', msg)
    }
    assertDto(certIssueResponseSchema, issued)
    sendJson(res, 200, issued, { compress: false })
    return true
  }

  if (pathname === '/api/directory') {
    ensureMethod(method, ['GET'])
    if (authority === undefined) {
      throw new HttpError(404, 'NOT_FOUND', 'authority is not enabled')
    }
    const deviceId = authenticateDeviceForRenew(req, pathname, deps.auth, authority)
    if (deviceId === undefined) {
      const cookie = parseCookie(req.headers.cookie, ADMIN_COOKIE_NAME)
      if (cookie === undefined || !deps.auth.verifySession(cookie)) {
        throw new HttpError(401, 'UNAUTHORIZED', 'not authenticated')
      }
    }
    const sinceRaw = url.searchParams.get('sinceEpoch')
    if (sinceRaw !== null && sinceRaw !== '') {
      if (!/^\d+$/.test(sinceRaw)) {
        throw new HttpError(400, 'BAD_REQUEST', 'invalid sinceEpoch')
      }
      const sinceEpoch = Number.parseInt(sinceRaw, 10)
      if (sinceEpoch >= authority.currentEpoch()) {
        res.statusCode = 304
        res.setHeader('cache-control', 'no-store')
        res.end()
        return true
      }
    }
    const directory = authority.getSignedDirectory()
    assertDto(signedPeerDirectorySchema, directory)
    sendJson(res, 200, directory)
    return true
  }

  if (pathname === '/api/projects/self') {
    ensureMethod(method, ['GET'])
    if (authority === undefined) {
      throw new HttpError(404, 'NOT_FOUND', 'authority is not enabled')
    }
    const deviceId = authenticateDeviceForRenew(req, pathname, deps.auth, authority)
    if (deviceId === undefined) {
      throw new HttpError(401, 'UNAUTHORIZED', 'invalid device authentication')
    }
    const projects = deps.store
      .listProjects()
      .filter(row => row.deviceId === deviceId)
      .map(row => ({ path: row.path, addedAt: new Date(row.addedAt).toISOString() }))
    const payload = { projects }
    assertDto(projectsListResponseSchema, payload)
    sendJson(res, 200, payload)
    return true
  }

  return false
}
