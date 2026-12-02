import type { X509Certificate } from 'node:crypto'
import { Agent as HttpsAgent, request as httpsRequest, type AgentOptions } from 'node:https'
import type { TLSSocket } from 'node:tls'

import type { DeviceSummary } from '@starhive/protocol'

import { extractDeviceIdFromCert, type DeviceTlsMaterial } from '../shared/tlsMaterial.js'

/**
 * 预检对端 TLS 证书的自定义 HttpsAgent：
 * 在 TLS `secureConnect` 阶段、任何 HTTP 请求或 WS 升级发出前即核验远端证书
 * （支持 Zero-Hub NS1 Ed25519 公钥直验与传统私有 CA SPIFFE 证书双模认证）。
 */
export class VerifyingPeerHttpsAgent extends HttpsAgent {
  private readonly expectedDeviceId: string
  private readonly verifyServerCert: (expectedDeviceId: string, cert: X509Certificate) => boolean
  private readonly allowLegacyCa: boolean

  constructor(
    options: AgentOptions,
    expectedDeviceId: string,
    verifyServerCert: (expectedDeviceId: string, cert: X509Certificate) => boolean,
    allowLegacyCa: boolean,
  ) {
    super(options)
    this.expectedDeviceId = expectedDeviceId
    this.verifyServerCert = verifyServerCert
    this.allowLegacyCa = allowLegacyCa
  }

  override createConnection(
    options: Parameters<HttpsAgent['createConnection']>[0],
    callback?: Parameters<HttpsAgent['createConnection']>[1],
  ): ReturnType<HttpsAgent['createConnection']> {
    const socket = super.createConnection(options, callback) as TLSSocket
    socket.once('secureConnect', () => {
      const peerCert =
        typeof socket.getPeerX509Certificate === 'function'
          ? socket.getPeerX509Certificate()
          : undefined
      if (peerCert === undefined) {
        socket.destroy(new Error(`missing peer certificate for ${this.expectedDeviceId}`))
        return
      }
      const workspaceOk = this.verifyServerCert(this.expectedDeviceId, peerCert)
      // 仅在显式配置独立私有 CA 时允许双模兜底；纯 Zero-Hub 严禁信任系统默认根 CA。
      const legacyCaOk =
        this.allowLegacyCa &&
        socket.authorized &&
        extractDeviceIdFromCert(peerCert) === this.expectedDeviceId
      if (!workspaceOk && !legacyCaOk) {
        socket.destroy(new Error(`peer certificate rejected for ${this.expectedDeviceId}`))
      }
    })
    return socket
  }
}

/** 构造带目标 deviceId 双向证书校验的 HttpsAgent。 */
export function createPeerHttpsAgent(
  deviceId: string,
  tls: DeviceTlsMaterial,
  verifyServerCert?: (expectedDeviceId: string, cert: X509Certificate) => boolean,
): HttpsAgent {
  if (verifyServerCert !== undefined) {
    const hasPrivateCa = tls.caPem !== tls.certPem
    return new VerifyingPeerHttpsAgent(
      {
        ...(hasPrivateCa ? { ca: tls.caPem } : {}),
        cert: tls.certPem,
        key: tls.keyPem,
        rejectUnauthorized: false,
        keepAlive: false,
      },
      deviceId,
      verifyServerCert,
      hasPrivateCa,
    )
  }
  return new HttpsAgent({
    ca: tls.caPem,
    cert: tls.certPem,
    key: tls.keyPem,
    rejectUnauthorized: true,
    // 强制核验远端证书的 SPIFFE URI 等于目标 deviceId，杜绝合法证书跨设备冒充！
    checkServerIdentity: (_host, cert) => {
      const pem = cert.raw
        ? `-----BEGIN CERTIFICATE-----\n${cert.raw.toString('base64').match(/.{1,64}/g)?.join('\n') ?? ''}\n-----END CERTIFICATE-----\n`
        : ''
      const actualId = extractDeviceIdFromCert(pem)
      if (actualId !== deviceId) {
        return new Error(
          `peer certificate SPIFFE mismatch: expected ${deviceId}, got ${actualId ?? 'none'}`,
        )
      }
      return undefined
    },
  })
}

/** 通过 mTLS GET `/peer/info` 拉取远端对等节点的实时 DeviceSummary。 */
export function fetchPeerInfo(
  host: string,
  port: number,
  agent: HttpsAgent,
  timeoutMs = 5_000,
): Promise<{ device?: DeviceSummary }> {
  return new Promise<{ device?: DeviceSummary }>((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: host,
        port,
        path: '/peer/info',
        method: 'GET',
        agent,
        timeout: timeoutMs,
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          if ((res.statusCode ?? 500) !== 200) {
            reject(new Error(`HTTP ${res.statusCode}`))
            return
          }
          try {
            resolve(
              JSON.parse(Buffer.concat(chunks).toString('utf8')) as { device?: DeviceSummary },
            )
          } catch (e) {
            reject(e)
          }
        })
      },
    )
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.end()
  })
}
