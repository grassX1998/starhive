import type { X509Certificate } from 'node:crypto'
import { existsSync } from 'node:fs'

import {
  STARHIVE_BOT_ID, WORKSPACE_BOTS_REGISTRY_KEY, botRegistryRecordSchema,
  buildDeviceLoginSigningPayload, createGenesisStarhiveBot, normalizeWorkspaceRole, toAnnouncedFeatures,
  type AdminAuthVerifier, type BotRegistryRecord, type DeviceKind,
  type PeerDirectoryDocument, type PeerDirectoryEntry, type PeerPresenceData,
  type SignedJoinRequest, type SyncDigests, type WorkspaceDelta,
  type WorkspaceRole, type WorkspaceSnapshot, type WorkspaceSyncMessage,
} from '@starhive/protocol'

import { KeyedLogThrottler, normalizeLogThrottleReason, silentLogger, type Logger } from '../log.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import type { DeviceTlsMaterial } from '../shared/tlsMaterial.js'
import { isLoopbackIp } from '../tailnet.js'
import { verifyUtf8Ed25519, type DeviceIdentity } from './crypto.js'
import {
  applyDeviceCustomNameChange,
  isDeviceCustomNameDelta,
  readDeviceCustomName,
} from './deviceCustomName.js'
import {
  ensureLocalDeviceIdentity,
  readLocalDeviceIdentity,
  readWorkspaceRootKey,
  workspaceIdentityPath,
  workspaceRootKeyPath,
  workspaceSnapshotPath,
  workspaceStateDir,
  writeWorkspaceRootKey,
} from './runtimePaths.js'
import {
  WorkspaceStore,
  WorkspaceStoreError,
  type ApproveDeviceInput,
  type EffectiveRole,
} from './store.js'
import { WorkspaceSyncEngine, type SyncTransport } from './syncEngine.js'
import {
  classifyWorkspacePeerCert,
  decodeRevokeProofHeader,
  ensureWorkspaceSelfSignedTls,
  verifyWorkspacePeerCert,
  type PeerCertClassification,
} from './tls.js'

const DEFAULT_ANTI_ENTROPY_MS = 30_000

function ensureGenesisStarhiveBotInStore(store: WorkspaceStore, deviceId: string, nowMs = Date.now()): void {
  if (store.getRole(deviceId) !== 'root') return
  const parsed = botRegistryRecordSchema.safeParse(store.getConfigValue(WORKSPACE_BOTS_REGISTRY_KEY))
  const existing = parsed.success ? parsed.data.bots : {}
  if (existing[STARHIVE_BOT_ID] !== undefined) return
  store.putConfig(WORKSPACE_BOTS_REGISTRY_KEY, { version: 1, bots: { ...existing, [STARHIVE_BOT_ID]: createGenesisStarhiveBot(deviceId, nowMs) } } satisfies BotRegistryRecord)
}

export {
  ensureLocalDeviceIdentity,
  readLocalDeviceIdentity,
  readWorkspaceRootKey,
  workspaceIdentityPath,
  workspaceRootKeyPath,
  workspaceSnapshotPath,
  workspaceStateDir,
  writeWorkspaceRootKey,
}

export interface WorkspaceStatusSummary {
  workspaceId: string
  deviceId: string
  role: EffectiveRole
  canWrite: boolean
  configEpoch: number
  memberCount: number
  revokedCount: number
  pendingJoinCount: number
  digests: SyncDigests
}

export interface WorkspaceRuntimeOptions {
  root: string
  store: WorkspaceStore
  transport?: SyncTransport
  logger?: Logger
  antiEntropyMs?: number
  onDirectoryChanged?: (doc: PeerDirectoryDocument) => void
  onDeviceRevoked?: (deviceId: string) => void
  onStateChanged?: (delta: WorkspaceDelta, sourcePeerId: string | null) => void
}

class DelegatingSyncTransport implements SyncTransport {
  private inner: SyncTransport | null = null
  attach(transport: SyncTransport): void { this.inner = transport }
  listOnlinePeers(): string[] { return this.inner?.listOnlinePeers() ?? [] }
  send(peerId: string, message: WorkspaceSyncMessage): void | Promise<void> { return this.inner?.send(peerId, message) }
  disconnectPeer(peerId: string, reason: string): void { this.inner?.disconnectPeer(peerId, reason) }
  getPeerFeatures(peerId: string): ReadonlySet<string> | undefined { return this.inner?.getPeerFeatures?.(peerId) }
}

/**
 * Broker 侧 Zero-Hub Workspace 运行时托管器：
 * - 统一管理本机 `DeviceIdentity`、`WorkspaceStore`、`WorkspaceSyncEngine` 与无 CA 自签名 Ed25519 mTLS 证书；
 * - 将 NS1+NS4 投影为标准 `PeerDirectoryDocument`，无缝驱动 `MtlsPeerPool` 与 `LocalWebAuth`；
 * - 强制执行双级信任角色（仅 `root`/`trusted` 管理角色可修改权威配置与网络策略）。
 */
export class WorkspaceRuntime {
  readonly root: string
  readonly stateDir: string
  readonly store: WorkspaceStore
  readonly syncEngine: WorkspaceSyncEngine
  private readonly logger: Logger
  private readonly transportProxy: DelegatingSyncTransport
  private readonly antiEntropyMs: number
  private readonly directoryListeners: Array<(doc: PeerDirectoryDocument) => void> = []
  private readonly revokedListeners: Array<(deviceId: string) => void> = []
  private readonly stateListeners: Array<(delta: WorkspaceDelta, sourcePeerId: string | null) => void> = []
  private readonly rejectedLogThrottler = new KeyedLogThrottler()
  private tls: DeviceTlsMaterial | null = null
  private antiEntropyTimer: NodeJS.Timeout | null = null
  private directoryEpochSeq = 0
  private closed = false

  constructor(options: WorkspaceRuntimeOptions) {
    this.root = options.root
    this.stateDir = workspaceStateDir(options.root)
    this.store = options.store
    this.logger = options.logger ?? silentLogger
    this.antiEntropyMs = options.antiEntropyMs ?? DEFAULT_ANTI_ENTROPY_MS
    if (options.onDirectoryChanged !== undefined) this.directoryListeners.push(options.onDirectoryChanged)
    if (options.onDeviceRevoked !== undefined) this.revokedListeners.push(options.onDeviceRevoked)
    if (options.onStateChanged !== undefined) this.stateListeners.push(options.onStateChanged)
    this.transportProxy = new DelegatingSyncTransport()
    if (options.transport !== undefined) this.transportProxy.attach(options.transport)

    this.syncEngine = new WorkspaceSyncEngine({
      store: this.store,
      transport: this.transportProxy,
      callbacks: {
        onStateChanged: (delta, sourcePeerId) => {
          this.emitStateChanged(delta, sourcePeerId)
          if (delta.ns1 !== undefined || delta.ns4 !== undefined || isDeviceCustomNameDelta(delta)) {
            this.emitDirectoryChanged()
          }
        },
        onDeviceRevoked: deviceId => {
          this.logger.warn(`workspace revoked device: ${deviceId}`)
          this.emitDeviceRevoked(deviceId)
          this.emitDirectoryChanged()
        },
        onRejected: (fromPeerId, reasons) => {
          if (reasons.length === 0) return
          const normalized = reasons.map(normalizeLogThrottleReason).sort().join(',')
          this.rejectedLogThrottler.warn(
            this.logger,
            `sync-rejected:${fromPeerId}:${normalized}`,
            `workspace sync rejected from ${fromPeerId}: ${reasons.join(', ')}`,
          )
        },
        onSnapshotReset: fromPeerId => {
          this.logger.info(`workspace snapshot reset applied from peer ${fromPeerId}`)
          this.emitStateChanged({ ns2: Object.values(this.store.getSnapshot().ns2) }, fromPeerId)
          this.emitDirectoryChanged()
        },
      },
    })
  }

  /** 动态挂载运行时回调（确保外部注入的 WorkspaceRuntime 实例也能响应目录、吊销与 NS2 变更）。 */
  addListeners(listeners: {
    onDirectoryChanged?: (doc: PeerDirectoryDocument) => void
    onDeviceRevoked?: (deviceId: string) => void
    onStateChanged?: (delta: WorkspaceDelta, sourcePeerId: string | null) => void
  }): void {
    if (listeners.onDirectoryChanged !== undefined) {
      this.directoryListeners.push(listeners.onDirectoryChanged)
    }
    if (listeners.onDeviceRevoked !== undefined) {
      this.revokedListeners.push(listeners.onDeviceRevoked)
    }
    if (listeners.onStateChanged !== undefined) {
      this.stateListeners.push(listeners.onStateChanged)
    }
  }

  private emitDirectoryChanged(): void {
    if (this.directoryListeners.length === 0) return
    const doc = this.toPeerDirectoryDocument()
    for (const fn of this.directoryListeners) fn(doc)
  }

  private emitDeviceRevoked(deviceId: string): void {
    for (const fn of this.revokedListeners) fn(deviceId)
  }

  private emitStateChanged(delta: WorkspaceDelta, sourcePeerId: string | null): void {
    for (const fn of this.stateListeners) fn(delta, sourcePeerId)
  }

  /** 判断该 root 下是否已存在初始化完成的 Zero-Hub Workspace。 */
  static exists(root: string): boolean {
    return existsSync(workspaceIdentityPath(root)) && existsSync(workspaceSnapshotPath(root))
  }

  /** 初始化全新 Zero-Hub Workspace（本机成为 Root Trusted），持久化身份、Root 密钥与快照。 */
  static initRoot(input: {
    root: string
    label: string
    webPassphrase?: string
    webAuthVerifier?: AdminAuthVerifier
    deviceId?: string
    logger?: Logger
    now?: () => number
  }): { runtime: WorkspaceRuntime; recoveryPhrase: string } {
    const stateDir = workspaceStateDir(input.root)
    const identity = ensureLocalDeviceIdentity(input.root, input.deviceId)
    const { store, recoveryPhrase, rootKey } = WorkspaceStore.initRoot({
      identity,
      label: input.label,
      ...(input.webPassphrase !== undefined ? { webPassphrase: input.webPassphrase } : {}),
      ...(input.webAuthVerifier !== undefined ? { webAuthVerifier: input.webAuthVerifier } : {}),
      stateDir,
      ...(input.now !== undefined ? { now: input.now } : {}),
    })
    writeWorkspaceRootKey(input.root, rootKey.privKey)
    ensureGenesisStarhiveBotInStore(store, identity.deviceId, input.now?.())
    const runtime = new WorkspaceRuntime({
      root: input.root,
      store,
      ...(input.logger !== undefined ? { logger: input.logger } : {}),
    })
    return { runtime, recoveryPhrase }
  }

  /** 用已有快照导入/加入 Workspace（桌面安全存储模式可设 persistIdentity=false 禁止明文落盘私钥）。 */
  static importSnapshot(input: {
    root: string
    identity: DeviceIdentity
    snapshot: WorkspaceSnapshot
    rootPrivKey?: string
    persistIdentity?: boolean
    logger?: Logger
    now?: () => number
  }): WorkspaceRuntime {
    const stateDir = workspaceStateDir(input.root)
    if (input.persistIdentity !== false) {
      atomicWriteJsonSync(workspaceIdentityPath(input.root), input.identity, 0o600)
    }
    if (input.rootPrivKey !== undefined) {
      writeWorkspaceRootKey(input.root, input.rootPrivKey)
    }
    const store = new WorkspaceStore({
      identity: input.identity,
      snapshot: input.snapshot,
      ...(input.rootPrivKey !== undefined ? { rootPrivKey: input.rootPrivKey } : {}),
      stateDir,
      ...(input.now !== undefined ? { now: input.now } : {}),
    })
    return new WorkspaceRuntime({
      root: input.root,
      store,
      ...(input.logger !== undefined ? { logger: input.logger } : {}),
    })
  }

  /** 从磁盘加载已有 Zero-Hub Workspace（支持由外部钥匙串解密后内存注入 identity）。 */
  static load(options: {
    root: string
    identity?: DeviceIdentity
    transport?: SyncTransport
    logger?: Logger
    antiEntropyMs?: number
    onDirectoryChanged?: (doc: PeerDirectoryDocument) => void
    onDeviceRevoked?: (deviceId: string) => void
    onStateChanged?: (delta: WorkspaceDelta, sourcePeerId: string | null) => void
  }): WorkspaceRuntime | null {
    if (!existsSync(workspaceSnapshotPath(options.root))) return null
    const identity = options.identity ?? readLocalDeviceIdentity(options.root)
    if (identity === null) return null
    const rootPrivKey = readWorkspaceRootKey(options.root)
    const store = WorkspaceStore.loadFromDir({
      identity,
      stateDir: workspaceStateDir(options.root),
      ...(rootPrivKey !== undefined ? { rootPrivKey } : {}),
    })
    ensureGenesisStarhiveBotInStore(store, identity.deviceId)
    return new WorkspaceRuntime({
      root: options.root,
      store,
      ...(options.transport !== undefined ? { transport: options.transport } : {}),
      ...(options.logger !== undefined ? { logger: options.logger } : {}),
      ...(options.antiEntropyMs !== undefined ? { antiEntropyMs: options.antiEntropyMs } : {}),
      ...(options.onDirectoryChanged !== undefined ? { onDirectoryChanged: options.onDirectoryChanged } : {}),
      ...(options.onDeviceRevoked !== undefined ? { onDeviceRevoked: options.onDeviceRevoked } : {}),
      ...(options.onStateChanged !== undefined ? { onStateChanged: options.onStateChanged } : {}),
    })
  }

  /** 绑定底层 `:8445` mTLS 传输层（PeerServer + MtlsPeerPool 联合传输）。 */
  attachTransport(transport: SyncTransport): void {
    this.transportProxy.attach(transport)
  }

  get workspaceId(): string {
    return this.store.workspaceId
  }

  get deviceId(): string {
    return this.store.identity.deviceId
  }

  get identity(): DeviceIdentity {
    return this.store.identity
  }

  get role(): EffectiveRole {
    return this.store.getRole(this.deviceId)
  }

  get canWrite(): boolean { return this.store.isMember(this.deviceId) }
  /** 所有已入域活跃成员平权（root / member 均返回 true；仅 revoked / unknown 返回 false）。 */
  get isTrusted(): boolean { return this.canWrite }
  get isRoot(): boolean { return this.role === 'root' }
  get tlsMaterial(): DeviceTlsMaterial | null { return this.tls }

  /** 核验指定设备是否为活跃入域成员（root / member；非 revoked / unknown）。 */
  isTrustedRole(deviceId: string): boolean {
    return this.store.isMember(deviceId)
  }

  getRoleOf(deviceId: string): EffectiveRole {
    return this.store.getRole(deviceId)
  }

  isMember(deviceId: string): boolean {
    return this.store.isMember(deviceId)
  }

  isRevoked(deviceId: string): boolean {
    return this.store.isRevoked(deviceId)
  }

  /** 确保本机持有绑定到 `identity.sign` 的无 CA 自签名 Ed25519 TLS 证书。 */
  ensureTlsMaterial(
    tailnetIp?: string,
    extraIps?: readonly string[],
    options?: { persistKey?: boolean },
  ): DeviceTlsMaterial {
    this.tls = ensureWorkspaceSelfSignedTls({
      stateDir: this.stateDir,
      identity: this.store.identity,
      ...(tailnetIp !== undefined ? { tailnetIp } : {}),
      ...(extraIps !== undefined ? { extraIps } : {}),
      ...(options?.persistKey !== undefined ? { persistKey: options.persistKey } : {}),
    })
    return this.tls
  }

  /** 零信任校验入站/出站对端证书（匹配 NS1 成员 Ed25519 公钥且未吊销）。 */
  verifyPeerCert(
    cert: string | X509Certificate,
    expectedDeviceId?: string,
  ): { deviceId: string; role: WorkspaceRole } | undefined {
    const res = verifyWorkspacePeerCert(cert, this.store, expectedDeviceId)
    return res.ok ? { deviceId: res.deviceId, role: res.role } : undefined
  }

  /** 区分已吊销（附带签名证明）、尚未同步的新成员（可重试）与非法证书。 */
  classifyPeerCert(cert: string | X509Certificate): PeerCertClassification {
    return classifyWorkspacePeerCert(cert, this.store)
  }

  /** 验签并应用对端在 403 握手头中附带的针对本机的 SignedRevokeRecord 证明。 */
  async applySelfRevokeProofHeader(fromPeerId: string, proofHeader: string): Promise<boolean> {
    const delta = decodeRevokeProofHeader(proofHeader)
    if (delta === undefined) return false
    await this.handleSyncMessage(fromPeerId, {
      type: 'sync.delta',
      workspaceId: this.workspaceId,
      delta,
    })
    return this.store.isRevoked(this.deviceId)
  }

  /** 启动周期性反熵对账定时器。 */
  startBackgroundSync(): void {
    if (this.closed || this.antiEntropyMs <= 0 || this.antiEntropyTimer !== null) return
    this.antiEntropyTimer = setInterval(() => {
      void this.syncEngine.runAntiEntropyRound(2).catch(error => {
        this.logger.debug(`workspace anti-entropy round skipped: ${String(error)}`)
      })
    }, this.antiEntropyMs)
    this.antiEntropyTimer.unref()
  }

  close(): void {
    this.closed = true
    this.rejectedLogThrottler.clear()
    if (this.antiEntropyTimer !== null) {
      clearInterval(this.antiEntropyTimer)
      this.antiEntropyTimer = null
    }
  }

  /** 对端建连后立即发起 `sync.hello` 摘要握手。 */
  async onPeerConnected(peerId: string): Promise<void> {
    await this.syncEngine.onPeerConnected(peerId)
  }

  /** 处理来自对端的 `workspace.sync` 帧。 */
  async handleSyncMessage(fromPeerId: string, message: WorkspaceSyncMessage): Promise<void> {
    await this.syncEngine.handleMessage(fromPeerId, message)
  }

  /** 更新本机 NS4 Presence 并 Eager Push 给全网在线 Peer。 */
  async updateSelfPresence(
    info: Omit<PeerPresenceData, 'workspaceId' | 'deviceId' | 'hlc'>,
  ): Promise<void> {
    if (!this.store.isMember(this.deviceId)) return
    const { delta } = this.store.updateSelfPresence(info)
    this.emitDirectoryChanged()
    await this.syncEngine.broadcastLocalDelta(delta)
  }

  /** 将 NS1 成员表 + NS4 Presence + NS1 webAuth 投影为标准 `PeerDirectoryDocument`。 */
  toPeerDirectoryDocument(): PeerDirectoryDocument {
    const snap = this.store.getSnapshot()
    const nowMs = Date.now()
    const devices: PeerDirectoryEntry[] = []

    for (const member of Object.values(snap.ns1.members)) {
      const deviceId = member.data.deviceId
      if (this.store.isRevoked(deviceId)) continue
      // 纯桌面/移动客户端不作为被拨号的计算节点出现在 PeerDirectory 列表。
      if (member.data.deviceKind === 'client') continue
      const presence = snap.ns4[deviceId]?.data
      const customName = this.getDeviceCustomName(deviceId)
      const fallbackLanIp = presence?.lanIps?.find(ip => !isLoopbackIp(ip))
      devices.push({
        deviceId,
        hostname: customName ?? presence?.hostname ?? member.data.label,
        os: presence?.os ?? 'linux',
        arch: presence?.arch ?? 'x64',
        version: presence?.version ?? '0.0.0',
        ...(presence?.home !== undefined ? { home: presence.home } : {}),
        ...(presence?.tailnetIp !== undefined
          ? { tailnetIp: presence.tailnetIp }
          : fallbackLanIp !== undefined
            ? { tailnetIp: fallbackLanIp }
            : {}),
        ...(presence?.tailnetName !== undefined ? { tailnetName: presence.tailnetName } : {}),
        peerPort: presence?.peerPort ?? 0,
        webEnabled: presence?.webEnabled ?? false,
        ...(presence?.webBind !== undefined ? { webBind: presence.webBind } : {}),
        ...(presence?.webPort !== undefined ? { webPort: presence.webPort } : {}),
        features: toAnnouncedFeatures(presence?.features ?? ['mesh.v1', 'workspace.v1']),
        caps: presence?.caps ?? ['fs', 'git'],
        lastSeenAt:
          presence !== undefined && presence.hlc.pt > 0
            ? new Date(presence.hlc.pt).toISOString()
            : member.data.approvedAt,
      })
    }

    const revoked = Object.values(snap.ns1.revoked).map(r => ({
      deviceId: r.data.deviceId,
      revokedAt: r.data.revokedAt,
      ...(r.data.reason !== undefined ? { reason: r.data.reason } : {}),
    }))

    this.directoryEpochSeq += 1
    return {
      version: 1,
      epoch: Math.max(snap.ns1.checkpoint.data.epoch, this.directoryEpochSeq),
      generatedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString(),
      adminAuth: snap.ns1.webAuth.data.verifier,
      devices,
      revoked,
    }
  }

  // -------------------------------------------------------------------------
  // 权威管理操作（受双级信任角色约束，自动 Eager Push）
  // -------------------------------------------------------------------------

  async putConfig(key: string, value: unknown): Promise<void> {
    const { delta } = this.store.putConfig(key, value)
    this.emitStateChanged(delta, null)
    await this.syncEngine.broadcastLocalDelta(delta)
  }

  getConfig<T = unknown>(key: string): T | undefined {
    return this.store.getConfigValue<T>(key)
  }

  getDeviceCustomName(deviceId: string): string | undefined {
    return readDeviceCustomName(this.store, deviceId)
  }

  async setDeviceCustomName(
    deviceId: string,
    name: string | null,
  ): Promise<{ systemHostname: string; customName: string | null }> {
    const { systemHostname, customName, delta } = applyDeviceCustomNameChange(this.store, deviceId, name)
    this.emitStateChanged(delta, null)
    this.emitDirectoryChanged()
    await this.syncEngine.broadcastLocalDelta(delta)
    return { systemHostname, customName }
  }

  issueInviteCode(ttlMs?: number): {
    workspaceId: string
    inviteCode: string
    inviteHash: string
    expiresAt: string
  } {
    const issued = this.store.issueInviteCode(ttlMs)
    return { workspaceId: this.workspaceId, ...issued }
  }

  async acceptJoinRequest(request: SignedJoinRequest): Promise<void> {
    const { delta } = this.store.acceptJoinRequest(request)
    this.emitStateChanged(delta, null)
    await this.syncEngine.broadcastLocalDelta(delta)
  }

  async approveDevice(input: ApproveDeviceInput): Promise<{ snapshot: WorkspaceSnapshot }> {
    const { delta } = this.store.approveDevice(input)
    this.emitDirectoryChanged()
    await this.syncEngine.broadcastLocalDelta(delta)
    return { snapshot: this.store.getSnapshot() }
  }

  async rejectJoinRequest(requestId: string, reason?: string): Promise<void> {
    const { delta } = this.store.rejectJoinRequest(requestId, reason)
    await this.syncEngine.broadcastLocalDelta(delta)
  }

  async revokeDevice(deviceId: string, reason?: string): Promise<void> {
    const { delta } = this.store.revokeDevice({
      deviceId,
      ...(reason !== undefined ? { reason } : {}),
    })
    // 在踢断连接前先向被吊销设备下发签名吊销证明，确保其可通过密码学验签确认自吊销（P1-6）。
    try {
      await this.transportProxy.send(deviceId, {
        type: 'sync.delta',
        workspaceId: this.workspaceId,
        delta,
      })
    } catch {
      // 忽略目标离线或发送失败
    }
    this.transportProxy.disconnectPeer(deviceId, reason ?? 'revoked')
    this.emitDeviceRevoked(deviceId)
    this.emitDirectoryChanged()
    await this.syncEngine.broadcastLocalDelta(delta)
  }

  /** 查询 NS1 中未吊销成员的有效角色与标签（供 Web 设备挑战登录实时校验）。 */
  getActiveMemberInfo(deviceId: string): { role: WorkspaceRole; label: string } | undefined {
    const snap = this.store.getSnapshot()
    const member = snap.ns1.members[deviceId]
    if (member === undefined || this.store.isRevoked(deviceId)) return undefined
    const role = this.store.getRole(deviceId)
    if (role !== 'root' && role !== 'member') return undefined
    return { role, label: member.data.label }
  }

  /** 核验已入域设备对 Web 登录挑战载荷的 Ed25519 签名。 */
  verifyDeviceLoginSignature(input: {
    workspaceId: string
    deviceId: string
    nonce: string
    signature: string
  }): boolean {
    if (input.workspaceId !== this.workspaceId) return false
    const snap = this.store.getSnapshot()
    const member = snap.ns1.members[input.deviceId]
    if (member === undefined || this.store.isRevoked(input.deviceId)) return false
    try {
      const payload = buildDeviceLoginSigningPayload(input)
      return verifyUtf8Ed25519(payload, input.signature, member.data.signPubKey)
    } catch {
      return false
    }
  }

  listMembers(): Array<{
    deviceId: string
    label: string
    role: WorkspaceRole
    deviceKind?: DeviceKind
    revoked: boolean
    approvedAt: string
    approvedBy: string
  }> {
    const snap = this.store.getSnapshot()
    return Object.values(snap.ns1.members).map(m => ({
      deviceId: m.data.deviceId,
      label: m.data.label,
      role: normalizeWorkspaceRole(m.data.role),
      ...(m.data.deviceKind !== undefined ? { deviceKind: m.data.deviceKind } : {}),
      revoked: this.store.isRevoked(m.data.deviceId),
      approvedAt: m.data.approvedAt,
      approvedBy: m.data.approvedBy,
    }))
  }

  listPendingJoinRequests(): SignedJoinRequest[] {
    return this.store.listPendingJoinRequests()
  }

  status(): WorkspaceStatusSummary {
    const snap = this.store.getSnapshot()
    return {
      workspaceId: this.workspaceId,
      deviceId: this.deviceId,
      role: this.role,
      canWrite: this.canWrite,
      configEpoch: this.store.configEpoch,
      memberCount: Object.keys(snap.ns1.members).length,
      revokedCount: Object.keys(snap.ns1.revoked).length,
      pendingJoinCount: Object.keys(snap.ns3.requests).length,
      digests: this.store.getDigests(),
    }
  }
}

export { WorkspaceStoreError }
