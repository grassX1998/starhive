import { execFileSync } from 'node:child_process'
import {
  createPrivateKey,
  createPublicKey,
  randomBytes,
  scryptSync,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
  X509Certificate,
} from 'node:crypto'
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

import {
  certIssueResponseSchema,
  peerDirectoryDocumentSchema,
  projectsListResponseSchema,
  signedPeerDirectorySchema,
  type AdminAuthVerifier,
  type CertIssueResponse,
  type PeerDirectoryDocument,
  type PeerProjectItem,
  type SignedPeerDirectory,
  type WebBindMode,
} from '@starhive/protocol'

import type { Credentials } from '../enroll.js'
import { gatewayRequest } from '../http.js'
import { silentLogger, type Logger } from '../log.js'

const DEVICE_SPIFFE_PREFIX = 'spiffe://starhive/device/'
const SAFE_DEVICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const DEFAULT_RENEW_WITHIN_DAYS = 10
const DEFAULT_DIRECTORY_POLL_MS = 60_000
const DEFAULT_CERT_CHECK_MS = 12 * 60 * 60 * 1000

export interface DeviceTlsMaterial {
  keyPem: string
  certPem: string
  caPem: string
  expiresAt: string
}

export interface MeshCertManagerOptions {
  root: string
  credentials: Credentials
  gatewayUrl: string
  ca?: string | null
  logger?: Logger
  renewWithinDays?: number
  directoryPollMs?: number
  certCheckMs?: number
  fetchImpl?: typeof fetch
  onCertReloaded?: (material: DeviceTlsMaterial) => void
  onDirectoryUpdated?: (doc: PeerDirectoryDocument) => void
}

export interface EnsureCertContext {
  tailnetIp?: string
  tailnetName?: string
  peerPort?: number
  webEnabled?: boolean
  webBind?: WebBindMode
  webPort?: number
}

function atomicWrite(filePath: string, data: string, mode: number): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  writeFileSync(tmp, data, { mode })
  chmodSync(tmp, mode)
  renameSync(tmp, filePath)
}

/** 从设备 X.509 证书中提取唯一 SPIFFE deviceId。 */
export function extractDeviceIdFromCert(certInput: string | X509Certificate): string | undefined {
  let cert: X509Certificate
  try {
    cert = typeof certInput === 'string' ? new X509Certificate(certInput) : certInput
  } catch {
    return undefined
  }
  const raw = cert.subjectAltName ?? ''
  const matched: string[] = []
  for (const entry of raw.split(/,\s*/)) {
    if (!entry.startsWith('URI:')) continue
    const uri = entry.slice(4)
    if (!uri.startsWith(DEVICE_SPIFFE_PREFIX)) continue
    const id = uri.slice(DEVICE_SPIFFE_PREFIX.length)
    if (SAFE_DEVICE_ID_PATTERN.test(id)) matched.push(id)
  }
  return matched.length === 1 ? matched[0] : undefined
}

/** 在设备本地生成 ECDSA P-256 私钥与 CSR（私钥永不离开设备）。 */
export function generateLocalKeyAndCsr(
  workDir: string,
  deviceId: string,
  existingKeyPem?: string,
): { keyPem: string; csrPem: string } {
  mkdirSync(workDir, { recursive: true, mode: 0o700 })
  const tmp = mkdtempSync(join(workDir, '.csr-'))
  try {
    const keyPath = join(tmp, 'device.key')
    const csrPath = join(tmp, 'device.csr')
    if (existingKeyPem !== undefined) {
      writeFileSync(keyPath, existingKeyPem, { mode: 0o600 })
    } else {
      execFileSync('openssl', ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', keyPath], {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      chmodSync(keyPath, 0o600)
    }
    execFileSync(
      'openssl',
      ['req', '-new', '-key', keyPath, '-subj', `/CN=${deviceId}`, '-out', csrPath],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    return {
      keyPem: readFileSync(keyPath, 'utf8'),
      csrPem: readFileSync(csrPath, 'utf8'),
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** 构造 `Authorization: StarhiveCert <ts>.<b64cert>.<b64sig>` 证明头。 */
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

/** 验签 Authority 签发的 Ed25519 Peer 目录。 */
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
  try {
    const publicKey = createPublicKey(authorityPublicKeyPem)
    const ok = cryptoVerify(null, Buffer.from(envelope.data.payload, 'utf8'), publicKey, sigBytes)
    if (!ok) return undefined
    const parsed = peerDirectoryDocumentSchema.safeParse(JSON.parse(envelope.data.payload))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

/** 用 Authority 同步的 scrypt-v1 校验器验证管理员口令（明文永不在节点间广播）。 */
export function verifyAdminPassword(candidate: string, verifier: AdminAuthVerifier): boolean {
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

function certDaysRemaining(certPem: string, now = Date.now()): number {
  const validTo = Date.parse(new X509Certificate(certPem).validTo)
  return (validTo - now) / 86_400_000
}

function certHasSanIp(certPem: string, ip: string): boolean {
  const san = new X509Certificate(certPem).subjectAltName ?? ''
  return san.split(',').some(part => part.trim() === `IP Address:${ip}`)
}

/**
 * 设备侧 mTLS 证书与签名 Peer 目录管理器：
 * - 存量设备自动通过 `POST /api/certs/bootstrap` 领证，私钥只在本地生成；
 * - 剩余不足 10 天自动调用 `POST /api/certs/renew` 续签并热通知 PeerServer / WebServer；
 * - 维护本地 `state/directory.json`（Ed25519 验签 + epoch 防回滚 + 吊销集合）。
 */
export class MeshCertManager {
  private readonly root: string
  private readonly credentials: Credentials
  private readonly gatewayUrl: string
  private readonly gatewayCa: string | null
  private readonly logger: Logger
  private readonly renewWithinDays: number
  private readonly directoryPollMs: number
  private readonly certCheckMs: number
  private readonly fetchImpl?: typeof fetch
  private readonly onCertReloaded?: (material: DeviceTlsMaterial) => void
  private readonly onDirectoryUpdated?: (doc: PeerDirectoryDocument) => void

  private material: DeviceTlsMaterial | null = null
  private authorityPublicKeyPem: string | null = null
  private directory: PeerDirectoryDocument | null = null
  private signedDirectory: SignedPeerDirectory | null = null
  private revokedSet = new Set<string>()
  private dirTimer: NodeJS.Timeout | null = null
  private certTimer: NodeJS.Timeout | null = null
  private lastContext: EnsureCertContext = {}
  private closed = false

  constructor(options: MeshCertManagerOptions) {
    this.root = options.root
    this.credentials = options.credentials
    this.gatewayUrl = options.gatewayUrl.replace(/\/+$/, '')
    this.gatewayCa = options.ca ?? null
    this.logger = options.logger ?? silentLogger
    this.renewWithinDays = options.renewWithinDays ?? DEFAULT_RENEW_WITHIN_DAYS
    this.directoryPollMs = options.directoryPollMs ?? DEFAULT_DIRECTORY_POLL_MS
    this.certCheckMs = options.certCheckMs ?? DEFAULT_CERT_CHECK_MS
    this.fetchImpl = options.fetchImpl
    this.onCertReloaded = options.onCertReloaded
    this.onDirectoryUpdated = options.onDirectoryUpdated
    this.loadFromDisk()
  }

  get tlsMaterial(): DeviceTlsMaterial | null {
    return this.material
  }

  get currentDirectory(): PeerDirectoryDocument | null {
    return this.directory
  }

  get currentSignedDirectory(): SignedPeerDirectory | null {
    return this.signedDirectory
  }

  get authorityPublicKey(): string | null {
    return this.authorityPublicKeyPem
  }

  isRevoked(deviceId: string): boolean {
    return this.revokedSet.has(deviceId)
  }

  /** 启动后台定期目录同步与证书续签检查。 */
  startBackgroundTasks(): void {
    if (this.closed) return
    if (this.directoryPollMs > 0 && this.dirTimer === null) {
      this.dirTimer = setInterval(() => {
        void this.syncDirectory().catch(error => {
          this.logger.debug(`directory sync skipped: ${String(error)}`)
        })
      }, this.directoryPollMs)
      this.dirTimer.unref()
    }
    if (this.certCheckMs > 0 && this.certTimer === null) {
      this.certTimer = setInterval(() => {
        void this.ensureCert(this.lastContext).catch(error => {
          this.logger.warn(`periodic cert renewal check failed: ${String(error)}`)
        })
      }, this.certCheckMs)
      this.certTimer.unref()
    }
  }

  close(): void {
    this.closed = true
    if (this.dirTimer !== null) {
      clearInterval(this.dirTimer)
      this.dirTimer = null
    }
    if (this.certTimer !== null) {
      clearInterval(this.certTimer)
      this.certTimer = null
    }
  }

  /** 确保本机持有有效 mTLS 证书；缺失则 bootstrap，临期则 renew。 */
  async ensureCert(ctx: EnsureCertContext = {}): Promise<DeviceTlsMaterial | null> {
    this.lastContext = { ...this.lastContext, ...ctx }
    if (this.material !== null) {
      try {
        const remaining = certDaysRemaining(this.material.certPem)
        const sanMatches =
          ctx.tailnetIp === undefined || certHasSanIp(this.material.certPem, ctx.tailnetIp)
        if (remaining >= this.renewWithinDays && sanMatches) {
          return this.material
        }
      } catch {
        // 证书解析异常，重新申请。
      }
    }

    const tlsDir = join(this.root, 'state', 'tls')
    const existingKey = this.material?.keyPem
    const { keyPem, csrPem } = generateLocalKeyAndCsr(tlsDir, this.credentials.deviceId, existingKey)
    const isRenew = this.material !== null
    const pathname = isRenew ? '/api/certs/renew' : '/api/certs/bootstrap'
    const authHeader =
      isRenew && this.material !== null
        ? createCertProofHeader({
            certPem: this.material.certPem,
            keyPem: this.material.keyPem,
            method: 'POST',
            pathname,
          })
        : `Bearer ${this.credentials.deviceId}.${this.credentials.deviceSecret}`

    const payload = {
      csrPem,
      ...(ctx.tailnetIp !== undefined ? { tailnetIp: ctx.tailnetIp } : {}),
      ...(ctx.tailnetName !== undefined ? { tailnetName: ctx.tailnetName } : {}),
      ...(ctx.peerPort !== undefined ? { peerPort: ctx.peerPort } : {}),
      ...(ctx.webEnabled !== undefined ? { webEnabled: ctx.webEnabled } : {}),
      ...(ctx.webBind !== undefined ? { webBind: ctx.webBind } : {}),
      ...(ctx.webPort !== undefined ? { webPort: ctx.webPort } : {}),
    }

    let response = await this.httpRequest('POST', pathname, authHeader, payload)
    // 若旧证书已过期导致 StarhiveCert 续签 401，回退使用 Bearer bootstrap 恢复。
    if (isRenew && response.status === 401) {
      response = await this.httpRequest(
        'POST',
        '/api/certs/bootstrap',
        `Bearer ${this.credentials.deviceId}.${this.credentials.deviceSecret}`,
        payload,
      )
    }
    if (response.status < 200 || response.status > 299) {
      throw new Error(`cert issuance (${pathname}) failed: HTTP ${response.status}`)
    }
    const parsed = certIssueResponseSchema.safeParse(JSON.parse(response.body))
    if (!parsed.success) {
      throw new Error('cert issuance returned invalid payload')
    }
    this.persistIssuedCert(keyPem, parsed.data)
    return this.material
  }

  /** 应用来自控制面推送或拉取的签名 Peer 目录（验签 + 防回滚）。 */
  applySignedDirectory(signed: SignedPeerDirectory): PeerDirectoryDocument | null {
    if (this.authorityPublicKeyPem === null) return null
    const doc = verifySignedDirectory(signed, this.authorityPublicKeyPem)
    if (doc === undefined) {
      this.logger.warn('ignoring PeerDirectory with invalid Ed25519 signature')
      return null
    }
    if (this.directory !== null && doc.epoch < this.directory.epoch) {
      this.logger.warn(
        `ignoring stale PeerDirectory epoch ${doc.epoch} < current ${this.directory.epoch}`,
      )
      return null
    }
    this.directory = doc
    this.signedDirectory = signed
    this.revokedSet = new Set(doc.revoked.map(entry => entry.deviceId))
    atomicWrite(
      join(this.root, 'state', 'directory.json'),
      `${JSON.stringify(signed, null, 2)}\n`,
      0o600,
    )
    this.onDirectoryUpdated?.(doc)
    return doc
  }

  /** 向 Authority 增量拉取 Peer 目录（304 无变化）。 */
  async syncDirectory(): Promise<PeerDirectoryDocument | null> {
    const pathname = '/api/directory'
    const query = this.directory !== null ? `?sinceEpoch=${this.directory.epoch}` : ''
    const authHeader =
      this.material !== null
        ? createCertProofHeader({
            certPem: this.material.certPem,
            keyPem: this.material.keyPem,
            method: 'GET',
            pathname,
          })
        : `Bearer ${this.credentials.deviceId}.${this.credentials.deviceSecret}`
    const response = await this.httpRequest('GET', `${pathname}${query}`, authHeader)
    if (response.status === 304) return this.directory
    if (response.status < 200 || response.status > 299) {
      throw new Error(`GET /api/directory failed: HTTP ${response.status}`)
    }
    const parsed = signedPeerDirectorySchema.safeParse(JSON.parse(response.body))
    if (!parsed.success) throw new Error('invalid directory envelope')
    return this.applySignedDirectory(parsed.data)
  }

  /** 首次升级一次性拉取 Hub 上归属本设备的项目列表，用于迁移到本地 state/projects.json。 */
  async fetchHubProjects(): Promise<PeerProjectItem[]> {
    const pathname = '/api/projects/self'
    const authHeader =
      this.material !== null
        ? createCertProofHeader({
            certPem: this.material.certPem,
            keyPem: this.material.keyPem,
            method: 'GET',
            pathname,
          })
        : `Bearer ${this.credentials.deviceId}.${this.credentials.deviceSecret}`
    const response = await this.httpRequest('GET', pathname, authHeader)
    if (response.status === 404) return []
    if (response.status < 200 || response.status > 299) {
      throw new Error(`GET ${pathname} failed: HTTP ${response.status}`)
    }
    const parsed = projectsListResponseSchema.safeParse(JSON.parse(response.body))
    if (!parsed.success) return []
    return parsed.data.projects
  }

  private persistIssuedCert(keyPem: string, issued: CertIssueResponse): void {
    const tlsDir = join(this.root, 'state', 'tls')
    atomicWrite(join(tlsDir, 'device.key'), keyPem, 0o600)
    atomicWrite(join(tlsDir, 'device.crt'), issued.certPem, 0o644)
    atomicWrite(join(tlsDir, 'ca.crt'), issued.caPem, 0o644)
    atomicWrite(join(this.root, 'state', 'authority.pub.pem'), issued.authorityPublicKeyPem, 0o644)
    this.authorityPublicKeyPem = issued.authorityPublicKeyPem
    this.material = {
      keyPem,
      certPem: issued.certPem,
      caPem: issued.caPem,
      expiresAt: issued.expiresAt,
    }
    this.onCertReloaded?.(this.material)
    this.applySignedDirectory(issued.directory)
  }

  private loadFromDisk(): void {
    const tlsDir = join(this.root, 'state', 'tls')
    const keyPath = join(tlsDir, 'device.key')
    const certPath = join(tlsDir, 'device.crt')
    const caPath = join(tlsDir, 'ca.crt')
    const pubPath = join(this.root, 'state', 'authority.pub.pem')
    const dirPath = join(this.root, 'state', 'directory.json')

    if (existsSync(keyPath) && existsSync(certPath) && existsSync(caPath)) {
      try {
        const keyPem = readFileSync(keyPath, 'utf8')
        const certPem = readFileSync(certPath, 'utf8')
        const caPem = readFileSync(caPath, 'utf8')
        const parsed = new X509Certificate(certPem)
        this.material = {
          keyPem,
          certPem,
          caPem,
          expiresAt: new Date(parsed.validTo).toISOString(),
        }
      } catch {
        this.material = null
      }
    }

    if (existsSync(pubPath)) {
      try {
        this.authorityPublicKeyPem = readFileSync(pubPath, 'utf8')
      } catch {
        this.authorityPublicKeyPem = null
      }
    }

    if (existsSync(dirPath) && this.authorityPublicKeyPem !== null) {
      try {
        const raw = signedPeerDirectorySchema.safeParse(JSON.parse(readFileSync(dirPath, 'utf8')))
        if (raw.success) {
          const doc = verifySignedDirectory(raw.data, this.authorityPublicKeyPem)
          if (doc !== undefined) {
            this.directory = doc
            this.signedDirectory = raw.data
            this.revokedSet = new Set(doc.revoked.map(entry => entry.deviceId))
          }
        }
      } catch {
        // 忽略损坏缓存。
      }
    }
  }

  private async httpRequest(
    method: 'GET' | 'POST',
    pathWithQuery: string,
    authorization: string,
    body?: unknown,
  ): Promise<{ status: number; body: string }> {
    const url = `${this.gatewayUrl}${pathWithQuery}`
    const headers: Record<string, string> = {
      authorization,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    }
    if (this.fetchImpl !== undefined) {
      const res = await this.fetchImpl(url, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(15_000),
      })
      return { status: res.status, body: await res.text() }
    }
    const ca = this.material?.caPem ?? this.gatewayCa ?? undefined
    const res = await gatewayRequest(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(ca !== undefined ? { ca } : {}),
      timeoutMs: 15_000,
    })
    return { status: res.status, body: res.body.toString('utf8') }
  }
}
