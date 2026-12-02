import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  scryptSync,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from 'node:crypto'

import {
  formatHlc,
  type AdminAuthVerifier,
  type Hlc,
  type SealedKeyEnvelope,
  type SealedPayload,
} from '@starhive/protocol'

import { canonicalJson } from './canonical.js'

/** RFC 8410 Ed25519 PKCS#8 固定 16 字节 DER 前缀 + 32 字节原始种子。 */
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')
const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'
const AES_GCM_TAG_BYTES = 16
const AES_GCM_NONCE_BYTES = 12
const CEK_BYTES = 32

export interface KeyPairB64 {
  /** SPKI DER base64 */
  pubKey: string
  /** PKCS#8 DER base64 */
  privKey: string
}

export interface DeviceIdentity {
  deviceId: string
  sign: KeyPairB64
  box: KeyPairB64
}

export interface SecretRecipient {
  deviceId: string
  boxPubKey: string
}

// ---------------------------------------------------------------------------
// 2048 无歧义词表（16 × 16 × 8 = 2048，供 24 词 Recovery Key 编码 256-bit 熵 + 8-bit 校验和）
// ---------------------------------------------------------------------------

const WORD_PART_A = [
  'ba', 'be', 'bi', 'bo', 'da', 'de', 'di', 'do',
  'fa', 'fe', 'fi', 'fo', 'ga', 'ge', 'gi', 'go',
] as const
const WORD_PART_B = [
  'ka', 'ke', 'ki', 'ko', 'la', 'le', 'li', 'lo',
  'ma', 'me', 'mi', 'mo', 'na', 'ne', 'ni', 'no',
] as const
const WORD_PART_C = ['n', 'r', 's', 't', 'l', 'm', 'k', 'p'] as const

const RECOVERY_WORDS: string[] = []
const RECOVERY_WORD_INDEX = new Map<string, number>()

for (const a of WORD_PART_A) {
  for (const b of WORD_PART_B) {
    for (const c of WORD_PART_C) {
      const word = `${a}${b}${c}`
      RECOVERY_WORD_INDEX.set(word, RECOVERY_WORDS.length)
      RECOVERY_WORDS.push(word)
    }
  }
}

function encodeBase32(bytes: Uint8Array): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31]
  }
  return out
}

export function generateEd25519KeyPair(): KeyPairB64 {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    pubKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  }
}

export function generateX25519KeyPair(): KeyPairB64 {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  return {
    pubKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  }
}

/** 使用 Ed25519 PKCS#8 base64 私钥对原始 UTF-8 字符串签名（返回 base64url 签名）。 */
export function signUtf8Ed25519(message: string, privKeyB64: string): string {
  const privKey = createPrivateKey({
    key: Buffer.from(privKeyB64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  })
  return cryptoSign(null, Buffer.from(message, 'utf8'), privKey).toString('base64url')
}

/** 使用 Ed25519 SPKI base64 公钥核验原始 UTF-8 字符串签名（兼容 base64url 与标准 base64）。 */
export function verifyUtf8Ed25519(message: string, signature: string, pubKeyB64: string): boolean {
  try {
    const pubKey = createPublicKey({
      key: Buffer.from(pubKeyB64, 'base64'),
      format: 'der',
      type: 'spki',
    })
    const sigBuf =
      signature.includes('-') || signature.includes('_')
        ? Buffer.from(signature, 'base64url')
        : Buffer.from(signature, 'base64')
    if (sigBuf.byteLength !== 64) return false
    return cryptoVerify(null, Buffer.from(message, 'utf8'), pubKey, sigBuf)
  } catch {
    return false
  }
}

/** 从 32 字节种子确定性派生 Ed25519 密钥对（用于 WorkspaceRootKey 与 Recovery Key 恢复）。 */
export function ed25519KeyPairFromSeed(seed: Buffer): KeyPairB64 {
  if (seed.byteLength !== 32) {
    throw new Error(`Ed25519 seed must be 32 bytes, got ${seed.byteLength}`)
  }
  const pkcs8Der = Buffer.concat([ED25519_PKCS8_PREFIX, seed])
  const privKeyObj = createPrivateKey({ key: pkcs8Der, format: 'der', type: 'pkcs8' })
  const pubKeyObj = createPublicKey(privKeyObj)
  return {
    pubKey: pubKeyObj.export({ type: 'spki', format: 'der' }).toString('base64'),
    privKey: pkcs8Der.toString('base64'),
  }
}

/** 生成 32 字节随机种子并编码为带 8-bit SHA-256 校验和的 24 词 Recovery Phrase。 */
export function generateRecoveryKey(): { seed: Buffer; phrase: string; rootKey: KeyPairB64 } {
  const seed = randomBytes(32)
  const phrase = encodeRecoveryPhrase(seed)
  return { seed, phrase, rootKey: ed25519KeyPairFromSeed(seed) }
}

/** 将 32 字节种子编码为 24 词助记词（256-bit 熵 + 8-bit SHA-256 校验和 = 24 × 11-bit）。 */
export function encodeRecoveryPhrase(seed: Buffer): string {
  if (seed.byteLength !== 32) {
    throw new Error(`Recovery seed must be 32 bytes, got ${seed.byteLength}`)
  }
  const checksum = createHash('sha256').update(seed).digest()[0] as number
  const combined = Buffer.concat([seed, Buffer.from([checksum])])
  const words: string[] = []
  let bitBuf = 0
  let bitCount = 0
  for (const byte of combined) {
    bitBuf = (bitBuf << 8) | byte
    bitCount += 8
    while (bitCount >= 11) {
      const idx = (bitBuf >>> (bitCount - 11)) & 0x7ff
      words.push(RECOVERY_WORDS[idx] as string)
      bitCount -= 11
    }
  }
  return words.join(' ')
}

/** 解码并校验 24 词 Recovery Phrase，还原 32 字节种子与 WorkspaceRootKey。 */
export function decodeRecoveryPhrase(phrase: string): { seed: Buffer; rootKey: KeyPairB64 } {
  const tokens = phrase
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(w => w.length > 0)
  if (tokens.length !== 24) {
    throw new Error(`Recovery phrase must have 24 words, got ${tokens.length}`)
  }
  const bytes: number[] = []
  let bitBuf = 0
  let bitCount = 0
  for (const word of tokens) {
    const idx = RECOVERY_WORD_INDEX.get(word)
    if (idx === undefined) {
      throw new Error(`Invalid recovery word: ${word}`)
    }
    bitBuf = (bitBuf << 11) | idx
    bitCount += 11
    while (bitCount >= 8) {
      bytes.push((bitBuf >>> (bitCount - 8)) & 0xff)
      bitCount -= 8
    }
  }
  const buf = Buffer.from(bytes)
  const seed = buf.subarray(0, 32)
  const providedChecksum = buf[32] as number
  const expectedChecksum = createHash('sha256').update(seed).digest()[0] as number
  if (providedChecksum !== expectedChecksum) {
    throw new Error('Recovery phrase checksum mismatch')
  }
  return { seed, rootKey: ed25519KeyPairFromSeed(seed) }
}

/** 生成单台设备的永久身份（Ed25519 签名密钥 + X25519 解密密钥）。 */
export function generateDeviceIdentity(deviceId?: string): DeviceIdentity {
  const sign = generateEd25519KeyPair()
  const box = generateX25519KeyPair()
  const resolvedId =
    deviceId ??
    `dev_${encodeBase32(createHash('sha256').update(Buffer.from(sign.pubKey, 'base64')).digest().subarray(0, 10))}`
  return { deviceId: resolvedId, sign, box }
}

/** 由 WorkspaceRootKey 公钥派生不可变 workspaceId（`ws_<26位base32>`）。 */
export function deriveWorkspaceId(rootPubKeyB64: string): string {
  const digest = createHash('sha256')
    .update(Buffer.from(rootPubKeyB64, 'base64'))
    .digest()
    .subarray(0, 16)
  return `ws_${encodeBase32(digest)}`
}

/** 由 workspaceId + 新设备签名公钥确定性派生 6 位数字核对码（防中间人替换公钥）。 */
export function deriveSasCode(workspaceId: string, signPubKeyB64: string): string {
  const digest = createHash('sha256')
    .update(`${workspaceId}\0${signPubKeyB64}`, 'utf8')
    .digest()
  const num = digest.readUInt32BE(0) % 1_000_000
  return String(num).padStart(6, '0')
}

/** 对规范化 JSON 加域分隔前缀做 Ed25519 签名。 */
export function signCanonical(domainSep: string, data: unknown, privKeyB64: string): string {
  const message = Buffer.from(`${domainSep}${canonicalJson(data)}`, 'utf8')
  const privKey = createPrivateKey({
    key: Buffer.from(privKeyB64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  })
  return cryptoSign(null, message, privKey).toString('base64')
}

/** 校验域分隔前缀 + 规范化 JSON 的 Ed25519 签名。 */
export function verifyCanonical(
  domainSep: string,
  data: unknown,
  signatureB64: string,
  pubKeyB64: string,
): boolean {
  try {
    const message = Buffer.from(`${domainSep}${canonicalJson(data)}`, 'utf8')
    const sigBytes = Buffer.from(signatureB64, 'base64')
    if (sigBytes.byteLength === 0) return false
    const pubKey = createPublicKey({
      key: Buffer.from(pubKeyB64, 'base64'),
      format: 'der',
      type: 'spki',
    })
    return cryptoVerify(null, message, pubKey, sigBytes)
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// 单向密封信封（Per-Device Sealed Envelope: AES-256-GCM + X25519-HKDF）
// ---------------------------------------------------------------------------

function buildSecretAad(workspaceId: string, key: string, hlc: Hlc, epoch: number): Buffer {
  return Buffer.from(`${workspaceId}\0${key}\0${formatHlc(hlc)}\0${epoch}`, 'utf8')
}

function wrapCekForDevice(
  workspaceId: string,
  recipient: SecretRecipient,
  cek: Buffer,
): SealedKeyEnvelope {
  const eph = generateKeyPairSync('x25519')
  const recipientPub = createPublicKey({
    key: Buffer.from(recipient.boxPubKey, 'base64'),
    format: 'der',
    type: 'spki',
  })
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: recipientPub })
  const wrapKey = Buffer.from(
    hkdfSync(
      'sha256',
      shared,
      Buffer.from(workspaceId, 'utf8'),
      Buffer.from(`starhive.ws.v1.wrap|${recipient.deviceId}`, 'utf8'),
      32,
    ),
  )
  const nonce = randomBytes(AES_GCM_NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', wrapKey, nonce)
  cipher.setAAD(Buffer.from(`${workspaceId}\0${recipient.deviceId}`, 'utf8'))
  const enc = Buffer.concat([cipher.update(cek), cipher.final(), cipher.getAuthTag()])
  return {
    ephPub: eph.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    nonce: nonce.toString('base64'),
    ct: enc.toString('base64'),
  }
}

function unwrapCekForDevice(
  workspaceId: string,
  deviceId: string,
  boxPrivKeyB64: string,
  envelope: SealedKeyEnvelope,
): Buffer | null {
  try {
    const privKey = createPrivateKey({
      key: Buffer.from(boxPrivKeyB64, 'base64'),
      format: 'der',
      type: 'pkcs8',
    })
    const ephPub = createPublicKey({
      key: Buffer.from(envelope.ephPub, 'base64'),
      format: 'der',
      type: 'spki',
    })
    const shared = diffieHellman({ privateKey: privKey, publicKey: ephPub })
    const wrapKey = Buffer.from(
      hkdfSync(
        'sha256',
        shared,
        Buffer.from(workspaceId, 'utf8'),
        Buffer.from(`starhive.ws.v1.wrap|${deviceId}`, 'utf8'),
        32,
      ),
    )
    const raw = Buffer.from(envelope.ct, 'base64')
    if (raw.byteLength <= AES_GCM_TAG_BYTES) return null
    const ct = raw.subarray(0, raw.byteLength - AES_GCM_TAG_BYTES)
    const tag = raw.subarray(raw.byteLength - AES_GCM_TAG_BYTES)
    const decipher = createDecipheriv('aes-256-gcm', wrapKey, Buffer.from(envelope.nonce, 'base64'))
    decipher.setAAD(Buffer.from(`${workspaceId}\0${deviceId}`, 'utf8'))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ct), decipher.final()])
  } catch {
    return null
  }
}

/** 封装 Secret 明文，为每个被授权设备生成独立 X25519 信封（每次生成全新随机 CEK 保证前向安全）。 */
export function sealSecretPayload(input: {
  workspaceId: string
  key: string
  hlc: Hlc
  epoch: number
  plaintext: string
  recipients: readonly SecretRecipient[]
}): SealedPayload {
  const cek = randomBytes(CEK_BYTES)
  const nonce = randomBytes(AES_GCM_NONCE_BYTES)
  const aad = buildSecretAad(input.workspaceId, input.key, input.hlc, input.epoch)
  const cipher = createCipheriv('aes-256-gcm', cek, nonce)
  cipher.setAAD(aad)
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(input.plaintext, 'utf8')),
    cipher.final(),
    cipher.getAuthTag(),
  ])
  const sealedKeys: Record<string, SealedKeyEnvelope> = {}
  for (const recipient of input.recipients) {
    sealedKeys[recipient.deviceId] = wrapCekForDevice(input.workspaceId, recipient, cek)
  }
  return {
    nonce: nonce.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    sealedKeys,
  }
}

/** 使用本机 X25519 私钥解封 Secret；未授权、AAD 不匹配或密文被篡改一律返回 null。 */
export function unsealSecretPayload(input: {
  workspaceId: string
  key: string
  hlc: Hlc
  epoch: number
  sealed: SealedPayload
  deviceId: string
  boxPrivKey: string
}): string | null {
  const envelope = input.sealed.sealedKeys[input.deviceId]
  if (envelope === undefined) return null
  const cek = unwrapCekForDevice(input.workspaceId, input.deviceId, input.boxPrivKey, envelope)
  if (cek === null || cek.byteLength !== CEK_BYTES) return null
  try {
    const raw = Buffer.from(input.sealed.ciphertext, 'base64')
    if (raw.byteLength < AES_GCM_TAG_BYTES) return null
    const ct = raw.subarray(0, raw.byteLength - AES_GCM_TAG_BYTES)
    const tag = raw.subarray(raw.byteLength - AES_GCM_TAG_BYTES)
    const aad = buildSecretAad(input.workspaceId, input.key, input.hlc, input.epoch)
    const decipher = createDecipheriv(
      'aes-256-gcm',
      cek,
      Buffer.from(input.sealed.nonce, 'base64'),
    )
    decipher.setAAD(aad)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Workspace Web 访问口令（scrypt-v1，物理隔离于 Trusted 私钥）
// ---------------------------------------------------------------------------

export function createWebAuthVerifier(passphrase: string, rev: number): AdminAuthVerifier {
  const salt = randomBytes(16)
  const hash = scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 })
  return {
    scheme: 'scrypt-v1',
    salt: salt.toString('base64url'),
    hash: hash.toString('base64url'),
    rev,
  }
}

export function verifyWebAuthPassphrase(
  candidate: string,
  verifier: AdminAuthVerifier,
): boolean {
  if (verifier.scheme !== 'scrypt-v1') return false
  try {
    const salt = Buffer.from(verifier.salt, 'base64url')
    const expected = Buffer.from(verifier.hash, 'base64url')
    const actual = scryptSync(candidate, salt, expected.byteLength, { N: 16384, r: 8, p: 1 })
    if (actual.byteLength !== expected.byteLength) return false
    return timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}
