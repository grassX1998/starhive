import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  MAX_PENDING_JOIN_REQUESTS,
  WORKSPACE_DOMAIN_SEP,
  compareHlc,
  workspaceSnapshotSchema,
  type AdminAuthVerifier,
  type BlobRef,
  type DeviceKind,
  type Hlc,
  type Ns1Delta,
  type Ns1State,
  type Ns2Entry,
  type Ns3State,
  type PeerPresenceData,
  type SignedJoinRequest,
  type SignedMemberRecord,
  type SignedPeerPresence,
  type SignedRevokeRecord,
  type WorkspaceDelta,
  type WorkspaceRole,
  type WorkspaceSnapshot,
} from '@starhive/protocol'

import type { WorkspaceBlobStore } from './blobStore.js'
import {
  decodeRecoveryPhrase,
  deriveWorkspaceId,
  signCanonical,
  type DeviceIdentity,
} from './crypto.js'
import { buildApprovedMemberRecords, buildRecoveryRootRecords } from './storeBootstrap.js'
import { pruneExpiredRequests } from './storeMerge.js'
import { rewrapSecretsForDevice, rotateSecretExcludingDevice } from './storeSecrets.js'
import { getActiveTrustedSignPubKey, isSignedByRoot, verifyJoinRequest } from './storeVerify.js'

export class WorkspaceStoreError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'WorkspaceStoreError'
    this.code = code
  }
}

export type EffectiveRole = WorkspaceRole | 'revoked' | 'unknown'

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

export interface InitRootWorkspaceInput {
  identity: DeviceIdentity
  label: string
  webPassphrase?: string
  webAuthVerifier?: AdminAuthVerifier
  stateDir?: string
  now?: () => number
  maxClockDriftMs?: number
}

export function resolveEffectiveRole(ns1: Ns1State, deviceId: string): EffectiveRole {
  if (ns1.revoked[deviceId] !== undefined) return 'revoked'
  const member = ns1.members[deviceId]
  if (member === undefined) return 'unknown'
  if (member.data.role === 'root' || member.data.role === 'trusted') {
    return getActiveTrustedSignPubKey(ns1, deviceId) !== undefined ? member.data.role : 'untrusted'
  }
  return 'untrusted'
}

export function filterActiveJoinRequests(
  ns1: Ns1State,
  ns3: Ns3State,
  nowMs: number,
): SignedJoinRequest[] {
  return Object.values(ns3.requests)
    .filter(
      req =>
        Date.parse(req.data.expiresAt) > nowMs &&
        ns3.rejected[req.data.requestId] === undefined &&
        ns1.members[req.data.deviceId] === undefined &&
        ns1.revoked[req.data.deviceId] === undefined,
    )
    .map(r => structuredClone(r))
}

export function readSnapshotFromStateDir(stateDir: string): WorkspaceSnapshot | null {
  const file = join(stateDir, 'snapshot.json')
  if (!existsSync(file)) return null
  const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
  return workspaceSnapshotSchema.parse(raw)
}

export interface ApproveDeviceInput {
  deviceId: string
  signPubKey: string
  boxPubKey: string
  role: 'trusted' | 'untrusted'
  deviceKind?: DeviceKind
  label: string
  /** 授权给新设备解密的 secret key 列表（如 ['secret:model']）；缺省授权全部当前未删除 secrets。 */
  grantSecretKeys?: readonly string[]
}

export interface GovernanceRuntimeContext {
  workspaceId: string
  identity: DeviceIdentity
  ns1: Ns1State
  ns2: Record<string, Ns2Entry>
  ns3: Ns3State
  nowMs: () => number
  tick: () => Hlc
  isRevoked: (deviceId: string) => boolean
  putSecret: (
    secretId: string,
    plaintext: string,
    targetDeviceIds?: readonly string[],
  ) => { entry: Ns2Entry }
}

/** 审批新设备加入 Workspace，并同事务为新设备 Re-wrap 授权范围内的 Secrets。 */
export function executeApproveDevice(
  ctx: GovernanceRuntimeContext,
  input: ApproveDeviceInput,
  signingKey: string,
): { member: SignedMemberRecord; delta: WorkspaceDelta } {
  const nowIso = new Date(Math.floor(ctx.nowMs())).toISOString()
  const ns1Delta: Ns1Delta = {}
  const { delegation, member } = buildApprovedMemberRecords({
    workspaceId: ctx.workspaceId,
    signerDeviceId: ctx.identity.deviceId,
    signingKey,
    certEpoch: ctx.ns1.checkpoint.data.epoch,
    nowIso,
    deviceId: input.deviceId,
    signPubKey: input.signPubKey,
    boxPubKey: input.boxPubKey,
    role: input.role,
    ...(input.deviceKind !== undefined ? { deviceKind: input.deviceKind } : {}),
    label: input.label,
    tick: ctx.tick,
  })
  if (delegation !== undefined) {
    ctx.ns1.delegations[input.deviceId] = delegation
    ns1Delta.delegations = [delegation]
  }
  ctx.ns1.members[input.deviceId] = member
  ns1Delta.members = [member]

  for (const [reqId, req] of Object.entries(ctx.ns3.requests)) {
    if (req.data.deviceId === input.deviceId) {
      delete ctx.ns3.requests[reqId]
    }
  }

  const rewrappedNs2 = rewrapSecretsForDevice({
    workspaceId: ctx.workspaceId,
    identity: ctx.identity,
    ns2: ctx.ns2,
    deviceId: input.deviceId,
    role: input.role,
    ...(input.grantSecretKeys !== undefined ? { grantSecretKeys: input.grantSecretKeys } : {}),
    putSecret: ctx.putSecret,
  })

  const delta: WorkspaceDelta = {
    ns1: ns1Delta,
    ...(rewrappedNs2.length > 0 ? { ns2: rewrappedNs2 } : {}),
  }
  return { member: structuredClone(member), delta }
}

/** 吊销设备；吊销特权设备时同步推进 ConfigEpoch、重签活跃成员与 webAuth 并全量轮换 Secrets。 */
export function executeRevokeDevice(
  ctx: GovernanceRuntimeContext,
  input: { deviceId: string; reason?: string },
  targetIsPrivileged: boolean,
  signingKey: string,
): { revoke: SignedRevokeRecord; delta: WorkspaceDelta } {
  const nowIso = new Date(Math.floor(ctx.nowMs())).toISOString()
  const revokeData = {
    workspaceId: ctx.workspaceId,
    deviceId: input.deviceId,
    revokedAt: nowIso,
    revokedBy: ctx.identity.deviceId,
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    hlc: ctx.tick(),
  }
  const revoke: SignedRevokeRecord = {
    data: revokeData,
    signerDeviceId: ctx.identity.deviceId,
    signature: signCanonical(WORKSPACE_DOMAIN_SEP.revoke, revokeData, signingKey),
  }
  ctx.ns1.revoked[input.deviceId] = revoke
  const ns1Delta: Ns1Delta = { revoked: [revoke] }
  const updatedNs2: Ns2Entry[] = []

  if (targetIsPrivileged) {
    const nextEpoch = ctx.ns1.checkpoint.data.epoch + 1
    const cpData = {
      workspaceId: ctx.workspaceId,
      epoch: nextEpoch,
      issuedAt: nowIso,
      reason: `revoke_privileged:${input.deviceId}`,
      hlc: ctx.tick(),
    }
    const checkpoint = {
      data: cpData,
      signerDeviceId: ctx.identity.deviceId,
      signature: signCanonical(WORKSPACE_DOMAIN_SEP.checkpoint, cpData, signingKey),
    }
    ctx.ns1.checkpoint = checkpoint
    ns1Delta.checkpoint = checkpoint

    // Root 同步重签所有活跃成员与 webAuth，彻底剥离已吊销 Trusted 的历史信任依赖。
    const reattestedMembers: SignedMemberRecord[] = []
    for (const [id, mem] of Object.entries(ctx.ns1.members)) {
      if (ctx.isRevoked(id)) continue
      const reData = { ...mem.data, hlc: ctx.tick() }
      const reMem: SignedMemberRecord = {
        data: reData,
        signerDeviceId: ctx.identity.deviceId,
        signature: signCanonical(WORKSPACE_DOMAIN_SEP.member, reData, signingKey),
      }
      ctx.ns1.members[id] = reMem
      reattestedMembers.push(reMem)
    }
    if (reattestedMembers.length > 0) ns1Delta.members = reattestedMembers

    const reWebAuthData = { ...ctx.ns1.webAuth.data, hlc: ctx.tick() }
    const reWebAuth = {
      data: reWebAuthData,
      signerDeviceId: ctx.identity.deviceId,
      signature: signCanonical(WORKSPACE_DOMAIN_SEP.webAuth, reWebAuthData, signingKey),
    }
    ctx.ns1.webAuth = reWebAuth
    ns1Delta.webAuth = reWebAuth

    // Root 同步重签所有非 Root 签名的历史吊销记录，避免被吊销 Trusted 的签名导致冷启动/Snapshot 校验失败。
    const reattestedRevokes: SignedRevokeRecord[] = []
    for (const [id, existingRev] of Object.entries(ctx.ns1.revoked)) {
      if (id === input.deviceId) continue
      if (
        isSignedByRoot(
          ctx.ns1,
          WORKSPACE_DOMAIN_SEP.revoke,
          existingRev.data,
          existingRev.signature,
        )
      ) {
        continue
      }
      const reRevData = { ...existingRev.data, hlc: ctx.tick() }
      const reRev: SignedRevokeRecord = {
        data: reRevData,
        signerDeviceId: ctx.identity.deviceId,
        signature: signCanonical(WORKSPACE_DOMAIN_SEP.revoke, reRevData, signingKey),
      }
      ctx.ns1.revoked[id] = reRev
      reattestedRevokes.push(reRev)
    }
    if (reattestedRevokes.length > 0) {
      ns1Delta.revoked = [...(ns1Delta.revoked ?? []), ...reattestedRevokes]
    }

    for (const entry of Object.values(ctx.ns2)) {
      if (entry.data.deleted || entry.data.mode === 'plain') {
        const reData = { ...entry.data, epoch: nextEpoch, hlc: ctx.tick() }
        const reEntry: Ns2Entry = {
          data: reData,
          signerDeviceId: ctx.identity.deviceId,
          signature: signCanonical(WORKSPACE_DOMAIN_SEP.ns2Entry, reData, signingKey),
        }
        ctx.ns2[entry.data.key] = reEntry
        updatedNs2.push(reEntry)
      } else {
        const rotated = rotateSecretExcludingDevice({
          workspaceId: ctx.workspaceId,
          identity: ctx.identity,
          entry,
          excludedDeviceId: input.deviceId,
          isRevoked: ctx.isRevoked,
          putSecret: ctx.putSecret,
        })
        if (rotated !== null) updatedNs2.push(rotated)
      }
    }
  } else {
    for (const entry of Object.values(ctx.ns2)) {
      if (entry.data.sealed?.sealedKeys[input.deviceId] === undefined) continue
      const rotated = rotateSecretExcludingDevice({
        workspaceId: ctx.workspaceId,
        identity: ctx.identity,
        entry,
        excludedDeviceId: input.deviceId,
        isRevoked: ctx.isRevoked,
        putSecret: ctx.putSecret,
      })
      if (rotated !== null) updatedNs2.push(rotated)
    }
  }

  const delta: WorkspaceDelta = {
    ns1: ns1Delta,
    ...(updatedNs2.length > 0 ? { ns2: updatedNs2 } : {}),
  }
  return { revoke: structuredClone(revoke), delta }
}

/** Root 推进 Tombstone GC 基准线。 */
export function executeAdvanceGcFloor(
  ctx: Pick<GovernanceRuntimeContext, 'workspaceId' | 'identity' | 'ns1' | 'tick'>,
  floorHlc: Hlc,
  rootKey: string,
): { hlc: Hlc; delta: WorkspaceDelta } | null {
  if (compareHlc(floorHlc, ctx.ns1.gcFloor.data.floorHlc) <= 0) {
    return null
  }
  const gcData = {
    workspaceId: ctx.workspaceId,
    floorHlc,
    hlc: ctx.tick(),
  }
  const record = {
    data: gcData,
    signerDeviceId: ctx.identity.deviceId,
    signature: signCanonical(WORKSPACE_DOMAIN_SEP.gcFloor, gcData, rootKey),
  }
  ctx.ns1.gcFloor = record
  return { hlc: gcData.hlc, delta: { ns1: { gcFloor: structuredClone(record) } } }
}

/** 灾难恢复：将新设备写入新 Root 委托与成员记录，并合并可选的旧 Root 吊销增量。 */
export function applyRecoveryRootMutation(input: {
  workspaceId: string
  ns1: Ns1State
  newIdentity: DeviceIdentity
  label: string
  nowIso: string
  rootPrivKey: string
  tick: () => Hlc
  revokeLost?: () => { delta: WorkspaceDelta }
}): WorkspaceDelta {
  const { delegation, member } = buildRecoveryRootRecords({
    workspaceId: input.workspaceId,
    newIdentity: input.newIdentity,
    label: input.label,
    certEpoch: input.ns1.checkpoint.data.epoch + 1,
    nowIso: input.nowIso,
    rootPrivKey: input.rootPrivKey,
    tick: input.tick,
  })
  input.ns1.delegations[input.newIdentity.deviceId] = delegation
  input.ns1.members[input.newIdentity.deviceId] = member

  const ns1Delta: Ns1Delta = {
    delegations: [delegation],
    members: [member],
  }
  const delta: WorkspaceDelta = { ns1: ns1Delta }

  if (input.revokeLost !== undefined) {
    const revoked = input.revokeLost()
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
  return delta
}

export interface RecoverFromPhraseInput {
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
}

export function decodeAndVerifyRecoveryRoot(
  recoveryPhrase: string,
  expectedWorkspaceId: string,
): string | null {
  const { rootKey } = decodeRecoveryPhrase(recoveryPhrase)
  return deriveWorkspaceId(rootKey.pubKey) === expectedWorkspaceId ? rootKey.privKey : null
}

/** 构造并签名明文 NS2 配置条目。 */
export function buildPlainNs2Entry(input: {
  workspaceId: string
  key: string
  value: unknown
  blobRefs: readonly BlobRef[]
  epoch: number
  hlc: Hlc
  signerDeviceId: string
  signingKey: string
}): Ns2Entry {
  const data = {
    workspaceId: input.workspaceId,
    key: input.key,
    epoch: input.epoch,
    hlc: input.hlc,
    deleted: false,
    mode: 'plain' as const,
    plainValue: structuredClone(input.value),
    ...(input.blobRefs.length > 0 ? { blobRefs: [...input.blobRefs] } : {}),
  }
  return {
    data,
    signerDeviceId: input.signerDeviceId,
    signature: signCanonical(WORKSPACE_DOMAIN_SEP.ns2Entry, data, input.signingKey),
  }
}

/** 构造并签名 NS2 删除墓碑条目。 */
export function buildDeletedNs2Entry(input: {
  workspaceId: string
  key: string
  mode: 'plain' | 'sealed'
  epoch: number
  hlc: Hlc
  signerDeviceId: string
  signingKey: string
}): Ns2Entry {
  const data = {
    workspaceId: input.workspaceId,
    key: input.key,
    epoch: input.epoch,
    hlc: input.hlc,
    deleted: true,
    mode: input.mode,
  }
  return {
    data,
    signerDeviceId: input.signerDeviceId,
    signature: signCanonical(WORKSPACE_DOMAIN_SEP.ns2Entry, data, input.signingKey),
  }
}

/** 校验并写入 NS3 JoinRequest；失败返回错误码与消息。 */
export function executeAcceptJoinRequest(input: {
  workspaceId: string
  ns3: Ns3State
  localInvites: Map<string, number>
  request: SignedJoinRequest
  nowMs: number
  isKnownDevice: (deviceId: string) => boolean
}): { ok: true; delta: WorkspaceDelta } | { ok: false; code: string; message: string } {
  const { request, nowMs } = input
  const inviteExp = input.localInvites.get(request.data.inviteHash)
  if (inviteExp === undefined || inviteExp <= nowMs) {
    return { ok: false, code: 'INVALID_INVITE_CODE', message: 'Invite code is invalid or expired' }
  }
  if (!verifyJoinRequest(input.workspaceId, request, nowMs)) {
    return { ok: false, code: 'INVALID_JOIN_REQUEST', message: 'JoinRequest signature or SAS invalid' }
  }
  if (input.isKnownDevice(request.data.deviceId)) {
    return { ok: false, code: 'DEVICE_ALREADY_KNOWN', message: 'Device is already a member or revoked' }
  }
  pruneExpiredRequests(input.ns3, nowMs)
  if (Object.keys(input.ns3.requests).length >= MAX_PENDING_JOIN_REQUESTS) {
    return { ok: false, code: 'JOIN_QUEUE_FULL', message: 'Pending join request queue is full' }
  }
  input.localInvites.delete(request.data.inviteHash)
  input.ns3.requests[request.data.requestId] = structuredClone(request)
  return { ok: true, delta: { ns3: { requests: [structuredClone(request)] } } }
}

/** 拒绝入域申请并写入签名拒绝记录。 */
export function executeRejectJoinRequest(input: {
  workspaceId: string
  identity: DeviceIdentity
  ns3: Ns3State
  requestId: string
  reason?: string
  nowMs: number
  hlc: Hlc
  signingKey: string
}): WorkspaceDelta {
  const req = input.ns3.requests[input.requestId]
  const data = {
    requestId: input.requestId,
    workspaceId: input.workspaceId,
    deviceId: req?.data.deviceId ?? 'unknown',
    rejectedAt: new Date(input.nowMs).toISOString(),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    hlc: input.hlc,
  }
  const reject = {
    data,
    signerDeviceId: input.identity.deviceId,
    signature: signCanonical(WORKSPACE_DOMAIN_SEP.joinReject, data, input.signingKey),
  }
  delete input.ns3.requests[input.requestId]
  input.ns3.rejected[input.requestId] = reject
  return { ns3: { rejected: [structuredClone(reject)] } }
}

/** 签发并写入本机 NS4 Presence。 */
export function buildSignedPresence(input: {
  workspaceId: string
  identity: DeviceIdentity
  info: Omit<PeerPresenceData, 'workspaceId' | 'deviceId' | 'hlc'>
  hlc: Hlc
}): SignedPeerPresence {
  const data: PeerPresenceData = {
    ...input.info,
    workspaceId: input.workspaceId,
    deviceId: input.identity.deviceId,
    hlc: input.hlc,
  }
  return {
    data,
    signerDeviceId: input.identity.deviceId,
    signature: signCanonical(WORKSPACE_DOMAIN_SEP.presence, data, input.identity.sign.privKey),
  }
}
