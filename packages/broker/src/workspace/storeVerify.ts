import {
  WORKSPACE_DOMAIN_SEP,
  type Ns1State,
  type Ns2Entry,
  type SignedConfigCheckpointRecord,
  type SignedGcFloorRecord,
  type SignedJoinReject,
  type SignedJoinRequest,
  type SignedMemberRecord,
  type SignedPeerPresence,
  type SignedRevokeRecord,
  type SignedTrustedDelegationCert,
  type SignedWorkspaceWebAuthRecord,
} from '@starhive/protocol'

import { deriveSasCode, deriveWorkspaceId, verifyCanonical } from './crypto.js'

/**
 * Workspace 签名与权限校验纯函数集（无状态、严格门控）：
 * - Root 级权限（delegation、checkpoint、gcFloor、成员签发/公钥轮换/吊销、集群恢复）：必须由 WorkspaceRootKey 签名；
 * - 活跃成员平权（webAuth、NS2 配置/Secret、拒绝入域）：可由 WorkspaceRootKey 或任意活跃未吊销入域成员签名；
 * - 已吊销（revoked）或未入域（unknown）设备绝无 NS1/NS2/NS4 写入权限；
 * - 未入域新设备仅能自签 NS3 JoinRequest。
 */

export function isSignedByRoot(
  ns1: Ns1State,
  domainSep: string,
  data: unknown,
  signature: string,
): boolean {
  return verifyCanonical(domainSep, data, signature, ns1.rootPubKey)
}

/** 校验记录是否由 Root 或任意活跃未吊销入域成员使用其 `ns1.members[id].data.signPubKey` 签名。 */
export function isSignedByActiveMember(
  ns1: Ns1State,
  domainSep: string,
  signerDeviceId: string,
  data: unknown,
  signature: string,
): boolean {
  if (isSignedByRoot(ns1, domainSep, data, signature)) return true
  if (ns1.revoked[signerDeviceId] !== undefined) return false
  const member = ns1.members[signerDeviceId]
  if (member === undefined) return false
  return verifyCanonical(domainSep, data, signature, member.data.signPubKey)
}

export function verifyDelegationRecord(
  ns1: Ns1State,
  record: SignedTrustedDelegationCert,
): boolean {
  if (record.data.workspaceId !== ns1.workspaceId) return false
  return isSignedByRoot(ns1, WORKSPACE_DOMAIN_SEP.delegation, record.data, record.signature)
}

export function verifyCheckpointRecord(
  ns1: Ns1State,
  record: SignedConfigCheckpointRecord,
): boolean {
  if (record.data.workspaceId !== ns1.workspaceId) return false
  return isSignedByRoot(ns1, WORKSPACE_DOMAIN_SEP.checkpoint, record.data, record.signature)
}

export function verifyGcFloorRecord(
  ns1: Ns1State,
  record: SignedGcFloorRecord,
): boolean {
  if (record.data.workspaceId !== ns1.workspaceId) return false
  return isSignedByRoot(ns1, WORKSPACE_DOMAIN_SEP.gcFloor, record.data, record.signature)
}

export function verifyWebAuthRecord(
  ns1: Ns1State,
  record: SignedWorkspaceWebAuthRecord,
): boolean {
  if (record.data.workspaceId !== ns1.workspaceId) return false
  return isSignedByActiveMember(
    ns1,
    WORKSPACE_DOMAIN_SEP.webAuth,
    record.signerDeviceId,
    record.data,
    record.signature,
  )
}

export function verifyMemberRecord(
  ns1: Ns1State,
  record: SignedMemberRecord,
): boolean {
  if (record.data.workspaceId !== ns1.workspaceId) return false
  return isSignedByRoot(ns1, WORKSPACE_DOMAIN_SEP.member, record.data, record.signature)
}

export function verifyRevokeRecord(
  ns1: Ns1State,
  record: SignedRevokeRecord,
): boolean {
  if (record.data.workspaceId !== ns1.workspaceId) return false
  return isSignedByRoot(ns1, WORKSPACE_DOMAIN_SEP.revoke, record.data, record.signature)
}

export function verifyNs2Entry(ns1: Ns1State, entry: Ns2Entry): boolean {
  if (entry.data.workspaceId !== ns1.workspaceId) return false
  // 低于当前 Checkpoint epoch 的条目一律拒绝。
  if (entry.data.epoch < ns1.checkpoint.data.epoch) return false
  // 已吊销设备签发的条目一律拒绝（配合 Checkpoint 清场）。
  if (ns1.revoked[entry.signerDeviceId] !== undefined && !isSignedByRoot(ns1, WORKSPACE_DOMAIN_SEP.ns2Entry, entry.data, entry.signature)) {
    return false
  }
  return isSignedByActiveMember(
    ns1,
    WORKSPACE_DOMAIN_SEP.ns2Entry,
    entry.signerDeviceId,
    entry.data,
    entry.signature,
  )
}

export function verifyJoinRequest(
  workspaceId: string,
  record: SignedJoinRequest,
  nowMs: number,
): boolean {
  if (record.data.workspaceId !== workspaceId) return false
  if (record.signerDeviceId !== record.data.deviceId) return false
  if (Date.parse(record.data.expiresAt) <= nowMs) return false
  const expectedSas = deriveSasCode(workspaceId, record.data.signPubKey)
  if (record.data.sasCode !== expectedSas) return false
  return verifyCanonical(
    WORKSPACE_DOMAIN_SEP.joinRequest,
    record.data,
    record.signature,
    record.data.signPubKey,
  )
}

export function verifyJoinReject(ns1: Ns1State, record: SignedJoinReject): boolean {
  if (record.data.workspaceId !== ns1.workspaceId) return false
  return isSignedByActiveMember(
    ns1,
    WORKSPACE_DOMAIN_SEP.joinReject,
    record.signerDeviceId,
    record.data,
    record.signature,
  )
}

export function verifyPeerPresence(ns1: Ns1State, record: SignedPeerPresence): boolean {
  if (record.data.workspaceId !== ns1.workspaceId) return false
  const deviceId = record.data.deviceId
  if (record.signerDeviceId !== deviceId) return false
  if (ns1.revoked[deviceId] !== undefined) return false
  const member = ns1.members[deviceId]
  if (member === undefined) return false
  return verifyCanonical(
    WORKSPACE_DOMAIN_SEP.presence,
    record.data,
    record.signature,
    member.data.signPubKey,
  )
}

/** 校验整份 NS1 状态根锚点与内部签名一致性（用于冷启动加载或 Snapshot Reset）。 */
export function verifyNs1StateIntegrity(ns1: Ns1State, expectedWorkspaceId: string): boolean {
  if (ns1.workspaceId !== expectedWorkspaceId) return false
  if (deriveWorkspaceId(ns1.rootPubKey) !== expectedWorkspaceId) return false
  if (!verifyCheckpointRecord(ns1, ns1.checkpoint)) return false
  if (!verifyGcFloorRecord(ns1, ns1.gcFloor)) return false
  for (const [id, del] of Object.entries(ns1.delegations)) {
    if (del.data.deviceId !== id || !verifyDelegationRecord(ns1, del)) return false
  }
  for (const [id, rev] of Object.entries(ns1.revoked)) {
    if (rev.data.deviceId !== id || !verifyRevokeRecord(ns1, rev)) return false
  }
  for (const [id, mem] of Object.entries(ns1.members)) {
    if (mem.data.deviceId !== id) return false
    // 已吊销成员由 ns1.revoked 永久失效（Revoke-Wins），不要求其历史批准者仍处于活跃状态。
    if (ns1.revoked[id] !== undefined) continue
    if (!verifyMemberRecord(ns1, mem)) return false
  }
  if (!verifyWebAuthRecord(ns1, ns1.webAuth)) return false
  return true
}
