import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  workspaceSnapshotSchema,
  type WebBindMode,
  type WorkspaceSnapshot,
} from '@starhive/protocol'

import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { addTrustKey, readTrustKeys } from '../trust.js'
import { generateDeviceIdentity, type DeviceIdentity } from './crypto.js'
import { WorkspaceRuntime, workspaceStateDir } from './runtime.js'

export const MEMBER_BUNDLE_VERSION = 1

export interface WorkspaceMemberBundle {
  version: typeof MEMBER_BUNDLE_VERSION
  workspaceId: string
  deviceId: string
  role: 'member' | 'trusted' | 'untrusted'
  label: string
  identity: DeviceIdentity
  snapshot: WorkspaceSnapshot
  blobs: Record<string, string>
  trustKeys: string[]
  createdAt: string
}

function readJsonSafe(filePath: string): unknown {
  if (!existsSync(filePath)) return undefined
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as unknown
  } catch {
    return undefined
  }
}

async function readTrustKeysSafe(brokerRoot: string): Promise<string[]> {
  try {
    const keys = await readTrustKeys(brokerRoot)
    return keys.filter(k => k.trim() !== '')
  } catch {
    return []
  }
}

/** 在给定的活跃或离线 WorkspaceRuntime 上为指定设备签发自包含成员入域包。 */
export async function exportMemberBundleFromRuntime(
  runtime: WorkspaceRuntime,
  options: {
    brokerRoot: string
    deviceId: string
    label: string
    role?: 'member' | 'trusted' | 'untrusted'
    outPath: string
    force?: boolean
    dryRun?: boolean
    now?: () => number
  },
): Promise<{ workspaceId: string; deviceId: string; role: 'member'; outPath: string }> {
  const ns1 = runtime.store.getNs1()
  if (ns1.revoked[options.deviceId] !== undefined) {
    throw new Error(
      `cannot export member bundle for revoked deviceId ${options.deviceId}; choose a new deviceId instead`,
    )
  }
  if (ns1.members[options.deviceId] !== undefined) {
    if (options.deviceId === ns1.rootDeviceId) {
      throw new Error(
        `cannot export member bundle for root deviceId ${options.deviceId}; choose a new deviceId instead`,
      )
    }
    if (options.force !== true) {
      throw new Error(
        `deviceId ${options.deviceId} already exists in workspace; choose a new deviceId or pass --force on the Root device to rotate its key`,
      )
    }
  }
  const identity = generateDeviceIdentity(options.deviceId)
  if (options.dryRun !== true) {
    await runtime.approveDevice({
      deviceId: identity.deviceId,
      signPubKey: identity.sign.pubKey,
      boxPubKey: identity.box.pubKey,
      role: 'member',
      label: options.label,
    })
  }
  const snapshot = runtime.store.getSnapshot()
  const blobsBase64: Record<string, string> = {}
  for (const entry of Object.values(snapshot.ns2)) {
    for (const ref of entry.data.blobRefs ?? []) {
      const buf = runtime.store.blobs.get(ref.sha256)
      if (buf !== undefined) blobsBase64[ref.sha256] = buf.toString('base64')
    }
  }
  const trustKeys = await readTrustKeysSafe(options.brokerRoot)
  const bundle: WorkspaceMemberBundle = {
    version: MEMBER_BUNDLE_VERSION,
    workspaceId: runtime.workspaceId,
    deviceId: identity.deviceId,
    role: 'member',
    label: options.label,
    identity,
    snapshot,
    blobs: blobsBase64,
    trustKeys,
    createdAt: new Date(Math.floor((options.now ?? Date.now)())).toISOString(),
  }
  atomicWriteJsonSync(options.outPath, bundle, 0o600)
  return {
    workspaceId: runtime.workspaceId,
    deviceId: identity.deviceId,
    role: 'member',
    outPath: options.outPath,
  }
}

/** 从现有 Root 节点为指定设备签发自包含成员入域包（离线回退路径，统一写入 `member`）。 */
export async function exportMemberBundleFromRoot(options: {
  brokerRoot: string
  deviceId: string
  label: string
  role?: 'member' | 'trusted' | 'untrusted'
  outPath: string
  force?: boolean
  now?: () => number
}): Promise<{ workspaceId: string; deviceId: string; role: 'member'; outPath: string }> {
  const runtime = WorkspaceRuntime.load({ root: options.brokerRoot })
  if (runtime === null) {
    throw new Error(`workspace is not initialized at ${options.brokerRoot}`)
  }
  return exportMemberBundleFromRuntime(runtime, options)
}

/** 在目标设备导入成员入域包（写入 Workspace 身份/快照/Blobs 与发布验签公钥，支持可选开启本地 Web）。 */
export async function applyMemberBundle(options: {
  brokerRoot: string
  bundlePath: string
  force?: boolean
  enableWeb?: boolean
  webBind?: WebBindMode
  webPort?: number
  dryRun?: boolean
}): Promise<{
  dryRun: boolean
  workspaceId: string
  deviceId: string
  role: 'member'
  blobCount: number
  trustKeysAdded: number
}> {
  const raw = readJsonSafe(options.bundlePath) as Partial<WorkspaceMemberBundle> | undefined
  if (
    raw === undefined ||
    raw.version !== MEMBER_BUNDLE_VERSION ||
    typeof raw.workspaceId !== 'string' ||
    typeof raw.deviceId !== 'string' ||
    (raw.role !== 'member' && raw.role !== 'trusted' && raw.role !== 'untrusted') ||
    raw.identity === undefined ||
    raw.snapshot === undefined
  ) {
    throw new Error(`invalid workspace member bundle: ${options.bundlePath}`)
  }
  const snapshot = workspaceSnapshotSchema.parse(raw.snapshot)
  const blobEntries = Object.entries(raw.blobs ?? {})
  const trustKeys = Array.isArray(raw.trustKeys)
    ? raw.trustKeys.filter((k): k is string => typeof k === 'string' && k.trim() !== '')
    : []

  if (!options.dryRun && !options.force && WorkspaceRuntime.exists(options.brokerRoot)) {
    throw new Error(
      `workspace already exists at ${workspaceStateDir(options.brokerRoot)}; pass --force to overwrite`,
    )
  }

  if (options.dryRun === true) {
    return {
      dryRun: true,
      workspaceId: raw.workspaceId,
      deviceId: raw.deviceId,
      role: 'member',
      blobCount: blobEntries.length,
      trustKeysAdded: trustKeys.length,
    }
  }

  const runtime = WorkspaceRuntime.importSnapshot({
    root: options.brokerRoot,
    identity: raw.identity,
    snapshot,
  })
  for (const [, b64] of blobEntries) {
    runtime.store.blobs.put(Buffer.from(b64, 'base64'))
  }
  let trustKeysAdded = 0
  for (const pem of trustKeys) {
    const res = await addTrustKey(options.brokerRoot, pem)
    if (res.added) trustKeysAdded += 1
  }
  if (options.enableWeb === true) {
    const nodeCfgPath = join(options.brokerRoot, 'state', 'node-config.json')
    atomicWriteJsonSync(
      nodeCfgPath,
      {
        version: 1,
        web: {
          enabled: true,
          bind: options.webBind ?? 'tailnet',
          port: options.webPort ?? 8443,
        },
      },
      0o600,
    )
  }
  return {
    dryRun: false,
    workspaceId: runtime.workspaceId,
    deviceId: runtime.deviceId,
    role: 'member',
    blobCount: blobEntries.length,
    trustKeysAdded,
  }
}
