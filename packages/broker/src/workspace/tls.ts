import { execFileSync } from 'node:child_process'
import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

import type { WorkspaceRole } from '@starhive/protocol'

import { extractDeviceIdFromCert, type DeviceTlsMaterial } from '../mesh/certManager.js'
import type { DeviceIdentity } from './crypto.js'
import type { WorkspaceStore } from './store.js'

const CERT_VALID_DAYS = 365
const CERT_RENEW_WITHIN_DAYS = 30

function atomicWrite(filePath: string, data: string, mode: number): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  writeFileSync(tmp, data, { mode })
  chmodSync(tmp, mode)
  renameSync(tmp, filePath)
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
  return /^[0-9a-fA-F:.]+$/.test(ip) && (ip.includes('.') || ip.includes(':'))
}

/**
 * 为 Zero-Hub 节点用本机永久 Ed25519 `identity.sign` 私钥签发自签名 X.509 证书：
 * - 无需任何中心 CA；
 * - TLS 握手原生证明对端持有 `identity.sign` 私钥；
 * - 对端通过比对证书 SPKI 公钥与 Workspace NS1 成员表完成零信任认证。
 */
export function ensureWorkspaceSelfSignedTls(options: {
  stateDir: string
  identity: DeviceIdentity
  tailnetIp?: string
  extraIps?: readonly string[]
}): DeviceTlsMaterial {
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

  if (existsSync(certPath) && existsSync(keyPath)) {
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

  mkdirSync(tlsDir, { recursive: true, mode: 0o700 })
  const tmp = mkdtempSync(join(tlsDir, '.selfcert-'))
  try {
    const tmpKey = join(tmp, 'device.key')
    const tmpCert = join(tmp, 'device.crt')
    const tmpExt = join(tmp, 'ext.cnf')
    writeFileSync(tmpKey, keyPem, { mode: 0o600 })

    const sanEntries = [
      `URI:spiffe://starhive/device/${options.identity.deviceId}`,
      'DNS:localhost',
      ...uniqueIps.map(ip => `IP:${ip}`),
    ]
    writeFileSync(
      tmpExt,
      [
        '[req]',
        'distinguished_name = dn',
        'x509_extensions = v3_ext',
        'prompt = no',
        '[dn]',
        `CN = ${options.identity.deviceId}`,
        '[v3_ext]',
        'basicConstraints = critical,CA:FALSE',
        'keyUsage = critical,digitalSignature',
        'extendedKeyUsage = serverAuth,clientAuth',
        `subjectAltName = ${sanEntries.join(',')}`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    )

    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-new',
        '-key',
        tmpKey,
        '-out',
        tmpCert,
        '-days',
        String(CERT_VALID_DAYS),
        '-config',
        tmpExt,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )

    const certPem = readFileSync(tmpCert, 'utf8')
    atomicWrite(keyPath, keyPem, 0o600)
    atomicWrite(certPath, certPem, 0o600)
    const parsed = new X509Certificate(certPem)
    return {
      keyPem,
      certPem,
      caPem: certPem,
      expiresAt: new Date(Date.parse(parsed.validTo)).toISOString(),
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

export type WorkspacePeerCertVerifyResult =
  | { ok: true; deviceId: string; role: WorkspaceRole }
  | { ok: false; reason: string }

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
    return { ok: false, reason: 'missing SPIFFE deviceId in peer certificate' }
  }
  if (expectedDeviceId !== undefined && deviceId !== expectedDeviceId) {
    return { ok: false, reason: `peer deviceId mismatch: expected ${expectedDeviceId}, got ${deviceId}` }
  }
  if (store.isRevoked(deviceId)) {
    return { ok: false, reason: `device ${deviceId} is revoked` }
  }
  const member = store.getSnapshot().ns1.members[deviceId]
  if (member === undefined) {
    return { ok: false, reason: `device ${deviceId} is not a workspace member` }
  }
  const pubKeySpki = extractPublicKeySpkiB64(certInput)
  if (pubKeySpki === undefined || pubKeySpki !== member.data.signPubKey) {
    return { ok: false, reason: `peer certificate public key does not match NS1 member ${deviceId}` }
  }
  return { ok: true, deviceId, role: member.data.role }
}
