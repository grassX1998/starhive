import {
  WORKSPACE_DOMAIN_SEP,
  type Hlc,
  type Ns1State,
  type Ns2Entry,
} from '@starhive/protocol'

import {
  sealSecretPayload,
  signCanonical,
  unsealSecretPayload,
  type DeviceIdentity,
  type SecretRecipient,
} from './crypto.js'

/** 收集活跃加密接收方（所有未吊销活跃成员平权分包；指定 targetDeviceIds 时保留 root 与写入方以便后续 Re-wrap/轮换）。 */
export function listActiveSecretRecipients(
  ns1: Ns1State,
  targetDeviceIds?: readonly string[],
  signerDeviceId?: string,
): SecretRecipient[] {
  const targetSet = targetDeviceIds === undefined ? null : new Set(targetDeviceIds)
  const recipients: SecretRecipient[] = []
  for (const member of Object.values(ns1.members)) {
    const id = member.data.deviceId
    if (ns1.revoked[id] !== undefined) continue
    if (
      targetSet === null ||
      targetSet.has(id) ||
      id === ns1.rootDeviceId ||
      id === signerDeviceId
    ) {
      recipients.push({ deviceId: id, boxPubKey: member.data.boxPubKey })
    }
  }
  return recipients
}

/** 构造并签名按设备 X25519 封装的 NS2 Secret 条目。 */
export function buildSealedSecretEntry(input: {
  workspaceId: string
  secretId: string
  plaintext: string
  epoch: number
  hlc: Hlc
  signerDeviceId: string
  signingKey: string
  recipients: readonly SecretRecipient[]
}): { key: string; entry: Ns2Entry } {
  const key = input.secretId.startsWith('secret:') ? input.secretId : `secret:${input.secretId}`
  const sealed = sealSecretPayload({
    workspaceId: input.workspaceId,
    key,
    hlc: input.hlc,
    epoch: input.epoch,
    plaintext: input.plaintext,
    recipients: input.recipients,
  })
  const data = {
    workspaceId: input.workspaceId,
    key,
    epoch: input.epoch,
    hlc: input.hlc,
    deleted: false,
    mode: 'sealed' as const,
    sealed,
  }
  const entry: Ns2Entry = {
    data,
    signerDeviceId: input.signerDeviceId,
    signature: signCanonical(WORKSPACE_DOMAIN_SEP.ns2Entry, data, input.signingKey),
  }
  return { key, entry }
}

/** 使用本机 X25519 私钥解封 NS2 Secret 条目。 */
export function unsealNs2Entry(
  workspaceId: string,
  identity: DeviceIdentity,
  entry: Ns2Entry,
): string | null {
  if (entry.data.mode !== 'sealed' || entry.data.sealed === undefined) return null
  return unsealSecretPayload({
    workspaceId,
    key: entry.data.key,
    hlc: entry.data.hlc,
    epoch: entry.data.epoch,
    sealed: entry.data.sealed,
    deviceId: identity.deviceId,
    boxPrivKey: identity.box.privKey,
  })
}

/** 审批新设备后，同事务为该设备 Re-wrap 授权范围内的活跃 Secrets（全员平权）。 */
export function rewrapSecretsForDevice(input: {
  workspaceId: string
  identity: DeviceIdentity
  ns2: Record<string, Ns2Entry>
  deviceId: string
  grantSecretKeys?: readonly string[]
  putSecret: (
    secretId: string,
    plaintext: string,
    targetDeviceIds?: readonly string[],
  ) => { entry: Ns2Entry }
}): Ns2Entry[] {
  const rewrapped: Ns2Entry[] = []
  const grantSet =
    input.grantSecretKeys === undefined
      ? null
      : new Set(input.grantSecretKeys.map(k => (k.startsWith('secret:') ? k : `secret:${k}`)))

  for (const entry of Object.values(input.ns2)) {
    if (entry.data.deleted || entry.data.mode !== 'sealed' || entry.data.sealed === undefined) {
      continue
    }
    if (grantSet !== null && !grantSet.has(entry.data.key)) {
      continue
    }
    const plain = unsealNs2Entry(input.workspaceId, input.identity, entry)
    if (plain === null) continue
    const existingRecipients = new Set(Object.keys(entry.data.sealed.sealedKeys))
    existingRecipients.add(input.deviceId)
    rewrapped.push(input.putSecret(entry.data.key, plain, [...existingRecipients]).entry)
  }
  return rewrapped
}

/** 吊销设备后，轮换其曾有权解密的 Secret（生成全新 CEK 并排除已吊销设备）。 */
export function rotateSecretExcludingDevice(input: {
  workspaceId: string
  identity: DeviceIdentity
  entry: Ns2Entry
  excludedDeviceId: string
  isRevoked: (deviceId: string) => boolean
  putSecret: (
    secretId: string,
    plaintext: string,
    targetDeviceIds?: readonly string[],
  ) => { entry: Ns2Entry }
}): Ns2Entry | null {
  const { entry } = input
  if (entry.data.deleted || entry.data.sealed === undefined) return null
  const plain = unsealNs2Entry(input.workspaceId, input.identity, entry)
  if (plain === null) return null
  const remainingIds = Object.keys(entry.data.sealed.sealedKeys).filter(
    id => id !== input.excludedDeviceId && !input.isRevoked(id),
  )
  return input.putSecret(entry.data.key, plain, remainingIds).entry
}
