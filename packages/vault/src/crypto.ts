/**
 * B′ storage crypto (docs/21 §4.5, docs/16 §2.4): passphrase → scrypt KEK →
 * AES-256-GCM over the whole store blob.
 *
 * The KEK exists only in process memory. The on-disk file is a JSON envelope
 * (salt/nonce/ciphertext/tag) so the format is inspectable without the secret.
 * There is deliberately no OS keyring in M4 (none is available on the target
 * host); the threat model is honest: this protects against accidental
 * disclosure/logs/transcripts, not a malicious same-UID process.
 *
 * @module @starhive/vault/crypto
 */
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
} from 'node:crypto'

/** scrypt cost parameters fixed by docs/16 §2.4. */
export const KDF_PARAMS = {
  N: 2 ** 15,
  r: 8,
  p: 1,
  keyLen: 32,
  /** 128 * N * r ≈ 32 MiB plus overhead; Node's default maxmem is too small. */
  maxmem: 128 * 1024 * 1024,
} as const

/** Bound to the envelope version so a blob cannot be replayed as another format. */
const AAD = Buffer.from('starhive-vault-store/v1', 'utf8')

const NONCE_BYTES = 12
const SALT_BYTES = 32

/** On-disk envelope. */
export interface VaultStoreFile {
  readonly version: 1
  readonly kdf: {
    readonly name: 'scrypt'
    readonly salt: string
    readonly N: number
    readonly r: number
    readonly p: number
    readonly keyLen: number
  }
  readonly nonce: string
  readonly ciphertext: string
  readonly tag: string
}

/** Derive the KEK from a passphrase and a fresh/loaded salt. */
export function deriveKek(passphrase: string, salt: Buffer): Buffer {
  const pass = Buffer.from(passphrase, 'utf8')
  try {
    return scryptSync(pass, salt, KDF_PARAMS.keyLen, {
      N: KDF_PARAMS.N,
      r: KDF_PARAMS.r,
      p: KDF_PARAMS.p,
      maxmem: KDF_PARAMS.maxmem,
    })
  } finally {
    // Best effort: strings are immutable, but the temporary byte copy is not.
    pass.fill(0)
  }
}

/** Encrypt a UTF-8 plaintext blob into the on-disk envelope. */
export function encryptStore(plaintext: string, kek: Buffer, salt: Buffer): VaultStoreFile {
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', kek, nonce)
  cipher.setAAD(AAD)
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    version: 1,
    kdf: {
      name: 'scrypt',
      salt: salt.toString('base64'),
      N: KDF_PARAMS.N,
      r: KDF_PARAMS.r,
      p: KDF_PARAMS.p,
      keyLen: KDF_PARAMS.keyLen,
    },
    nonce: nonce.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    tag: tag.toString('base64'),
  }
}

/** Decrypt an envelope; any mismatch (wrong passphrase/corruption) throws. */
export function decryptStore(file: VaultStoreFile, kek: Buffer): string {
  const nonce = Buffer.from(file.nonce, 'base64')
  const tag = Buffer.from(file.tag, 'base64')
  const ciphertext = Buffer.from(file.ciphertext, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', kek, nonce)
  decipher.setAAD(AAD)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
}

/** Generate the salt used for first initialization. */
export function newSalt(): Buffer {
  return randomBytes(SALT_BYTES)
}

/** Best-effort key zeroization (returns the same buffer for testability). */
export function zeroizeBuffer(buffer: Buffer | undefined): undefined {
  buffer?.fill(0)
  return undefined
}

/** Narrow an unknown value to a plausible envelope before decrypting. */
export function isVaultStoreFile(value: unknown): value is VaultStoreFile {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  const kdf = record.kdf
  return (
    record.version === 1 &&
    typeof kdf === 'object' &&
    kdf !== null &&
    (kdf as Record<string, unknown>).name === 'scrypt' &&
    typeof record.nonce === 'string' &&
    typeof record.ciphertext === 'string' &&
    typeof record.tag === 'string'
  )
}

/** Salt from an existing envelope. */
export function saltFromFile(file: VaultStoreFile): Buffer {
  return Buffer.from(file.kdf.salt, 'base64')
}
