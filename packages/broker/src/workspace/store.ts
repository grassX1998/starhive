import { randomBytes } from 'node:crypto'
import { join } from 'node:path'

import {
  MAX_CLOCK_DRIFT_MS,
  compareHlc,
  workspaceSnapshotSchema,
  type BlobRef,
  type Hlc,
  type Ns1State,
  type Ns2BucketName,
  type Ns2Entry,
  type Ns3State,
  type PeerPresenceData,
  type SignedJoinRequest,
  type SignedMemberRecord,
  type SignedPeerPresence,
  type SignedRevokeRecord,
  type SyncDigests,
  type SyncNamespace,
  type WorkspaceDelta,
  type WorkspaceSnapshot,
} from '@starhive/protocol'

import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { WorkspaceBlobStore } from './blobStore.js'
import { sha256Hex } from './canonical.js'
import type { DeviceIdentity, KeyPairB64 } from './crypto.js'
import { HlcClock } from './hlc.js'
import { buildInitialRootSnapshot, buildSignedJoinRequest } from './storeBootstrap.js'
import {
  WorkspaceStoreError,
  applyRecoveryRootMutation,
  buildDeletedNs2Entry,
  buildPlainNs2Entry,
  buildSignedPresence,
  decodeAndVerifyRecoveryRoot,
  executeAcceptJoinRequest,
  executeAdvanceGcFloor,
  executeApproveDevice,
  executeRejectJoinRequest,
  executeRevokeDevice,
  filterActiveJoinRequests,
  readSnapshotFromStateDir,
  resolveEffectiveRole,
  type ApproveDeviceInput,
  type EffectiveRole,
  type GovernanceRuntimeContext,
  type InitRootWorkspaceInput,
  type RecoverFromPhraseInput,
  type WorkspaceStoreOptions,
} from './storeGovernance.js'
import {
  applyWorkspaceSnapshotReset,
  buildNamespaceKeyEpochs,
  buildNamespaceKeyIndex,
  compactExpiredTombstones,
  computeNs2BucketDigests,
  computeWorkspaceDigests,
  exportNamespaceEntries,
  findMaxHlcInSnapshot,
  mergeWorkspaceDelta,
  type MergeResult,
  type WorkspaceStateBuckets,
} from './storeMerge.js'
import {
  buildSealedSecretEntry,
  listActiveSecretRecipients,
  unsealNs2Entry,
} from './storeSecrets.js'
import { verifyNs1StateIntegrity } from './storeVerify.js'

export { WorkspaceStoreError } from './storeGovernance.js'
export type {
  ApproveDeviceInput,
  EffectiveRole,
  InitRootWorkspaceInput,
  WorkspaceStoreOptions,
} from './storeGovernance.js'
export type { MergeResult } from './storeMerge.js'

/**
 * Zero-Hub Workspace 状态库与确定性 CRDT 合并引擎（NS1~NS4 + Blob-Before-Commit + Tombstone GC）。
 */
export class WorkspaceStore {
  readonly identity: DeviceIdentity
  readonly blobs: WorkspaceBlobStore
  private readonly now: () => number
  private readonly stateDir: string | null
  private readonly clock: HlcClock
  private rootPrivKey: string | undefined
  private ns1: Ns1State
  private ns2: Record<string, Ns2Entry>
  private ns3: Ns3State
  private ns4: Record<string, SignedPeerPresence>
  private lastSyncedHlc: Hlc
  /** 本地生成的有效邀请码哈希 -> 过期时间戳（ms）。 */
  private readonly localInvites = new Map<string, number>()

  constructor(options: WorkspaceStoreOptions) {
    this.identity = options.identity
    this.rootPrivKey = options.rootPrivKey
    this.stateDir = options.stateDir ?? null
    this.now = options.now ?? (() => Date.now())
    this.blobs =
      options.blobStore ??
      new WorkspaceBlobStore(
        this.stateDir !== null ? join(this.stateDir, 'blobs') : undefined,
      )

    const parsed = workspaceSnapshotSchema.parse(options.snapshot)
    if (!verifyNs1StateIntegrity(parsed.ns1, parsed.ns1.workspaceId)) {
      throw new WorkspaceStoreError('INVALID_SNAPSHOT', 'NS1 integrity check failed')
    }
    this.ns1 = structuredClone(parsed.ns1)
    this.ns2 = structuredClone(parsed.ns2)
    this.ns3 = structuredClone(parsed.ns3)
    this.ns4 = structuredClone(parsed.ns4)

    const initialMax = findMaxHlcInSnapshot(parsed)
    this.clock = new HlcClock({
      nodeId: this.identity.deviceId,
      initial: initialMax,
      now: this.now,
      maxDriftMs: options.maxClockDriftMs ?? MAX_CLOCK_DRIFT_MS,
    })
    this.lastSyncedHlc = options.lastSyncedHlc ?? initialMax
    this.persistIfEnabled()
  }

  /** 第一台设备初始化新 Workspace，自动成为 Root Trusted，返回 store 与 24 词 Recovery Phrase。 */
  static initRoot(input: InitRootWorkspaceInput): {
    store: WorkspaceStore
    recoveryPhrase: string
    rootKey: KeyPairB64
  } {
    const nowFn = input.now ?? (() => Date.now())
    const { snapshot, recoveryPhrase, rootKey } = buildInitialRootSnapshot({
      identity: input.identity,
      label: input.label,
      ...(input.webPassphrase !== undefined ? { webPassphrase: input.webPassphrase } : {}),
      ...(input.webAuthVerifier !== undefined ? { webAuthVerifier: input.webAuthVerifier } : {}),
      now: nowFn,
    })
    const store = new WorkspaceStore({
      identity: input.identity,
      snapshot,
      rootPrivKey: rootKey.privKey,
      ...(input.stateDir !== undefined ? { stateDir: input.stateDir } : {}),
      now: nowFn,
      ...(input.maxClockDriftMs !== undefined ? { maxClockDriftMs: input.maxClockDriftMs } : {}),
    })
    return { store, recoveryPhrase, rootKey }
  }

  /** 灾难恢复：凭 24 词 Recovery Phrase + 在线快照重建 Root 权限并可选吊销旧 Root。 */
  static recoverFromPhrase(input: RecoverFromPhraseInput): {
    store: WorkspaceStore
    delta: WorkspaceDelta
  } {
    const rootPrivKey = decodeAndVerifyRecoveryRoot(
      input.recoveryPhrase,
      input.existingSnapshot.ns1.workspaceId,
    )
    if (rootPrivKey === null) {
      throw new WorkspaceStoreError(
        'RECOVERY_KEY_MISMATCH',
        'Recovery phrase does not match target workspaceId',
      )
    }
    const store = new WorkspaceStore({
      identity: input.newIdentity,
      snapshot: input.existingSnapshot,
      rootPrivKey,
      ...(input.stateDir !== undefined ? { stateDir: input.stateDir } : {}),
      ...(input.blobStore !== undefined ? { blobStore: input.blobStore } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
      ...(input.maxClockDriftMs !== undefined ? { maxClockDriftMs: input.maxClockDriftMs } : {}),
    })
    const delta = applyRecoveryRootMutation({
      workspaceId: store.workspaceId,
      ns1: store.ns1,
      newIdentity: input.newIdentity,
      label: input.label,
      nowIso: new Date(Math.floor(store.now())).toISOString(),
      rootPrivKey,
      tick: () => store.clock.tick(),
      ...(input.revokeLostDeviceId !== undefined
        ? {
            revokeLost: () =>
              store.revokeDevice({
                deviceId: input.revokeLostDeviceId!,
                reason: input.revokeReason ?? 'root_device_lost_recovery',
              }),
          }
        : {}),
    })
    store.touchSyncedHlc(store.clock.current())
    store.persistIfEnabled()
    return { store, delta }
  }

  /** 从磁盘目录恢复持久化快照。 */
  static loadFromDir(options: {
    identity: DeviceIdentity
    stateDir: string
    rootPrivKey?: string
    now?: () => number
    maxClockDriftMs?: number
  }): WorkspaceStore {
    const snapshot = readSnapshotFromStateDir(options.stateDir)
    if (snapshot === null) {
      throw new WorkspaceStoreError(
        'SNAPSHOT_NOT_FOUND',
        `Missing workspace snapshot at ${join(options.stateDir, 'snapshot.json')}`,
      )
    }
    return new WorkspaceStore({
      identity: options.identity,
      snapshot,
      ...(options.rootPrivKey !== undefined ? { rootPrivKey: options.rootPrivKey } : {}),
      stateDir: options.stateDir,
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.maxClockDriftMs !== undefined ? { maxClockDriftMs: options.maxClockDriftMs } : {}),
    })
  }

  // -------------------------------------------------------------------------
  // 基础查询与权限判定
  // -------------------------------------------------------------------------

  get workspaceId(): string { return this.ns1.workspaceId }
  get configEpoch(): number { return this.ns1.checkpoint.data.epoch }
  get gcFloorHlc(): Hlc { return this.ns1.gcFloor.data.floorHlc }
  getLastSyncedHlc(): Hlc { return this.lastSyncedHlc }
  setLastSyncedHlcForTest(hlc: Hlc): void { this.lastSyncedHlc = hlc }
  getRole(deviceId: string): EffectiveRole { return resolveEffectiveRole(this.ns1, deviceId) }
  isRevoked(deviceId: string): boolean { return this.ns1.revoked[deviceId] !== undefined }
  isSelfTrusted(): boolean { return this.isTrusted(this.identity.deviceId) || this.rootPrivKey !== undefined }
  isSelfRoot(): boolean { return this.rootPrivKey !== undefined }

  isMember(deviceId: string): boolean {
    const role = this.getRole(deviceId)
    return role === 'root' || role === 'trusted' || role === 'untrusted'
  }

  isTrusted(deviceId: string): boolean {
    const role = this.getRole(deviceId)
    return role === 'root' || role === 'trusted'
  }

  /** 去 CA 化 mTLS 握手核心白名单核验。 */
  verifyPeerTlsIdentity(deviceId: string, peerSignPubKeyB64: string): boolean {
    if (this.isRevoked(deviceId)) return false
    const member = this.ns1.members[deviceId]
    return member !== undefined && member.data.signPubKey === peerSignPubKeyB64
  }

  getSnapshot(): WorkspaceSnapshot {
    return structuredClone({ version: 1, ns1: this.ns1, ns2: this.ns2, ns3: this.ns3, ns4: this.ns4 })
  }

  getNs1(): Ns1State { return structuredClone(this.ns1) }
  listPendingJoinRequests(): SignedJoinRequest[] {
    return filterActiveJoinRequests(this.ns1, this.ns3, Math.floor(this.now()))
  }

  getNs2Entry(key: string): Ns2Entry | undefined {
    const entry = this.ns2[key]
    return entry === undefined ? undefined : structuredClone(entry)
  }

  listActiveNs2Keys(): string[] {
    return Object.values(this.ns2).filter(e => !e.data.deleted).map(e => e.data.key).sort()
  }

  getConfigValue<T = unknown>(key: string): T | undefined {
    const entry = this.ns2[key]
    if (entry === undefined || entry.data.deleted || entry.data.mode !== 'plain') return undefined
    return structuredClone(entry.data.plainValue) as T
  }

  /** 使用本机 X25519 私钥解封指定 Secret（未授权、已删除或被篡改返回 undefined）。 */
  readSecret(secretId: string): string | undefined {
    const key = secretId.startsWith('secret:') ? secretId : `secret:${secretId}`
    const entry = this.ns2[key]
    if (entry === undefined || entry.data.deleted) return undefined
    return unsealNs2Entry(this.workspaceId, this.identity, entry) ?? undefined
  }

  getPeerPresence(deviceId: string): SignedPeerPresence | undefined {
    const p = this.ns4[deviceId]
    return p === undefined ? undefined : structuredClone(p)
  }

  // -------------------------------------------------------------------------
  // Trusted 写操作与成员治理
  // -------------------------------------------------------------------------

  private assertTrustedSigner(): string {
    if (this.isTrusted(this.identity.deviceId)) return this.identity.sign.privKey
    if (this.rootPrivKey !== undefined) return this.rootPrivKey
    throw new WorkspaceStoreError(
      'TRUSTED_DEVICE_REQUIRED',
      'Only a Trusted device can mutate Workspace membership or authoritative config',
    )
  }

  private assertRootSigner(): string {
    if (this.rootPrivKey === undefined) {
      throw new WorkspaceStoreError(
        'ROOT_KEY_REQUIRED',
        'This operation requires the WorkspaceRootKey on a Root device',
      )
    }
    return this.rootPrivKey
  }

  private governanceContext(): GovernanceRuntimeContext {
    return {
      workspaceId: this.workspaceId,
      identity: this.identity,
      ns1: this.ns1,
      ns2: this.ns2,
      ns3: this.ns3,
      nowMs: this.now,
      tick: () => this.clock.tick(),
      isRevoked: id => this.isRevoked(id),
      putSecret: (secretId, plaintext, targetDeviceIds) =>
        this.putSecret(secretId, plaintext, targetDeviceIds),
    }
  }

  /** 写入/更新明文权威配置（NS2 `mode: 'plain'`），可选携带内容寻址 Blobs。 */
  putConfig(
    key: string,
    value: unknown,
    blobs?: readonly (string | Buffer)[],
  ): { entry: Ns2Entry; delta: WorkspaceDelta } {
    const signingKey = this.assertTrustedSigner()
    const blobRefs: BlobRef[] = blobs !== undefined ? blobs.map(c => this.blobs.put(c)) : []
    const hlc = this.clock.tick()
    const entry = buildPlainNs2Entry({
      workspaceId: this.workspaceId,
      key,
      value,
      blobRefs,
      epoch: this.configEpoch,
      hlc,
      signerDeviceId: this.identity.deviceId,
      signingKey,
    })
    this.ns2[key] = entry
    this.touchSyncedHlc(hlc)
    this.persistIfEnabled()
    return { entry: structuredClone(entry), delta: { ns2: [structuredClone(entry)] } }
  }

  /** 删除权威配置或 Secret（写入 Tombstone，保留 90 天防离线复活）。 */
  deleteConfig(key: string): { entry: Ns2Entry; delta: WorkspaceDelta } {
    const signingKey = this.assertTrustedSigner()
    const prev = this.ns2[key]
    const hlc = this.clock.tick()
    const entry = buildDeletedNs2Entry({
      workspaceId: this.workspaceId,
      key,
      mode: prev?.data.mode ?? (key.startsWith('secret:') ? 'sealed' : 'plain'),
      epoch: this.configEpoch,
      hlc,
      signerDeviceId: this.identity.deviceId,
      signingKey,
    })
    this.ns2[key] = entry
    this.touchSyncedHlc(hlc)
    this.persistIfEnabled()
    return { entry: structuredClone(entry), delta: { ns2: [structuredClone(entry)] } }
  }

  /** 写入/轮换加密 Secret（按设备 X25519 公钥封装 + Trusted Ed25519 签名）。 */
  putSecret(
    secretId: string,
    plaintext: string,
    targetDeviceIds?: readonly string[],
  ): { entry: Ns2Entry; delta: WorkspaceDelta } {
    const privKey = this.assertTrustedSigner()
    const hlc = this.clock.tick()
    const recipients = listActiveSecretRecipients(
      this.ns1,
      id => this.isTrusted(id),
      targetDeviceIds,
    )
    const { key, entry } = buildSealedSecretEntry({
      workspaceId: this.workspaceId,
      secretId,
      plaintext,
      epoch: this.configEpoch,
      hlc,
      signerDeviceId: this.identity.deviceId,
      signingKey: privKey,
      recipients,
    })
    this.ns2[key] = entry
    this.touchSyncedHlc(hlc)
    this.persistIfEnabled()
    return { entry: structuredClone(entry), delta: { ns2: [structuredClone(entry)] } }
  }

  /** 审批新设备加入 Workspace，并同事务自动 Re-wrap 授权范围内的活跃 Secrets。 */
  approveDevice(input: ApproveDeviceInput): {
    member: SignedMemberRecord
    delta: WorkspaceDelta
  } {
    if (this.isRevoked(input.deviceId)) {
      throw new WorkspaceStoreError(
        'DEVICE_REVOKED',
        `Cannot approve revoked deviceId ${input.deviceId}; generate a fresh device identity instead`,
      )
    }
    const existingMember = this.ns1.members[input.deviceId]
    const targetIsPrivileged =
      input.role === 'trusted' ||
      input.deviceId === this.ns1.rootDeviceId ||
      existingMember?.data.role === 'root' ||
      existingMember?.data.role === 'trusted' ||
      this.ns1.delegations[input.deviceId] !== undefined
    const keyChanged =
      existingMember !== undefined &&
      (input.signPubKey !== existingMember.data.signPubKey ||
        input.boxPubKey !== existingMember.data.boxPubKey)
    const signingKey =
      targetIsPrivileged || keyChanged ? this.assertRootSigner() : this.assertTrustedSigner()
    const result = executeApproveDevice(this.governanceContext(), input, signingKey)
    this.touchSyncedHlc(result.member.data.hlc)
    this.persistIfEnabled()
    return result
  }

  /** 吊销设备；特权设备吊销触发 ConfigCheckpoint 清场，全部吊销自动轮换相关 Secrets。 */
  revokeDevice(input: {
    deviceId: string
    reason?: string
  }): { revoke: SignedRevokeRecord; delta: WorkspaceDelta } {
    const targetMember = this.ns1.members[input.deviceId]
    const targetIsPrivileged =
      targetMember?.data.role === 'root' ||
      targetMember?.data.role === 'trusted' ||
      this.ns1.delegations[input.deviceId] !== undefined
    const signingKey = targetIsPrivileged ? this.assertRootSigner() : this.assertTrustedSigner()
    const result = executeRevokeDevice(
      this.governanceContext(),
      input,
      targetIsPrivileged,
      signingKey,
    )
    this.touchSyncedHlc(this.clock.current())
    this.persistIfEnabled()
    return result
  }

  /** Root 推进 Tombstone GC 基准线并清理早于 floorHlc 的已删除条目。 */
  advanceGcFloor(floorHlc: Hlc): WorkspaceDelta {
    const rootKey = this.assertRootSigner()
    const res = executeAdvanceGcFloor(this.governanceContext(), floorHlc, rootKey)
    if (res === null) return {}
    compactExpiredTombstones(this.buckets)
    this.touchSyncedHlc(res.hlc)
    this.persistIfEnabled()
    return res.delta
  }

  // -------------------------------------------------------------------------
  // NS3 配对申请与 NS4 自声明 Presence
  // -------------------------------------------------------------------------

  /** 生成一次性邀请码（任意已入域节点均可生成，仅赋予提交入域申请资格，不含审批权）。 */
  issueInviteCode(ttlMs = 60 * 60 * 1000): { inviteCode: string; inviteHash: string; expiresAt: string } {
    if (!this.isMember(this.identity.deviceId)) {
      throw new WorkspaceStoreError('NOT_A_MEMBER', 'Only active members can issue invite codes')
    }
    const inviteCode = randomBytes(16).toString('base64url')
    const inviteHash = sha256Hex(inviteCode)
    const exp = Math.floor(this.now()) + ttlMs
    this.localInvites.set(inviteHash, exp)
    return { inviteCode, inviteHash, expiresAt: new Date(exp).toISOString() }
  }

  /** 未入域新设备静态构造自签名的 JoinRequest。 */
  static createJoinRequest(input: {
    identity: DeviceIdentity
    workspaceId: string
    inviteCode: string
    hostname: string
    os: string
    arch: string
    nowMs?: number
    ttlMs?: number
  }): SignedJoinRequest {
    return buildSignedJoinRequest(input)
  }

  /** 受理来自新设备的 JoinRequest（核验一次性邀请码与队列容量后写入 NS3）。 */
  acceptJoinRequest(request: SignedJoinRequest): { delta: WorkspaceDelta } {
    const res = executeAcceptJoinRequest({
      workspaceId: this.workspaceId,
      ns3: this.ns3,
      localInvites: this.localInvites,
      request,
      nowMs: Math.floor(this.now()),
      isKnownDevice: id => this.isMember(id) || this.isRevoked(id),
    })
    if (!res.ok) throw new WorkspaceStoreError(res.code, res.message)
    this.persistIfEnabled()
    return { delta: res.delta }
  }

  rejectJoinRequest(requestId: string, reason?: string): { delta: WorkspaceDelta } {
    const signingKey = this.assertTrustedSigner()
    const hlc = this.clock.tick()
    const delta = executeRejectJoinRequest({
      workspaceId: this.workspaceId,
      identity: this.identity,
      ns3: this.ns3,
      requestId,
      ...(reason !== undefined ? { reason } : {}),
      nowMs: Math.floor(this.now()),
      hlc,
      signingKey,
    })
    this.touchSyncedHlc(hlc)
    this.persistIfEnabled()
    return { delta }
  }

  /** 更新本机自声明路由信息（NS4，仅设备本人可签）。 */
  updateSelfPresence(
    info: Omit<PeerPresenceData, 'workspaceId' | 'deviceId' | 'hlc'>,
  ): { presence: SignedPeerPresence; delta: WorkspaceDelta } {
    if (!this.isMember(this.identity.deviceId)) {
      throw new WorkspaceStoreError('NOT_A_MEMBER', 'Device is not an active workspace member')
    }
    const hlc = this.clock.tick()
    const presence = buildSignedPresence({
      workspaceId: this.workspaceId,
      identity: this.identity,
      info,
      hlc,
    })
    this.ns4[this.identity.deviceId] = presence
    this.touchSyncedHlc(hlc)
    this.persistIfEnabled()
    return { presence: structuredClone(presence), delta: { ns4: [structuredClone(presence)] } }
  }

  private get buckets(): WorkspaceStateBuckets {
    return { ns1: this.ns1, ns2: this.ns2, ns3: this.ns3, ns4: this.ns4 }
  }

  private applyBuckets(next: WorkspaceStateBuckets): void {
    this.ns1 = next.ns1
    this.ns2 = next.ns2
    this.ns3 = next.ns3
    this.ns4 = next.ns4
  }

  // -------------------------------------------------------------------------
  // 确定性合并状态机与 Anti-Entropy 摘要（委托至 storeMerge.ts）
  // -------------------------------------------------------------------------

  mergeDelta(delta: WorkspaceDelta): MergeResult {
    const state = this.buckets
    const res = mergeWorkspaceDelta({
      state,
      delta,
      clock: this.clock,
      blobs: this.blobs,
      nowMs: Math.floor(this.now()),
    })
    this.applyBuckets(state)
    if (res.hasChanges) {
      this.touchSyncedHlc(this.clock.current())
      this.persistIfEnabled()
    }
    return res
  }

  /** 超长离线后的全量快照重置（严格校验全部签名与 Blob 完整性）。 */
  applySnapshotReset(snapshot: WorkspaceSnapshot): {
    applied: boolean
    missingBlobs: string[]
    kickedDevices: string[]
  } {
    const state = this.buckets
    const res = applyWorkspaceSnapshotReset({
      state,
      snapshot,
      blobs: this.blobs,
      nowMs: Math.floor(this.now()),
    })
    if (!res.ok) {
      throw new WorkspaceStoreError('INVALID_SNAPSHOT', res.reason)
    }
    if (!res.applied) {
      return { applied: false, missingBlobs: res.missingBlobs, kickedDevices: [] }
    }
    this.applyBuckets(state)
    this.clock.fastForward(res.maxHlc)
    this.lastSyncedHlc = res.maxHlc
    this.persistIfEnabled()
    return { applied: true, missingBlobs: [], kickedDevices: res.kickedDevices }
  }

  getDigests(): SyncDigests {
    return computeWorkspaceDigests(this.buckets)
  }

  getNs2BucketDigests(): Record<Ns2BucketName, string> {
    return computeNs2BucketDigests(this.ns2)
  }

  getKeyIndex(namespace: SyncNamespace, buckets?: readonly Ns2BucketName[]): Record<string, Hlc> {
    return buildNamespaceKeyIndex(this.buckets, namespace, buckets)
  }

  getKeyEpochs(namespace: SyncNamespace, buckets?: readonly Ns2BucketName[]): Record<string, number> {
    return buildNamespaceKeyEpochs(this.buckets, namespace, buckets)
  }

  exportEntriesByKeys(namespace: SyncNamespace, keys: readonly string[]): WorkspaceDelta {
    return exportNamespaceEntries(this.buckets, namespace, keys)
  }

  private touchSyncedHlc(hlc: Hlc): void {
    if (compareHlc(hlc, this.lastSyncedHlc) > 0) {
      this.lastSyncedHlc = hlc
    }
  }

  private persistIfEnabled(): void {
    if (this.stateDir === null) return
    atomicWriteJsonSync(join(this.stateDir, 'snapshot.json'), this.getSnapshot(), 0o600)
  }
}
