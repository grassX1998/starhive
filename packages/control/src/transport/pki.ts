/**
 * Private CA and X.509 issuance for the broker↔control channel (oracle-plan
 * §2.2/§5.1).
 *
 * Node's `crypto` cannot mint X.509 certificates, so control shells out to the
 * local OpenSSL 3 with a **fixed argument array** (never a shell string) inside
 * a controlled temporary directory. Keys are P-256 and live only under
 * `STARHIVE_HOME/pki/` with 0600; the CA/server private keys never leave control.
 *
 * - CA: 5 years.
 * - server/client leaf: 90 days (renewal window is the last 30 days).
 * - server certificate: IP/DNS SAN + serverAuth.
 * - device certificate: URI SAN `urn:starhive:device:<deviceId>` + clientAuth.
 *
 * @module @starhive/control/transport/pki
 */
import { execFileSync } from 'node:child_process'
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  X509Certificate,
  type KeyObject,
} from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { newControlInstanceId } from '@starhive/contracts'

export const CA_VALIDITY_DAYS = 1_825
export const LEAF_VALIDITY_DAYS = 90
export const RENEWAL_WINDOW_DAYS = 30
export const DEVICE_URI_SAN_PREFIX = 'urn:starhive:device:'

/** Files owned by the control PKI. */
export interface PkiPaths {
  readonly root: string
  readonly caKeyPath: string
  readonly caCertPath: string
  readonly serverKeyPath: string
  readonly serverCertPath: string
}

/** Public identity of one certificate (no private key material). */
export interface CertificateIdentity {
  readonly subject: string
  readonly serial: string
  readonly notBefore: string
  readonly notAfter: string
  readonly spkiSha256: string
  /** Present only for device certificates carrying the starhive URI SAN. */
  readonly deviceId?: string
}

export interface IssuedCertificate {
  readonly keyPath: string
  readonly certPath: string
  readonly identity: CertificateIdentity
}

/** Control-signed certificate for a public key; no private key is produced. */
export interface PublicKeyCertificate {
  readonly certPath: string
  readonly identity: CertificateIdentity
}

export interface IssueForPublicKeyOptions {
  readonly pki: PkiPaths
  readonly deviceId: string
  /** P-256 SubjectPublicKeyInfo DER presented by the device (or base64). */
  readonly spkiDer: Buffer | string
  /**
   * Serial reserved by the database. OpenSSL is invoked with `-set_serial`;
   * the shared `-CAcreateserial` file is never used.
   */
  readonly serial: string
  readonly days?: number
  /** Destination directory (created 0700); default `<pki>/devices/<deviceId>`. */
  readonly directory?: string
  readonly name?: string
}

export interface PkiOptions {
  /** Control data home (`STARHIVE_HOME`); PKI lands in `<home>/pki`. */
  readonly home: string
  /** Address the server certificate must cover. */
  readonly serverHost?: string
  /** Additional DNS names for the server certificate. */
  readonly serverDnsNames?: readonly string[]
  readonly caDays?: number
  readonly leafDays?: number
  /**
   * Durable instance binding. When present, any registered instance makes
   * missing/mismatched/permissive key material fail closed instead of
   * silently generating a new root. Tests and non-enrollment tooling may omit
   * it; the bootstrap listener always supplies it.
   */
  readonly instances?: ControlInstanceStore
}

/** One persisted control-instance row (no key material). */
export interface ControlInstanceRecord {
  readonly instanceId: string
  readonly caFingerprintSha256: string
  readonly createdAt: string
  /** `existing-pki` when an existing complete PKI directory was adopted. */
  readonly adoptedFrom?: string
}

/** Persistence seam owned by the gateways repository. */
export interface ControlInstanceStore {
  read(): ControlInstanceRecord | undefined
  write(record: ControlInstanceRecord): void
}

/** Stable PKI failure code surfaced by the bootstrap listener. */
export const PKI_STATE_INVALID = 'PKI_STATE_INVALID' as const

export class PkiError extends Error {
  readonly code = PKI_STATE_INVALID

  constructor(message: string) {
    super(message)
    this.name = 'PkiError'
  }
}

/** Resolved PKI paths plus the durable instance binding (when managed). */
export interface ControlPki extends PkiPaths {
  readonly controlInstanceId?: string
  readonly caFingerprintSha256?: string
}

export interface IssueCertificateOptions {
  readonly pki: PkiPaths
  readonly commonName: string
  readonly purpose: 'server' | 'client'
  /** Full `subjectAltName=` value, e.g. `IP:127.0.0.1,DNS:localhost`. */
  readonly subjectAltName: string
  /** Override EKU; the wrong-EKU rejection tests use this deliberately. */
  readonly extendedKeyUsage?: string
  readonly days?: number
  /**
   * Explicit serial. When absent a random 128-bit serial is used, so the
   * shared `-CAcreateserial` file is never a concurrency or state dependency.
   */
  readonly serial?: string
  /** Destination directory (created 0700). */
  readonly directory: string
  /** File stem; defaults to a sanitized common name. */
  readonly name?: string
}

function openssl(args: readonly string[], cwd?: string): string {
  return execFileSync('openssl', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  chmodSync(path, 0o700)
}

function generateP256Key(keyPath: string): void {
  openssl(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', keyPath])
  chmodSync(keyPath, 0o600)
}

function withTempDir<T>(root: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(root, 'tmp-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function sanitizeName(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]+/g, '_').slice(0, 128) || 'cert'
}

function fileMode(path: string): number {
  return statSync(path).mode & 0o777
}

function assertPrivateMode(path: string): void {
  if ((fileMode(path) & 0o077) !== 0 || (fileMode(path) & 0o400) === 0) {
    throw new PkiError('PKI private key permissions are not 0600/0400')
  }
}

function assertPublicMode(path: string): void {
  if ((fileMode(path) & 0o022) !== 0) {
    throw new PkiError('PKI certificate is group/world writable')
  }
}

function assertPairing(keyPath: string, certPath: string): void {
  const key = createPrivateKey(readFileSync(keyPath))
  const derived = createHash('sha256')
    .update(createPublicKey(key).export({ type: 'spki', format: 'der' }))
    .digest('hex')
  const cert = new X509Certificate(readFileSync(certPath))
  if (derived !== spkiSha256(cert)) {
    throw new PkiError('PKI key does not match its certificate')
  }
}

function assertCaSelfSigned(ca: X509Certificate): void {
  if (!ca.checkIssued(ca) || !ca.verify(ca.publicKey)) {
    throw new PkiError('PKI CA certificate is not self-signed')
  }
}

function assertSignedBy(cert: X509Certificate, ca: X509Certificate): void {
  if (!cert.checkIssued(ca) || !cert.verify(ca.publicKey)) {
    throw new PkiError('PKI server certificate is not signed by the control CA')
  }
}

function assertManagedMaterial(paths: PkiPaths): string {
  try {
    for (const path of [paths.caKeyPath, paths.serverKeyPath]) assertPrivateMode(path)
    for (const path of [paths.caCertPath, paths.serverCertPath]) assertPublicMode(path)
    assertPairing(paths.caKeyPath, paths.caCertPath)
    assertPairing(paths.serverKeyPath, paths.serverCertPath)
    const ca = new X509Certificate(readFileSync(paths.caCertPath))
    assertCaSelfSigned(ca)
    assertSignedBy(new X509Certificate(readFileSync(paths.serverCertPath)), ca)
    return spkiSha256(ca)
  } catch (error) {
    if (error instanceof PkiError) throw error
    throw new PkiError('PKI material is invalid')
  }
}

function createCa(paths: PkiPaths, caDays: number): void {
  generateP256Key(paths.caKeyPath)
  openssl([
    'req',
    '-x509',
    '-new',
    '-key',
    paths.caKeyPath,
    '-sha256',
    '-days',
    String(caDays),
    '-subj',
    '/CN=starhive-control-ca',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
    '-out',
    paths.caCertPath,
  ])
  chmodSync(paths.caCertPath, 0o644)
}

function createServerCertificate(options: PkiOptions, paths: PkiPaths): void {
  issueCertificate({
    pki: paths,
    commonName: 'starhive-control',
    purpose: 'server',
    subjectAltName: serverSubjectAltName(options),
    directory: paths.root,
    name: 'server',
    days: options.leafDays ?? LEAF_VALIDITY_DAYS,
  })
}

/** Stable SAN set for the server leaf (shared by issue and same-key renewal). */
export function serverSubjectAltName(options: {
  readonly serverHost?: string
  readonly serverDnsNames?: readonly string[]
}): string {
  const host = options.serverHost ?? '127.0.0.1'
  const names = new Set<string>(options.serverDnsNames ?? ['localhost'])
  names.add('starhive-control')
  return [
    /^[0-9.]+$/.test(host) || host.includes(':') ? `IP:${host}` : `DNS:${host}`,
    ...[...names].map((name) => `DNS:${name}`),
  ].join(',')
}

/**
 * Create, adopt or validate the control CA and server certificate.
 *
 * The instance id is bound to the CA SPKI fingerprint and persisted by the
 * gateways repository. The three allowed transitions are:
 *
 * 1. no instance + empty PKI directory → explicit first initialization;
 * 2. no instance + a complete, self-consistent PKI → explicit adopt;
 * 3. instance + complete, matching, correctly-permissioned material → reuse.
 *
 * Everything else (partial material, a key/cert mismatch, permissive modes, a
 * different CA fingerprint, a failed OpenSSL invocation) throws
 * {@link PkiError} and never regenerates a root behind an existing instance.
 */
export function ensureControlPki(options: PkiOptions): ControlPki {
  const root = join(options.home, 'pki')
  ensurePrivateDir(root)

  const paths: PkiPaths = {
    root,
    caKeyPath: join(root, 'ca.key'),
    caCertPath: join(root, 'ca.crt'),
    serverKeyPath: join(root, 'server.key'),
    serverCertPath: join(root, 'server.crt'),
  }
  const materialPaths = [
    paths.caKeyPath,
    paths.caCertPath,
    paths.serverKeyPath,
    paths.serverCertPath,
  ]
  const present = materialPaths.filter((path) => existsSync(path))
  const record = options.instances?.read()

  if (record !== undefined) {
    if (present.length !== materialPaths.length) {
      throw new PkiError('registered control instance has incomplete PKI material')
    }
    const fingerprint = assertManagedMaterial(paths)
    if (fingerprint !== record.caFingerprintSha256) {
      throw new PkiError('PKI CA does not match the registered control instance')
    }
    return {
      ...paths,
      controlInstanceId: record.instanceId,
      caFingerprintSha256: fingerprint,
    }
  }

  if (present.length === 0) {
    createCa(paths, options.caDays ?? CA_VALIDITY_DAYS)
    createServerCertificate(options, paths)
    const fingerprint = assertManagedMaterial(paths)
    if (options.instances === undefined) {
      return { ...paths, caFingerprintSha256: fingerprint }
    }
    const instanceId = newControlInstanceId()
    options.instances.write({
      instanceId,
      caFingerprintSha256: fingerprint,
      createdAt: new Date().toISOString(),
    })
    return { ...paths, controlInstanceId: instanceId, caFingerprintSha256: fingerprint }
  }

  if (present.length !== materialPaths.length) {
    throw new PkiError('PKI directory is partially initialized')
  }

  const fingerprint = assertManagedMaterial(paths)
  if (options.instances === undefined) {
    return { ...paths, caFingerprintSha256: fingerprint }
  }
  const instanceId = newControlInstanceId()
  options.instances.write({
    instanceId,
    caFingerprintSha256: fingerprint,
    createdAt: new Date().toISOString(),
    adoptedFrom: 'existing-pki',
  })
  return { ...paths, controlInstanceId: instanceId, caFingerprintSha256: fingerprint }
}

/** Lowercase SHA-256 of a raw SPKI DER buffer. */
export function spkiDerSha256(spkiDer: Buffer | Uint8Array): string {
  return createHash('sha256').update(Buffer.from(spkiDer)).digest('hex')
}

/** Validate that `spkiDer` is a P-256 SubjectPublicKeyInfo and return its key. */
export function p256PublicKeyFromSpki(spkiDer: Buffer | Uint8Array): KeyObject {
  let key: KeyObject
  try {
    key = createPublicKey({ key: Buffer.from(spkiDer), format: 'der', type: 'spki' })
  } catch {
    throw new PkiError('device public key is not a valid SPKI structure')
  }
  const details = key.asymmetricKeyDetails
  if (key.asymmetricKeyType !== 'ec' || details?.namedCurve !== 'prime256v1') {
    throw new PkiError('device public key must be P-256')
  }
  return key
}

/** Normalize a DB-reserved serial for `openssl -set_serial`. */
function normalizeSerial(serial: string): string {
  if (!/^[0-9A-Fa-f][0-9A-Fa-f]{15,63}$/.test(serial)) {
    throw new PkiError('reserved certificate serial is malformed')
  }
  return serial.toUpperCase()
}

/** Random serial that Node reports verbatim (top bit set, no leading zero). */
function randomSerial(): string {
  const bytes = randomBytes(16)
  bytes[0] = (bytes[0] ?? 0) | 0x80
  return bytes.toString('hex').toUpperCase()
}

/** Generate a candidate serial before the DB reservation (128 bits). */
export function newCertificateSerial(): string {
  return randomSerial()
}

/**
 * Sign one leaf certificate. The key and CSR are created in a private temp
 * directory; only the final key/cert pair is moved into `directory`.
 */
export function issueCertificate(options: IssueCertificateOptions): IssuedCertificate {
  const pki = options.pki
  const days = options.days ?? LEAF_VALIDITY_DAYS
  ensurePrivateDir(options.directory)
  const stem = sanitizeName(options.name ?? options.commonName)
  const keyPath = join(options.directory, `${stem}.key`)
  const certPath = join(options.directory, `${stem}.crt`)
  const serial = options.serial === undefined ? randomSerial() : normalizeSerial(options.serial)

  withTempDir(pki.root, (tmp) => {
    const csrPath = join(tmp, 'request.csr')
    const extPath = join(tmp, 'extensions.cnf')
    const keyTmp = join(tmp, 'key.pem')

    generateP256Key(keyTmp)
    openssl([
      'req',
      '-new',
      '-key',
      keyTmp,
      '-subj',
      `/CN=${options.commonName.replace(/[^A-Za-z0-9_.:-]+/g, '_')}`,
      '-out',
      csrPath,
    ])
    writeFileSync(
      extPath,
      [
        'basicConstraints=critical,CA:FALSE',
        'keyUsage=critical,digitalSignature',
        `extendedKeyUsage=${options.extendedKeyUsage ?? (options.purpose === 'server' ? 'serverAuth' : 'clientAuth')}`,
        `subjectAltName=${options.subjectAltName}`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    )
    openssl([
      'x509',
      '-req',
      '-in',
      csrPath,
      '-CA',
      pki.caCertPath,
      '-CAkey',
      pki.caKeyPath,
      '-set_serial',
      `0x${serial.toLowerCase()}`,
      '-days',
      String(days),
      '-sha256',
      '-extfile',
      extPath,
      '-out',
      certPath,
    ])
    writeFileSync(keyPath, readFileSync(keyTmp), { mode: 0o600 })
    chmodSync(keyPath, 0o600)
    chmodSync(certPath, 0o644)
  })

  return { keyPath, certPath, identity: inspectCertificate(certPath) }
}

/**
 * Sign a certificate for a **device-owned** public key.
 *
 * Control never generates or touches the device private key. OpenSSL's
 * `-force_pubkey` places the presented SPKI in the certificate; the temporary
 * key used only to build a syntactically valid CSR is deleted with the temp
 * directory. The serial must already be reserved by the database: this is the
 * concurrency gate that replaces the shared CA serial file.
 */
export function issueDeviceCertificateForPublicKey(
  options: IssueForPublicKeyOptions,
): PublicKeyCertificate {
  if (!/^dev_[A-Za-z0-9_.-]+$/.test(options.deviceId)) {
    throw new PkiError('deviceId contains characters that are illegal in a URI SAN')
  }
  const spkiDer = Buffer.isBuffer(options.spkiDer)
    ? options.spkiDer
    : Buffer.from(options.spkiDer, 'base64')
  p256PublicKeyFromSpki(spkiDer)
  const expectedSpki = spkiDerSha256(spkiDer)
  const serial = normalizeSerial(options.serial)
  const days = options.days ?? LEAF_VALIDITY_DAYS
  const directory =
    options.directory ?? join(options.pki.root, 'devices', sanitizeName(options.deviceId))
  ensurePrivateDir(directory)
  const stem = sanitizeName(options.name ?? options.deviceId)
  const certPath = join(directory, `${stem}.crt`)

  withTempDir(options.pki.root, (tmp) => {
    const devicePubPath = join(tmp, 'device.pub')
    const dummyKeyPath = join(tmp, 'csr-signing.key')
    const csrPath = join(tmp, 'request.csr')
    const extPath = join(tmp, 'extensions.cnf')

    writeFileSync(
      devicePubPath,
      createPublicKey({ key: spkiDer, format: 'der', type: 'spki' }).export({
        type: 'spki',
        format: 'pem',
      }),
      { mode: 0o600 },
    )
    generateP256Key(dummyKeyPath)
    openssl([
      'req',
      '-new',
      '-key',
      dummyKeyPath,
      '-subj',
      `/CN=${options.deviceId}`,
      '-out',
      csrPath,
    ])
    writeFileSync(
      extPath,
      [
        'basicConstraints=critical,CA:FALSE',
        'keyUsage=critical,digitalSignature',
        'extendedKeyUsage=clientAuth',
        `subjectAltName=URI:${DEVICE_URI_SAN_PREFIX}${options.deviceId}`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    )
    openssl([
      'x509',
      '-req',
      '-in',
      csrPath,
      '-force_pubkey',
      devicePubPath,
      '-CA',
      options.pki.caCertPath,
      '-CAkey',
      options.pki.caKeyPath,
      '-set_serial',
      `0x${serial.toLowerCase()}`,
      '-days',
      String(days),
      '-sha256',
      '-extfile',
      extPath,
      '-out',
      certPath,
    ])
    chmodSync(certPath, 0o644)
  })

  const identity = inspectCertificate(certPath)
  if (identity.spkiSha256 !== expectedSpki || identity.serial.toUpperCase() !== serial) {
    throw new PkiError('issued certificate does not match the requested key/serial')
  }
  return { certPath, identity }
}

/** Issue the broker identity: URI SAN bound to one deviceId, clientAuth. */
export function issueDeviceCertificate(options: {
  readonly pki: PkiPaths
  readonly deviceId: string
  readonly enrollmentId?: string
  readonly days?: number
  /** Override EKU for negative tests. */
  readonly extendedKeyUsage?: string
  readonly directory?: string
  readonly name?: string
}): IssuedCertificate {
  // The deviceId becomes a URI SAN: never allow separators/newlines to inject
  // another SAN or an extension line.
  if (!/^dev_[A-Za-z0-9_.-]+$/.test(options.deviceId)) {
    throw new Error('deviceId contains characters that are illegal in a URI SAN')
  }
  const directory =
    options.directory ?? join(options.pki.root, 'devices', sanitizeName(options.deviceId))
  return issueCertificate({
    pki: options.pki,
    commonName: options.deviceId,
    purpose: 'client',
    subjectAltName: `URI:${DEVICE_URI_SAN_PREFIX}${options.deviceId}`,
    ...(options.extendedKeyUsage === undefined
      ? {}
      : { extendedKeyUsage: options.extendedKeyUsage }),
    ...(options.days === undefined ? {} : { days: options.days }),
    directory,
    ...(options.name === undefined ? {} : { name: options.name }),
  })
}

/** Lowercase SHA-256 fingerprint of the certificate's SubjectPublicKeyInfo. */
export function spkiSha256(certificate: X509Certificate): string {
  const der = certificate.publicKey.export({ type: 'spki', format: 'der' })
  return createHash('sha256').update(der).digest('hex')
}

/** Read the public identity of a PEM certificate file. */
export function inspectCertificate(pathOrPem: string): CertificateIdentity {
  const pem = pathOrPem.includes('-----BEGIN CERTIFICATE-----')
    ? pathOrPem
    : readFileSync(pathOrPem, 'utf8')
  const certificate = new X509Certificate(pem)
  const san = certificate.subjectAltName ?? ''
  const match = new RegExp(`URI:${DEVICE_URI_SAN_PREFIX}([^,\\s]+)`).exec(san)
  return {
    subject: certificate.subject,
    serial: certificate.serialNumber,
    notBefore: new Date(certificate.validFrom).toISOString(),
    notAfter: new Date(certificate.validTo).toISOString(),
    spkiSha256: spkiSha256(certificate),
    ...(match?.[1] === undefined ? {} : { deviceId: match[1] }),
  }
}

/** Extract the URI-SAN device identity; `undefined` when absent/malformed. */
export function deviceIdFromCertificate(certificate: X509Certificate): string | undefined {
  const san = certificate.subjectAltName ?? ''
  const match = new RegExp(`URI:${DEVICE_URI_SAN_PREFIX}([^,\\s]+)`).exec(san)
  return match?.[1]
}

/** Common Name as minted by control (`CN=<deviceId>` for device leaves). */
export function commonNameFromCertificate(
  certificate: X509Certificate,
): string | undefined {
  return /(?:^|\n)CN=([^\n]+)/.exec(certificate.subject)?.[1]
}

/** Extended-key-usage OIDs surfaced by `X509Certificate.keyUsage`. */
export const EKU_OIDS = {
  serverAuth: '1.3.6.1.5.5.7.3.1',
  clientAuth: '1.3.6.1.5.5.7.3.2',
} as const

/** True only when the certificate explicitly carries the required EKU. */
export function hasExtendedKeyUsage(
  certificate: X509Certificate,
  usage: keyof typeof EKU_OIDS,
): boolean {
  return (certificate.keyUsage ?? []).includes(EKU_OIDS[usage])
}

/**
 * Application-level validity check used *in addition to* TLS chain validation
 * (a clock-skewed peer may still verify against the local clock differently).
 */
export function isCertificateTimeValid(
  certificate: X509Certificate,
  now = Date.now(),
): boolean {
  const from = Date.parse(certificate.validFrom)
  const to = Date.parse(certificate.validTo)
  return Number.isFinite(from) && Number.isFinite(to) && now >= from && now <= to
}

/** True while the leaf is inside its 30-day renewal window. */
export function isInRenewalWindow(
  certificate: X509Certificate,
  now = Date.now(),
): boolean {
  const to = Date.parse(certificate.validTo)
  if (!Number.isFinite(to)) return false
  return to - now <= RENEWAL_WINDOW_DAYS * 24 * 60 * 60 * 1_000
}

/** Stable reason code for a same-key renewal that is not due yet. */
export const RENEWAL_NOT_DUE = 'RENEWAL_NOT_DUE' as const

export class PkiRenewalError extends Error {
  readonly code = RENEWAL_NOT_DUE

  constructor(message: string) {
    super(message)
    this.name = 'PkiRenewalError'
  }
}

/** Same-key server renewal: re-sign the existing SPKI, never a new root. */
export interface RenewServerOptions {
  readonly pki: PkiPaths
  readonly serverHost?: string
  readonly serverDnsNames?: readonly string[]
  readonly days?: number
  readonly now?: number
  /**
   * Explicit override for an operator-initiated early rotation. Normal code
   * must leave this undefined so only the last 30 days renew.
   */
  readonly force?: boolean
}

/**
 * Re-sign the **existing** server key inside its 30-day renewal window.
 *
 * - the CA is never regenerated and the CA fingerprint never changes;
 * - the key/cert pair must already match, so a missing or permissive key fails
 *   closed instead of being replaced;
 * - the serial is fresh, so clients can tell the two server certificates apart.
 *
 * Devices still pin the server SPKI (unchanged by a same-key renewal), so no
 * trust-set distribution is required for this path.
 */
export function renewServerCertificate(
  options: RenewServerOptions,
): CertificateIdentity {
  const paths = options.pki
  if (!existsSync(paths.serverKeyPath) || !existsSync(paths.serverCertPath)) {
    throw new PkiError('server material is missing; same-key renewal cannot proceed')
  }
  assertPairing(paths.serverKeyPath, paths.serverCertPath)
  const current = new X509Certificate(readFileSync(paths.serverCertPath))
  if (options.force !== true && !isInRenewalWindow(current, options.now)) {
    throw new PkiRenewalError('server certificate is not inside the renewal window')
  }
  const ca = new X509Certificate(readFileSync(paths.caCertPath))
  assertSignedBy(current, ca)
  const expectedSpki = spkiSha256(current)

  withTempDir(paths.root, (tmp) => {
    const csrPath = join(tmp, 'server.csr')
    const extPath = join(tmp, 'extensions.cnf')
    openssl([
      'req',
      '-new',
      '-key',
      paths.serverKeyPath,
      '-subj',
      '/CN=starhive-control',
      '-out',
      csrPath,
    ])
    writeFileSync(
      extPath,
      [
        'basicConstraints=critical,CA:FALSE',
        'keyUsage=critical,digitalSignature,keyEncipherment',
        'extendedKeyUsage=serverAuth',
        `subjectAltName=${serverSubjectAltName(options)}`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    )
    const renewed = join(tmp, 'server.crt')
    openssl([
      'x509',
      '-req',
      '-in',
      csrPath,
      '-CA',
      paths.caCertPath,
      '-CAkey',
      paths.caKeyPath,
      '-set_serial',
      `0x${randomSerial().toLowerCase()}`,
      '-days',
      String(options.days ?? LEAF_VALIDITY_DAYS),
      '-sha256',
      '-extfile',
      extPath,
      '-out',
      renewed,
    ])
    // The SPKI pin is what every device holds; a same-key renewal must keep it.
    if (spkiSha256(new X509Certificate(readFileSync(renewed))) !== expectedSpki) {
      throw new PkiError('renewed server certificate does not carry the existing key')
    }
    writeFileSync(paths.serverCertPath, readFileSync(renewed), { mode: 0o644 })
    chmodSync(paths.serverCertPath, 0o644)
  })
  assertManagedMaterial(paths)
  return inspectCertificate(paths.serverCertPath)
}

/**
 * Planned window for a server **key/CA** change (§7.5). Implementation of the
 * distribution itself is stage 2; this typed contract exists now so no caller
 * can mistake "restart with a new cert" for a completed trust-set migration.
 */
export interface ServerTrustSetWindow {
  readonly currentSpkiSha256: string
  readonly nextSpkiSha256: string
  /** Devices must have observed the new trust set before this instant. */
  readonly distributeFrom: string
  /** After this instant the old server certificate is no longer accepted. */
  readonly acceptUntil: string
  /** The device must confirm through its authenticated channel; never skipped. */
  readonly requiresDeviceConfirmation: true
}

export const DEFAULT_TRUST_SET_WINDOW_MS = 24 * 60 * 60 * 1_000

/** Pure window plan for the stage-2 server trust-set distribution. */
export function planServerTrustSetRotation(input: {
  readonly currentSpkiSha256: string
  readonly nextSpkiSha256: string
  readonly now?: number
  readonly windowMs?: number
}): ServerTrustSetWindow {
  if (input.currentSpkiSha256 === input.nextSpkiSha256) {
    throw new PkiError('trust-set rotation requires two different server keys')
  }
  const now = input.now ?? Date.now()
  const windowMs = input.windowMs ?? DEFAULT_TRUST_SET_WINDOW_MS
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new PkiError('trust-set window must be positive')
  }
  return {
    currentSpkiSha256: input.currentSpkiSha256,
    nextSpkiSha256: input.nextSpkiSha256,
    distributeFrom: new Date(now).toISOString(),
    acceptUntil: new Date(now + windowMs).toISOString(),
    requiresDeviceConfirmation: true,
  }
}

/**
 * Fail closed on any TLS option that would disable certificate verification.
 * §7.5 forbids `rejectUnauthorized=false` even during a trust-set migration.
 */
export function assertSecureTlsOptions(options: {
  readonly rejectUnauthorized?: boolean
}): void {
  if (options.rejectUnauthorized !== true) {
    throw new PkiError('TLS options must set rejectUnauthorized=true')
  }
}
