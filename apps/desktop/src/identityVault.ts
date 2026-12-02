import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type { DesktopDeviceIdentity, SafeStorageLike } from './types.js'

const ENCRYPTED_IDENTITY_FILENAME = 'identity.enc'
const LEGACY_PLAINTEXT_FILENAME = 'identity.json'

function isValidIdentity(value: unknown): value is DesktopDeviceIdentity {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Partial<DeviceIdentityLike>
  return (
    typeof v.deviceId === 'string' &&
    v.deviceId.trim().length > 0 &&
    typeof v.sign?.pubKey === 'string' &&
    v.sign.pubKey.length > 0 &&
    typeof v.sign?.privKey === 'string' &&
    v.sign.privKey.length > 0 &&
    typeof v.box?.pubKey === 'string' &&
    v.box.pubKey.length > 0 &&
    typeof v.box?.privKey === 'string' &&
    v.box.privKey.length > 0
  )
}

type DeviceIdentityLike = DesktopDeviceIdentity

/**
 * 桌面端设备身份保险库：
 * - 依赖操作系统硬件级钥匙串（macOS Keychain / Windows DPAPI，通过 Electron `safeStorage`）；
 * - 严禁明文降级写盘：若 OS 加密后端不可用直接拒绝保存并抛错；
 * - 原子写盘（0600）并自动清理任何历史遗留明文 `identity.json`（含 `workspace/` 与 `state/workspace/` 两处）。
 */
export class DesktopIdentityVault {
  readonly encryptedPath: string
  readonly legacyPlaintextPaths: readonly string[]
  private readonly safeStorage: SafeStorageLike

  constructor(userDataDir: string, safeStorage: SafeStorageLike) {
    const workspaceDir = join(userDataDir, 'workspace')
    this.encryptedPath = join(workspaceDir, ENCRYPTED_IDENTITY_FILENAME)
    this.legacyPlaintextPaths = [
      join(workspaceDir, LEGACY_PLAINTEXT_FILENAME),
      join(userDataDir, 'state', 'workspace', LEGACY_PLAINTEXT_FILENAME),
    ]
    this.safeStorage = safeStorage
  }

  isAvailable(): boolean {
    return this.safeStorage.isEncryptionAvailable()
  }

  private purgeLegacyPlaintext(): void {
    for (const p of this.legacyPlaintextPaths) {
      if (existsSync(p)) {
        rmSync(p, { force: true })
      }
    }
  }

  load(): DesktopDeviceIdentity | undefined {
    this.purgeLegacyPlaintext()
    if (!existsSync(this.encryptedPath)) return undefined
    if (!this.safeStorage.isEncryptionAvailable()) {
      throw new Error('OS credential encryption (safeStorage) is unavailable; cannot unlock device identity')
    }
    const cipherBuf = readFileSync(this.encryptedPath)
    if (cipherBuf.byteLength === 0) return undefined
    const plain = this.safeStorage.decryptString(cipherBuf)
    const parsed = JSON.parse(plain) as unknown
    if (!isValidIdentity(parsed)) {
      throw new Error('decrypted device identity payload is malformed')
    }
    return parsed
  }

  /**
   * 容错读取身份：当未签名 macOS 重装导致 Keychain 拒绝解密旧密文时，
   * 不抛出致命异常阻断启动，而是返回 `unlockError` 供上层回退到自动挂载本机节点或引导页。
   */
  tryLoad(): { identity?: DesktopDeviceIdentity; unlockError?: string } {
    try {
      const identity = this.load()
      return identity !== undefined ? { identity } : {}
    } catch (error) {
      return { unlockError: error instanceof Error ? error.message : String(error) }
    }
  }

  save(identity: DesktopDeviceIdentity): void {
    if (!isValidIdentity(identity)) {
      throw new Error('refusing to persist invalid device identity')
    }
    if (!this.safeStorage.isEncryptionAvailable()) {
      throw new Error('OS credential encryption (safeStorage) is unavailable; refusing plaintext fallback')
    }
    const encrypted = this.safeStorage.encryptString(JSON.stringify(identity))
    const dir = dirname(this.encryptedPath)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmpPath = `${this.encryptedPath}.tmp.${process.pid}.${Date.now()}`
    try {
      writeFileSync(tmpPath, encrypted, { mode: 0o600 })
      renameSync(tmpPath, this.encryptedPath)
    } catch (error) {
      try {
        rmSync(tmpPath, { force: true })
      } catch {
        // ignore cleanup error
      }
      throw error
    }
    this.purgeLegacyPlaintext()
  }

  clear(): void {
    if (existsSync(this.encryptedPath)) {
      rmSync(this.encryptedPath, { force: true })
    }
    this.purgeLegacyPlaintext()
  }
}
