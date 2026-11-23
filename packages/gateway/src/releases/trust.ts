import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { atomicWriteFile, currentLink, stateDir } from '@starhive/launcher/txn'
import { artifactManifestSchema } from '@starhive/protocol'
import { fingerprintPublicKey } from '@starhive/release'

export interface TrustedKey {
  publicKeyPem: string
  fingerprint: string
  addedAt: string
}

interface TrustFile {
  keys: TrustedKey[]
}

function trustPath(root: string): string {
  return join(stateDir(root), 'trust.json')
}

export function readTrustedKeys(root: string): TrustedKey[] {
  let raw: string
  try {
    raw = readFileSync(trustPath(root), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return []
  }
  if (typeof parsed !== 'object' || parsed === null) return []
  const keys = (parsed as Partial<TrustFile>).keys
  if (!Array.isArray(keys)) return []
  return keys.filter(
    (key): key is TrustedKey =>
      typeof key === 'object' &&
      key !== null &&
      typeof (key as TrustedKey).publicKeyPem === 'string' &&
      typeof (key as TrustedKey).fingerprint === 'string',
  )
}

/** 安装受信公钥（幂等）。仅接受 ed25519 公钥 PEM。 */
export function addTrustedKey(root: string, publicKeyPem: string): TrustedKey {
  const fingerprint = fingerprintPublicKey(publicKeyPem)
  const existing = readTrustedKeys(root)
  const found = existing.find(key => key.fingerprint === fingerprint)
  if (found !== undefined) return found
  const key: TrustedKey = {
    publicKeyPem,
    fingerprint,
    addedAt: new Date().toISOString(),
  }
  const next: TrustFile = { keys: [...existing, key] }
  mkdirSync(stateDir(root), { recursive: true, mode: 0o700 })
  atomicWriteFile(trustPath(root), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  return key
}

/** 当前 gateway 版本：优先构建注入，否则读 `<root>/current/manifest.json`，最后退到包版本。 */
export function readCurrentVersion(root: string): string {
  const injected = process.env.STARHIVE_GATEWAY_VERSION
  if (injected !== undefined && injected.length > 0) return injected
  try {
    const manifest = artifactManifestSchema.safeParse(
      JSON.parse(readFileSync(join(currentLink(root), 'manifest.json'), 'utf8')) as unknown,
    )
    if (manifest.success) return manifest.data.version
  } catch {
    // 没有 current/manifest.json 时退回包版本。
  }
  try {
    // src/releases 与 lib/ 均位于 packages/gateway/ 之下；发布制品内找不到时退回占位版本。
    const raw = readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    if (typeof parsed.version === 'string' && parsed.version.length > 0) return parsed.version
  } catch {
    // 裸进程以外（发布制品）由 current/manifest.json 提供版本。
  }
  return '0.0.0'
}
