import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

import {
  MAX_CLOCK_DRIFT_MS,
  MAX_PENDING_JOIN_REQUESTS,
  WORKSPACE_DOMAIN_SEP,
  compareHlc,
  workspaceSnapshotSchema,
  type AdminAuthVerifier,
  type BlobRef,
  type Hlc,
  type Ns1Delta,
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
  type WorkspaceRole,
  type WorkspaceSnapshot,
} from '@starhive/protocol'

import { WorkspaceBlobStore } from './blobStore.js'
import { sha256Hex } from './canonical.js'
import {
  decodeRecoveryPhrase,
  deriveWorkspaceId,
  sealSecretPayload,
  signCanonical,
  unsealSecretPayload,
  type DeviceIdentity,
  type KeyPairB64,
  type SecretRecipient,
} from './crypto.js'
import { HlcClock } from './hlc.js'
import {
  buildApprovedMemberRecords,
  buildInitialRootSnapshot,
  buildRecoveryRootRecords,
  buildSignedJoinRequest,
} from './storeBootstrap.js'
import {
  applyWorkspaceSnapshotReset,
  buildNamespaceKeyIndex,
  compactExpiredTombstones,
  computeNs2BucketDigests,
  computeWorkspaceDigests,
  exportNamespaceEntries,
  findMaxHlcInSnapshot,
  mergeWorkspaceDelta,
  pruneExpiredRequests,
  type MergeResult,
  type WorkspaceStateBuckets,
} from './storeMerge.js'
import {
  getActiveTrustedSignPubKey,
  verifyJoinRequest,
  verifyNs1StateIntegrity,
} from './storeVerify.js'

export type { MergeResult } from './storeMerge.js'

export class WorkspaceStoreError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'WorkspaceStoreError'
    this.code = code
  }
}

export interface WorkspaceStoreOptions {
  identity: DeviceIdentity
  snapshot: WorkspaceSnapshot
  /** 仅 Root Trusted 设备持有 WorkspaceRootKey 私钥；普通 Trusted 与 Untrusted 为 undefined。 */
  rootPrivKey?: string
  /** 可选磁盘持久化目录（`<root>/state/workspace`）；缺省纯内存模式。 */
  stateDir?: string
  blobStore?: WorkspaceBlobStore
  now?: () => number
  maxClockDriftMs?: number
  lastSyncedHlc?: Hlc
}

export type EffectiveRole = WorkspaceRole | 'revoked' | 'unknown'

export interface ApproveDeviceInput {
  deviceId: string
  signPubKey: string
  boxPubKey: string
  role: 'trusted' | 'untrusted'
  label: string
  /** 授权给新设备解密的 secret key 列表（如 ['secret:model']）；缺省授权全部当前未删除 secrets。 */
  grantSecretKeys?: readonly string[]
}

export interface InitRootWorkspaceInput {
  identity: DeviceIdentity
  label: string
  webPassphrase?: string
  webAuthVerifier?: AdminAuthVerifier
  stateDir?: string
  now?: () => number
  maxClockDriftMs?: number
}

function atomicWriteJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, filePath)
}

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

  /**
   * 灾难恢复：唯一 Root 设备损毁后，新设备凭 24 词 Recovery Phrase + 任意在线 Untrusted 节点同步来的快照，
   * 重建 WorkspaceRootKey 权限、将自己签发为新 Root、吊销丢失的旧 Root 并签发新 ConfigCheckpoint 清场。
   */
  static recoverFromPhrase(input: {
    recoveryPhrase: string
    newIdentity: DeviceIdentity
    label: string
    existingSnapshot: WorkspaceSnapshot
    revokeLostDeviceId?: string
    revokeReason?: string
    stateDir?: string
    blobStore?: WorkspaceBlobStore
    now?: () => number
    maxClockDriftMs?: number
  }): { store: WorkspaceStore; delta: WorkspaceDelta } {
    const { rootKey } = decodeRecoveryPhrase(input.recoveryPhrase)
    const derivedWsId = deriveWorkspaceId(rootKey.pubKey)
    if (derivedWsId !== input.existingSnapshot.ns1.workspaceId) {
      throw new WorkspaceStoreError(
        'RECOVERY_KEY_MISMATCH',
        'Recovery phrase does not match target workspaceId',
      )
    }
    const store = new WorkspaceStore({
      identity: input.newIdentity,
      snapshot: input.existingSnapshot,
      rootPrivKey: rootKey.privKey,
      ...(input.stateDir !== undefined ? { stateDir: input.stateDir } : {}),
      ...(input.blobStore !== undefined ? { blobStore: input.blobStore } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
      ...(input.maxClockDriftMs !== undefined ? { maxClockDriftMs: input.maxClockDriftMs } : {}),
    })

    const { delegation, member } = buildRecoveryRootRecords({
      workspaceId: store.workspaceId,
      newIdentity: input.newIdentity,
      label: input.label,
      certEpoch: store.ns1.checkpoint.data.epoch + 1,
      nowIso: new Date(Math.floor(store.now())).toISOString(),
      rootPrivKey: rootKey.privKey,
      tick: () => store.clock.tick(),
    })
    store.ns1.delegations[input.newIdentity.deviceId] = delegation
    store.ns1.members[input.newIdentity.deviceId] = member

    const ns1Delta: Ns1Delta = {
      delegations: [delegation],
      members: [member],
    }
    const delta: WorkspaceDelta = { ns1: ns1Delta }

    if (input.revokeLostDeviceId !== undefined) {
      const revoked = store.revokeDevice({
        deviceId: input.revokeLostDeviceId,
        reason: input.revokeReason ?? 'root_device_lost_recovery',
      })
      if (revoked.delta.ns1?.revoked !== undefined) {
        ns1Delta.revoked = [...(ns1Delta.revoked ?? []), ...revoked.delta.ns1.revoked]
      }
      if (revoked.delta.ns1?.checkpoint !== undefined) {
        ns1Delta.checkpoint = revoked.delta.ns1.checkpoint
      }
      if (revoked.delta.ns1?.members !== undefined) {
        const byId = new Map<string, SignedMemberRecord>()
        for (const m of ns1Delta.members ?? []) byId.set(m.data.deviceId, m)
        for (const m of revoked.delta.ns1.members) byId.set(m.data.deviceId, m)
        ns1Delta.members = [...byId.values()]
      }
      if (revoked.delta.ns1?.webAuth !== undefined) {
        ns1Delta.webAuth = revoked.delta.ns1.webAuth
      }
      if (revoked.delta.ns2 !== undefined && revoked.delta.ns2.length > 0) {
        delta.ns2 = revoked.delta.ns2
      }
    }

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
    const file = join(options.stateDir, 'snapshot.json')
    if (!existsSync(file)) {
      throw new WorkspaceStoreError('SNAPSHOT_NOT_FOUND', `Missing workspace snapshot at ${file}`)
    }
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
    const snapshot = workspaceSnapshotSchema.parse(raw)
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

  get workspaceId(): string {
    return this.ns1.workspaceId
  }

  get configEpoch(): number {
    return this.ns1.checkpoint.data.epoch
  }

  get gcFloorHlc(): Hlc {
    return this.ns1.gcFloor.data.floorHlc
  }

  getLastSyncedHlc(): Hlc {
    return this.lastSyncedHlc
  }

  setLastSyncedHlcForTest(hlc: Hlc): void {
    this.lastSyncedHlc = hlc
  }

  getRole(deviceId: string): EffectiveRole {
    if (this.ns1.revoked[deviceId] !== undefined) return 'revoked'
    const member = this.ns1.members[deviceId]
    if (member === undefined) return 'unknown'
    if (member.data.role === 'root' || member.data.role === 'trusted') {
      return getActiveTrustedSignPubKey(this.ns1, deviceId) !== undefined
        ? member.data.role
        : 'untrusted'
    }
    return 'untrusted'
  }

  isMember(deviceId: string): boolean {
    const role = this.getRole(deviceId)
    return role === 'root' || role === 'trusted' || role === 'untrusted'
  }

  isRevoked(deviceId: string): boolean {
    return this.ns1.revoked[deviceId] !== undefined
  }

  isTrusted(deviceId: string): boolean {
    const role = this.getRole(deviceId)
    return role === 'root' || role === 'trusted'
  }

  isSelfTrusted(): boolean {
    return this.isTrusted(this.identity.deviceId) || this.rootPrivKey !== undefined
  }

  isSelfRoot(): boolean {
    return this.rootPrivKey !== undefined
  }

  /** 去 CA 化 mTLS 握手核心白名单核验。 */
  verifyPeerTlsIdentity(deviceId: string, peerSignPubKeyB64: string): boolean {
    if (this.isRevoked(deviceId)) return false
    const member = this.ns1.members[deviceId]
    if (member === undefined) return false
    return member.data.signPubKey === peerSignPubKeyB64
  }

  getSnapshot(): WorkspaceSnapshot {
    return structuredClone({
      version: 1,
      ns1: this.ns1,
      ns2: this.ns2,
      ns3: this.ns3,
      ns4: this.ns4,
    })
  }

  getNs1(): Ns1State {
    return structuredClone(this.ns1)
  }

  getNs2Entry(key: string): Ns2Entry | undefined {
    const entry = this.ns2[key]
    return entry === undefined ? undefined : structuredClone(entry)
  }

  listActiveNs2Keys(): string[] {
    return Object.values(this.ns2)
      .filter(e => !e.data.deleted)
      .map(e => e.data.key)
      .sort()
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
    return this.unsealEntry(entry) ?? undefined
  }

  listPendingJoinRequests(): SignedJoinRequest[] {
    const nowMs = Math.floor(this.now())
    return Object.values(this.ns3.requests)
      .filter(
        req =>
          Date.parse(req.data.expiresAt) > nowMs &&
          this.ns3.rejected[req.data.requestId] === undefined &&
          this.ns1.members[req.data.deviceId] === undefined &&
          this.ns1.revoked[req.data.deviceId] === undefined,
      )
      .map(r => structuredClone(r))
  }

  getPeerPresence(deviceId: string): SignedPeerPresence | undefined {
    const p = this.ns4[deviceId]
    return p === undefined ? undefined : structuredClone(p)
  }

  // -------------------------------------------------------------------------
  // Trusted 写操作（严格单向门控）
  // -------------------------------------------------------------------------

  private assertTrustedSigner(): string {
    if (this.isTrusted(this.identity.deviceId)) {
      return this.identity.sign.privKey
    }
    if (this.rootPrivKey !== undefined) {
      return this.rootPrivKey
    }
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

  private listActiveRecipients(targetDeviceIds?: readonly string[]): SecretRecipient[] {
    const targetSet = targetDeviceIds === undefined ? null : new Set(targetDeviceIds)
    const recipients: SecretRecipient[] = []
    for (const member of Object.values(this.ns1.members)) {
      const id = member.data.deviceId
      if (this.isRevoked(id)) continue
      // 所有未吊销 Trusted 设备始终包含在封装列表内，确保任意 Trusted 都能后续 Re-wrap。
      const mustInclude = this.isTrusted(id)
      if (mustInclude || targetSet === null || targetSet.has(id)) {
        recipients.push({ deviceId: id, boxPubKey: member.data.boxPubKey })
      }
    }
    return recipients
  }

  /** 写入/更新明文权威配置（NS2 `mode: 'plain'`），可选携带内容寻址 Blobs。 */
  putConfig(
    key: string,
    value: unknown,
    blobs?: readonly (string | Buffer)[],
  ): { entry: Ns2Entry; delta: WorkspaceDelta } {
    const privKey = this.assertTrustedSigner()
    const blobRefs: BlobRef[] = []
    if (blobs !== undefined) {
      for (const content of blobs) {
        blobRefs.push(this.blobs.put(content))
      }
    }
    const data = {
      workspaceId: this.workspaceId,
      key,
      epoch: this.configEpoch,
      hlc: this.clock.tick(),
      deleted: false,
      mode: 'plain' as const,
      plainValue: structuredClone(value),
      ...(blobRefs.length > 0 ? { blobRefs } : {}),
    }
    const entry: Ns2Entry = {
      data,
      signerDeviceId: this.identity.deviceId,
      signature: signCanonical(WORKSPACE_DOMAIN_SEP.ns2Entry, data, privKey),
    }
    this.ns2[key] = entry
    this.touchSyncedHlc(data.hlc)
    this.persistIfEnabled()
    return { entry: structuredClone(entry), delta: { ns2: [structuredClone(entry)] } }
  }

  /** 删除权威配置或 Secret（写入 Tombstone，保留 90 天防离线复活）。 */
  deleteConfig(key: string): { entry: Ns2Entry; delta: WorkspaceDelta } {
    const privKey = this.assertTrustedSigner()
    const prev = this.ns2[key]
    const mode = prev?.data.mode ?? (key.startsWith('secret:') ? 'sealed' : 'plain')
    const data = {
      workspaceId: this.workspaceId,
      key,
      epoch: this.configEpoch,
      hlc: this.clock.tick(),
      deleted: true,
      mode,
    }
    const entry: Ns2Entry = {
      data,
      signerDeviceId: this.identity.deviceId,
      signature: signCanonical(WORKSPACE_DOMAIN_SEP.ns2Entry, data, privKey),
    }
    this.ns2[key] = entry
    this.touchSyncedHlc(data.hlc)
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
    const key = secretId.startsWith('secret:') ? secretId : `secret:${secretId}`
    const hlc = this.clock.tick()
    const epoch = this.configEpoch
    const recipients = this.listActiveRecipients(targetDeviceIds)
    const sealed = sealSecretPayload({
      workspaceId: this.workspaceId,
      key,
      hlc,
      epoch,
      plaintext,
      recipients,
    })
    const data = {
      workspaceId: this.workspaceId,
      key,
      epoch,
      hlc,
      deleted: false,
      mode: 'sealed' as const,
      sealed,
    }
    const entry: Ns2Entry = {
      data,
      signerDeviceId: this.identity.deviceId,
      signature: signCanonical(WORKSPACE_DOMAIN_SEP.ns2Entry, data, privKey),
    }
    this.ns2[key] = entry
    this.touchSyncedHlc(hlc)
    this.persistIfEnabled()
    return { entry: structuredClone(entry), delta: { ns2: [structuredClone(entry)] } }
  }

  /**
   * 审批新设备加入 Workspace：
   * - 审批为 Trusted 必须持有 WorkspaceRootKey（同时签发 TrustedDelegationCert）；
   * - 审批为 Untrusted 可由任意有效 Trusted 签发；
   * - 同事务自动为新设备 Re-wrap 授权范围内的全部活跃 Secrets。
   */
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
    const nowIso = new Date(Math.floor(this.now())).toISOString()
    const signingKey =
      input.role === 'trusted' ? this.assertRootSigner() : this.assertTrustedSigner()

    const ns1Delta: Ns1Delta = {}
    const { delegation, member } = buildApprovedMemberRecords({
      workspaceId: this.workspaceId,
      signerDeviceId: this.identity.deviceId,
      signingKey,
      certEpoch: this.configEpoch,
      nowIso,
      deviceId: input.deviceId,
      signPubKey: input.signPubKey,
      boxPubKey: input.boxPubKey,
      role: input.role,
      label: input.label,
      tick: () => this.clock.tick(),
    })
    if (delegation !== undefined) {
      this.ns1.delegations[input.deviceId] = delegation
      ns1Delta.delegations = [delegation]
    }
    this.ns1.members[input.deviceId] = member
    ns1Delta.members = [member]

    // 自动清理该设备的待审批申请。
    for (const [reqId, req] of Object.entries(this.ns3.requests)) {
      if (req.data.deviceId === input.deviceId) {
        delete this.ns3.requests[reqId]
      }
    }

    // 同事务为新设备自动 Re-wrap 授权的 Secrets。
    const rewrappedNs2: Ns2Entry[] = []
    const grantSet =
      input.grantSecretKeys === undefined
        ? null
        : new Set(input.grantSecretKeys.map(k => (k.startsWith('secret:') ? k : `secret:${k}`)))

    for (const entry of Object.values(this.ns2)) {
      if (entry.data.deleted || entry.data.mode !== 'sealed' || entry.data.sealed === undefined) {
        continue
      }
      if (input.role !== 'trusted' && grantSet !== null && !grantSet.has(entry.data.key)) {
        continue
      }
      const plain = this.unsealEntry(entry)
      if (plain === null) continue
      const existingRecipients = new Set(Object.keys(entry.data.sealed.sealedKeys))
      existingRecipients.add(input.deviceId)
      const { entry: updated } = this.putSecret(entry.data.key, plain, [...existingRecipients])
      rewrappedNs2.push(updated)
    }

    const delta: WorkspaceDelta = {
      ns1: ns1Delta,
      ...(rewrappedNs2.length > 0 ? { ns2: rewrappedNs2 } : {}),
    }
    this.touchSyncedHlc(member.data.hlc)
    this.persistIfEnabled()
    return { member: structuredClone(member), delta }
  }

  private unsealEntry(entry: Ns2Entry): string | null {
    if (entry.data.mode !== 'sealed' || entry.data.sealed === undefined) return null
    return unsealSecretPayload({
      workspaceId: this.workspaceId,
      key: entry.data.key,
      hlc: entry.data.hlc,
      epoch: entry.data.epoch,
      sealed: entry.data.sealed,
      deviceId: this.identity.deviceId,
      boxPrivKey: this.identity.box.privKey,
    })
  }

  private rotateSecretExcluding(entry: Ns2Entry, excludedId: string): Ns2Entry | null {
    if (entry.data.deleted || entry.data.sealed === undefined) return null
    const plain = this.unsealEntry(entry)
    if (plain === null) return null
    const remainingIds = Object.keys(entry.data.sealed.sealedKeys).filter(
      id => id !== excludedId && !this.isRevoked(id),
    )
    return this.putSecret(entry.data.key, plain, remainingIds).entry
  }

  /**
   * 吊销设备：
   * - 吊销 Root/Trusted 必须持有 WorkspaceRootKey，且自动推进 configEpoch + 签发 ConfigCheckpoint 清场；
   * - 吊销任意设备均自动轮换其曾有权解密的 Secrets（生成全新 CEK 并移除其 sealedKey，实现前向隔离）。
   */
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
    const nowIso = new Date(Math.floor(this.now())).toISOString()
    const revokeData = {
      workspaceId: this.workspaceId,
      deviceId: input.deviceId,
      revokedAt: nowIso,
      revokedBy: this.identity.deviceId,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      hlc: this.clock.tick(),
    }
    const revoke: SignedRevokeRecord = {
      data: revokeData,
      signerDeviceId: this.identity.deviceId,
      signature: signCanonical(WORKSPACE_DOMAIN_SEP.revoke, revokeData, signingKey),
    }
    this.ns1.revoked[input.deviceId] = revoke
    const ns1Delta: Ns1Delta = { revoked: [revoke] }
    const updatedNs2: Ns2Entry[] = []

    if (targetIsPrivileged) {
      const nextEpoch = this.configEpoch + 1
      const cpData = {
        workspaceId: this.workspaceId,
        epoch: nextEpoch,
        issuedAt: nowIso,
        reason: `revoke_privileged:${input.deviceId}`,
        hlc: this.clock.tick(),
      }
      const checkpoint = {
        data: cpData,
        signerDeviceId: this.identity.deviceId,
        signature: signCanonical(WORKSPACE_DOMAIN_SEP.checkpoint, cpData, signingKey),
      }
      this.ns1.checkpoint = checkpoint
      ns1Delta.checkpoint = checkpoint

      // Root 同步重签所有活跃成员与 webAuth，彻底剥离已吊销 Trusted 的历史信任依赖。
      const reattestedMembers: SignedMemberRecord[] = []
      for (const [id, mem] of Object.entries(this.ns1.members)) {
        if (this.isRevoked(id)) continue
        const reData = { ...mem.data, hlc: this.clock.tick() }
        const reMem: SignedMemberRecord = {
          data: reData,
          signerDeviceId: this.identity.deviceId,
          signature: signCanonical(WORKSPACE_DOMAIN_SEP.member, reData, signingKey),
        }
        this.ns1.members[id] = reMem
        reattestedMembers.push(reMem)
      }
      if (reattestedMembers.length > 0) ns1Delta.members = reattestedMembers

      const reWebAuthData = { ...this.ns1.webAuth.data, hlc: this.clock.tick() }
      const reWebAuth = {
        data: reWebAuthData,
        signerDeviceId: this.identity.deviceId,
        signature: signCanonical(WORKSPACE_DOMAIN_SEP.webAuth, reWebAuthData, signingKey),
      }
      this.ns1.webAuth = reWebAuth
      ns1Delta.webAuth = reWebAuth

      for (const entry of Object.values(this.ns2)) {
        if (entry.data.deleted || entry.data.mode === 'plain') {
          const reData = { ...entry.data, epoch: nextEpoch, hlc: this.clock.tick() }
          const reEntry: Ns2Entry = {
            data: reData,
            signerDeviceId: this.identity.deviceId,
            signature: signCanonical(WORKSPACE_DOMAIN_SEP.ns2Entry, reData, signingKey),
          }
          this.ns2[entry.data.key] = reEntry
          updatedNs2.push(reEntry)
        } else {
          const rotated = this.rotateSecretExcluding(entry, input.deviceId)
          if (rotated !== null) updatedNs2.push(rotated)
        }
      }
    } else {
      for (const entry of Object.values(this.ns2)) {
        if (entry.data.sealed?.sealedKeys[input.deviceId] === undefined) continue
        const rotated = this.rotateSecretExcluding(entry, input.deviceId)
        if (rotated !== null) updatedNs2.push(rotated)
      }
    }

    const delta: WorkspaceDelta = {
      ns1: ns1Delta,
      ...(updatedNs2.length > 0 ? { ns2: updatedNs2 } : {}),
    }
    this.touchSyncedHlc(this.clock.current())
    this.persistIfEnabled()
    return { revoke: structuredClone(revoke), delta }
  }

  /** Root 推进 Tombstone GC 基准线并清理早于 floorHlc 的已删除条目。 */
  advanceGcFloor(floorHlc: Hlc): WorkspaceDelta {
    const rootKey = this.assertRootSigner()
    if (compareHlc(floorHlc, this.ns1.gcFloor.data.floorHlc) <= 0) {
      return {}
    }
    const gcData = {
      workspaceId: this.workspaceId,
      floorHlc,
      hlc: this.clock.tick(),
    }
    const record = {
      data: gcData,
      signerDeviceId: this.identity.deviceId,
      signature: signCanonical(WORKSPACE_DOMAIN_SEP.gcFloor, gcData, rootKey),
    }
    this.ns1.gcFloor = record
    this.compactTombstones()
    this.touchSyncedHlc(gcData.hlc)
    this.persistIfEnabled()
    return { ns1: { gcFloor: structuredClone(record) } }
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
    const nowMs = Math.floor(this.now())
    const inviteExp = this.localInvites.get(request.data.inviteHash)
    if (inviteExp === undefined || inviteExp <= nowMs) {
      throw new WorkspaceStoreError('INVALID_INVITE_CODE', 'Invite code is invalid or expired')
    }
    if (!verifyJoinRequest(this.workspaceId, request, nowMs)) {
      throw new WorkspaceStoreError('INVALID_JOIN_REQUEST', 'JoinRequest signature or SAS invalid')
    }
    if (this.isMember(request.data.deviceId) || this.isRevoked(request.data.deviceId)) {
      throw new WorkspaceStoreError('DEVICE_ALREADY_KNOWN', 'Device is already a member or revoked')
    }
    this.pruneExpiredJoinRequests(nowMs)
    if (Object.keys(this.ns3.requests).length >= MAX_PENDING_JOIN_REQUESTS) {
      throw new WorkspaceStoreError('JOIN_QUEUE_FULL', 'Pending join request queue is full')
    }
    this.localInvites.delete(request.data.inviteHash)
    this.ns3.requests[request.data.requestId] = structuredClone(request)
    this.persistIfEnabled()
    return { delta: { ns3: { requests: [structuredClone(request)] } } }
  }

  rejectJoinRequest(requestId: string, reason?: string): { delta: WorkspaceDelta } {
    const privKey = this.assertTrustedSigner()
    const req = this.ns3.requests[requestId]
    const deviceId = req?.data.deviceId ?? 'unknown'
    const data = {
      requestId,
      workspaceId: this.workspaceId,
      deviceId,
      rejectedAt: new Date(Math.floor(this.now())).toISOString(),
      ...(reason !== undefined ? { reason } : {}),
      hlc: this.clock.tick(),
    }
    const reject = {
      data,
      signerDeviceId: this.identity.deviceId,
      signature: signCanonical(WORKSPACE_DOMAIN_SEP.joinReject, data, privKey),
    }
    delete this.ns3.requests[requestId]
    this.ns3.rejected[requestId] = reject
    this.touchSyncedHlc(data.hlc)
    this.persistIfEnabled()
    return { delta: { ns3: { rejected: [structuredClone(reject)] } } }
  }

  /** 更新本机自声明路由信息（NS4，仅设备本人可签）。 */
  updateSelfPresence(
    info: Omit<PeerPresenceData, 'workspaceId' | 'deviceId' | 'hlc'>,
  ): { presence: SignedPeerPresence; delta: WorkspaceDelta } {
    if (!this.isMember(this.identity.deviceId)) {
      throw new WorkspaceStoreError('NOT_A_MEMBER', 'Device is not an active workspace member')
    }
    const data: PeerPresenceData = {
      ...info,
      workspaceId: this.workspaceId,
      deviceId: this.identity.deviceId,
      hlc: this.clock.tick(),
    }
    const presence: SignedPeerPresence = {
      data,
      signerDeviceId: this.identity.deviceId,
      signature: signCanonical(WORKSPACE_DOMAIN_SEP.presence, data, this.identity.sign.privKey),
    }
    this.ns4[this.identity.deviceId] = presence
    this.touchSyncedHlc(data.hlc)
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

  exportEntriesByKeys(namespace: SyncNamespace, keys: readonly string[]): WorkspaceDelta {
    return exportNamespaceEntries(this.buckets, namespace, keys)
  }

  private compactTombstones(): void {
    compactExpiredTombstones(this.buckets)
  }

  private pruneExpiredJoinRequests(nowMs: number): void {
    pruneExpiredRequests(this.ns3, nowMs)
  }

  private touchSyncedHlc(hlc: Hlc): void {
    if (compareHlc(hlc, this.lastSyncedHlc) > 0) {
      this.lastSyncedHlc = hlc
    }
  }

  private persistIfEnabled(): void {
    if (this.stateDir === null) return
    atomicWriteJson(join(this.stateDir, 'snapshot.json'), this.getSnapshot())
  }
}
