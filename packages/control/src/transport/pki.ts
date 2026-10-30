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
import { createHash, X509Certificate } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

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

export interface PkiOptions {
  /** Control data home (`STARHIVE_HOME`); PKI lands in `<home>/pki`. */
  readonly home: string
  /** Address the server certificate must cover. */
  readonly serverHost?: string
  /** Additional DNS names for the server certificate. */
  readonly serverDnsNames?: readonly string[]
  readonly caDays?: number
  readonly leafDays?: number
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

/**
 * Create or reuse the control CA and server certificate.
 *
 * Idempotent: an existing CA is never rotated implicitly (rotation is an
 * explicit deployment operation, WP05).
 */
export function ensureControlPki(options: PkiOptions): PkiPaths {
  const root = join(options.home, 'pki')
  ensurePrivateDir(root)

  const paths: PkiPaths = {
    root,
    caKeyPath: join(root, 'ca.key'),
    caCertPath: join(root, 'ca.crt'),
    serverKeyPath: join(root, 'server.key'),
    serverCertPath: join(root, 'server.crt'),
  }

  if (!existsSync(paths.caKeyPath) || !existsSync(paths.caCertPath)) {
    generateP256Key(paths.caKeyPath)
    openssl([
      'req',
      '-x509',
      '-new',
      '-key',
      paths.caKeyPath,
      '-sha256',
      '-days',
      String(options.caDays ?? CA_VALIDITY_DAYS),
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

  if (!existsSync(paths.serverKeyPath) || !existsSync(paths.serverCertPath)) {
    const host = options.serverHost ?? '127.0.0.1'
    const names = new Set<string>(options.serverDnsNames ?? ['localhost'])
    names.add('starhive-control')
    const sans = [
      /^[0-9.]+$/.test(host) || host.includes(':') ? `IP:${host}` : `DNS:${host}`,
      ...[...names].map((name) => `DNS:${name}`),
    ].join(',')
    issueCertificate({
      pki: paths,
      commonName: 'starhive-control',
      purpose: 'server',
      subjectAltName: sans,
      directory: root,
      name: 'server',
      days: options.leafDays ?? LEAF_VALIDITY_DAYS,
    })
  }

  return paths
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
      '-CAcreateserial',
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
