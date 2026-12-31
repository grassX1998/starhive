import type { X509Certificate } from 'node:crypto'
import { Agent as HttpsAgent, request as httpsRequest, type AgentOptions } from 'node:https'
import type { TLSSocket } from 'node:tls'

import {
  isBrokerFeature,
  type BrokerFeature,
  type DeviceCap,
  type DeviceSummary,
  type PeerDirectoryEntry,
} from '@starhive/protocol'
import type { WebSocket } from 'ws'

import { KeyedLogThrottler, type Logger } from '../log.js'
import { BrokerRequestError } from '../shared/errors.js'
import { extractDeviceIdFromCert, type DeviceTlsMaterial } from '../shared/tlsMaterial.js'
import type { PendingRequest } from '../shared/wsFrame.js'

/** `/peer/info` 失败时的默认受限退避重试间隔（毫秒）：2s -> 5s -> 15s，最多 3 次。 */
export const DEFAULT_PEER_INFO_RETRY_DELAYS_MS = [2_000, 5_000, 15_000] as const

export interface PeerLink {
  deviceId: string
  host: string
  port: number
  ws: WebSocket | null
  connected: boolean
  openedAtMs: number
  gen: number
  infoRefreshedGen: number
  infoRefreshTimer: NodeJS.Timeout | null
  lastRefreshedVersion: string | null
  features: Set<BrokerFeature>
  caps: Set<DeviceCap>
  summary: DeviceSummary
  pending: Map<string, PendingRequest>
  reqSeq: number
  reconnectTimer: NodeJS.Timeout | null
  reconnectDelay: number
  stopHeartbeat: (() => void) | null
  closing: boolean
  verifyingRevokeProof: boolean
}

export function createInitialPeerLink(
  entry: PeerDirectoryEntry,
  endpoint: { host: string; port: number },
  reconnectMinMs: number,
): PeerLink {
  return {
    deviceId: entry.deviceId,
    host: endpoint.host,
    port: endpoint.port,
    ws: null,
    connected: false,
    openedAtMs: 0,
    gen: 0,
    infoRefreshedGen: 0,
    infoRefreshTimer: null,
    lastRefreshedVersion: null,
    features: new Set(entry.features.filter(isBrokerFeature)),
    caps: new Set(entry.caps),
    summary: summaryFromEntry(entry, false),
    pending: new Map(),
    reqSeq: 0,
    reconnectTimer: null,
    reconnectDelay: reconnectMinMs,
    stopHeartbeat: null,
    closing: false,
    verifyingRevokeProof: false,
  }
}

function parseSemverCore(ver: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(ver.trim())
  if (m === null) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

export function compareSemverVersion(a: string, b: string): number {
  if (a === b) return 0
  const pa = parseSemverCore(a)
  const pb = parseSemverCore(b)
  if (pa === null || pb === null) return a > b ? 1 : -1
  for (let i = 0; i < 3; i += 1) {
    if (pa[i]! !== pb[i]!) return pa[i]! > pb[i]! ? 1 : -1
  }
  const aPre = a.includes('-')
  const bPre = b.includes('-')
  if (aPre !== bPre) return aPre ? -1 : 1
  return a > b ? 1 : -1
}

export function shouldSyncDirectoryVersion(input: {
  currentVersion: string
  directoryVersion: string
  lastRefreshedVersion: string | null
}): boolean {
  const { currentVersion, directoryVersion, lastRefreshedVersion } = input
  if (directoryVersion === '' || directoryVersion === '0.0.0' || directoryVersion === currentVersion) {
    return false
  }
  return lastRefreshedVersion === null || compareSemverVersion(directoryVersion, currentVersion) > 0
}

/** 将新版 Peer 目录中的主机名与（未完成当前连接 `/peer/info` 刷新时的）版本安全合并到已有 `PeerLink`。 */
export function mergeDirectoryIntoLink(link: PeerLink, entry: PeerDirectoryEntry): void {
  const hostnameChanged = link.summary.hostname !== entry.hostname
  const unrefreshed = !link.connected || link.gen <= 0 || link.infoRefreshedGen !== link.gen
  const versionChanged =
    unrefreshed &&
    shouldSyncDirectoryVersion({
      currentVersion: link.summary.version,
      directoryVersion: entry.version,
      lastRefreshedVersion: link.lastRefreshedVersion,
    })
  if (!hostnameChanged && !versionChanged) return
  link.summary = {
    ...link.summary,
    ...(hostnameChanged ? { hostname: entry.hostname } : {}),
    ...(versionChanged ? { version: entry.version } : {}),
  }
}

/** 检测 `/peer/info` 实时版本与 NS4 目录版本不一致或相对上次实时刷新发生回退的异常，返回节流告警项。 */
export function detectPeerVersionAnomalies(input: {
  deviceId: string
  liveVersion: string
  directoryVersion?: string
  previousRefreshedVersion: string | null
}): Array<{ key: string; message: string }> {
  const alerts: Array<{ key: string; message: string }> = []
  const { deviceId, liveVersion, directoryVersion, previousRefreshedVersion } = input
  if (
    directoryVersion !== undefined &&
    directoryVersion !== '' &&
    directoryVersion !== '0.0.0' &&
    directoryVersion !== liveVersion
  ) {
    alerts.push({
      key: `peer-info-dir-mismatch:${deviceId}:${liveVersion}:${directoryVersion}`,
      message: `peer ${deviceId} /peer/info live version (${liveVersion}) differs from NS4 directory version (${directoryVersion})`,
    })
  }
  if (
    previousRefreshedVersion !== null &&
    previousRefreshedVersion !== liveVersion &&
    compareSemverVersion(liveVersion, previousRefreshedVersion) < 0
  ) {
    alerts.push({
      key: `peer-info-downgrade:${deviceId}:${previousRefreshedVersion}->${liveVersion}`,
      message: `peer ${deviceId} /peer/info version regressed (${previousRefreshedVersion} -> ${liveVersion})`,
    })
  }
  return alerts
}

export function clearLinkInfoRefreshTimer(link: PeerLink): void {
  if (link.infoRefreshTimer !== null) {
    clearTimeout(link.infoRefreshTimer)
    link.infoRefreshTimer = null
  }
}

export function isLinkInfoRefreshed(link: PeerLink | undefined): boolean {
  return link !== undefined && link.connected && link.gen > 0 && link.infoRefreshedGen === link.gen
}

export function rejectPendingPeerRequests(link: PeerLink, message: string): void {
  for (const pending of link.pending.values()) {
    clearTimeout(pending.timer)
    pending.reject(new BrokerRequestError('BROKER_DISCONNECTED', message))
  }
  link.pending.clear()
}

export function teardownPeerLink(link: PeerLink): void {
  link.closing = true
  link.stopHeartbeat?.()
  link.stopHeartbeat = null
  clearLinkInfoRefreshTimer(link)
  if (link.reconnectTimer !== null) {
    clearTimeout(link.reconnectTimer)
    link.reconnectTimer = null
  }
  rejectPendingPeerRequests(link, 'peer pool closing')
  if (link.ws !== null) {
    try {
      link.ws.close(1000, 'peer_pool_close')
      link.ws.terminate()
    } catch {
      /* ignore */
    }
    link.ws = null
  }
  link.connected = false
  link.infoRefreshedGen = 0
}

/** 将成功的 `/peer/info` 结果应用到 `PeerLink`，并输出版本偏差/回退节流告警。 */
export function applyRefreshedPeerInfo(input: {
  link: PeerLink
  device: DeviceSummary
  expectedGen: number
  dirEntry: PeerDirectoryEntry | undefined
  logThrottler: KeyedLogThrottler
  logger: Logger
}): void {
  const { link, device, expectedGen, dirEntry, logThrottler, logger } = input
  clearLinkInfoRefreshTimer(link)
  for (const alert of detectPeerVersionAnomalies({
    deviceId: link.deviceId,
    liveVersion: device.version,
    ...(dirEntry !== undefined ? { directoryVersion: dirEntry.version } : {}),
    previousRefreshedVersion: link.lastRefreshedVersion,
  })) {
    logThrottler.warn(logger, alert.key, alert.message)
  }
  link.caps = new Set(device.caps ?? [])
  link.lastRefreshedVersion = device.version
  link.infoRefreshedGen = expectedGen
  link.summary = {
    ...device,
    ...(dirEntry?.hostname !== undefined ? { hostname: dirEntry.hostname } : {}),
    status: 'online',
    linkMode: 'direct',
  }
}

/** 处理 `/peer/info` 拉取失败：节流 warn 告警并按受限退避序列调度重试（自动校验连接 gen 一致性）。 */
export function schedulePeerInfoRetry(input: {
  link: PeerLink
  expectedGen: number
  attempt: number
  error: unknown
  retryDelaysMs: readonly number[]
  logThrottler: KeyedLogThrottler
  logger: Logger
  onRetry: (nextAttempt: number) => void
}): void {
  const { link, expectedGen, attempt, error, retryDelaysMs, logThrottler, logger, onRetry } = input
  const delayMs = retryDelaysMs[attempt]
  const retryNote =
    delayMs !== undefined
      ? `; retrying in ${delayMs}ms (${attempt + 1}/${retryDelaysMs.length})`
      : '; retries exhausted'
  logThrottler.warn(
    logger,
    `peer-info-fail:${link.deviceId}:${delayMs === undefined ? 'exhausted' : 'retry'}`,
    `peer /peer/info refresh failed for ${link.deviceId} (gen=${expectedGen}, attempt=${attempt + 1}): ${String(error)}${retryNote}`,
  )
  if (delayMs === undefined) return
  clearLinkInfoRefreshTimer(link)
  link.infoRefreshTimer = setTimeout(() => {
    link.infoRefreshTimer = null
    onRetry(attempt + 1)
  }, delayMs)
  link.infoRefreshTimer.unref()
}

/**
 * 预检对端 TLS 证书的自定义 HttpsAgent：
 * 在 TLS `secureConnect` 阶段、任何 HTTP 请求或 WS 升级发出前即核验远端证书
 * （Zero-Hub NS1 Ed25519 公钥直验）。
 */
export class VerifyingPeerHttpsAgent extends HttpsAgent {
  private readonly expectedDeviceId: string
  private readonly verifyServerCert: (expectedDeviceId: string, cert: X509Certificate) => boolean

  constructor(
    options: AgentOptions,
    expectedDeviceId: string,
    verifyServerCert: (expectedDeviceId: string, cert: X509Certificate) => boolean,
  ) {
    super(options)
    this.expectedDeviceId = expectedDeviceId
    this.verifyServerCert = verifyServerCert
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
      if (!this.verifyServerCert(this.expectedDeviceId, peerCert)) {
        const actualDeviceId = extractDeviceIdFromCert(peerCert)
        socket.destroy(
          new Error(
            `peer certificate rejected for ${this.expectedDeviceId} (got ${actualDeviceId ?? 'none'})`,
          ),
        )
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
    return new VerifyingPeerHttpsAgent(
      {
        cert: tls.certPem,
        key: tls.keyPem,
        rejectUnauthorized: false,
        keepAlive: false,
      },
      deviceId,
      verifyServerCert,
    )
  }
  return new HttpsAgent({
    ca: tls.caPem,
    cert: tls.certPem,
    key: tls.keyPem,
    rejectUnauthorized: true,
    keepAlive: false,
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

export function defaultResolveEndpoint(
  entry: PeerDirectoryEntry,
): { host: string; port: number } | null {
  if (entry.peerPort <= 0) return null
  if (entry.tailnetIp !== undefined && entry.tailnetIp.trim().length > 0) {
    return { host: entry.tailnetIp.trim(), port: entry.peerPort }
  }
  return null
}

export function summaryFromEntry(entry: PeerDirectoryEntry, online: boolean): DeviceSummary {
  return {
    deviceId: entry.deviceId,
    hostname: entry.hostname,
    os: entry.os,
    arch: entry.arch,
    version: entry.version,
    status: online ? 'online' : 'offline',
    lastSeenAt: entry.lastSeenAt,
    ...(entry.home !== undefined ? { home: entry.home } : {}),
    ...(entry.caps.length > 0 ? { caps: [...entry.caps] } : {}),
    ...(entry.tailnetIp !== undefined && entry.tailnetName !== undefined
      ? { tailnet: { ip: entry.tailnetIp, name: entry.tailnetName } }
      : {}),
    ...(entry.peerPort > 0 ? { peerPort: entry.peerPort } : {}),
    webEnabled: entry.webEnabled,
    ...(entry.webBind !== undefined ? { webBind: entry.webBind } : {}),
    ...(entry.webPort !== undefined ? { webPort: entry.webPort } : {}),
    ...(online ? { linkMode: 'direct' as const } : {}),
  }
}

const MAX_PEER_INFO_BYTES = 1024 * 1024

/** 通过 mTLS GET `/peer/info` 拉取远端对等节点的实时 DeviceSummary（上限 1 MiB 防内存耗尽）。 */
export function fetchPeerInfo(
  host: string,
  port: number,
  agent: HttpsAgent,
  timeoutMs = 5_000,
  maxBytes = MAX_PEER_INFO_BYTES,
): Promise<{ device?: DeviceSummary }> {
  return new Promise<{ device?: DeviceSummary }>((resolve, reject) => {
    let settled = false
    const settleResolve = (value: { device?: DeviceSummary }): void => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const settleReject = (err: unknown): void => {
      if (settled) return
      settled = true
      reject(err instanceof Error ? err : new Error(String(err)))
    }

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
        let totalBytes = 0
        res.on('data', (c: Buffer) => {
          if (settled) return
          totalBytes += c.byteLength
          if (totalBytes > maxBytes) {
            const err = new Error(`/peer/info response exceeded ${maxBytes} bytes`)
            settleReject(err)
            res.destroy(err)
            req.destroy(err)
            return
          }
          chunks.push(c)
        })
        res.on('error', settleReject)
        res.on('aborted', () => settleReject(new Error('/peer/info response aborted')))
        res.on('close', () => {
          if (!res.complete) settleReject(new Error('/peer/info response closed early'))
        })
        res.on('end', () => {
          if (settled) return
          if ((res.statusCode ?? 500) !== 200) {
            settleReject(new Error(`HTTP ${res.statusCode}`))
            return
          }
          try {
            settleResolve(
              JSON.parse(Buffer.concat(chunks).toString('utf8')) as { device?: DeviceSummary },
            )
          } catch (e) {
            settleReject(e)
          }
        })
      },
    )
    req.on('error', settleReject)
    req.on('timeout', () => {
      const err = new Error('timeout')
      req.destroy(err)
      settleReject(err)
    })
    req.end()
  })
}
