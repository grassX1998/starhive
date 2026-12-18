import { createPrivateKey, randomBytes, sign as cryptoSign, X509Certificate } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'

import {
  normalizeWorkspaceRole,
  workspaceDeltaSchema,
  type WorkspaceDelta,
  type WorkspaceRole,
} from '@starhive/protocol'

import { atomicWriteFileSync } from '../shared/atomicFs.js'
import { extractDeviceIdFromCert, type DeviceTlsMaterial } from '../shared/tlsMaterial.js'
import type { DeviceIdentity } from './crypto.js'
import type { WorkspaceStore } from './store.js'

const CERT_VALID_DAYS = 365
const CERT_RENEW_WITHIN_DAYS = 30

// ASN.1 DER 编码原语（零外部依赖，跨 Linux / macOS / Windows 生成 Ed25519 自签 X.509 v3 证书）
function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len])
  const bytes: number[] = []
  let n = len
  while (n > 0) {
    bytes.unshift(n & 0xff)
    n >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.byteLength), content])
}

function derSeq(items: readonly Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items))
}

function derSet(items: readonly Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items))
}

function derInt(value: Buffer | number): Buffer {
  if (typeof value === 'number') {
    const bytes: number[] = []
    let n = value
    do {
      bytes.unshift(n & 0xff)
      n >>= 8
    } while (n > 0)
    if ((bytes[0]! & 0x80) !== 0) bytes.unshift(0x00)
    return derTag(0x02, Buffer.from(bytes))
  }
  const buf = (value[0]! & 0x80) !== 0 ? Buffer.concat([Buffer.from([0x00]), value]) : value
  return derTag(0x02, buf)
}

function derOid(parts: readonly number[]): Buffer {
  const out: number[] = [parts[0]! * 40 + parts[1]!]
  for (let i = 2; i < parts.length; i += 1) {
    let n = parts[i]!
    const encoded: number[] = [n & 0x7f]
    n >>>= 7
    while (n > 0) {
      encoded.unshift((n & 0x7f) | 0x80)
      n >>>= 7
    }
    out.push(...encoded)
  }
  return derTag(0x06, Buffer.from(out))
}

function derBitString(bytes: Buffer, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]))
}

function derOctetString(bytes: Buffer): Buffer {
  return derTag(0x04, bytes)
}

function derBool(v: boolean): Buffer {
  return derTag(0x01, Buffer.from([v ? 0xff : 0x00]))
}

function derUtf8(text: string): Buffer {
  return derTag(0x0c, Buffer.from(text, 'utf8'))
}

function derTime(date: Date): Buffer {
  const pad = (n: number, w = 2): string => String(n).padStart(w, '0')
  const y = date.getUTCFullYear()
  const rest =
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z'
  if (y >= 1950 && y <= 2049) {
    return derTag(0x17, Buffer.from(`${pad(y % 100)}${rest}`, 'ascii'))
  }
  return derTag(0x18, Buffer.from(`${pad(y, 4)}${rest}`, 'ascii'))
}

function parseIpBytes(ip: string): Buffer | undefined {
  const kind = isIP(ip)
  if (kind === 4) {
    const parts = ip.split('.').map(Number)
    if (parts.length === 4 && parts.every(p => p >= 0 && p <= 255)) {
      return Buffer.from(parts)
    }
    return undefined
  }
  if (kind === 6) {
    const [leftRaw, rightRaw] = ip.split('::')
    const left = leftRaw ? leftRaw.split(':').filter(Boolean) : []
    const right = rightRaw ? rightRaw.split(':').filter(Boolean) : []
    const missing = 8 - (left.length + right.length)
    if (missing < 0) return undefined
    const groups = [...left, ...Array<string>(missing).fill('0'), ...right]
    if (groups.length !== 8) return undefined
    const out = Buffer.alloc(16)
    for (let i = 0; i < 8; i += 1) {
      out.writeUInt16BE(Number.parseInt(groups[i]!, 16), i * 2)
    }
    return out
  }
  return undefined
}

function buildExtension(oid: readonly number[], critical: boolean, value: Buffer): Buffer {
  return derSeq(
    critical
      ? [derOid(oid), derBool(true), derOctetString(value)]
      : [derOid(oid), derOctetString(value)],
  )
}

const OID_ED25519 = [1, 3, 101, 112] as const
const OID_CN = [2, 5, 4, 3] as const
const OID_BASIC_CONSTRAINTS = [2, 5, 29, 19] as const
const OID_KEY_USAGE = [2, 5, 29, 15] as const
const OID_EXT_KEY_USAGE = [2, 5, 29, 37] as const
const OID_SAN = [2, 5, 29, 17] as const
const OID_SERVER_AUTH = [1, 3, 6, 1, 5, 5, 7, 3, 1] as const
const OID_CLIENT_AUTH = [1, 3, 6, 1, 5, 5, 7, 3, 2] as const

function generateSelfSignedEd25519CertPem(input: {
  identity: DeviceIdentity
  ips: readonly string[]
  validDays?: number
}): string {
  const privKey = createPrivateKey({
    key: Buffer.from(input.identity.sign.privKey, 'base64'),
    format: 'der',
    type: 'pkcs8',
  })
  const spkiDer = Buffer.from(input.identity.sign.pubKey, 'base64')
  const ed25519Alg = derSeq([derOid(OID_ED25519)])

  const serial = randomBytes(16)
  serial[0] = (serial[0]! & 0x7f) | 0x01

  const name = derSeq([derSet([derSeq([derOid(OID_CN), derUtf8(input.identity.deviceId)])])])
  const now = new Date(Date.now() - 60_000)
  const until = new Date(Date.now() + (input.validDays ?? CERT_VALID_DAYS) * 86_400_000)

  const sanItems: Buffer[] = [
    derTag(0x86, Buffer.from(`spiffe://starhive/device/${input.identity.deviceId}`, 'ascii')),
    derTag(0x82, Buffer.from('localhost', 'ascii')),
  ]
  for (const ip of input.ips) {
    const ipBuf = parseIpBytes(ip)
    if (ipBuf !== undefined) sanItems.push(derTag(0x87, ipBuf))
  }

  const extensions = derSeq([
    buildExtension(OID_BASIC_CONSTRAINTS, true, derSeq([])),
    buildExtension(OID_KEY_USAGE, true, derBitString(Buffer.from([0x80]), 7)),
    buildExtension(OID_EXT_KEY_USAGE, false, derSeq([derOid(OID_SERVER_AUTH), derOid(OID_CLIENT_AUTH)])),
    buildExtension(OID_SAN, false, derSeq(sanItems)),
  ])

  const tbs = derSeq([
    derTag(0xa0, derInt(2)),
    derInt(serial),
    ed25519Alg,
    name,
    derSeq([derTime(now), derTime(until)]),
    name,
    spkiDer,
    derTag(0xa3, extensions),
  ])

  const sig = cryptoSign(null, tbs, privKey)
  const certDer = derSeq([tbs, ed25519Alg, derBitString(sig, 0)])
  const b64 = certDer.toString('base64')
  const lines = b64.match(/.{1,64}/g) ?? [b64]
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`
}

/** 将 PKCS#8 DER base64 私钥转换为标准 PEM 字符串。 */
export function pkcs8B64ToPem(privKeyB64: string): string {
  const keyObj = createPrivateKey({
    key: Buffer.from(privKeyB64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  })
  return keyObj.export({ type: 'pkcs8', format: 'pem' }).toString()
}

/** 从 X.509 证书提取公钥 SPKI DER base64（与 WorkspaceStore NS1 `signPubKey` 格式完全一致）。 */
export function extractPublicKeySpkiB64(certInput: string | X509Certificate): string | undefined {
  try {
    const cert = typeof certInput === 'string' ? new X509Certificate(certInput) : certInput
    return cert.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  } catch {
    return undefined
  }
}

function certDaysRemaining(certPem: string, now = Date.now()): number {
  const validTo = Date.parse(new X509Certificate(certPem).validTo)
  return (validTo - now) / 86_400_000
}

function certHasSanIp(certPem: string, ip: string): boolean {
  const san = new X509Certificate(certPem).subjectAltName ?? ''
  return san.split(',').some(part => part.trim() === `IP Address:${ip}`)
}

function isIpv4OrIpv6(ip: string): boolean {
  return isIP(ip) !== 0
}

/**
 * 为 Zero-Hub 节点或纯客户端用本机永久 Ed25519 `identity.sign` 私钥签发自签名 X.509 证书：
 * - 纯 Node.js `node:crypto` 生成，零外部 `openssl` 依赖（兼容 Linux / macOS / Windows）；
 * - 当 `persistKey: false`（如 Electron DesktopHost）时完全在内存签发，严禁将任何私钥明文落盘；
 * - 对端通过比对证书 SPKI 公钥与 Workspace NS1 成员表完成零信任认证。
 */
export function ensureWorkspaceSelfSignedTls(options: {
  stateDir: string
  identity: DeviceIdentity
  tailnetIp?: string
  extraIps?: readonly string[]
  /** 是否持久化 `device.key`/`device.crt` 到磁盘（默认 true；桌面端须传 false 避免明文私钥落盘）。 */
  persistKey?: boolean
}): DeviceTlsMaterial {
  const persistKey = options.persistKey ?? true
  const tlsDir = join(options.stateDir, 'tls')
  const keyPath = join(tlsDir, 'device.key')
  const certPath = join(tlsDir, 'device.crt')
  const keyPem = pkcs8B64ToPem(options.identity.sign.privKey)

  const requiredIps = [
    '127.0.0.1',
    ...(options.tailnetIp !== undefined && isIpv4OrIpv6(options.tailnetIp) ? [options.tailnetIp] : []),
    ...(options.extraIps ?? []).filter(isIpv4OrIpv6),
  ]
  const uniqueIps = [...new Set(requiredIps)]

  if (persistKey && existsSync(certPath) && existsSync(keyPath)) {
    try {
      const existingCert = readFileSync(certPath, 'utf8')
      const pubMatches = extractPublicKeySpkiB64(existingCert) === options.identity.sign.pubKey
      const idMatches = extractDeviceIdFromCert(existingCert) === options.identity.deviceId
      const ipsMatch = uniqueIps.every(ip => certHasSanIp(existingCert, ip))
      const remaining = certDaysRemaining(existingCert)
      if (pubMatches && idMatches && ipsMatch && remaining >= CERT_RENEW_WITHIN_DAYS) {
        const parsed = new X509Certificate(existingCert)
        return {
          keyPem,
          certPem: existingCert,
          caPem: existingCert,
          expiresAt: new Date(Date.parse(parsed.validTo)).toISOString(),
        }
      }
    } catch {
      // 证书损坏或无法解析，重新签发。
    }
  }

  const certPem = generateSelfSignedEd25519CertPem({
    identity: options.identity,
    ips: uniqueIps,
  })
  const parsed = new X509Certificate(certPem)

  if (persistKey) {
    mkdirSync(tlsDir, { recursive: true, mode: 0o700 })
    atomicWriteFileSync(keyPath, keyPem, 0o600)
    atomicWriteFileSync(certPath, certPem, 0o600)
  }

  return {
    keyPem,
    certPem,
    caPem: certPem,
    expiresAt: new Date(Date.parse(parsed.validTo)).toISOString(),
  }
}

export const REVOKE_PROOF_HEADER = 'x-starhive-revoke-proof'
const MAX_REVOKE_PROOF_HEADER_CHARS = 16 * 1024

export type WorkspacePeerCertVerifyResult =
  | { ok: true; deviceId: string; role: WorkspaceRole }
  | {
      ok: false
      code: 'invalid_cert' | 'revoked' | 'unknown_member'
      deviceId?: string
      reason: string
    }

export type PeerCertClassification =
  | { status: 'ok'; deviceId: string }
  | { status: 'revoked'; deviceId: string; proofHeader?: string }
  | { status: 'unknown_member'; deviceId: string }
  | { status: 'invalid' }

/** 构造含签名吊销证明（及必要委托证书）的 base64url Header，供对端零信任核验自吊销。 */
export function buildRevokeProofHeader(store: WorkspaceStore, deviceId: string): string | undefined {
  const snap = store.getSnapshot()
  const rev = snap.ns1.revoked[deviceId]
  if (rev === undefined) return undefined
  const delegation = snap.ns1.delegations[rev.signerDeviceId]
  const delta: WorkspaceDelta = {
    ns1: {
      revoked: [rev],
      ...(delegation !== undefined ? { delegations: [delegation] } : {}),
    },
  }
  const encoded = Buffer.from(JSON.stringify(delta), 'utf8').toString('base64url')
  return encoded.length <= MAX_REVOKE_PROOF_HEADER_CHARS ? encoded : undefined
}

/** 解码并结构校验 `x-starhive-revoke-proof` Header（不含签名验真，验真由 WorkspaceStore 执行）。 */
export function decodeRevokeProofHeader(header: string): WorkspaceDelta | undefined {
  if (header.length === 0 || header.length > MAX_REVOKE_PROOF_HEADER_CHARS) return undefined
  try {
    const raw = JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as unknown
    const parsed = workspaceDeltaSchema.safeParse(raw)
    if (!parsed.success) return undefined
    if ((parsed.data.ns1?.revoked?.length ?? 0) === 0) return undefined
    return parsed.data
  } catch {
    return undefined
  }
}

/** 将入站证书结果分类为 ok / revoked(含签证明) / unknown_member(可重试) / invalid。 */
export function classifyWorkspacePeerCert(
  certInput: string | X509Certificate,
  store: WorkspaceStore,
): PeerCertClassification {
  const res = verifyWorkspacePeerCert(certInput, store)
  if (res.ok) return { status: 'ok', deviceId: res.deviceId }
  if (res.code === 'revoked' && res.deviceId !== undefined) {
    const proofHeader = buildRevokeProofHeader(store, res.deviceId)
    return {
      status: 'revoked',
      deviceId: res.deviceId,
      ...(proofHeader !== undefined ? { proofHeader } : {}),
    }
  }
  if (res.code === 'unknown_member' && res.deviceId !== undefined) {
    return { status: 'unknown_member', deviceId: res.deviceId }
  }
  return { status: 'invalid' }
}

/**
 * 零信任核验对端 mTLS X.509 证书（完全不依赖中心 CA）：
 * 1. 从证书 SAN 提取 SPIFFE `deviceId`；
 * 2. 若指定 `expectedDeviceId`（出站连接），强制匹配目标设备；
 * 3. 在 Workspace NS1 中核验该设备未吊销、仍为活跃成员；
 * 4. 核验 TLS 证书公钥 SPKI 与 NS1 `member.data.signPubKey` 完全一致。
 */
export function verifyWorkspacePeerCert(
  certInput: string | X509Certificate,
  store: WorkspaceStore,
  expectedDeviceId?: string,
): WorkspacePeerCertVerifyResult {
  const deviceId = extractDeviceIdFromCert(certInput)
  if (deviceId === undefined) {
    return { ok: false, code: 'invalid_cert', reason: 'missing SPIFFE deviceId in peer certificate' }
  }
  if (expectedDeviceId !== undefined && deviceId !== expectedDeviceId) {
    return {
      ok: false,
      code: 'invalid_cert',
      deviceId,
      reason: `peer deviceId mismatch: expected ${expectedDeviceId}, got ${deviceId}`,
    }
  }
  if (store.isRevoked(deviceId)) {
    return { ok: false, code: 'revoked', deviceId, reason: `device ${deviceId} is revoked` }
  }
  const member = store.getSnapshot().ns1.members[deviceId]
  if (member === undefined) {
    return {
      ok: false,
      code: 'unknown_member',
      deviceId,
      reason: `device ${deviceId} is not a workspace member`,
    }
  }
  const pubKeySpki = extractPublicKeySpkiB64(certInput)
  if (pubKeySpki === undefined || pubKeySpki !== member.data.signPubKey) {
    return {
      ok: false,
      code: 'invalid_cert',
      deviceId,
      reason: `peer certificate public key does not match NS1 member ${deviceId}`,
    }
  }
  return { ok: true, deviceId, role: normalizeWorkspaceRole(member.data.role) }
}
