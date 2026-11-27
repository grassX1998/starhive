import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
  X509Certificate,
  type KeyObject,
} from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

import {
  adminAuthVerifierSchema,
  peerDirectoryDocumentSchema,
  signedPeerDirectorySchema,
  type AdminAuthVerifier,
  type BrokerFeature,
  type CertIssueResponse,
  type PeerDirectoryDocument,
  type PeerDirectoryEntry,
  type SignedPeerDirectory,
  type WebBindMode,
} from '@starhive/protocol'

import type { Auth } from './auth.js'
import type { BrokerHub } from './brokerHub.js'
import { effectiveDeviceHostname, type Store } from './store.js'
import { extractDeviceIdFromCert, signDeviceCsr } from './tls.js'
import { nowIso, type Clock, type Logger } from './types.js'

const DIRECTORY_EPOCH_COUNTER = 'directory_epoch'
const DIRECTORY_TTL_MS = 7 * 24 * 60 * 60 * 1000
const CERT_PROOF_WINDOW_MS = 60_000

interface StoredVerifierFile {
  tokenFingerprint: string
  verifier: AdminAuthVerifier
}

export interface AuthorityServiceOptions {
  root: string
  caDir: string
  store: Store
  auth: Auth
  brokerHub: BrokerHub
  getPublicUrl: () => string | undefined
  clock: Clock
  logger: Logger
}

export interface IssueDeviceCertInput {
  deviceId: string
  csrPem: string
  tailnetIp?: string
  tailnetName?: string
  peerPort?: number
  webEnabled?: boolean
  webBind?: WebBindMode
  webPort?: number
}

function atomicWrite(filePath: string, data: string, mode: number): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`
  writeFileSync(tmp, data, { mode })
  chmodSync(tmp, mode)
  renameSync(tmp, filePath)
}

function loadOrCreateAuthorityKeyPair(root: string): {
  privateKey: KeyObject
  publicKeyPem: string
} {
  const dir = join(root, 'state', 'authority')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const keyPath = join(dir, 'authority.key')
  const pubPath = join(dir, 'authority.pub.pem')
  if (existsSync(keyPath)) {
    chmodSync(keyPath, 0o600)
    const privateKey = createPrivateKey(readFileSync(keyPath, 'utf8'))
    const publicKeyPem = createPublicKey(privateKey)
      .export({ type: 'spki', format: 'pem' })
      .toString()
    if (!existsSync(pubPath)) atomicWrite(pubPath, publicKeyPem, 0o644)
    return { privateKey, publicKeyPem }
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  atomicWrite(keyPath, privatePem, 0o600)
  atomicWrite(pubPath, publicKeyPem, 0o644)
  return { privateKey, publicKeyPem }
}

/** 验证 Authority 签发的 Peer 目录签名与结构；校验失败返回 undefined。 */
export function verifySignedDirectory(
  signed: SignedPeerDirectory,
  authorityPublicKeyPem: string,
): PeerDirectoryDocument | undefined {
  const envelope = signedPeerDirectorySchema.safeParse(signed)
  if (!envelope.success) return undefined
  let sigBytes: Buffer
  try {
    sigBytes = Buffer.from(envelope.data.signature, 'base64')
  } catch {
    return undefined
  }
  if (sigBytes.byteLength === 0) return undefined
  let ok = false
  try {
    const publicKey = createPublicKey(authorityPublicKeyPem)
    ok = cryptoVerify(null, Buffer.from(envelope.data.payload, 'utf8'), publicKey, sigBytes)
  } catch {
    return undefined
  }
  if (!ok) return undefined
  try {
    const parsed = peerDirectoryDocumentSchema.safeParse(JSON.parse(envelope.data.payload))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

/** 构造基于设备 mTLS 证书的请求签名头（用于 8443 复用端口，避免触发浏览器客户端证书弹窗）。 */
export function createCertProofHeader(input: {
  certPem: string
  keyPem: string
  method: string
  pathname: string
  timestampMs?: number
}): string {
  const ts = String(input.timestampMs ?? Date.now())
  const message = Buffer.from(`${ts}\n${input.method.toUpperCase()}\n${input.pathname}`, 'utf8')
  const key = createPrivateKey(input.keyPem)
  const alg = key.asymmetricKeyType === 'ed25519' ? null : 'sha256'
  const signature = cryptoSign(alg, message, key).toString('base64')
  const certB64 = Buffer.from(input.certPem, 'utf8').toString('base64')
  return `StarhiveCert ${ts}.${certB64}.${signature}`
}

/**
 * Domain Authority 服务（mesh.v1 控制面）：
 * - 签发/续签 30 天设备 mTLS 证书（私钥留在设备端）；
 * - 维护单调递增 epoch 的 Ed25519 签名 Peer 目录与吊销清单；
 * - 派生并分发管理员口令单向 scrypt 哈希（绝不广播明文令牌）。
 */
export class AuthorityService {
  private readonly root: string
  private readonly caDir: string
  private readonly store: Store
  private readonly auth: Auth
  private readonly brokerHub: BrokerHub
  private readonly getPublicUrl: () => string | undefined
  private readonly clock: Clock
  private readonly logger: Logger
  private readonly privateKey: KeyObject
  readonly publicKeyPem: string
  private adminAuth: AdminAuthVerifier
  private epoch: number
  private cachedDirectory: { epoch: number; signed: SignedPeerDirectory } | undefined

  constructor(options: AuthorityServiceOptions) {
    this.root = options.root
    this.caDir = options.caDir
    this.store = options.store
    this.auth = options.auth
    this.brokerHub = options.brokerHub
    this.getPublicUrl = options.getPublicUrl
    this.clock = options.clock
    this.logger = options.logger

    const keyPair = loadOrCreateAuthorityKeyPair(this.root)
    this.privateKey = keyPair.privateKey
    this.publicKeyPem = keyPair.publicKeyPem

    const storedEpoch = this.store.getCounter(DIRECTORY_EPOCH_COUNTER)
    this.epoch = storedEpoch !== undefined && Number.isInteger(storedEpoch) && storedEpoch >= 1
      ? storedEpoch
      : 1
    if (storedEpoch === undefined || storedEpoch < 1) {
      this.store.setCounter(DIRECTORY_EPOCH_COUNTER, this.epoch)
    }

    const { verifier, changed } = this.loadOrUpdateAdminVerifier()
    this.adminAuth = verifier
    if (changed) this.bumpEpoch()
  }

  currentEpoch(): number {
    return this.epoch
  }

  /** 节点元数据（如 webEnabled）变更后递增目录 epoch 并推送给在线 mesh 节点。 */
  notifyDirectoryChanged(): void {
    this.bumpEpochAndBroadcast()
  }

  getCaPem(): string | undefined {
    for (const candidate of [join(this.caDir, 'ca.crt'), join(this.root, 'state', 'tls', 'ca.crt')]) {
      try {
        if (existsSync(candidate)) return readFileSync(candidate, 'utf8')
      } catch {
        // CA 目录不可读时降级到 hub 本地保存的公钥副本。
      }
    }
    return undefined
  }

  /** 验证设备 `Authorization: StarhiveCert <ts>.<b64cert>.<b64sig>`，返回合法且未吊销的 deviceId。 */
  verifyCertProof(
    authHeader: string | undefined,
    method: string,
    pathname: string,
  ): string | undefined {
    if (!authHeader) return undefined
    const match = /^StarhiveCert\s+(\d+)\.([A-Za-z0-9+/=]+)\.([A-Za-z0-9+/=]+)$/.exec(
      authHeader.trim(),
    )
    if (!match) return undefined
    const tsStr = match[1] as string
    const certB64 = match[2] as string
    const sigB64 = match[3] as string
    const ts = Number(tsStr)
    if (!Number.isSafeInteger(ts)) return undefined
    const now = this.clock()
    if (Math.abs(now - ts) > CERT_PROOF_WINDOW_MS) return undefined

    const caPem = this.getCaPem()
    if (caPem === undefined) return undefined

    let cert: X509Certificate
    let caCert: X509Certificate
    try {
      const certPem = Buffer.from(certB64, 'base64').toString('utf8')
      cert = new X509Certificate(certPem)
      caCert = new X509Certificate(caPem)
    } catch {
      return undefined
    }

    if (!cert.verify(caCert.publicKey)) return undefined
    const validFrom = Date.parse(cert.validFrom)
    const validTo = Date.parse(cert.validTo)
    if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || now < validFrom || now > validTo) {
      return undefined
    }

    const deviceId = extractDeviceIdFromCert(cert)
    if (deviceId === undefined) return undefined
    if (this.store.isDeviceRevoked(deviceId)) return undefined
    if (this.store.getDevice(deviceId) === undefined) return undefined

    const message = Buffer.from(`${tsStr}\n${method.toUpperCase()}\n${pathname}`, 'utf8')
    const sigBytes = Buffer.from(sigB64, 'base64')
    const alg = cert.publicKey.asymmetricKeyType === 'ed25519' ? null : 'sha256'
    try {
      if (!cryptoVerify(alg, message, cert.publicKey, sigBytes)) return undefined
    } catch {
      return undefined
    }
    return deviceId
  }

  /** 签发或续签设备 mTLS 证书并同步更新 DB 与 Peer 目录。 */
  issueDeviceCert(input: IssueDeviceCertInput): CertIssueResponse {
    const device = this.store.getDevice(input.deviceId)
    if (device === undefined) {
      throw new Error(`unknown device: ${input.deviceId}`)
    }
    if (this.store.isDeviceRevoked(input.deviceId)) {
      throw new Error(`device is revoked: ${input.deviceId}`)
    }
    const effectiveTailnetIp = input.tailnetIp ?? device.tailnetIp ?? undefined
    const effectiveTailnetName = input.tailnetName ?? device.tailnetName ?? undefined
    const signed = signDeviceCsr({
      deviceId: input.deviceId,
      csrPem: input.csrPem,
      caDir: this.caDir,
      ...(effectiveTailnetIp !== undefined ? { tailnetIp: effectiveTailnetIp } : {}),
      ...(effectiveTailnetName !== undefined ? { tailnetName: effectiveTailnetName } : {}),
    })
    this.store.updateDeviceCert(input.deviceId, {
      serial: signed.serial,
      expiresAt: signed.expiresAt,
      ...(input.tailnetIp !== undefined ? { tailnetIp: input.tailnetIp } : {}),
      ...(input.tailnetName !== undefined ? { tailnetName: input.tailnetName } : {}),
      ...(input.peerPort !== undefined ? { peerPort: input.peerPort } : {}),
      ...(input.webEnabled !== undefined ? { webEnabled: input.webEnabled } : {}),
      ...(input.webBind !== undefined ? { webBind: input.webBind } : {}),
      ...(input.webPort !== undefined ? { webPort: input.webPort } : {}),
    })
    const directory = this.bumpEpochAndBroadcast()
    return {
      deviceId: input.deviceId,
      certPem: signed.certPem,
      caPem: signed.caPem,
      serial: signed.serial,
      expiresAt: signed.expiresAt,
      authorityPublicKeyPem: this.publicKeyPem,
      directory,
    }
  }

  /** 移除设备时记录吊销并立即向全网在线节点推送新版目录。 */
  onDeviceRevoked(deviceId: string, reason = 'removed_by_admin'): SignedPeerDirectory {
    this.store.revokeDevice(deviceId, nowIso(this.clock), reason)
    this.logger.info(`authority revoked device ${deviceId} (reason=${reason})`)
    return this.bumpEpochAndBroadcast()
  }

  /** 当设备的 tailnet/peerPort/webEnabled 信息变更时递增目录 epoch 并推送。 */
  onMeshStateChanged(): SignedPeerDirectory {
    return this.bumpEpochAndBroadcast()
  }

  getSignedDirectory(): SignedPeerDirectory {
    if (this.cachedDirectory !== undefined && this.cachedDirectory.epoch === this.epoch) {
      return this.cachedDirectory.signed
    }
    const now = this.clock()
    const authorityUrl = this.getPublicUrl()
    const devices: PeerDirectoryEntry[] = this.store.listDevices().map(row => {
      const features = this.brokerHub.negotiatedFeatures(row.id) as BrokerFeature[]
      return {
        deviceId: row.id,
        hostname: effectiveDeviceHostname(row),
        os: row.os,
        arch: row.arch,
        version: row.version,
        ...(row.home !== null ? { home: row.home } : {}),
        ...(row.tailnetIp !== null ? { tailnetIp: row.tailnetIp } : {}),
        ...(row.tailnetName !== null ? { tailnetName: row.tailnetName } : {}),
        peerPort: row.peerPort ?? 0,
        webEnabled: row.webEnabled,
        ...(row.webBind !== null ? { webBind: row.webBind } : {}),
        ...(row.webPort !== null ? { webPort: row.webPort } : {}),
        features,
        caps: row.caps ?? [],
        lastSeenAt: row.lastSeenAt,
      }
    })
    const revoked = this.store.listRevokedDevices().map(entry => ({
      deviceId: entry.deviceId,
      revokedAt: entry.revokedAt,
      ...(entry.reason !== null ? { reason: entry.reason } : {}),
    }))
    const doc: PeerDirectoryDocument = peerDirectoryDocumentSchema.parse({
      version: 1,
      epoch: this.epoch,
      generatedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + DIRECTORY_TTL_MS).toISOString(),
      ...(authorityUrl !== undefined ? { authorityUrl } : {}),
      adminAuth: this.adminAuth,
      devices,
      revoked,
    })
    const payload = JSON.stringify(doc)
    const signature = cryptoSign(null, Buffer.from(payload, 'utf8'), this.privateKey).toString(
      'base64',
    )
    const signed: SignedPeerDirectory = { payload, signature }
    this.cachedDirectory = { epoch: this.epoch, signed }
    return signed
  }

  private bumpEpoch(): void {
    this.epoch += 1
    this.store.setCounter(DIRECTORY_EPOCH_COUNTER, this.epoch)
    this.cachedDirectory = undefined
  }

  private bumpEpochAndBroadcast(): SignedPeerDirectory {
    this.bumpEpoch()
    const directory = this.getSignedDirectory()
    this.brokerHub.broadcastMeshEvent('directory.sync', { directory })
    return directory
  }

  private loadOrUpdateAdminVerifier(): { verifier: AdminAuthVerifier; changed: boolean } {
    const file = join(this.root, 'state', 'admin-auth-verifier.json')
    const fingerprint = this.auth.adminTokenFingerprint()
    let previousRev = 0
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<StoredVerifierFile>
        const validVerifier = adminAuthVerifierSchema.safeParse(parsed.verifier)
        if (validVerifier.success) {
          previousRev = validVerifier.data.rev
          if (parsed.tokenFingerprint === fingerprint) {
            return { verifier: validVerifier.data, changed: false }
          }
        }
      } catch {
        // 文件损坏时重新派生。
      }
    }
    const salt = randomBytes(16)
    const hash = this.auth.deriveAdminScryptHash(salt)
    const verifier: AdminAuthVerifier = {
      scheme: 'scrypt-v1',
      salt: salt.toString('base64url'),
      hash: hash.toString('base64url'),
      rev: previousRev + 1,
    }
    const stored: StoredVerifierFile = { tokenFingerprint: fingerprint, verifier }
    atomicWrite(file, `${JSON.stringify(stored, null, 2)}\n`, 0o600)
    return { verifier, changed: previousRev > 0 }
  }
}
