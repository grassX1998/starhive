import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { atomicWriteFileSync, atomicWriteJsonSync } from '../shared/atomicFs.js'
import { generateDeviceIdentity, type DeviceIdentity } from './crypto.js'

export function workspaceStateDir(root: string): string {
  return join(root, 'state', 'workspace')
}

export function workspaceIdentityPath(root: string): string {
  return join(workspaceStateDir(root), 'identity.json')
}

export function workspaceRootKeyPath(root: string): string {
  return join(workspaceStateDir(root), 'root.key')
}

export function workspaceSnapshotPath(root: string): string {
  return join(workspaceStateDir(root), 'snapshot.json')
}

/** 读取或创建本机永久 Ed25519 + X25519 身份（持久化于 `<root>/state/workspace/identity.json` 0600）。 */
export function ensureLocalDeviceIdentity(root: string, preferredDeviceId?: string): DeviceIdentity {
  const filePath = workspaceIdentityPath(root)
  if (existsSync(filePath)) {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as DeviceIdentity
    if (
      typeof parsed?.deviceId === 'string' &&
      typeof parsed?.sign?.pubKey === 'string' &&
      typeof parsed?.sign?.privKey === 'string' &&
      typeof parsed?.box?.pubKey === 'string' &&
      typeof parsed?.box?.privKey === 'string'
    ) {
      return parsed
    }
  }
  const identity = generateDeviceIdentity(preferredDeviceId)
  atomicWriteJsonSync(filePath, identity, 0o600)
  return identity
}

export function readLocalDeviceIdentity(root: string): DeviceIdentity | null {
  const filePath = workspaceIdentityPath(root)
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as DeviceIdentity
  } catch {
    return null
  }
}

export function writeWorkspaceRootKey(root: string, rootPrivKeyB64: string): void {
  atomicWriteFileSync(workspaceRootKeyPath(root), `${rootPrivKeyB64.trim()}\n`, 0o600)
}

export function readWorkspaceRootKey(root: string): string | undefined {
  const filePath = workspaceRootKeyPath(root)
  if (!existsSync(filePath)) return undefined
  const text = readFileSync(filePath, 'utf8').trim()
  return text.length > 0 ? text : undefined
}
