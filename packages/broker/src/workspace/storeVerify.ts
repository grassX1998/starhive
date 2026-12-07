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
 * - Root 级权限（delegation、checkpoint、gcFloor、提升 Trusted/Root、吊销 Trusted/Root）：必须由 WorkspaceRootKey 签名；
 * - Trusted 级权限（审批/吊销 Untrusted、webAuth、NS2 配置/Secret、拒绝入域）：可由 WorkspaceRootKey 或有效未吊销 Delegated Trusted 签名；
 * - Untrusted 设备绝无 NS1/NS2 写入权限，仅能自签 NS4 Presence；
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

/** 查询某个设备在当前 NS1 下是否拥有有效且未吊销的 Trusted 委派公钥。 */
export function getActiveTrustedSignPubKey(
  ns1: Ns1State,
  deviceId: string,
): string | undefined {
  if (ns1.revoked[deviceId] !== undefined) return undefined
  const delegation = ns1.delegations[deviceId]
  if (delegation === undefined) return undefined
  if (
    !verifyCanonical(
      WORKSPACE_DOMAIN_SEP.delegation,
      delegation.data,
      delegation.signature,
      ns1.rootPubKey,
    )
  ) {
    return undefined
  }
  const member = ns1.members[deviceId]
  if (member !== undefined && member.data.signPubKey !== delegation.data.signPubKey) {
    return undefined
  }
  return delegation.data.signPubKey
}

/** 校验记录是否由 Root 或任意有效未吊销 Trusted 设备签名。 */
export function isSignedByActiveTrusted(
  ns1: Ns1State,
  domainSep: string,
  signerDeviceId: string,
  data: unknown,
  signature: string,
): boolean {
  if (isSignedByRoot(ns1, domainSep, data, signature)) return true
  const trustedPub = getActiveTrustedSignPubKey(ns1, signerDeviceId)
  if (trustedPub === undefined) return false
  return verifyCanonical(domainSep, data, signature, trustedPub)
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
  return isSignedByActiveTrusted(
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
  const deviceId = record.data.deviceId
  const existingMember = ns1.members[deviceId]
  const targetIsPrivileged =
    record.data.role === 'root' ||
    record.data.role === 'trusted' ||
    deviceId === ns1.rootDeviceId ||
    existingMember?.data.role === 'root' ||
    existingMember?.data.role === 'trusted' ||
    ns1.delegations[deviceId] !== undefined
  const keyChanged =
    existingMember !== undefined &&
    (record.data.signPubKey !== existingMember.data.signPubKey ||
      record.data.boxPubKey !== existingMember.data.boxPubKey)
  // 提升、降级、修改特权成员（含 rootDeviceId 与持有 delegation 的设备），
  // 或变更既有成员公钥，一律必须由 WorkspaceRootKey 签发，防止次级 Trusted 越权接管。
  if (targetIsPrivileged || keyChanged) {
    return isSignedByRoot(ns1, WORKSPACE_DOMAIN_SEP.member, record.data, record.signature)
  }
  return isSignedByActiveTrusted(
    ns1,
    WORKSPACE_DOMAIN_SEP.member,
    record.signerDeviceId,
    record.data,
    record.signature,
  )
}

export function verifyRevokeRecord(
  ns1: Ns1State,
  record: SignedRevokeRecord,
): boolean {
  if (record.data.workspaceId !== ns1.workspaceId) return false
  const deviceId = record.data.deviceId
  const targetMember = ns1.members[deviceId]
  const targetIsPrivileged =
    deviceId === ns1.rootDeviceId ||
    targetMember?.data.role === 'root' ||
    targetMember?.data.role === 'trusted' ||
    ns1.delegations[deviceId] !== undefined
  // 吊销 Root、次级 Trusted 或未知/未入域 deviceId 必须由 WorkspaceRootKey 签发，
  // 防止次级 Trusted 反杀特权节点，或抢先吊销未同步到的未来 Trusted 成员导致重启变砖。
  if (targetIsPrivileged || targetMember === undefined) {
    return isSignedByRoot(ns1, WORKSPACE_DOMAIN_SEP.revoke, record.data, record.signature)
  }
  return isSignedByActiveTrusted(
    ns1,
    WORKSPACE_DOMAIN_SEP.revoke,
    record.signerDeviceId,
    record.data,
    record.signature,
  )
}

export function verifyNs2Entry(ns1: Ns1State, entry: Ns2Entry): boolean {
  if (entry.data.workspaceId !== ns1.workspaceId) return false
  // 低于当前 Checkpoint epoch 且签名者已被吊销的条目一律拒绝。
  if (entry.data.epoch < ns1.checkpoint.data.epoch) return false
  // 已吊销设备签发的条目一律拒绝（配合 Checkpoint 清场）。
  if (ns1.revoked[entry.signerDeviceId] !== undefined && !isSignedByRoot(ns1, WORKSPACE_DOMAIN_SEP.ns2Entry, entry.data, entry.signature)) {
    return false
  }
  return isSignedByActiveTrusted(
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
  return isSignedByActiveTrusted(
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
