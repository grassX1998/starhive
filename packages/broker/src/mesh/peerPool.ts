import type { X509Certificate } from 'node:crypto'

import {
  BROKER_FEATURES,
  FEATURE_HEADER,
  MAX_WS_PAYLOAD_BYTES,
  SENSITIVE_PEER_RPC_OPS,
  decodeTerminalFrame,
  encodeTerminalFrame,
  formatFeatureHeader,
  parseBrokerFrame,
  parseBrokerResponse,
  parseFeatureHeader,
  type BrokerEvtBody,
  type BrokerFeature,
  type BrokerReqBody,
  type BrokerReqOp,
  type BrokerResBody,
  type DeviceCap,
  type DeviceSummary,
  type PeerDirectoryDocument,
  type PeerDirectoryEntry,
  type TermClosedReason,
  type WorkspaceSyncMessage,
} from '@starhive/protocol'
import { WebSocket, type RawData } from 'ws'

import { KeyedLogThrottler, silentLogger, type Logger } from '../log.js'
import { BrokerRequestError } from '../shared/errors.js'
import type { DeviceTlsMaterial } from '../shared/tlsMaterial.js'
import {
  attachWsHeartbeat,
  DEFAULT_PEER_PING_INTERVAL_MS,
  pendingKey,
  rawToBuffer,
  serializeBoundedRequestFrame,
  type WsHeartbeatHandle,
} from '../shared/wsFrame.js'
import { REVOKE_PROOF_HEADER } from '../workspace/tls.js'
import {
  DEFAULT_PEER_INFO_RETRY_DELAYS_MS,
  applyRefreshedPeerInfo,
  clearLinkInfoRefreshTimer,
  createInitialPeerLink,
  createPeerHttpsAgent,
  defaultResolveEndpoint,
  fetchPeerInfo,
  isLinkInfoRefreshed,
  mergeDirectoryIntoLink,
  rejectPendingPeerRequests,
  schedulePeerInfoRetry,
  summaryFromEntry,
  teardownPeerLink,
  type PeerLink,
} from './peerPoolTransport.js'
import { PeerPoolEventHub, type PeerPoolEventListener } from './peerPoolEvents.js'

export type { PeerPoolEventListener }

export interface PeerPoolCallbacks {
  onDeviceChanged(summary: DeviceSummary): void
  /** 仅在 `/peer/info` 返回远端节点真实运行时版本与能力后触发（用于更新对账，避免 `ws.on('open')` 用旧缓存版本误判回滚）。 */
  onPeerInfoRefreshed?(summary: DeviceSummary): void
  onPeerDisconnected(deviceId: string, gen: number): void
  onExecOutput(deviceId: string, body: BrokerEvtBody<'exec.output'>): void
  onExecExit(deviceId: string, body: BrokerEvtBody<'exec.exit'>): void
  onFsChanged(deviceId: string, body: BrokerEvtBody<'fs.changed'>): void
  onChatEvent(deviceId: string, body: BrokerEvtBody<'chat.event'>): void
  onTaskSetupProgress(deviceId: string, body: BrokerEvtBody<'task.setupProgress'>): void
  onTaskRemoteStatus(deviceId: string, body: BrokerEvtBody<'task.remoteStatus'>): void
  onHostAgentEvent?(deviceId: string, body: BrokerEvtBody<'hostAgent.event'>): void
  onBotEvent?(deviceId: string, body: BrokerEvtBody<'bot.event'>): void
  onEnginesStatus(deviceId: string, body: BrokerEvtBody<'engines.status'>): void
  onAgentConfigApplied?(deviceId: string, body: BrokerEvtBody<'agentConfig.applied'>): void
  onProjectsChanged(deviceId: string, body: BrokerEvtBody<'projects.changed'>): void
  onUpdateProgress?(deviceId: string, body: BrokerEvtBody<'update.progress'>): void
  onUpdateFailed?(deviceId: string, body: BrokerEvtBody<'update.failed'>): void
  onTerminalData(deviceId: string, channel: number, payload: Uint8Array, gen: number): void
  onTermClosed(deviceId: string, channel: number, reason: TermClosedReason, gen: number): void
  /** Zero-Hub 模式：出站建连成功回调（立即触发 sync.hello）。 */
  onPeerConnected?(deviceId: string): void
  /** Zero-Hub 模式：收到对端 `workspace.sync` 同步帧。 */
  onWorkspaceSync?(deviceId: string, message: WorkspaceSyncMessage): void
  /** Zero-Hub 模式：收到对端 403 握手头附带的签名自吊销证明时验签并应用（仅验签通过返回 true）。 */
  onRevokeProof?(byPeerDeviceId: string, proofHeader: string): boolean | Promise<boolean>
  /** Zero-Hub 模式：已验证本机被吊销后触发（仅在密码学验签确认后调用）。 */
  onSelfRevoked?(byPeerDeviceId: string, reason: string): void
}

export interface MtlsPeerPoolOptions {
  selfDeviceId: string
  getTls: () => DeviceTlsMaterial | null
  isRevoked: (deviceId: string) => boolean
  callbacks: PeerPoolCallbacks
  /** Zero-Hub 模式：核验远端服务端证书是否匹配 NS1 目标设备公钥（无中心 CA）。 */
  verifyServerCert?: (expectedDeviceId: string, cert: X509Certificate) => boolean
  /** 测试可覆盖目标设备连接地址（例如本地测试都走 127.0.0.1）。 */
  resolveEndpoint?: (entry: PeerDirectoryEntry) => { host: string; port: number } | null
  requestTimeoutMs?: number
  reconnectMinMs?: number
  reconnectMaxMs?: number
  /** 连接至少稳定存活该时长（毫秒）后才重置重连退避，避免建连即被 1002 秒踢时卡死在最小间隔风暴重连。 */
  stableConnectionMs?: number
  /** Peer WebSocket ping/pong 探活间隔（毫秒），默认 25_000；<=0 禁用。 */
  pingIntervalMs?: number
  /** `/peer/info` 刷新失败时的受限退避重试间隔序列（毫秒），默认 `[2000, 5000, 15000]`。 */
  peerInfoRetryDelaysMs?: readonly number[]
  logger?: Logger
}

/**
 * 出站 mTLS Peer 直连连接池：
 * - 根据签名 Peer 目录自动维护到域内其他设备的直连 `wss://<tailnetIp>:<peerPort>/ws/peer`；
 * - 严格校验远端服务端证书的 `SPIFFE URI === spiffe://starhive/device/<targetDeviceId>`（防冒充）；
 * - 收到吊销列表变更时立即断开被吊销设备。
 */
export class MtlsPeerPool {
  private readonly selfDeviceId: string
  private readonly getTls: () => DeviceTlsMaterial | null
  private readonly isRevoked: (deviceId: string) => boolean
  private readonly callbacks: PeerPoolCallbacks
  private readonly verifyServerCert?: (expectedDeviceId: string, cert: X509Certificate) => boolean
  private readonly resolveEndpoint: (entry: PeerDirectoryEntry) => { host: string; port: number } | null
  private readonly requestTimeoutMs: number
  private readonly reconnectMinMs: number
  private readonly reconnectMaxMs: number
  private readonly stableConnectionMs: number
  private readonly pingIntervalMs: number
  private readonly peerInfoRetryDelaysMs: readonly number[]
  private readonly logger: Logger
  private readonly links = new Map<string, PeerLink>()
  private readonly directoryEntries = new Map<string, PeerDirectoryEntry>()
  private readonly eventHub = new PeerPoolEventHub()
  private readonly keepAliveReasons = new Set<string>()
  private readonly logThrottler = new KeyedLogThrottler()
  private genSeq = 0
  private active = false
  private closed = false

  constructor(options: MtlsPeerPoolOptions) {
    this.selfDeviceId = options.selfDeviceId
    this.getTls = options.getTls
    this.isRevoked = options.isRevoked
    this.callbacks = options.callbacks
    this.verifyServerCert = options.verifyServerCert
    this.resolveEndpoint = options.resolveEndpoint ?? defaultResolveEndpoint
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000
    this.reconnectMinMs = options.reconnectMinMs ?? 500
    this.reconnectMaxMs = options.reconnectMaxMs ?? 15_000
    this.stableConnectionMs = options.stableConnectionMs ?? 5_000
    this.pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PEER_PING_INTERVAL_MS
    this.peerInfoRetryDelaysMs = options.peerInfoRetryDelaysMs ?? DEFAULT_PEER_INFO_RETRY_DELAYS_MS
    this.logger = options.logger ?? silentLogger
  }
  addEventListener(listener: PeerPoolEventListener): () => void { return this.eventHub.add(listener) }
  acquireKeepAlive(reason: string): void { if (!this.closed) { this.keepAliveReasons.add(reason); this.syncActiveState() } }
  releaseKeepAlive(reason: string): void { this.keepAliveReasons.delete(reason); this.syncActiveState() }
  setActive(nextActive: boolean): void { if (nextActive) this.acquireKeepAlive('default'); else this.releaseKeepAlive('default') }

  private syncActiveState(): void {
    if (this.closed) return
    const nextActive = this.keepAliveReasons.size > 0
    if (this.active === nextActive) return
    this.active = nextActive
    if (nextActive) {
      for (const entry of this.directoryEntries.values()) {
        this.ensureLink(entry)
      }
    }
  }

  /** 应用新版 Peer 目录：更新目标端点、移除已吊销/删除的设备。 */
  syncDirectory(doc: PeerDirectoryDocument): void {
    if (this.closed) return
    const nextIds = new Set<string>()
    for (const entry of doc.devices) {
      if (entry.deviceId === this.selfDeviceId) continue
      if (this.isRevoked(entry.deviceId)) continue
      nextIds.add(entry.deviceId)
      this.directoryEntries.set(entry.deviceId, entry)
      const existing = this.links.get(entry.deviceId)
      if (existing !== undefined) {
        mergeDirectoryIntoLink(existing, entry)
      }
      if (this.active) this.ensureLink(entry)
    }
    for (const id of [...this.directoryEntries.keys()]) {
      if (!nextIds.has(id)) this.directoryEntries.delete(id)
    }
    for (const [id, link] of [...this.links]) {
      if (!nextIds.has(id) || this.isRevoked(id)) {
        this.teardownLink(link)
        this.links.delete(id)
      }
    }
  }

  /** 显式等待某台远端设备完成直连（供测试或按需唤醒使用）。 */
  async ensureConnected(deviceId: string, timeoutMs = 5_000): Promise<boolean> {
    const existing = this.links.get(deviceId)
    if (existing?.connected === true) return true
    const entry = this.directoryEntries.get(deviceId)
    if (entry === undefined) return false
    this.ensureLink(entry)
    const link = this.links.get(deviceId)
    if (link === undefined) return false
    if (link.connected) return true
    const deadline = Date.now() + timeoutMs
    while (!link.connected && !link.closing && !this.closed && Date.now() < deadline) {
      await new Promise<void>(resolve => setTimeout(resolve, 25))
    }
    return link.connected
  }

  isOnline(deviceId: string): boolean { return this.links.get(deviceId)?.connected === true }

  /** 判断指定远端节点当前活跃连接是否已完成 `/peer/info` 实时版本刷新。 */
  isInfoRefreshed(deviceId: string): boolean { return isLinkInfoRefreshed(this.links.get(deviceId)) }

  /** 仅返回当前连接已完成 `/peer/info` 实时刷新的在线远端节点摘要（阻断陈旧 NS4 版本误入自动更新评估）。 */
  listRefreshedOnlineSummaries(): DeviceSummary[] {
    const result: DeviceSummary[] = []
    for (const link of this.links.values()) {
      if (!isLinkInfoRefreshed(link) || this.isRevoked(link.deviceId)) continue
      result.push({ ...link.summary, status: 'online', linkMode: 'direct' })
    }
    return result
  }

  /** 手动触发指定已建连远端节点的 `/peer/info` 刷新。 */
  triggerRefreshPeerInfo(deviceId: string): void {
    if (this.closed) return
    const link = this.links.get(deviceId)
    if (link === undefined || !link.connected || link.closing) return
    const tls = this.getTls()
    if (tls === null) return
    clearLinkInfoRefreshTimer(link)
    void this.refreshPeerInfo(link, tls, link.gen, 0)
  }

  hasCap(deviceId: string, cap: DeviceCap): boolean {
    const link = this.links.get(deviceId)
    return link !== undefined && link.connected && link.caps.has(cap)
  }

  hasFeature(deviceId: string, feature: BrokerFeature): boolean {
    const link = this.links.get(deviceId)
    return link !== undefined && link.connected && link.features.has(feature)
  }

  currentGen(deviceId: string): number | undefined {
    const link = this.links.get(deviceId)
    return link !== undefined && link.connected ? link.gen : undefined
  }

  getSummary(deviceId: string): DeviceSummary | undefined {
    const link = this.links.get(deviceId)
    if (link !== undefined) return { ...link.summary, status: link.connected ? 'online' : 'offline' }
    const entry = this.directoryEntries.get(deviceId)
    return entry === undefined ? undefined : summaryFromEntry(entry, false)
  }

  listSummaries(): DeviceSummary[] {
    const result: DeviceSummary[] = []
    for (const entry of this.directoryEntries.values()) {
      const link = this.links.get(entry.deviceId)
      if (link !== undefined) {
        result.push({
          ...link.summary,
          status: link.connected ? 'online' : 'offline',
          ...(link.connected ? { linkMode: 'direct' as const } : {}),
        })
      } else {
        result.push(summaryFromEntry(entry, false))
      }
    }
    return result
  }

  request<T extends BrokerReqOp>(
    deviceId: string,
    op: T,
    body: BrokerReqBody<T>,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<BrokerResBody<T>> {
    const link = this.links.get(deviceId)
    if (link === undefined || !link.connected || link.ws === null) {
      return Promise.reject(new BrokerRequestError('BROKER_DISCONNECTED', `peer ${deviceId} is not connected`))
    }
    const id = `p${++link.reqSeq}`
    const key = pendingKey(id)
    let serialized: string
    try {
      serialized = serializeBoundedRequestFrame(id, op, body)
    } catch (error) {
      return Promise.reject(error)
    }
    return new Promise<BrokerResBody<T>>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (link.pending.delete(key)) {
          reject(new BrokerRequestError('TIMEOUT', `peer ${op} timed out after ${timeoutMs}ms`))
        }
      }, timeoutMs)
      timer.unref()
      link.pending.set(key, {
        op,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      })
      try {
        link.ws!.send(serialized)
      } catch (error) {
        clearTimeout(timer)
        link.pending.delete(key)
        reject(new BrokerRequestError('BROKER_DISCONNECTED', String(error)))
      }
    })
  }

  sendTerminalFrame(deviceId: string, channel: number, payload: Uint8Array, gen?: number): boolean {
    const link = this.links.get(deviceId)
    if (link === undefined || !link.connected || link.ws === null) return false
    if (gen !== undefined && link.gen !== gen) return false
    try {
      link.ws.send(encodeTerminalFrame(channel, payload))
      return true
    } catch {
      return false
    }
  }

  /** 返回当前所有已建立直连的远端设备 deviceId 列表。 */
  listConnectedPeers(): string[] {
    const ids: string[] = []
    for (const link of this.links.values()) {
      if (link.connected) ids.push(link.deviceId)
    }
    return ids
  }

  /** 通过出站直连发送一条 Zero-Hub `workspace.sync` 帧。 */
  sendWorkspaceSync(deviceId: string, message: WorkspaceSyncMessage): boolean {
    const link = this.links.get(deviceId)
    if (link === undefined || !link.connected || link.ws === null || link.ws.readyState !== WebSocket.OPEN) {
      return false
    }
    try {
      link.ws.send(JSON.stringify({ t: 'evt', op: 'workspace.sync', body: message }))
      return true
    } catch {
      return false
    }
  }

  /** 主动断开并移除指定设备连接（例如收到 NS1 吊销通知）。 */
  disconnectPeer(deviceId: string): void {
    const link = this.links.get(deviceId)
    if (link !== undefined) { this.teardownLink(link); this.links.delete(deviceId) }
  }

  /** Tailnet 网卡就绪后即时打破退避等待，加速双向 Peer 重连恢复。 */
  nudgeReconnect(): void {
    if (this.closed || !this.active || this.isRevoked(this.selfDeviceId)) return
    for (const entry of this.directoryEntries.values()) {
      const link = this.links.get(entry.deviceId)
      if (link === undefined) { this.ensureLink(entry); continue }
      if (link.connected || link.closing || link.verifyingRevokeProof || link.ws !== null || this.isRevoked(link.deviceId)) continue
      if (link.reconnectTimer !== null) { clearTimeout(link.reconnectTimer); link.reconnectTimer = null }
      link.reconnectDelay = this.reconnectMinMs
      this.connectLink(link)
    }
  }

  close(): void {
    this.closed = true; this.active = false; this.keepAliveReasons.clear(); this.eventHub.clear(); this.logThrottler.clear()
    for (const link of this.links.values()) this.teardownLink(link)
    this.links.clear()
  }

  private ensureLink(entry: PeerDirectoryEntry): void {
    const endpoint = this.resolveEndpoint(entry)
    if (endpoint === null) return
    const existing = this.links.get(entry.deviceId)
    if (existing !== undefined) {
      if (existing.host === endpoint.host && existing.port === endpoint.port) {
        if (!existing.connected && existing.ws === null && existing.reconnectTimer === null && !existing.verifyingRevokeProof) {
          this.connectLink(existing)
        }
        return
      }
      this.teardownLink(existing)
      this.links.delete(entry.deviceId)
    }
    const link = createInitialPeerLink(entry, endpoint, this.reconnectMinMs)
    this.links.set(entry.deviceId, link)
    this.connectLink(link)
  }

  private scheduleReconnect(link: PeerLink): void {
    if (
      link.verifyingRevokeProof || this.isRevoked(this.selfDeviceId) || this.closed ||
      link.closing || !this.active || this.isRevoked(link.deviceId) ||
      link.ws !== null || link.reconnectTimer !== null
    ) return
    const delay = link.reconnectDelay
    link.reconnectDelay = Math.min(this.reconnectMaxMs, link.reconnectDelay * 2)
    link.reconnectTimer = setTimeout(() => { link.reconnectTimer = null; this.connectLink(link) }, delay)
    link.reconnectTimer.unref()
  }

  private connectLink(link: PeerLink): void {
    if (this.closed || link.closing || link.verifyingRevokeProof || this.isRevoked(this.selfDeviceId) || this.isRevoked(link.deviceId)) return
    const tls = this.getTls()
    if (tls === null) return

    const url = `wss://${link.host.includes(':') ? `[${link.host}]` : link.host}:${link.port}/ws/peer`
    const agent = createPeerHttpsAgent(link.deviceId, tls, this.verifyServerCert)
    const ws = new WebSocket(url, {
      agent,
      headers: { [FEATURE_HEADER]: formatFeatureHeader(BROKER_FEATURES) },
      maxPayload: MAX_WS_PAYLOAD_BYTES,
    })

    link.ws = ws
    let heartbeat: WsHeartbeatHandle | null = null
    ws.on('upgrade', response => {
      if (link.ws !== ws) return
      const raw = response.headers[FEATURE_HEADER]
      const value = Array.isArray(raw) ? raw.join(',') : raw
      link.features = new Set(parseFeatureHeader(value ?? null))
    })

    ws.on('open', () => {
      if (link.ws !== ws) return
      link.stopHeartbeat?.()
      heartbeat = attachWsHeartbeat(ws, this.pingIntervalMs, () => {
        this.logger.warn(`terminating unresponsive peer link ${link.deviceId}`)
      })
      link.stopHeartbeat = heartbeat.stop
      clearLinkInfoRefreshTimer(link)
      link.connected = true
      link.openedAtMs = Date.now()
      const expectedGen = ++this.genSeq
      link.gen = expectedGen
      link.summary = { ...link.summary, status: 'online', linkMode: 'direct' }
      this.callbacks.onDeviceChanged(link.summary)
      this.callbacks.onPeerConnected?.(link.deviceId)
      this.eventHub.emit('onDeviceChanged', link.summary)
      this.eventHub.emit('onPeerConnected', link.deviceId)
      void this.refreshPeerInfo(link, tls, expectedGen, 0)
    })

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (link.ws !== ws) return
      heartbeat?.markAlive()
      this.handleMessage(link, data, isBinary)
    })

    ws.on('error', error => {
      if (link.ws !== ws) return
      this.logger.debug(`peer link ${link.deviceId} ws error: ${error.message}`)
    })

    let revokedByPeer = false
    ws.on('unexpected-response', (_req, res) => {
      if (link.ws !== ws) return
      if (res.statusCode === 403) {
        const rawHeader = res.headers[REVOKE_PROOF_HEADER]
        const proofHeader = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader
        if (typeof proofHeader === 'string' && proofHeader.length > 0 && this.callbacks.onRevokeProof !== undefined) {
          link.verifyingRevokeProof = true
          void Promise.resolve(this.callbacks.onRevokeProof(link.deviceId, proofHeader))
            .then(verified => {
              if (verified) {
                revokedByPeer = true
                if (link.reconnectTimer !== null) { clearTimeout(link.reconnectTimer); link.reconnectTimer = null }
                this.logger.warn(`peer ${link.deviceId} provided verified self-revoke proof`)
                this.callbacks.onSelfRevoked?.(link.deviceId, 'verified_revoke_proof')
              } else {
                this.logger.warn(`peer ${link.deviceId} sent invalid 403 revoke proof; ignoring`)
              }
            })
            .catch(() => {
              this.logger.warn(`peer ${link.deviceId} revoke proof verification failed; ignoring`)
            })
            .finally(() => {
              link.verifyingRevokeProof = false
              if (!revokedByPeer) this.scheduleReconnect(link)
            })
        } else {
          this.logger.warn(`peer ${link.deviceId} rejected handshake with unverified 403; backing off without self-revoking`)
        }
      }
      ws.terminate()
    })

    ws.on('close', (code, reasonBuf) => {
      heartbeat?.stop()
      agent.destroy()
      if (link.ws !== ws) return
      link.stopHeartbeat = null
      link.ws = null
      clearLinkInfoRefreshTimer(link)
      const wasConnected = link.connected
      const oldGen = link.gen
      link.connected = false
      link.infoRefreshedGen = 0
      rejectPendingPeerRequests(link, `peer ${link.deviceId} disconnected`)
      if (wasConnected) {
        const livedMs = link.openedAtMs > 0 ? Date.now() - link.openedAtMs : 0
        if (livedMs >= this.stableConnectionMs) {
          link.reconnectDelay = this.reconnectMinMs
        }
        if (code !== 1000 && code !== 1001 && code !== 4002) {
          const reasonText = reasonBuf.toString('utf8')
          const msg = `peer link ${link.deviceId} closed abnormally (code=${code}${reasonText !== '' ? `, reason=${reasonText}` : ''}, lived=${livedMs}ms)`
          if (code === 1002) this.logThrottler.warn(this.logger, `close:${link.deviceId}:1002:${reasonText}`, msg)
          else this.logger.warn(msg)
        }
        const { linkMode: _lm, ...offlineRest } = link.summary
        link.summary = { ...offlineRest, status: 'offline' }
        this.callbacks.onPeerDisconnected(link.deviceId, oldGen)
        this.callbacks.onDeviceChanged(link.summary)
        this.eventHub.emit('onPeerDisconnected', link.deviceId, oldGen)
        this.eventHub.emit('onDeviceChanged', link.summary)
      }
      // 严禁仅凭未验签的 WS 4002 触发永久自吊销：仅当本地 WorkspaceStore 已验签确认本机被吊销时才停止重连。
      if (code === 4002 && !revokedByPeer) {
        if (this.isRevoked(this.selfDeviceId)) {
          revokedByPeer = true
          const reason = reasonBuf.toString('utf8') || 'device_revoked'
          this.logger.warn(`peer ${link.deviceId} closed connection with verified 4002 (${reason})`)
          this.callbacks.onSelfRevoked?.(link.deviceId, reason)
        } else {
          this.logger.warn(
            `peer ${link.deviceId} closed connection with unverified 4002; ignoring self-revocation`,
          )
        }
      }
      if (!revokedByPeer) this.scheduleReconnect(link)
    })
  }

  private async refreshPeerInfo(
    link: PeerLink,
    tls: DeviceTlsMaterial,
    expectedGen: number = link.gen,
    attempt = 0,
  ): Promise<void> {
    if (this.closed || !link.connected || link.closing || link.gen !== expectedGen) return
    const agent = createPeerHttpsAgent(link.deviceId, tls, this.verifyServerCert)
    try {
      const info = await fetchPeerInfo(link.host, link.port, agent)
      if (this.closed || !link.connected || link.closing || link.gen !== expectedGen) return
      if (info.device === undefined) throw new Error('missing device payload in /peer/info')
      applyRefreshedPeerInfo({
        link, device: info.device, expectedGen,
        dirEntry: this.directoryEntries.get(link.deviceId),
        logThrottler: this.logThrottler, logger: this.logger,
      })
      this.callbacks.onDeviceChanged(link.summary)
      this.callbacks.onPeerInfoRefreshed?.(link.summary)
      this.eventHub.emit('onDeviceChanged', link.summary)
    } catch (error) {
      if (this.closed || !link.connected || link.closing || link.gen !== expectedGen) return
      schedulePeerInfoRetry({
        link, expectedGen, attempt, error, retryDelaysMs: this.peerInfoRetryDelaysMs,
        logThrottler: this.logThrottler, logger: this.logger,
        onRetry: nextAttempt => {
          if (this.closed || !link.connected || link.closing || link.gen !== expectedGen) return
          void this.refreshPeerInfo(link, this.getTls() ?? tls, expectedGen, nextAttempt)
        },
      })
    } finally {
      agent.destroy()
    }
  }

  private handleMessage(link: PeerLink, data: RawData, isBinary: boolean): void {
    if (isBinary) {
      const decoded = decodeTerminalFrame(rawToBuffer(data))
      if (!decoded.ok) return
      this.callbacks.onTerminalData(link.deviceId, decoded.channelId, decoded.payload, link.gen)
      return
    }
    const text = rawToBuffer(data).toString('utf8')
    const parsed = parseBrokerFrame(text)
    if (!parsed.ok) return
    const frame = parsed.frame
    if (frame.t === 'res') {
      const key = pendingKey(frame.id)
      const pending = link.pending.get(key)
      if (pending === undefined) return
      link.pending.delete(key)
      clearTimeout(pending.timer)
      const validated = parseBrokerResponse(pending.op, text)
      if (!validated.ok) {
        const msg = SENSITIVE_PEER_RPC_OPS.has(pending.op)
          ? `sensitive peer response validation failed for ${pending.op}`
          : validated.error.message
        pending.reject(new BrokerRequestError('BAD_REQUEST', msg))
        return
      }
      if (!validated.frame.ok) {
        pending.reject(new BrokerRequestError(validated.frame.error.code, validated.frame.error.message))
        return
      }
      pending.resolve(validated.frame.body)
      return
    }
    if (frame.t !== 'evt') return
    switch (frame.op) {
      case 'exec.output': this.callbacks.onExecOutput(link.deviceId, frame.body); return
      case 'exec.exit': this.callbacks.onExecExit(link.deviceId, frame.body); return
      case 'term.closed': this.callbacks.onTermClosed(link.deviceId, frame.body.channel, frame.body.reason, link.gen); return
      case 'fs.changed': this.callbacks.onFsChanged(link.deviceId, frame.body); return
      case 'chat.event': this.callbacks.onChatEvent(link.deviceId, frame.body); this.eventHub.emit('onChatEvent', link.deviceId, frame.body); return
      case 'task.setupProgress': this.callbacks.onTaskSetupProgress(link.deviceId, frame.body); return
      case 'task.remoteStatus': this.callbacks.onTaskRemoteStatus(link.deviceId, frame.body); this.eventHub.emit('onTaskRemoteStatus', link.deviceId, frame.body); return
      case 'hostAgent.event': this.callbacks.onHostAgentEvent?.(link.deviceId, frame.body); this.eventHub.emit('onHostAgentEvent', link.deviceId, frame.body); return
      case 'bot.event': this.callbacks.onBotEvent?.(link.deviceId, frame.body); this.eventHub.emit('onBotEvent', link.deviceId, frame.body); return
      case 'engines.status': this.callbacks.onEnginesStatus(link.deviceId, frame.body); return
      case 'agentConfig.applied': this.callbacks.onAgentConfigApplied?.(link.deviceId, frame.body); return
      case 'metrics.update':
        link.summary = {
          ...link.summary,
          metrics: frame.body.metrics,
          ...(frame.body.terminalReady !== undefined ? { terminalReady: frame.body.terminalReady } : {}),
          ...(frame.body.accounts !== undefined ? { accounts: frame.body.accounts } : {}),
          lastSeenAt: frame.body.metrics.sampledAt ?? new Date().toISOString(),
        }
        this.callbacks.onDeviceChanged(link.summary); this.eventHub.emit('onDeviceChanged', link.summary); return
      case 'projects.changed': this.callbacks.onProjectsChanged(link.deviceId, frame.body); this.eventHub.emit('onProjectsChanged', link.deviceId, frame.body); return
      case 'update.progress': this.callbacks.onUpdateProgress?.(link.deviceId, frame.body); return
      case 'update.failed': this.callbacks.onUpdateFailed?.(link.deviceId, frame.body); return
      case 'workspace.sync': this.callbacks.onWorkspaceSync?.(link.deviceId, frame.body); return
      default: return
    }
  }

  private teardownLink(link: PeerLink): void { teardownPeerLink(link) }
}
