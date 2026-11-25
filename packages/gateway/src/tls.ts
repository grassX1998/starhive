import { execFileSync } from 'node:child_process'
import { createHash, createPublicKey, X509Certificate } from 'node:crypto'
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
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type { Logger } from './types.js'

/**
 * gateway 自管私有 CA 与服务器证书（architecture.md §7.2 / §7.8）。
 *
 * - 证书生成一律调用系统 `openssl`（不引入依赖）。
 * - CA 私钥放 `<caDir>`（默认 `~/.config/starhive-hub/ca`，0700/0600），
 *   不放进 hub state；服务器证书材料放 `<root>/state/tls/`。
 * - 所有落盘都是「临时文件 → rename」，重复执行 init 不覆盖现有证书。
 */

export const DEFAULT_CA_DIR = join(homedir(), '.config', 'starhive-hub', 'ca')
export const SERVER_CERT_DAYS = 397
export const DEVICE_CERT_DAYS = 30
export const DEVICE_CERT_RENEW_DAYS = 10
export const CA_CERT_DAYS = 3650
export const RENEW_WITHIN_DAYS = 30
export const DEVICE_SPIFFE_PREFIX = 'spiffe://starhive/device/'

export interface TlsMaterial {
  keyPem: string
  certPem: string
  /** CA 证书 PEM；缺失时为空字符串。 */
  caPem: string
}

export interface TlsInfo {
  caPem: string
  caFingerprint: string
  /** curl --pinnedpubkey 格式：`sha256//` + 服务器 SPKI DER 的 sha256 base64。 */
  serverPin: string
}

export function tlsDir(root: string): string {
  return join(root, 'state', 'tls')
}

export function tlsPaths(root: string): { key: string; cert: string; ca: string } {
  const dir = tlsDir(root)
  return { key: join(dir, 'server.key'), cert: join(dir, 'server.crt'), ca: join(dir, 'ca.crt') }
}

/** gateway 是否应在 `state/tls/` 存在时启用 HTTPS/WSS。 */
export function isTlsConfigured(root: string): boolean {
  const paths = tlsPaths(root)
  return existsSync(paths.key) && existsSync(paths.cert)
}

export function readTlsMaterial(root: string): TlsMaterial {
  const paths = tlsPaths(root)
  const keyPem = readFileSync(paths.key, 'utf8')
  const certPem = readFileSync(paths.cert, 'utf8')
  const caPem = existsSync(paths.ca) ? readFileSync(paths.ca, 'utf8') : ''
  return { keyPem, certPem, caPem }
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

export function caFingerprint(caPem: string): string {
  const cert = new X509Certificate(caPem)
  return sha256Hex(cert.raw)
}

export function serverPin(certPem: string): string {
  const cert = new X509Certificate(certPem)
  const spki = cert.publicKey.export({ type: 'spki', format: 'der' })
  return `sha256//${createHash('sha256').update(spki).digest('base64')}`
}

export function tlsInfo(material: TlsMaterial): TlsInfo | undefined {
  if (material.caPem.trim() === '') return undefined
  return {
    caPem: material.caPem,
    caFingerprint: caFingerprint(material.caPem),
    serverPin: serverPin(material.certPem),
  }
}

export function certDaysRemaining(certPem: string, now = Date.now()): number {
  const validTo = Date.parse(new X509Certificate(certPem).validTo)
  return (validTo - now) / 86_400_000
}

/** 证书 SAN 解析：X509Certificate.subjectAltName → `DNS:localhost, IP Address:…`。 */
export function parseSubjectAltNames(certPem: string): string[] {
  const raw = new X509Certificate(certPem).subjectAltName ?? ''
  const values: string[] = []
  for (const entry of raw.split(/,\s*/)) {
    if (entry.startsWith('DNS:')) values.push(entry.slice(4))
    else if (entry.startsWith('IP Address:')) values.push(entry.slice('IP Address:'.length))
    else if (entry.startsWith('IP:')) values.push(entry.slice(3))
    else if (entry !== '') values.push(entry)
  }
  return values
}

/** 服务器证书始终包含 loopback；其余按调用方给定。 */
export function normalizeSans(sans: readonly string[]): string[] {
  const result = new Set<string>(['127.0.0.1', '::1', 'localhost'])
  for (const san of sans) {
    const value = san.trim()
    if (value !== '') result.add(value)
  }
  return [...result]
}

/** 证书 SAN 校验：只接受 IP 或 DNS 名，拒绝空白/换行与 openssl 配置注入。 */
function assertSafeSan(san: string): string {
  const value = san.trim()
  if (value === '' || value.includes('\n') || value.includes('\r')) {
    throw new Error('invalid SAN: must not be empty')
  }
  if (isIP(value) !== 0) return value
  if (!/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(value)) {
    throw new Error(`invalid SAN: ${value}`)
  }
  return value
}

/** 外部服务证书使用调用方给出的 SAN 原样签发（不自动追加 loopback）。 */
function normalizedExactSans(sans: readonly string[]): string[] {
  const values = sans.map(assertSafeSan)
  if (values.length === 0) throw new Error('at least one --san is required')
  return [...new Set(values)]
}

function assertSafeName(name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw new Error(`invalid certificate name: ${name}`)
  }
  return name
}

function runOpenssl(args: string[], cwd?: string): string {
  try {
    return execFileSync('openssl', args, {
      ...(cwd !== undefined ? { cwd } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    })
  } catch (error) {
    const stderr = (error as { stderr?: Buffer | string }).stderr?.toString().trim()
    throw new Error(
      `openssl ${args[0] ?? ''} failed${stderr === undefined || stderr === '' ? '' : `: ${stderr}`}`,
    )
  }
}

function atomicWrite(filePath: string, data: string | Buffer, mode: number): void {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, data, { mode })
  chmodSync(tmp, mode)
  renameSync(tmp, filePath)
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
}

function caFiles(caDir: string): { key: string; cert: string; serial: string } {
  return {
    key: join(caDir, 'ca.key'),
    cert: join(caDir, 'ca.crt'),
    serial: join(caDir, 'ca.srl'),
  }
}

/** 生成 CA（目录 0700、私钥 0600、有效期 10 年）。调用方保证目标不存在或允许覆盖。 */
function generateCa(caDir: string): void {
  ensureDir(caDir)
  const tmp = mkdtempSync(join(caDir, '.gen-'))
  try {
    const key = join(tmp, 'ca.key')
    const cert = join(tmp, 'ca.crt')
    runOpenssl(['genrsa', '-out', key, '2048'])
    chmodSync(key, 0o600)
    runOpenssl([
      'req',
      '-x509',
      '-new',
      '-key',
      key,
      '-sha256',
      '-days',
      String(CA_CERT_DAYS),
      '-out',
      cert,
      '-subj',
      '/CN=starhive-hub-ca',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'keyUsage=critical,keyCertSign,cRLSign',
      '-addext',
      'subjectKeyIdentifier=hash',
    ])
    const files = caFiles(caDir)
    atomicWrite(files.key, readFileSync(key), 0o600)
    atomicWrite(files.cert, readFileSync(cert), 0o644)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

function ensureCa(caDir: string): { key: string; cert: string; serial: string } {
  const files = caFiles(caDir)
  if (!existsSync(files.key) || !existsSync(files.cert)) {
    generateCa(caDir)
  }
  chmodSync(files.key, 0o600)
  return files
}

function sanConfig(sans: readonly string[]): string {
  const alt: string[] = []
  let dns = 0
  let ip = 0
  for (const san of sans) {
    if (isIP(san) !== 0) {
      ip += 1
      alt.push(`IP.${ip} = ${san}`)
    } else {
      dns += 1
      alt.push(`DNS.${dns} = ${san}`)
    }
  }
  const cn = sans.find(san => isIP(san) === 0) ?? 'starhive-hub'
  return [
    '[req]',
    'prompt = no',
    'distinguished_name = dn',
    '[dn]',
    `CN = ${cn}`,
    '[v3_req]',
    'basicConstraints = critical,CA:FALSE',
    'keyUsage = critical,digitalSignature,keyEncipherment',
    'extendedKeyUsage = serverAuth',
    'subjectAltName = @alt_names',
    '[alt_names]',
    ...alt,
    '',
  ].join('\n')
}

function issueServerCertificate(input: {
  root: string
  caDir: string
  sans: readonly string[]
  reuseKey: boolean
}): void {
  const dir = tlsDir(input.root)
  ensureDir(dir)
  const ca = ensureCa(input.caDir)
  const paths = tlsPaths(input.root)
  const tmp = mkdtempSync(join(dir, '.issue-'))
  try {
    const key = join(tmp, 'server.key')
    if (input.reuseKey && existsSync(paths.key)) {
      writeFileSync(key, readFileSync(paths.key), { mode: 0o600 })
    } else {
      runOpenssl(['genrsa', '-out', key, '2048'])
    }
    chmodSync(key, 0o600)

    const config = join(tmp, 'openssl.cnf')
    writeFileSync(config, sanConfig(normalizeSans(input.sans)), { mode: 0o600 })
    const csr = join(tmp, 'server.csr')
    const cert = join(tmp, 'server.crt')
    runOpenssl(['req', '-new', '-key', key, '-out', csr, '-config', config])
    runOpenssl([
      'x509',
      '-req',
      '-in',
      csr,
      '-CA',
      ca.cert,
      '-CAkey',
      ca.key,
      '-CAserial',
      ca.serial,
      '-CAcreateserial',
      '-out',
      cert,
      '-days',
      String(SERVER_CERT_DAYS),
      '-sha256',
      '-extfile',
      config,
      '-extensions',
      'v3_req',
    ])

    atomicWrite(paths.key, readFileSync(key), 0o600)
    atomicWrite(paths.cert, readFileSync(cert), 0o644)
    atomicWrite(paths.ca, readFileSync(ca.cert), 0o644)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

export interface InitTlsOptions {
  root: string
  caDir?: string
  sans?: readonly string[]
}

export interface IssueServiceCertOptions {
  /** CA 私钥目录；默认 ~/.config/starhive-hub/ca（与 hub 共用同一私有 CA）。 */
  caDir?: string
  /** 叶子证书 SAN，原样使用（不追加 loopback）。 */
  sans: readonly string[]
  /** 输出目录。 */
  outDir: string
  /** 文件名（不含扩展名），默认 `service`。 */
  name?: string
}

export interface IssuedServiceCert {
  certPath: string
  keyPath: string
  sans: string[]
}

/**
 * 用同一私有 CA 为外部服务（控制面前门、derper）签发叶子证书。
 * SAN 原样使用：只有 DNS 名或只有 IP 都可以，绝不自动追加 loopback。
 */
export function issueServiceCert(options: IssueServiceCertOptions): IssuedServiceCert {
  const caDir = options.caDir ?? DEFAULT_CA_DIR
  const sans = normalizedExactSans(options.sans)
  const name = assertSafeName(options.name ?? 'service')
  const outDir = options.outDir
  ensureDir(outDir)
  const ca = ensureCa(caDir)
  const tmp = mkdtempSync(join(outDir, '.issue-'))
  try {
    const key = join(tmp, 'service.key')
    runOpenssl(['genrsa', '-out', key, '2048'])
    chmodSync(key, 0o600)

    const config = join(tmp, 'openssl.cnf')
    writeFileSync(config, sanConfig(sans), { mode: 0o600 })
    const csr = join(tmp, 'service.csr')
    const cert = join(tmp, 'service.crt')
    runOpenssl(['req', '-new', '-key', key, '-out', csr, '-config', config])
    runOpenssl([
      'x509',
      '-req',
      '-in',
      csr,
      '-CA',
      ca.cert,
      '-CAkey',
      ca.key,
      '-CAserial',
      ca.serial,
      '-CAcreateserial',
      '-out',
      cert,
      '-days',
      String(SERVER_CERT_DAYS),
      '-sha256',
      '-extfile',
      config,
      '-extensions',
      'v3_req',
    ])

    const certPath = join(outDir, `${name}.crt`)
    const keyPath = join(outDir, `${name}.key`)
    atomicWrite(keyPath, readFileSync(key), 0o600)
    atomicWrite(certPath, readFileSync(cert), 0o644)
    return { certPath, keyPath, sans }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

const MAX_CSR_PEM_BYTES = 16 * 1024
const SAFE_DEVICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const ALLOWED_EC_CURVES = new Set(['prime256v1', 'secp384r1'])

export function deviceSpiffeUri(deviceId: string): string {
  if (!SAFE_DEVICE_ID_PATTERN.test(deviceId)) {
    throw new Error(`invalid deviceId for certificate: ${deviceId}`)
  }
  return `${DEVICE_SPIFFE_PREFIX}${deviceId}`
}

/** 从已签发的设备 X.509 证书中提取唯一 SPIFFE deviceId；缺失或多值返回 undefined。 */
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

export interface SignDeviceCsrOptions {
  deviceId: string
  csrPem: string
  caDir?: string
  tailnetIp?: string
  tailnetName?: string
  /** 默认 30 天（DEVICE_CERT_DAYS）。 */
  days?: number
}

export interface SignedDeviceCert {
  certPem: string
  caPem: string
  serial: string
  expiresAt: string
  sans: string[]
}

function buildDeviceCertExtConfig(input: {
  deviceId: string
  isRsa: boolean
  tailnetIp?: string
  tailnetName?: string
}): { config: string; sans: string[] } {
  const uri = deviceSpiffeUri(input.deviceId)
  const ips = new Set<string>(['127.0.0.1', '::1'])
  if (input.tailnetIp !== undefined) {
    const trimmed = input.tailnetIp.trim()
    if (trimmed !== '') {
      if (isIP(trimmed) === 0) throw new Error(`invalid tailnetIp for certificate SAN: ${trimmed}`)
      ips.add(trimmed)
    }
  }
  const dnsNames = new Set<string>(['localhost'])
  if (input.tailnetName !== undefined) {
    const cleaned = input.tailnetName.trim().replace(/\.$/, '')
    if (cleaned !== '') {
      const safe = assertSafeSan(cleaned)
      if (isIP(safe) === 0) {
        dnsNames.add(safe)
        if (!safe.includes('.')) dnsNames.add(`${safe}.hive.internal`)
      }
    }
  }
  const alt: string[] = [`URI.1 = ${uri}`]
  let ipIdx = 0
  for (const ip of ips) {
    ipIdx += 1
    alt.push(`IP.${ipIdx} = ${ip}`)
  }
  let dnsIdx = 0
  for (const dns of dnsNames) {
    dnsIdx += 1
    alt.push(`DNS.${dnsIdx} = ${dns}`)
  }
  const keyUsage = input.isRsa
    ? 'critical,digitalSignature,keyEncipherment'
    : 'critical,digitalSignature'
  const config = [
    '[v3_device]',
    'basicConstraints = critical,CA:FALSE',
    `keyUsage = ${keyUsage}`,
    'extendedKeyUsage = serverAuth,clientAuth',
    'subjectKeyIdentifier = hash',
    'authorityKeyIdentifier = keyid,issuer',
    'subjectAltName = @alt_names',
    '[alt_names]',
    ...alt,
    '',
  ].join('\n')
  return { config, sans: [uri, ...ips, ...dnsNames] }
}

/**
 * 校验设备提交的 CSR（私钥永不离开设备），并由 Authority 使用私有 CA 签发 30 天 mTLS 设备证书。
 * 严格忽略 CSR 自带扩展与 Subject，完全由 Authority 构造 SPIFFE URI + SAN + serverAuth/clientAuth。
 */
export function signDeviceCsr(options: SignDeviceCsrOptions): SignedDeviceCert {
  const deviceId = options.deviceId
  deviceSpiffeUri(deviceId)
  const csrPem = options.csrPem.trim()
  if (
    csrPem.length === 0 ||
    Buffer.byteLength(csrPem, 'utf8') > MAX_CSR_PEM_BYTES ||
    (!csrPem.includes('-----BEGIN CERTIFICATE REQUEST-----') &&
      !csrPem.includes('-----BEGIN NEW CERTIFICATE REQUEST-----'))
  ) {
    throw new Error('invalid CSR PEM')
  }
  const days = options.days ?? DEVICE_CERT_DAYS
  if (!Number.isInteger(days) || days < 1 || days > 397) {
    throw new Error(`invalid device certificate validity days: ${days}`)
  }

  const caDir = options.caDir ?? DEFAULT_CA_DIR
  const ca = ensureCa(caDir)
  const tmp = mkdtempSync(join(caDir, '.csr-'))
  try {
    const csrPath = join(tmp, 'device.csr')
    writeFileSync(csrPath, `${csrPem}\n`, { mode: 0o600 })
    // 验签 CSR 自签名并提取公钥，确保持有对应私钥且算法满足安全基线。
    const pubkeyPem = runOpenssl(['req', '-in', csrPath, '-noout', '-verify', '-pubkey'])
    const publicKey = createPublicKey(pubkeyPem)
    const keyType = publicKey.asymmetricKeyType
    const details = publicKey.asymmetricKeyDetails
    if (keyType === 'ec') {
      if (details?.namedCurve === undefined || !ALLOWED_EC_CURVES.has(details.namedCurve)) {
        throw new Error(`unsupported EC curve in CSR: ${details?.namedCurve ?? 'unknown'}`)
      }
    } else if (keyType === 'rsa') {
      if ((details?.modulusLength ?? 0) < 2048) {
        throw new Error(`RSA key in CSR must be >= 2048 bits`)
      }
    } else if (keyType !== 'ed25519') {
      throw new Error(`unsupported CSR public key type: ${keyType ?? 'unknown'}`)
    }

    const { config, sans } = buildDeviceCertExtConfig({
      deviceId,
      isRsa: keyType === 'rsa',
      ...(options.tailnetIp !== undefined ? { tailnetIp: options.tailnetIp } : {}),
      ...(options.tailnetName !== undefined ? { tailnetName: options.tailnetName } : {}),
    })
    const extPath = join(tmp, 'device-ext.cnf')
    const certPath = join(tmp, 'device.crt')
    writeFileSync(extPath, config, { mode: 0o600 })

    runOpenssl([
      'x509',
      '-req',
      '-in',
      csrPath,
      '-CA',
      ca.cert,
      '-CAkey',
      ca.key,
      '-CAserial',
      ca.serial,
      '-CAcreateserial',
      '-out',
      certPath,
      '-days',
      String(days),
      '-sha256',
      '-extfile',
      extPath,
      '-extensions',
      'v3_device',
      '-subj',
      `/CN=${deviceId}`,
    ])

    const certPem = readFileSync(certPath, 'utf8')
    const caPem = readFileSync(ca.cert, 'utf8')
    const parsed = new X509Certificate(certPem)
    return {
      certPem,
      caPem,
      serial: parsed.serialNumber,
      expiresAt: new Date(parsed.validTo).toISOString(),
      sans,
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/**
 * 幂等初始化：CA 与服务器证书都存在时保持原样；只缺一侧时补齐。
 * 返回生成后的材料（含 CA PEM）。
 */
export function initTls(options: InitTlsOptions): TlsMaterial {
  const caDir = options.caDir ?? DEFAULT_CA_DIR
  ensureCa(caDir)
  if (!isTlsConfigured(options.root)) {
    issueServerCertificate({
      root: options.root,
      caDir,
      sans: options.sans ?? [],
      reuseKey: true,
    })
  } else {
    // 确保 CA 副本与当前 CA 一致（例如刚从别处恢复 CA）。
    const ca = caFiles(caDir)
    atomicWrite(tlsPaths(options.root).ca, readFileSync(ca.cert), 0o644)
  }
  return readTlsMaterial(options.root)
}

/**
 * 续签服务器证书：复用服务器私钥（公钥固定，钉扎值不变），
 * 有效期重置为 397 天；SAN 默认沿用现有证书，可显式覆盖。
 */
export function renewServerCert(options: InitTlsOptions): TlsMaterial {
  const caDir = options.caDir ?? DEFAULT_CA_DIR
  const existingSans =
    existsSync(tlsPaths(options.root).cert) ? parseSubjectAltNames(readTlsMaterial(options.root).certPem) : []
  issueServerCertificate({
    root: options.root,
    caDir,
    sans: options.sans ?? existingSans,
    reuseKey: true,
  })
  return readTlsMaterial(options.root)
}

/**
 * 按新 SAN 重签 hub 服务器证书，复用现有私钥（公钥固定，钉扎值不变）。
 * 未初始化 TLS 时拒绝（避免凭空生成一套新私钥）。
 */
export function reissueServerCert(options: InitTlsOptions & { sans: readonly string[] }): TlsMaterial {
  if (!existsSync(tlsPaths(options.root).key)) {
    throw new Error('server key not found; run `tls init` first')
  }
  const caDir = options.caDir ?? DEFAULT_CA_DIR
  issueServerCertificate({
    root: options.root,
    caDir,
    sans: options.sans,
    reuseKey: true,
  })
  return readTlsMaterial(options.root)
}

/** 轮换 CA：生成新 CA 并用它重签服务器证书（服务器私钥复用）。 */
export function rotateCa(options: InitTlsOptions): TlsMaterial {
  const caDir = options.caDir ?? DEFAULT_CA_DIR
  generateCa(caDir)
  const existingSans =
    existsSync(tlsPaths(options.root).cert) ? parseSubjectAltNames(readTlsMaterial(options.root).certPem) : []
  issueServerCertificate({
    root: options.root,
    caDir,
    sans: options.sans ?? existingSans,
    reuseKey: true,
  })
  return readTlsMaterial(options.root)
}

export interface TlsManagerOptions {
  root: string
  caDir?: string
  logger: Logger
  /** 剩余不足该天数时自动续签，默认 30。 */
  renewWithinDays?: number
  /** 检查周期，默认每日；测试可注入短值或 0 关闭。 */
  checkIntervalMs?: number
  now?: () => number
}

export type RenewalResult = 'ok' | 'renewed' | 'failed'

/**
 * 运行期证书管理：持有当前材料，定期检查剩余有效期，
 * 续签成功后通过 `onReload` 让 HTTP server 调 `setSecureContext` 热加载。
 */
export class TlsManager {
  private readonly options: TlsManagerOptions
  private readonly caDir: string
  private readonly logger: Logger
  private readonly renewWithinDays: number
  private material: TlsMaterial
  private timer: NodeJS.Timeout | undefined
  private closing = false
  /** 由 server 注册：新证书写入磁盘后热加载。 */
  onReload: ((material: TlsMaterial) => void) | undefined

  constructor(options: TlsManagerOptions) {
    this.options = options
    this.caDir = options.caDir ?? DEFAULT_CA_DIR
    this.logger = options.logger
    this.renewWithinDays = options.renewWithinDays ?? RENEW_WITHIN_DAYS
    this.material = readTlsMaterial(options.root)
    const interval = options.checkIntervalMs ?? 24 * 60 * 60 * 1000
    if (interval > 0) {
      this.timer = setInterval(() => {
        void this.checkRenewal()
      }, Math.max(10, interval))
      this.timer.unref()
    }
  }

  static isEnabled(root: string): boolean {
    return isTlsConfigured(root)
  }

  getMaterial(): TlsMaterial {
    return this.material
  }

  info(): TlsInfo | undefined {
    return tlsInfo(this.material)
  }

  /** SIGHUP：重新读取证书文件（人工替换/续签后生效）。返回是否启用 TLS。 */
  reload(): TlsMaterial {
    this.material = readTlsMaterial(this.options.root)
    this.onReload?.(this.material)
    return this.material
  }

  /**
   * 检查剩余有效期；不足阈值时用 CA 私钥续签并热加载。
   * CA 目录不可访问或续签失败只记日志，不影响现有连接。
   */
  async checkRenewal(now = this.options.now?.() ?? Date.now()): Promise<RenewalResult> {
    if (this.closing) return 'ok'
    const days = certDaysRemaining(this.material.certPem, now)
    if (days >= this.renewWithinDays) return 'ok'
    try {
      this.material = renewServerCert({
        root: this.options.root,
        caDir: this.caDir,
        sans: parseSubjectAltNames(this.material.certPem),
      })
      this.onReload?.(this.material)
      this.logger.info(
        `TLS server certificate renewed (${days.toFixed(1)} days remaining, CA dir ${this.caDir})`,
      )
      return 'renewed'
    } catch (error) {
      this.logger.warn(
        `TLS certificate renewal failed (CA dir ${this.caDir}): ${error instanceof Error ? error.message : String(error)}`,
      )
      return 'failed'
    }
  }

  close(): void {
    this.closing = true
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
  }
}
