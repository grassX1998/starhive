import {
  NS2_BUCKETS,
  compareHlc,
  isZeroHlc,
  workspaceSyncMessageSchema,
  type Ns2BucketName,
  type Ns2Entry,
  type SignedPeerPresence,
  type SyncNamespace,
  type WorkspaceDelta,
  type WorkspaceSnapshot,
  type WorkspaceSyncMessage,
} from '@starhive/protocol'

import type { WorkspaceStore } from './store.js'

const DEFAULT_SNAPSHOT_REQ_TIMEOUT_MS = 60_000

function compareEpochAndHlc(
  aEpoch: number | undefined,
  aHlc: { pt: number; lc: number; nodeId: string },
  bEpoch: number | undefined,
  bHlc: { pt: number; lc: number; nodeId: string },
): number {
  if (aEpoch !== undefined && bEpoch !== undefined && aEpoch !== bEpoch) {
    return aEpoch > bEpoch ? 1 : -1
  }
  return compareHlc(aHlc, bHlc)
}

export interface SyncTransport {
  listOnlinePeers(): string[]
  send(peerId: string, message: WorkspaceSyncMessage): void | Promise<void>
  disconnectPeer(peerId: string, reason: string): void
  /** 可选：返回已建连对端在握手头协商出的特性集合，用于兼容旧版严格枚举 NS4 校验节点。 */
  getPeerFeatures?(peerId: string): ReadonlySet<string> | undefined
}

export interface SyncEngineCallbacks {
  onStateChanged?: (changedDelta: WorkspaceDelta, sourcePeerId: string | null) => void
  onDeviceRevoked?: (deviceId: string) => void
  onRejected?: (fromPeerId: string, reasons: readonly string[]) => void
  onSnapshotReset?: (fromPeerId: string) => void
}

export interface SyncEngineOptions {
  store: WorkspaceStore
  transport: SyncTransport
  callbacks?: SyncEngineCallbacks
  random?: () => number
  now?: () => number
  snapshotReqTimeoutMs?: number
}

/** Zero-Hub Workspace 双轨同步引擎（Eager Push + 分桶 Anti-Entropy + Anti-Loop）。 */
export class WorkspaceSyncEngine {
  readonly store: WorkspaceStore
  private readonly transport: SyncTransport
  private readonly callbacks: SyncEngineCallbacks
  private readonly random: () => number
  private readonly now: () => number
  private readonly snapshotReqTimeoutMs: number
  private readonly pendingNs2ByPeer = new Map<string, Ns2Entry[]>()
  private readonly pendingSnapshotByPeer = new Map<string, WorkspaceSnapshot>()
  /** 本机主动向对端发出 `sync.snapshotReq` 的过期时间戳（ms），拒收未请求或超时的 `sync.snapshotRes`。 */
  private readonly pendingSnapshotReqPeers = new Map<string, number>()
  private readonly requestedBlobsByPeer = new Map<string, Set<string>>()
  private readonly stalePeers = new Set<string>()
  private readonly legacyKeyIndexPeers = new Set<string>()

  constructor(options: SyncEngineOptions) {
    this.store = options.store
    this.transport = options.transport
    this.callbacks = options.callbacks ?? {}
    this.random = options.random ?? Math.random
    this.now = options.now ?? (() => Date.now())
    this.snapshotReqTimeoutMs = options.snapshotReqTimeoutMs ?? DEFAULT_SNAPSHOT_REQ_TIMEOUT_MS
  }

  /** 构造当前节点的 sync.hello 摘要帧（< 300B）。 */
  buildHello(): Extract<WorkspaceSyncMessage, { type: 'sync.hello' }> {
    return {
      type: 'sync.hello',
      workspaceId: this.store.workspaceId,
      configEpoch: this.store.configEpoch,
      gcFloorHlc: this.store.gcFloorHlc,
      lastSyncedHlc: this.store.getLastSyncedHlc(),
      digests: this.store.getDigests(),
    }
  }

  /** 与新建立连接的 Peer 立即启动一次反熵握手，并补推本机自签名 NS4 Presence 防启动期空推与 NS1 饿死。 */
  async onPeerConnected(peerId: string): Promise<void> {
    if (this.store.isRevoked(peerId)) {
      this.transport.disconnectPeer(peerId, 'device_revoked')
      return
    }
    await this.transport.send(peerId, this.buildHello())
    if (!this.store.isMember(this.store.identity.deviceId)) return
    const selfPresence = this.store.getPeerPresence(this.store.identity.deviceId)
    if (selfPresence === undefined) return
    const delta = this.filterDeltaForPeer(peerId, { ns4: [selfPresence] })
    if (delta !== null) {
      await this.transport.send(peerId, { type: 'sync.delta', workspaceId: this.store.workspaceId, delta })
    }
  }

  /** 兼容未声明 `tasks.v2` 的旧版节点，避免推送其无法解析的 NS4 特性位导致断链循环。 */
  private isNs4CompatibleWithPeer(peerId: string, presence: SignedPeerPresence): boolean {
    const peerFeatures = this.transport.getPeerFeatures?.(peerId)
    if (peerFeatures === undefined || peerFeatures.size === 0 || peerFeatures.has('tasks.v2')) {
      return true
    }
    return presence.data.features.every(feature => peerFeatures.has(feature))
  }

  private filterDeltaForPeer(peerId: string, delta: WorkspaceDelta): WorkspaceDelta | null {
    if (delta.ns4 === undefined) return delta
    const compatibleNs4 = delta.ns4.filter(item => this.isNs4CompatibleWithPeer(peerId, item))
    if (compatibleNs4.length === delta.ns4.length) return delta
    const { ns4: _dropped, ...rest } = delta
    const next: WorkspaceDelta = compatibleNs4.length > 0 ? { ...rest, ns4: compatibleNs4 } : rest
    const empty =
      next.ns1 === undefined && next.ns2 === undefined && next.ns3 === undefined && next.ns4 === undefined
    return empty ? null : next
  }

  private filterSnapshotForPeer(peerId: string, snapshot: WorkspaceSnapshot): WorkspaceSnapshot {
    const peerFeatures = this.transport.getPeerFeatures?.(peerId)
    if (peerFeatures === undefined || peerFeatures.size === 0 || peerFeatures.has('tasks.v2')) {
      return snapshot
    }
    const filteredNs4: Record<string, SignedPeerPresence> = {}
    for (const [deviceId, presence] of Object.entries(snapshot.ns4)) {
      if (this.isNs4CompatibleWithPeer(peerId, presence)) {
        filteredNs4[deviceId] = presence
      }
    }
    return { ...snapshot, ns4: filteredNs4 }
  }

  /** 本地产生新变更后触发 Eager Push，推送给当前所有在线直连 Peer。 */
  async broadcastLocalDelta(delta: WorkspaceDelta): Promise<void> {
    await this.forwardDeltaExcept(null, delta)
  }

  /** 周期性反熵：随机挑选至多 maxPeers 个在线 Peer 交换摘要。 */
  async runAntiEntropyRound(maxPeers = 2): Promise<void> {
    const peers = this.transport.listOnlinePeers().filter(id => !this.store.isRevoked(id))
    if (peers.length === 0) return
    const shuffled = [...peers]
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
      const j = Math.floor(this.random() * (i + 1))
      const tmp = shuffled[i] as string
      shuffled[i] = shuffled[j] as string
      shuffled[j] = tmp
    }
    const targets = shuffled.slice(0, Math.max(1, maxPeers))
    const hello = this.buildHello()
    for (const peerId of targets) {
      await this.transport.send(peerId, hello)
    }
  }

  /** 处理来自远端 Peer 的任意同步帧。 */
  async handleMessage(fromPeerId: string, raw: unknown): Promise<void> {
    if (this.store.isRevoked(fromPeerId)) {
      this.transport.disconnectPeer(fromPeerId, 'device_revoked')
      return
    }
    const parsed = workspaceSyncMessageSchema.safeParse(raw)
    if (!parsed.success) {
      this.callbacks.onRejected?.(fromPeerId, ['sync_frame:invalid_schema'])
      return
    }
    const msg = parsed.data
    if (msg.workspaceId !== this.store.workspaceId) return

    switch (msg.type) {
      case 'sync.hello': await this.handleHello(fromPeerId, msg); return
      case 'sync.delta': await this.handleIncomingDelta(fromPeerId, msg.delta, false); return
      case 'sync.bucketDiffReq': await this.handleBucketDiffReq(fromPeerId, msg.buckets); return
      case 'sync.bucketDiffRes': await this.handleBucketDiffRes(fromPeerId, msg.differingBuckets); return
      case 'sync.keyIndexReq': await this.handleKeyIndexReq(fromPeerId, msg.namespace, msg.buckets); return
      case 'sync.keyIndexRes': await this.handleKeyIndexRes(fromPeerId, msg.namespace, msg.index, msg.buckets, msg.epochs); return
      case 'sync.getEntriesReq': await this.handleGetEntriesReq(fromPeerId, msg.namespace, msg.keys); return
      case 'sync.getEntriesRes': await this.handleIncomingDelta(fromPeerId, msg.delta, msg.namespace === 'ns1'); return
      case 'sync.getBlobsReq': await this.handleGetBlobsReq(fromPeerId, msg.sha256s); return
      case 'sync.getBlobsRes': await this.handleGetBlobsRes(fromPeerId, msg.blobs); return
      case 'sync.snapshotReq':
        await this.transport.send(fromPeerId, {
          type: 'sync.snapshotRes',
          workspaceId: this.store.workspaceId,
          snapshot: this.filterSnapshotForPeer(fromPeerId, this.store.getSnapshot()),
        })
        return
      case 'sync.snapshotRes': await this.handleSnapshotRes(fromPeerId, msg.snapshot); return
    }
  }

  private async handleHello(
    fromPeerId: string,
    msg: Extract<WorkspaceSyncMessage, { type: 'sync.hello' }>,
  ): Promise<void> {
    const localGc = this.store.gcFloorHlc
    const localLast = this.store.getLastSyncedHlc()

    // 1. 若本机超长离线（落后于对端 GC 基准线），强制执行全量 Snapshot Reset，杜绝僵尸配置复活。
    if (!isZeroHlc(msg.gcFloorHlc) && compareHlc(localLast, msg.gcFloorHlc) < 0) {
      const nowMs = this.now()
      this.pruneExpiredSnapshotReqs(nowMs)
      this.pendingSnapshotReqPeers.set(fromPeerId, nowMs + this.snapshotReqTimeoutMs)
      await this.transport.send(fromPeerId, {
        type: 'sync.snapshotReq',
        workspaceId: this.store.workspaceId,
      })
      return
    }

    // 2. 若对端超长离线（落后于本机 GC 基准线），拒绝其陈旧增量并回发本机 hello 促使其重置。
    if (!isZeroHlc(localGc) && compareHlc(msg.lastSyncedHlc, localGc) < 0) {
      this.stalePeers.add(fromPeerId)
      await this.transport.send(fromPeerId, this.buildHello())
      return
    }
    this.stalePeers.delete(fromPeerId)

    const localDigests = this.store.getDigests()

    // 3. 严格强序：若 NS1 摘要不等，必须先收敛 NS1 再对账 NS2/NS3/NS4。
    if (msg.digests.ns1 !== localDigests.ns1) {
      await this.transport.send(fromPeerId, {
        type: 'sync.keyIndexReq',
        workspaceId: this.store.workspaceId,
        namespace: 'ns1',
      })
      return
    }

    // 4. NS1 已一致：并行触发不等的 NS2（分桶）、NS3、NS4 对账。
    if (msg.digests.ns2 !== localDigests.ns2) {
      await this.transport.send(fromPeerId, {
        type: 'sync.bucketDiffReq',
        workspaceId: this.store.workspaceId,
        buckets: this.store.getNs2BucketDigests(),
      })
    }
    if (msg.digests.ns3 !== localDigests.ns3) {
      await this.transport.send(fromPeerId, {
        type: 'sync.keyIndexReq',
        workspaceId: this.store.workspaceId,
        namespace: 'ns3',
      })
    }
    if (msg.digests.ns4 !== localDigests.ns4) {
      await this.transport.send(fromPeerId, {
        type: 'sync.keyIndexReq',
        workspaceId: this.store.workspaceId,
        namespace: 'ns4',
      })
    }
  }

  private async handleBucketDiffReq(
    fromPeerId: string,
    remoteBuckets: Partial<Record<Ns2BucketName, string>>,
  ): Promise<void> {
    const localBuckets = this.store.getNs2BucketDigests()
    const differing: Ns2BucketName[] = []
    for (const bucket of NS2_BUCKETS) {
      if (localBuckets[bucket] !== remoteBuckets[bucket]) {
        differing.push(bucket)
      }
    }
    await this.transport.send(fromPeerId, {
      type: 'sync.bucketDiffRes',
      workspaceId: this.store.workspaceId,
      differingBuckets: differing,
      buckets: localBuckets,
    })
  }

  private async handleBucketDiffRes(fromPeerId: string, differingBuckets: readonly Ns2BucketName[]): Promise<void> {
    if (differingBuckets.length === 0) return
    await this.transport.send(fromPeerId, {
      type: 'sync.keyIndexReq',
      workspaceId: this.store.workspaceId,
      namespace: 'ns2',
      buckets: [...differingBuckets],
    })
  }

  private async handleKeyIndexReq(
    fromPeerId: string,
    namespace: SyncNamespace,
    buckets?: readonly Ns2BucketName[],
  ): Promise<void> {
    const index = this.store.getKeyIndex(namespace, buckets)
    const epochs = this.store.getKeyEpochs(namespace, buckets)
    const includeEpochs =
      !this.legacyKeyIndexPeers.has(fromPeerId) && Object.keys(epochs).length > 0
    if (namespace === 'ns4') {
      const ns4Map = this.store.getSnapshot().ns4
      for (const key of Object.keys(index)) {
        const presence = ns4Map[key]
        if (presence !== undefined && !this.isNs4CompatibleWithPeer(fromPeerId, presence)) {
          delete index[key]
        }
      }
    }
    await this.transport.send(fromPeerId, {
      type: 'sync.keyIndexRes',
      workspaceId: this.store.workspaceId,
      namespace,
      ...(buckets !== undefined ? { buckets: [...buckets] } : {}),
      index,
      ...(includeEpochs ? { epochs } : {}),
    })
  }

  private async handleKeyIndexRes(
    fromPeerId: string,
    namespace: SyncNamespace,
    remoteIndex: Record<string, { pt: number; lc: number; nodeId: string }>,
    buckets?: readonly Ns2BucketName[],
    remoteEpochs?: Record<string, number>,
  ): Promise<void> {
    if (namespace === 'ns1' || namespace === 'ns2') {
      if (remoteEpochs === undefined && Object.keys(remoteIndex).length > 0) {
        this.legacyKeyIndexPeers.add(fromPeerId)
      } else if (remoteEpochs !== undefined) {
        this.legacyKeyIndexPeers.delete(fromPeerId)
      }
    }
    const localIndex = this.store.getKeyIndex(namespace, buckets)
    const localEpochs = this.store.getKeyEpochs(namespace, buckets)
    const needFromRemote: string[] = []
    const pushToRemote: string[] = []

    const allKeys = new Set([...Object.keys(localIndex), ...Object.keys(remoteIndex)])
    for (const key of allKeys) {
      const localHlc = localIndex[key]
      const remoteHlc = remoteIndex[key]
      if (remoteHlc !== undefined && localHlc === undefined) {
        needFromRemote.push(key)
        continue
      }
      if (localHlc !== undefined && remoteHlc === undefined) {
        pushToRemote.push(key)
        continue
      }
      if (localHlc === undefined || remoteHlc === undefined) continue
      const cmp = compareEpochAndHlc(
        remoteEpochs?.[key],
        remoteHlc,
        localEpochs[key],
        localHlc,
      )
      if (cmp > 0) {
        needFromRemote.push(key)
      } else if (cmp < 0) {
        pushToRemote.push(key)
      }
    }

    if (needFromRemote.length > 0) {
      await this.transport.send(fromPeerId, {
        type: 'sync.getEntriesReq',
        workspaceId: this.store.workspaceId,
        namespace,
        keys: needFromRemote,
      })
    }

    // 双向收敛：把本机更新的条目主动推给对端（仅在对方非超长离线态时）。
    if (pushToRemote.length > 0 && !this.stalePeers.has(fromPeerId)) {
      const delta = this.filterDeltaForPeer(
        fromPeerId,
        this.store.exportEntriesByKeys(namespace, pushToRemote),
      )
      if (delta !== null) {
        await this.transport.send(fromPeerId, {
          type: 'sync.delta',
          workspaceId: this.store.workspaceId,
          delta,
        })
      }
    }
  }

  private async handleGetEntriesReq(
    fromPeerId: string,
    namespace: SyncNamespace,
    keys: readonly string[],
  ): Promise<void> {
    const raw = this.store.exportEntriesByKeys(namespace, keys)
    const delta = this.filterDeltaForPeer(fromPeerId, raw) ?? {}
    await this.transport.send(fromPeerId, {
      type: 'sync.getEntriesRes',
      workspaceId: this.store.workspaceId,
      namespace,
      delta,
    })
  }

  private async handleIncomingDelta(
    fromPeerId: string,
    delta: WorkspaceDelta,
    fromNs1Sync: boolean,
  ): Promise<void> {
    // 拒绝超长离线节点的陈旧增量（防僵尸复活），回发 hello 引导其 Snapshot Reset。
    if (this.stalePeers.has(fromPeerId)) {
      await this.transport.send(fromPeerId, this.buildHello())
      return
    }

    const res = this.store.mergeDelta(delta)

    if (res.rejectedReasons.length > 0) {
      this.callbacks.onRejected?.(fromPeerId, res.rejectedReasons)
    }

    this.notifyKickedDevices(res.kickedDevices)

    // Blob-Before-Commit：若存在缺失 Blob，暂存条目并向来源 Peer 拉取 Blob。
    if (res.pendingNs2Entries.length > 0 && res.missingBlobs.length > 0) {
      const existing = this.pendingNs2ByPeer.get(fromPeerId) ?? []
      const mergedMap = new Map<string, Ns2Entry>()
      for (const e of existing) mergedMap.set(e.data.key, e)
      for (const e of res.pendingNs2Entries) mergedMap.set(e.data.key, e)
      this.pendingNs2ByPeer.set(fromPeerId, [...mergedMap.values()])
      this.recordRequestedBlobs(fromPeerId, res.missingBlobs)

      await this.transport.send(fromPeerId, {
        type: 'sync.getBlobsReq',
        workspaceId: this.store.workspaceId,
        sha256s: res.missingBlobs,
      })
    }

    if (res.hasChanges) {
      this.callbacks.onStateChanged?.(res.changedDelta, fromPeerId)
      // Anti-Loop 转发：仅转发实际引发本地状态跃迁的 delta 给除来源外的在线 Peer。
      await this.forwardDeltaExcept(fromPeerId, res.changedDelta)
    }

    if (
      res.supersededDelta !== undefined &&
      !this.stalePeers.has(fromPeerId) &&
      !this.store.isRevoked(fromPeerId)
    ) {
      await this.transport.send(fromPeerId, {
        type: 'sync.delta',
        workspaceId: this.store.workspaceId,
        delta: res.supersededDelta,
      })
    }

    // 若刚完成 NS1 收敛，立即重发 hello 继续追齐 NS2/NS3/NS4。
    if (fromNs1Sync && !this.store.isRevoked(fromPeerId)) {
      await this.transport.send(fromPeerId, this.buildHello())
    }
  }

  private async handleGetBlobsReq(
    fromPeerId: string,
    sha256s: readonly string[],
  ): Promise<void> {
    const blobs: Record<string, string> = {}
    const missing: string[] = []
    for (const sha of sha256s) {
      const bytes = this.store.blobs.get(sha)
      if (bytes === undefined) {
        missing.push(sha)
      } else {
        blobs[sha] = bytes.toString('base64')
      }
    }
    await this.transport.send(fromPeerId, {
      type: 'sync.getBlobsRes',
      workspaceId: this.store.workspaceId,
      blobs,
      missing,
    })
  }

  private async handleGetBlobsRes(
    fromPeerId: string,
    blobs: Record<string, string>,
  ): Promise<void> {
    const requested = this.requestedBlobsByPeer.get(fromPeerId)
    if (requested === undefined || requested.size === 0) {
      if (Object.keys(blobs).length > 0) {
        this.callbacks.onRejected?.(fromPeerId, ['blobs:unsolicited'])
      }
      return
    }
    let rejectedUnsolicited = false
    for (const [sha, b64] of Object.entries(blobs)) {
      if (!requested.has(sha)) {
        rejectedUnsolicited = true
        continue
      }
      const bytes = Buffer.from(b64, 'base64')
      // 强制哈希核验，不匹配的恶意伪造 Blob 一律丢弃。
      if (this.store.blobs.putVerified(sha, bytes)) {
        requested.delete(sha)
      }
    }
    if (requested.size === 0) {
      this.requestedBlobsByPeer.delete(fromPeerId)
    }
    if (rejectedUnsolicited) {
      this.callbacks.onRejected?.(fromPeerId, ['blobs:unsolicited'])
    }

    // 1. 优先重试等待中的 Snapshot Reset（先清理已超时的等待态）。
    this.pruneExpiredSnapshotReqs(this.now())
    const pendingSnap = this.pendingSnapshotByPeer.get(fromPeerId)
    if (pendingSnap !== undefined) {
      try {
        const snapRes = this.store.applySnapshotReset(pendingSnap)
        if (snapRes.applied) {
          this.finalizeSnapshotReset(fromPeerId, snapRes.kickedDevices)
        }
      } catch {
        this.abortSnapshotReset(fromPeerId)
      }
    }

    // 2. 重试因缺失 Blob 暂缓提交的 NS2 条目。
    const pendingEntries = this.pendingNs2ByPeer.get(fromPeerId)
    if (pendingEntries !== undefined && pendingEntries.length > 0) {
      const res = this.store.mergeDelta({ ns2: pendingEntries })
      if (res.pendingNs2Entries.length === 0) {
        this.pendingNs2ByPeer.delete(fromPeerId)
      } else {
        this.pendingNs2ByPeer.set(fromPeerId, res.pendingNs2Entries)
      }
      if (res.hasChanges) {
        this.callbacks.onStateChanged?.(res.changedDelta, fromPeerId)
        await this.forwardDeltaExcept(fromPeerId, res.changedDelta)
      }
    }
  }

  private async handleSnapshotRes(fromPeerId: string, snapshot: WorkspaceSnapshot): Promise<void> {
    this.pruneExpiredSnapshotReqs(this.now())
    if (!this.pendingSnapshotReqPeers.has(fromPeerId)) {
      this.callbacks.onRejected?.(fromPeerId, ['snapshot_reset:unsolicited'])
      return
    }
    try {
      const res = this.store.applySnapshotReset(snapshot)
      if (!res.applied && res.missingBlobs.length > 0) {
        this.pendingSnapshotByPeer.set(fromPeerId, snapshot)
        this.recordRequestedBlobs(fromPeerId, res.missingBlobs)
        await this.transport.send(fromPeerId, {
          type: 'sync.getBlobsReq',
          workspaceId: this.store.workspaceId,
          sha256s: res.missingBlobs,
        })
        return
      }
      if (res.applied) {
        this.finalizeSnapshotReset(fromPeerId, res.kickedDevices)
      }
    } catch {
      this.abortSnapshotReset(fromPeerId)
    }
  }

  private pruneExpiredSnapshotReqs(nowMs: number): void {
    for (const [peerId, expiresAt] of this.pendingSnapshotReqPeers) {
      if (nowMs > expiresAt) {
        this.pendingSnapshotReqPeers.delete(peerId)
        this.pendingSnapshotByPeer.delete(peerId)
      }
    }
  }

  private notifyKickedDevices(kickedDevices: readonly string[]): void {
    for (const kicked of kickedDevices) {
      this.transport.disconnectPeer(kicked, 'device_revoked')
      this.callbacks.onDeviceRevoked?.(kicked)
    }
  }

  private finalizeSnapshotReset(fromPeerId: string, kickedDevices: readonly string[]): void {
    this.pendingSnapshotReqPeers.delete(fromPeerId)
    this.pendingSnapshotByPeer.delete(fromPeerId)
    this.notifyKickedDevices(kickedDevices)
    this.callbacks.onSnapshotReset?.(fromPeerId)
  }

  private abortSnapshotReset(fromPeerId: string): void {
    this.pendingSnapshotReqPeers.delete(fromPeerId)
    this.pendingSnapshotByPeer.delete(fromPeerId)
    this.callbacks.onRejected?.(fromPeerId, ['snapshot_reset:invalid_integrity'])
  }

  private recordRequestedBlobs(peerId: string, sha256s: readonly string[]): void {
    let set = this.requestedBlobsByPeer.get(peerId)
    if (set === undefined) {
      set = new Set<string>()
      this.requestedBlobsByPeer.set(peerId, set)
    }
    for (const sha of sha256s) {
      if (set.size >= 512) break
      set.add(sha)
    }
  }

  private async forwardDeltaExcept(
    sourcePeerId: string | null,
    delta: WorkspaceDelta,
  ): Promise<void> {
    for (const peerId of this.transport.listOnlinePeers()) {
      if (peerId === sourcePeerId) continue
      if (this.store.isRevoked(peerId)) continue
      const filtered = this.filterDeltaForPeer(peerId, delta)
      if (filtered === null) continue
      await this.transport.send(peerId, {
        type: 'sync.delta',
        workspaceId: this.store.workspaceId,
        delta: filtered,
      })
    }
  }
}
