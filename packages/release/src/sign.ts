import {
  type KeyObject,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from 'node:crypto'
import { chmod, mkdir, open, readFile, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { TextDecoder } from 'node:util'

import { artifactManifestSchema, type ArtifactManifest } from '@starhive/protocol'

import { sha256Hex } from './digest.js'
import { type ReleaseErrorCode, ReleaseError } from './errors.js'

/**
 * manifest 以 ed25519 签名：签名对象是 manifest 的**原始字节**，结构校验在验签之后。
 * 私钥只以 PEM 文件形式存在（0600），本模块不打印、不返回私钥内容。
 */

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export interface SigningKeyInfo {
  keyPath: string
  publicKeyPem: string
  /** sha256(SPKI DER) 的 hex 前 16 位，用于 UI 展示与 trust.json 比对。 */
  fingerprint: string
  /** false 表示 keyPath 已存在，本次未覆盖。 */
  created: boolean
}

export interface ManifestSignerInfo {
  publicKeyPem: string
  fingerprint: string
}

export type ManifestVerificationResult =
  | { ok: true; manifest: ArtifactManifest; signer: ManifestSignerInfo }
  | { ok: false; error: { code: ReleaseErrorCode; message: string } }

function failure(code: ReleaseErrorCode, message: string): {
  ok: false
  error: { code: ReleaseErrorCode; message: string }
} {
  return { ok: false, error: { code, message } }
}

function assertEd25519Public(state: KeyObject, label: string): void {
  if (state.asymmetricKeyType !== 'ed25519') {
    throw new ReleaseError('BAD_KEY', `${label} is not an ed25519 key`)
  }
}

function fingerprintOf(publicKey: KeyObject): string {
  const der = publicKey.export({ type: 'spki', format: 'der' })
  return sha256Hex(der).slice(0, 16)
}

function publicKeyObjectFromPem(publicKeyPem: string): KeyObject {
  let publicKey: KeyObject
  try {
    publicKey = createPublicKey(publicKeyPem)
  } catch {
    throw new ReleaseError('BAD_KEY', 'trusted public key is not a valid PEM key')
  }
  assertEd25519Public(publicKey, 'trusted public key')
  return publicKey
}

/** 公钥指纹：sha256(SPKI DER) 的 hex 前 16 位。 */
export function fingerprintPublicKey(publicKeyPem: string): string {
  return fingerprintOf(publicKeyObjectFromPem(publicKeyPem))
}

function publicKeyPemFromPrivate(privateKeyPem: string): string {
  let privateKey: KeyObject
  try {
    privateKey = createPrivateKey(privateKeyPem)
  } catch {
    throw new ReleaseError('BAD_KEY', 'signing key is not a valid PEM private key')
  }
  assertEd25519Public(privateKey, 'signing key')
  try {
    return createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString()
  } catch {
    throw new ReleaseError('BAD_KEY', 'cannot derive public key from signing key')
  }
}

/**
 * 生成 ed25519 签名私钥（PKCS8 PEM）到 keyPath：
 * 目录 0700、文件 0600；已存在则**不覆盖**，返回现有 key 的公钥与指纹（created=false）。
 */
export async function generateSigningKey(keyPath: string): Promise<SigningKeyInfo> {
  const target = resolve(keyPath)
  const dir = dirname(target)
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(dir, 0o700)
  } catch (error) {
    throw new ReleaseError('IO_ERROR', `cannot prepare key directory ${dir}: ${(error as Error).message}`)
  }

  let created = false
  const { privateKey } = generateKeyPairSync('ed25519')
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

  try {
    const handle = await open(target, 'wx', 0o600)
    try {
      await handle.writeFile(privateKeyPem, 'utf8')
      await handle.sync()
    } catch (error) {
      await handle.close().catch(() => undefined)
      await rm(target, { force: true }).catch(() => undefined)
      throw error
    }
    await handle.close()
    await chmod(target, 0o600)
    created = true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      if (error instanceof ReleaseError) throw error
      throw new ReleaseError('IO_ERROR', `cannot write signing key ${target}: ${(error as Error).message}`)
    }
  }

  let existingPem: string
  try {
    existingPem = await readFile(target, 'utf8')
  } catch (error) {
    throw new ReleaseError('IO_ERROR', `cannot read signing key ${target}: ${(error as Error).message}`)
  }
  const publicKeyPem = publicKeyPemFromPrivate(existingPem)
  return {
    keyPath: target,
    publicKeyPem,
    fingerprint: fingerprintPublicKey(publicKeyPem),
    created,
  }
}

/** 对 manifest 原始字节签名，返回标准 base64（ed25519 签名固定 64 字节）。 */
export function signManifest(manifestJsonBytes: Uint8Array, privateKeyPem: string): string {
  let privateKey: KeyObject
  try {
    privateKey = createPrivateKey(privateKeyPem)
  } catch {
    throw new ReleaseError('BAD_KEY', 'signing key is not a valid PEM private key')
  }
  assertEd25519Public(privateKey, 'signing key')
  return sign(null, Buffer.from(manifestJsonBytes), privateKey).toString('base64')
}

function decodeSignature(signature: string): Buffer | undefined {
  const trimmed = signature.trim()
  if (trimmed.length === 0 || trimmed.length % 4 !== 0) return undefined
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) return undefined
  const decoded = Buffer.from(trimmed, 'base64')
  if (decoded.length !== 64) return undefined
  if (decoded.toString('base64') !== trimmed) return undefined
  return decoded
}

/**
 * 先验签名（对原始字节），再用 `artifactManifestSchema` 校验结构。
 * 返回结果对象而非抛错，便于 gateway/broker 直接映射到 HTTP/协议错误。
 */
export function verifyManifest(
  manifestBytes: Uint8Array,
  signature: string,
  trustedPublicKeys: readonly string[],
): ManifestVerificationResult {
  const bytes = Buffer.from(manifestBytes)
  if (trustedPublicKeys.length === 0) {
    return failure('BAD_SIGNATURE', 'no trusted public keys configured')
  }
  const signatureBytes = decodeSignature(signature)
  if (signatureBytes === undefined) {
    return failure('BAD_SIGNATURE', 'signature must be 64 bytes encoded as standard base64')
  }

  let signer: ManifestSignerInfo | undefined
  for (const pem of trustedPublicKeys) {
    let publicKey: KeyObject
    try {
      publicKey = publicKeyObjectFromPem(pem)
    } catch (error) {
      return failure(
        'BAD_KEY',
        error instanceof ReleaseError ? error.message : 'trusted public key is not usable',
      )
    }
    let valid = false
    try {
      valid = verify(null, bytes, publicKey, signatureBytes)
    } catch {
      valid = false
    }
    if (valid) {
      signer = { publicKeyPem: pem, fingerprint: fingerprintOf(publicKey) }
      break
    }
  }
  if (signer === undefined) {
    return failure('BAD_SIGNATURE', 'manifest signature does not match any trusted key')
  }

  let text: string
  try {
    text = utf8Decoder.decode(bytes)
  } catch {
    return failure('BAD_MANIFEST', 'manifest is not valid UTF-8')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    return failure('BAD_MANIFEST', 'manifest is not valid JSON')
  }
  const result = artifactManifestSchema.safeParse(parsed)
  if (!result.success) {
    const detail = result.error.issues
      .map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ')
    return failure('BAD_MANIFEST', `manifest schema violation: ${detail}`)
  }
  return { ok: true, manifest: result.data, signer }
}

export interface VerifyArtifactOptions {
  tgzPath: string
  manifestBytes: Uint8Array
  sig: string
  trustedKeys: readonly string[]
}

/**
 * 验签 + 计算 tgz 的 sha256 与 manifest.sha256 比对；成功时返回解析后的 manifest。
 * 签名与结构错误来自 verifyManifest，摘要不符为 DIGEST_MISMATCH。
 */
export async function verifyArtifact(
  options: VerifyArtifactOptions,
): Promise<ManifestVerificationResult> {
  const verified = verifyManifest(options.manifestBytes, options.sig, options.trustedKeys)
  if (!verified.ok) return verified

  let tgz: Buffer
  try {
    tgz = await readFile(options.tgzPath)
  } catch (error) {
    return failure('IO_ERROR', `cannot read artifact ${options.tgzPath}: ${(error as Error).message}`)
  }
  const digest = sha256Hex(tgz)
  if (digest !== verified.manifest.sha256) {
    return failure(
      'DIGEST_MISMATCH',
      `artifact sha256 ${digest} does not match manifest ${verified.manifest.sha256}`,
    )
  }
  return verified
}
