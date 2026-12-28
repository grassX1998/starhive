import { request as httpRequest } from 'node:http'
import { connect as tcpConnect } from 'node:net'
import { connect as tlsConnect, type PeerCertificate, type TLSSocket } from 'node:tls'

import {
  workspacePairStatusResponseSchema,
  workspacePairSubmitResponseSchema,
  type DeviceKind,
  type PairingEndpoint,
  type WorkspacePairStatusResponse,
  type WorkspacePairSubmitResponse,
  type WorkspacePairingTokenPayload,
} from '@starhive/protocol'

import type { DeviceIdentity } from './crypto.js'
import { collectPairingEndpoints, computeCertSpkiPin } from './pairing.js'
import { buildSignedJoinRequest } from './storeBootstrap.js'

const DEFAULT_PAIR_TIMEOUT_MS = 10_000
const MAX_PAIR_RESPONSE_BYTES = 8 * 1024 * 1024

export class PairClientError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'PairClientError'
    this.status = status
    this.code = code
  }
}

/** 先完成 TLS 握手并严格核验对端证书 SPKI 指纹，通过前绝不发送任何 HTTP 字节。 */
function connectPinnedTlsSocket(
  endpoint: PairingEndpoint,
  serverPin: string,
  timeoutMs: number,
): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      fn()
    }
    const socket = tlsConnect({
      host: endpoint.host,
      port: endpoint.port,
      // 自签名 PeerServer 证书不在系统 CA 链内，改由下方严格 SPKI 公钥钉扎校验。
      rejectUnauthorized: false,
      minVersion: 'TLSv1.2',
    })
    socket.setTimeout(timeoutMs)
    socket.once('secureConnect', () => {
      const cert: PeerCertificate = socket.getPeerCertificate(true)
      if (cert === undefined || !Buffer.isBuffer(cert.raw) || cert.raw.byteLength === 0) {
        socket.destroy()
        finish(() => reject(new PairClientError(0, 'PIN_MISMATCH', 'missing peer certificate')))
        return
      }
      let actualPin: string
      try {
        actualPin = computeCertSpkiPin(cert.raw)
      } catch {
        socket.destroy()
        finish(() =>
          reject(new PairClientError(0, 'PIN_MISMATCH', 'failed to parse peer certificate SPKI')),
        )
        return
      }
      if (actualPin !== serverPin) {
        socket.destroy()
        finish(() =>
          reject(
            new PairClientError(
              0,
              'PIN_MISMATCH',
              `pairing serverPin mismatch: expected ${serverPin}, got ${actualPin}`,
            ),
          ),
        )
        return
      }
      socket.setTimeout(0)
      finish(() => resolve(socket))
    })
    socket.once('close', () => {
      finish(() =>
        reject(new PairClientError(0, 'NETWORK_ERROR', 'pairing TLS socket closed before handshake')),
      )
    })
    socket.once('timeout', () => {
      socket.destroy()
      finish(() => reject(new PairClientError(504, 'TIMEOUT', 'pairing TLS handshake timed out')))
    })
    socket.once('error', err => {
      socket.destroy()
      finish(() => reject(new PairClientError(0, 'NETWORK_ERROR', err.message)))
    })
  })
}

/**
 * 发起严格 SPKI 公钥钉扎的 HTTPS JSON 请求（用于未入域新设备配对防 MITM）。
 * 仅在独立 TLS 握手并确认 `serverPin` 一致后才复用该已验证 socket 发送 HTTP 请求。
 */
async function pinnedHttpsJson(input: {
  endpoint: PairingEndpoint
  serverPin: string
  method: 'GET' | 'POST'
  path: string
  headers?: Record<string, string>
  body?: unknown
  timeoutMs?: number
}): Promise<{ status: number; json: unknown }> {
  const timeoutMs = input.timeoutMs ?? DEFAULT_PAIR_TIMEOUT_MS
  const bodyBuf =
    input.body !== undefined ? Buffer.from(JSON.stringify(input.body), 'utf8') : undefined
  const verifiedSocket = await connectPinnedTlsSocket(input.endpoint, input.serverPin, timeoutMs)

  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (!verifiedSocket.destroyed) verifiedSocket.destroy()
      fn()
    }

    // verifiedSocket 已完成 TLS 握手并通过 SPKI 公钥钉扎校验，使用 httpRequest 直接在该加密流上发送 HTTP/1.1。
    // 注意：不能同时传 agent: false，否则 Node.js 会忽略 options.createConnection 而新建明文 TCP 连接。
    const req = httpRequest(
      {
        host: input.endpoint.host,
        port: input.endpoint.port,
        method: input.method,
        path: input.path,
        createConnection: () => verifiedSocket,
        headers: {
          connection: 'close',
          accept: 'application/json',
          ...(bodyBuf !== undefined
            ? {
                'content-type': 'application/json; charset=utf-8',
                'content-length': String(bodyBuf.byteLength),
              }
            : {}),
          ...input.headers,
        },
        timeout: timeoutMs,
      },
      res => {
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer) => {
          total += chunk.byteLength
          if (total > MAX_PAIR_RESPONSE_BYTES) {
            res.destroy()
            finish(() =>
              reject(new PairClientError(502, 'RESPONSE_TOO_LARGE', 'pairing response exceeded limit')),
            )
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let parsed: unknown
          try {
            parsed = text.length > 0 ? (JSON.parse(text) as unknown) : {}
          } catch {
            finish(() =>
              reject(
                new PairClientError(
                  res.statusCode ?? 502,
                  'INVALID_JSON',
                  'invalid JSON response from peer',
                ),
              ),
            )
            return
          }
          finish(() => resolve({ status: res.statusCode ?? 500, json: parsed }))
        })
        res.on('error', err =>
          finish(() => reject(new PairClientError(0, 'NETWORK_ERROR', err.message))),
        )
      },
    )

    req.on('timeout', () => {
      req.destroy(new PairClientError(504, 'TIMEOUT', 'pairing request timed out'))
    })
    req.on('error', err => {
      if (err instanceof PairClientError) {
        finish(() => reject(err))
        return
      }
      const msg = err instanceof Error ? err.message : String(err)
      finish(() => reject(new PairClientError(0, 'NETWORK_ERROR', msg)))
    })

    if (bodyBuf !== undefined) req.write(bodyBuf)
    req.end()
  })
}

async function requestWithEndpointFallback(input: {
  token: WorkspacePairingTokenPayload
  method: 'GET' | 'POST'
  path: string
  headers?: Record<string, string>
  body?: unknown
  timeoutMs?: number
}): Promise<{ status: number; json: unknown }> {
  let lastError: unknown
  for (const endpoint of collectPairingEndpoints(input.token)) {
    try {
      return await pinnedHttpsJson({
        endpoint,
        serverPin: input.token.serverPin,
        method: input.method,
        path: input.path,
        ...(input.headers !== undefined ? { headers: input.headers } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      })
    } catch (error) {
      lastError = error
      // SPKI 指纹不匹配属于安全告警，立即中止绝不回退尝试其他地址。
      if (error instanceof PairClientError && error.code === 'PIN_MISMATCH') {
        throw error
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new PairClientError(0, 'NETWORK_ERROR', 'no pairing endpoint reachable')
}

function throwFromErrorResponse(status: number, json: unknown): never {
  const errObj = (json as { error?: { code?: string; message?: string } })?.error
  throw new PairClientError(
    status,
    errObj?.code ?? 'PAIR_FAILED',
    errObj?.message ?? `pairing failed with HTTP ${status}`,
  )
}

/** 新设备提交自签名 JoinRequest 到管理节点 `:8445` `/peer/pair/request`。 */
export async function submitPairRequestToPeer(input: {
  token: WorkspacePairingTokenPayload
  identity: DeviceIdentity
  hostname: string
  os: string
  arch: string
  deviceKind?: DeviceKind
  timeoutMs?: number
}): Promise<WorkspacePairSubmitResponse> {
  const request = buildSignedJoinRequest({
    identity: input.identity,
    workspaceId: input.token.workspaceId,
    inviteCode: input.token.inviteCode,
    hostname: input.hostname,
    os: input.os,
    arch: input.arch,
    ...(input.deviceKind !== undefined ? { deviceKind: input.deviceKind } : {}),
  })
  const res = await requestWithEndpointFallback({
    token: input.token,
    method: 'POST',
    path: '/peer/pair/request',
    body: {
      inviteCode: input.token.inviteCode,
      request,
    },
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
  })
  if (res.status !== 200) throwFromErrorResponse(res.status, res.json)
  return workspacePairSubmitResponseSchema.parse(res.json)
}

/** 轮询管理节点 `:8445` `/peer/pair/status/:requestId`，审批通过后返回初始快照。 */
export async function pollPairStatusFromPeer(input: {
  token: WorkspacePairingTokenPayload
  requestId: string
  pollToken: string
  timeoutMs?: number
}): Promise<WorkspacePairStatusResponse> {
  const res = await requestWithEndpointFallback({
    token: input.token,
    method: 'GET',
    path: `/peer/pair/status/${encodeURIComponent(input.requestId)}`,
    headers: { authorization: `Bearer ${input.pollToken}` },
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
  })
  if (res.status !== 200) throwFromErrorResponse(res.status, res.json)
  return workspacePairStatusResponseSchema.parse(res.json)
}

/** 探测目标配对端点 TCP 连通性（用于桌面/移动端配对前 Tailnet 可达性预检）。 */
export function probeEndpointReachability(
  endpoint: Pick<PairingEndpoint, 'host' | 'port'>,
  timeoutMs = 3_000,
): Promise<{ reachable: boolean; latencyMs?: number; error?: string }> {
  const startedAt = Date.now()
  return new Promise(resolve => {
    let done = false
    const finish = (res: { reachable: boolean; latencyMs?: number; error?: string }): void => {
      if (done) return
      done = true
      resolve(res)
    }
    const socket = tcpConnect({ host: endpoint.host, port: endpoint.port })
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => {
      const latencyMs = Date.now() - startedAt
      socket.destroy()
      finish({ reachable: true, latencyMs })
    })
    socket.once('timeout', () => {
      socket.destroy()
      finish({ reachable: false, error: 'timeout' })
    })
    socket.once('error', err => {
      socket.destroy()
      finish({ reachable: false, error: err.message })
    })
  })
}
