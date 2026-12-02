import { randomUUID } from 'node:crypto'

import {
  DEFAULT_JOIN_REQUEST_TTL_MS,
  WORKSPACE_DOMAIN_SEP,
  ZERO_HLC,
  type AdminAuthVerifier,
  type DeviceKind,
  type Ns1State,
  type SignedJoinRequest,
  type WorkspaceSnapshot,
} from '@starhive/protocol'

import { sha256Hex } from './canonical.js'
import {
  createWebAuthVerifier,
  deriveSasCode,
  deriveWorkspaceId,
  generateRecoveryKey,
  signCanonical,
  type DeviceIdentity,
  type KeyPairB64,
} from './crypto.js'
import { HlcClock } from './hlc.js'

/** 构造创始 Root 设备初始化时的完整初始 WorkspaceSnapshot 与 24 词 Recovery Phrase。 */
export function buildInitialRootSnapshot(input: {
  identity: DeviceIdentity
  label: string
  webPassphrase?: string
  webAuthVerifier?: AdminAuthVerifier
  now: () => number
}): { snapshot: WorkspaceSnapshot; recoveryPhrase: string; rootKey: KeyPairB64 } {
  const nowMs = Math.floor(input.now())
  const nowIso = new Date(nowMs).toISOString()
  const { phrase, rootKey } = generateRecoveryKey()
  const workspaceId = deriveWorkspaceId(rootKey.pubKey)
  const clock = new HlcClock({ nodeId: input.identity.deviceId, now: input.now })
  const verifier =
    input.webAuthVerifier ??
    (input.webPassphrase !== undefined ? createWebAuthVerifier(input.webPassphrase, 1) : undefined)
  if (verifier === undefined) {
    throw new Error('initRoot requires either webPassphrase or webAuthVerifier')
  }

  const checkpointData = {
    workspaceId,
    epoch: 1,
    issuedAt: nowIso,
    reason: 'workspace_init',
    hlc: clock.tick(),
  }
  const gcFloorData = {
    workspaceId,
    floorHlc: ZERO_HLC,
    hlc: clock.tick(),
  }
  const webAuthData = {
    workspaceId,
    verifier,
    epoch: 1,
    hlc: clock.tick(),
  }
  const delegationData = {
    workspaceId,
    deviceId: input.identity.deviceId,
    signPubKey: input.identity.sign.pubKey,
    certEpoch: 1,
    issuedAt: nowIso,
    hlc: clock.tick(),
  }
  const memberData = {
    workspaceId,
    deviceId: input.identity.deviceId,
    signPubKey: input.identity.sign.pubKey,
    boxPubKey: input.identity.box.pubKey,
    role: 'root' as const,
    label: input.label,
    approvedAt: nowIso,
    approvedBy: input.identity.deviceId,
    hlc: clock.tick(),
  }

  const ns1: Ns1State = {
    workspaceId,
    rootDeviceId: input.identity.deviceId,
    rootPubKey: rootKey.pubKey,
    checkpoint: {
      data: checkpointData,
      signerDeviceId: input.identity.deviceId,
      signature: signCanonical(WORKSPACE_DOMAIN_SEP.checkpoint, checkpointData, rootKey.privKey),
    },
    gcFloor: {
      data: gcFloorData,
      signerDeviceId: input.identity.deviceId,
      signature: signCanonical(WORKSPACE_DOMAIN_SEP.gcFloor, gcFloorData, rootKey.privKey),
    },
    webAuth: {
      data: webAuthData,
      signerDeviceId: input.identity.deviceId,
      signature: signCanonical(WORKSPACE_DOMAIN_SEP.webAuth, webAuthData, rootKey.privKey),
    },
    members: {
      [input.identity.deviceId]: {
        data: memberData,
        signerDeviceId: input.identity.deviceId,
        signature: signCanonical(WORKSPACE_DOMAIN_SEP.member, memberData, rootKey.privKey),
      },
    },
    delegations: {
      [input.identity.deviceId]: {
        data: delegationData,
        signerDeviceId: input.identity.deviceId,
        signature: signCanonical(WORKSPACE_DOMAIN_SEP.delegation, delegationData, rootKey.privKey),
      },
    },
    revoked: {},
  }

  return {
    snapshot: {
      version: 1,
      ns1,
      ns2: {},
      ns3: { requests: {}, rejected: {} },
      ns4: {},
    },
    recoveryPhrase: phrase,
    rootKey,
  }
}

/** 未入域新设备构造自签名的 JoinRequest（含 6 位确定性 SAS 核对码）。 */
export function buildSignedJoinRequest(input: {
  identity: DeviceIdentity
  workspaceId: string
  inviteCode: string
  hostname: string
  os: string
  arch: string
  deviceKind?: DeviceKind
  nowMs?: number
  ttlMs?: number
}): SignedJoinRequest {
  const nowMs = Math.floor(input.nowMs ?? Date.now())
  const ttlMs = input.ttlMs ?? DEFAULT_JOIN_REQUEST_TTL_MS
  const data = {
    requestId: randomUUID(),
    workspaceId: input.workspaceId,
    deviceId: input.identity.deviceId,
    signPubKey: input.identity.sign.pubKey,
    boxPubKey: input.identity.box.pubKey,
    hostname: input.hostname,
    os: input.os,
    arch: input.arch,
    ...(input.deviceKind !== undefined ? { deviceKind: input.deviceKind } : {}),
    sasCode: deriveSasCode(input.workspaceId, input.identity.sign.pubKey),
    inviteHash: sha256Hex(input.inviteCode),
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + ttlMs).toISOString(),
  }
  return {
    data,
    signerDeviceId: input.identity.deviceId,
    signature: signCanonical(WORKSPACE_DOMAIN_SEP.joinRequest, data, input.identity.sign.privKey),
  }
}

/** 构造灾难恢复后新 Root 设备的委派证书与成员记录（均由恢复出的 WorkspaceRootKey 签名）。 */
export function buildRecoveryRootRecords(input: {
  workspaceId: string
  newIdentity: DeviceIdentity
  label: string
  certEpoch: number
  nowIso: string
  rootPrivKey: string
  tick: () => { pt: number; lc: number; nodeId: string }
}) {
  const delegationData = {
    workspaceId: input.workspaceId,
    deviceId: input.newIdentity.deviceId,
    signPubKey: input.newIdentity.sign.pubKey,
    certEpoch: input.certEpoch,
    issuedAt: input.nowIso,
    hlc: input.tick(),
  }
  const delegation = {
    data: delegationData,
    signerDeviceId: input.newIdentity.deviceId,
    signature: signCanonical(WORKSPACE_DOMAIN_SEP.delegation, delegationData, input.rootPrivKey),
  }
  const memberData = {
    workspaceId: input.workspaceId,
    deviceId: input.newIdentity.deviceId,
    signPubKey: input.newIdentity.sign.pubKey,
    boxPubKey: input.newIdentity.box.pubKey,
    role: 'root' as const,
    label: input.label,
    approvedAt: input.nowIso,
    approvedBy: input.newIdentity.deviceId,
    hlc: input.tick(),
  }
  const member = {
    data: memberData,
    signerDeviceId: input.newIdentity.deviceId,
    signature: signCanonical(WORKSPACE_DOMAIN_SEP.member, memberData, input.rootPrivKey),
  }
  return { delegation, member }
}

/** 构造审批新成员（可选含 TrustedDelegationCert）的签名记录。 */
export function buildApprovedMemberRecords(input: {
  workspaceId: string
  signerDeviceId: string
  signingKey: string
  certEpoch: number
  nowIso: string
  deviceId: string
  signPubKey: string
  boxPubKey: string
  role: 'trusted' | 'untrusted'
  deviceKind?: DeviceKind
  label: string
  tick: () => { pt: number; lc: number; nodeId: string }
}) {
  const delegation =
    input.role === 'trusted'
      ? (() => {
          const data = {
            workspaceId: input.workspaceId,
            deviceId: input.deviceId,
            signPubKey: input.signPubKey,
            certEpoch: input.certEpoch,
            issuedAt: input.nowIso,
            hlc: input.tick(),
          }
          return {
            data,
            signerDeviceId: input.signerDeviceId,
            signature: signCanonical(WORKSPACE_DOMAIN_SEP.delegation, data, input.signingKey),
          }
        })()
      : undefined

  const memberData = {
    workspaceId: input.workspaceId,
    deviceId: input.deviceId,
    signPubKey: input.signPubKey,
    boxPubKey: input.boxPubKey,
    role: input.role,
    ...(input.deviceKind !== undefined ? { deviceKind: input.deviceKind } : {}),
    label: input.label,
    approvedAt: input.nowIso,
    approvedBy: input.signerDeviceId,
    hlc: input.tick(),
  }
  const member = {
    data: memberData,
    signerDeviceId: input.signerDeviceId,
    signature: signCanonical(WORKSPACE_DOMAIN_SEP.member, memberData, input.signingKey),
  }
  return { delegation, member }
}
