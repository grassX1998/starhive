/**
 * Device SSH credential encryption (WP-P1 §2, oracle-plan §0/§3).
 *
 * The password is retained for an approved deployment target so a control
 * restart can resume without asking again. It is stored as three separate
 * components (`nonce`, `ciphertext`, `tag`) with AES-256-GCM and the device id
 * as AAD, so a row copied to another device cannot be decrypted.
 *
 * Key discipline:
 *   - `pki/device-cred.key` is 32 random bytes, mode 0600, created atomically
 *     (temp file + rename) on the first `encrypt`;
 *   - `decrypt` never creates a key: a missing, mis-sized or unreadable key
 *     fails closed with `CREDENTIAL_KEY_UNAVAILABLE`;
 *   - a tag/AAD mismatch fails with `CREDENTIAL_CORRUPT`; plaintext is never
 *     included in an error or audit record.
 *
 * @module @starhive/control/devices/credentials
 */
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const CREDENTIAL_ALGORITHM = 'aes-256-gcm'
export const CREDENTIAL_KEY_BYTES = 32
const NONCE_BYTES = 12

export type CredentialErrorCode =
  | 'CREDENTIAL_REQUIRED'
  | 'CREDENTIAL_CORRUPT'
  | 'CREDENTIAL_KEY_UNAVAILABLE'

/** Secret-free credential failure with a stable code. */
export class DeviceCredentialError extends Error {
  readonly code: CredentialErrorCode

  constructor(code: CredentialErrorCode, message: string) {
    super(message)
    this.name = 'DeviceCredentialError'
    this.code = code
  }
}

/** Separated ciphertext components persisted in `device_ssh_credentials`. */
export interface EncryptedCredential {
  readonly nonce: string
  readonly ciphertext: string
  readonly tag: string
  readonly algorithm: string
}

/** Resolve `<pki>/device-cred.key`, creating the PKI directory if needed. */
export function defaultCredentialKeyPath(pkiDir: string): string {
  return join(pkiDir, 'device-cred.key')
}

/**
 * Load the credential key without creating it.
 *
 * A key that is missing or not exactly 32 bytes fails closed; control must
 * never silently mint a replacement (that would make every stored password
 * permanently undecryptable while pretending the feature still works).
 */
export function loadCredentialKey(path: string): Buffer {
  let key: Buffer
  try {
    key = readFileSync(path)
  } catch {
    throw new DeviceCredentialError(
      'CREDENTIAL_KEY_UNAVAILABLE',
      'the device credential key is missing; existing passwords cannot be decrypted',
    )
  }
  if (key.length !== CREDENTIAL_KEY_BYTES) {
    throw new DeviceCredentialError(
      'CREDENTIAL_KEY_UNAVAILABLE',
      'the device credential key is corrupt; existing passwords cannot be decrypted',
    )
  }
  return key
}

/**
 * Load the key, creating it atomically on first use.
 *
 * The temp file is `0600` and lives in the same directory as the target, so the
 * rename is atomic. A concurrent creator wins; the loser re-reads the winner's
 * key instead of overwriting it.
 */
export function ensureCredentialKey(path: string): Buffer {
  if (existsSync(path)) return loadCredentialKey(path)
  const directory = dirname(path)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
  const key = randomBytes(CREDENTIAL_KEY_BYTES)
  const temp = join(directory, `.device-cred.${process.pid}.${randomUUID()}.tmp`)
  try {
    writeFileSync(temp, key, { mode: 0o600, flag: 'wx' })
    chmodSync(temp, 0o600)
    try {
      renameSync(temp, path)
    } catch {
      // Another writer won the rename; load that key rather than replacing it.
      if (!existsSync(path)) throw new DeviceCredentialError(
        'CREDENTIAL_KEY_UNAVAILABLE',
        'the device credential key could not be created',
      )
    }
  } finally {
    rmSync(temp, { force: true })
  }
  return loadCredentialKey(path)
}

/** AES-256-GCM cipher bound to one key file. */
export class DeviceCredentialCipher {
  readonly #keyPath: string

  constructor(options: { keyPath: string }) {
    this.#keyPath = options.keyPath
  }

  get keyPath(): string {
    return this.#keyPath
  }

  /** Encrypt for one device (AAD = deviceId). Creates the key on first use. */
  encrypt(deviceId: string, password: string): EncryptedCredential {
    const key = ensureCredentialKey(this.#keyPath)
    const nonce = randomBytes(NONCE_BYTES)
    const cipher = createCipheriv(CREDENTIAL_ALGORITHM, key, nonce)
    cipher.setAAD(Buffer.from(deviceId, 'utf8'))
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(password, 'utf8')),
      cipher.final(),
    ])
    return {
      nonce: nonce.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      algorithm: CREDENTIAL_ALGORITHM,
    }
  }

  /** Decrypt for one device; never creates a key. */
  decrypt(deviceId: string, credential: EncryptedCredential): string {
    const key = loadCredentialKey(this.#keyPath)
    if (credential.algorithm !== CREDENTIAL_ALGORITHM) {
      throw new DeviceCredentialError(
        'CREDENTIAL_CORRUPT',
        'the stored credential names an unsupported algorithm',
      )
    }
    try {
      const decipher = createDecipheriv(
        CREDENTIAL_ALGORITHM,
        key,
        Buffer.from(credential.nonce, 'base64'),
      )
      decipher.setAAD(Buffer.from(deviceId, 'utf8'))
      decipher.setAuthTag(Buffer.from(credential.tag, 'base64'))
      return Buffer.concat([
        decipher.update(Buffer.from(credential.ciphertext, 'base64')),
        decipher.final(),
      ]).toString('utf8')
    } catch {
      throw new DeviceCredentialError(
        'CREDENTIAL_CORRUPT',
        'the stored credential failed authentication',
      )
    }
  }
}
