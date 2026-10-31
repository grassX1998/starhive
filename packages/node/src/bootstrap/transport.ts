/**
 * Bootstrap HTTPS client (gateway-plan §2.1/§2.2).
 *
 * TLS 1.3 with the descriptor CA and an explicit SPKI pin check on the peer
 * certificate. The ticket is sent only in the claim request body; it is never
 * logged, written to disk or exported through the environment.
 *
 * @module @starhive/node/bootstrap/transport
 */
import { createHash, sign, X509Certificate, type KeyObject } from 'node:crypto'
import { request as httpsRequest } from 'node:https'
import type { TLSSocket } from 'node:tls'
import {
  bootstrapChallengeSchema,
  bootstrapClaimResultSchema,
  bootstrapPublicDescriptorSchema,
  canonicalJson,
  ENROLLMENT_POP_DOMAIN,
  parseEnrollmentToken,
  type BootstrapChallenge,
  type BootstrapClaimResult,
  type BootstrapPublicDescriptor,
} from '@starhive/contracts'
import { BootstrapClientError } from './errors.js'

export const MAX_HTTP_RESPONSE_BYTES = 1024 * 1024
export const HTTP_TIMEOUT_MS = 30_000
export const MAX_CLOCK_SKEW_SECONDS = 3_600

export interface TrustedDescriptor {
  readonly descriptor: BootstrapPublicDescriptor
  readonly caPem: string
  readonly caDer: Buffer
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Decode and validate the descriptor schema; no IO. */
export function parseDescriptor(descriptorBase64: string): BootstrapPublicDescriptor {
  let decoded: string
  try {
    decoded = Buffer.from(descriptorBase64, 'base64').toString('utf8')
    if (decoded.length === 0) throw new Error('empty')
  } catch {
    throw new BootstrapClientError('BOOTSTRAP_DESCRIPTOR_INVALID', 'descriptor is not base64')
  }
  let json: unknown
  try {
    json = JSON.parse(decoded)
  } catch {
    throw new BootstrapClientError('BOOTSTRAP_DESCRIPTOR_INVALID', 'descriptor is not JSON')
  }
  const parsed = bootstrapPublicDescriptorSchema.safeParse(json)
  if (!parsed.success) {
    throw new BootstrapClientError('BOOTSTRAP_DESCRIPTOR_INVALID', 'descriptor shape is invalid')
  }
  return parsed.data
}

function hostArch(): 'x64' | 'arm64' {
  if (process.arch === 'arm64') return 'arm64'
  if (process.arch === 'x64') return 'x64'
  throw new BootstrapClientError('UNSUPPORTED_PLATFORM', 'unsupported CPU architecture')
}

function compareVersions(a: string, b: string): number {
  const [aMajor = 0, aMinor = 0] = a.split('.').map(Number)
  const [bMajor = 0, bMinor = 0] = b.split('.').map(Number)
  return aMajor - bMajor || aMinor - bMinor
}

function runtimeGlibc(): string | undefined {
  try {
    const report = process.report?.getReport() as
      | { header?: { glibcVersionRuntime?: string } }
      | undefined
    return report?.header?.glibcVersionRuntime
  } catch {
    return undefined
  }
}

/**
 * Verify everything that can be checked before opening a socket: platform,
 * clock skew, CA digest and URL shape. A mismatch is terminal.
 */
export function trustDescriptor(
  descriptor: BootstrapPublicDescriptor,
  nowMs = Date.now(),
): TrustedDescriptor {
  if (process.platform !== 'linux') {
    throw new BootstrapClientError('UNSUPPORTED_PLATFORM', 'Linux is required')
  }
  if (descriptor.platform.arch !== hostArch()) {
    throw new BootstrapClientError('UNSUPPORTED_PLATFORM', 'artifact architecture does not match the host')
  }
  const glibc = runtimeGlibc()
  if (glibc !== undefined && compareVersions(glibc, descriptor.platform.minimumGlibc) < 0) {
    throw new BootstrapClientError('UNSUPPORTED_PLATFORM', 'glibc is older than the artifact bound')
  }
  const issuedAtSeconds = Math.floor(nowMs / 1_000)
  if (Math.abs(issuedAtSeconds - descriptor.issuedAt) > MAX_CLOCK_SKEW_SECONDS) {
    throw new BootstrapClientError('CLOCK_SKEW_TOO_LARGE', 'system clock differs from control')
  }
  let url: URL
  try {
    url = new URL(descriptor.bootstrapUrl)
  } catch {
    throw new BootstrapClientError('BOOTSTRAP_DESCRIPTOR_INVALID', 'bootstrap URL is invalid')
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new BootstrapClientError('BOOTSTRAP_DESCRIPTOR_INVALID', 'bootstrap URL is not a plain https URL')
  }
  if (!url.pathname.endsWith('/bootstrap/v1')) {
    throw new BootstrapClientError('BOOTSTRAP_DESCRIPTOR_INVALID', 'bootstrap URL path is invalid')
  }
  const caDer = Buffer.from(descriptor.caPemBase64, 'base64')
  if (caDer.length === 0 || sha256Hex(caDer) !== descriptor.caPemSha256) {
    throw new BootstrapClientError('BOOTSTRAP_TRUST_MISMATCH', 'CA bundle digest does not match')
  }
  const caPem = caDer.toString('utf8')
  if (!caPem.includes('BEGIN CERTIFICATE')) {
    throw new BootstrapClientError('BOOTSTRAP_TRUST_MISMATCH', 'CA bundle is not PEM')
  }
  return { descriptor, caPem, caDer }
}

const KNOWN_REMOTE_CODES = new Set([
  'TICKET_INVALID',
  'CLAIM_CONFLICT',
  'CLAIM_RECOVERY_EXPIRED',
  'RATE_LIMITED',
  'REQUEST_TOO_LARGE',
  'INVALID_REQUEST',
  'ENROLLMENT_UNAVAILABLE',
])

function remoteError(status: number, body: unknown): BootstrapClientError {
  const code =
    body !== null && typeof body === 'object'
      ? (body as { error?: { code?: unknown } }).error?.code
      : undefined
  if (typeof code === 'string' && KNOWN_REMOTE_CODES.has(code)) {
    return new BootstrapClientError(code as BootstrapClientError['code'], `bootstrap rejected the request: ${code}`)
  }
  return new BootstrapClientError('BOOTSTRAP_HTTP_ERROR', `bootstrap request failed with status ${status}`)
}

export interface HttpRequestOptions {
  readonly method: 'GET' | 'POST'
  readonly path: string
  readonly body?: unknown
}

/** Minimal pinned JSON-over-HTTPS client; one request per call. */
export class PinnedBootstrapHttp {
  readonly #trusted: TrustedDescriptor

  constructor(trusted: TrustedDescriptor) {
    this.#trusted = trusted
  }

  post<T>(path: string, body: unknown, parse: (value: unknown) => T): Promise<T> {
    return this.#request({ method: 'POST', path, body }, parse)
  }

  get<T>(path: string, parse: (value: unknown) => T): Promise<T> {
    return this.#request({ method: 'GET', path }, parse)
  }

  async #request<T>(options: HttpRequestOptions, parse: (value: unknown) => T): Promise<T> {
    const base = this.#trusted.descriptor.bootstrapUrl.replace(/\/$/, '')
    const url = new URL(`${base}${options.path}`)
    if (url.origin !== new URL(this.#trusted.descriptor.bootstrapUrl).origin) {
      throw new BootstrapClientError('BOOTSTRAP_TRUST_MISMATCH', 'request escaped the bootstrap origin')
    }
    const payload =
      options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body), 'utf8')
    return new Promise<T>((resolve, reject) => {
      const request = httpsRequest(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port,
          path: `${url.pathname}${url.search}`,
          method: options.method,
          ca: this.#trusted.caDer,
          minVersion: 'TLSv1.3',
          maxVersion: 'TLSv1.3',
          rejectUnauthorized: true,
          headers:
            payload === undefined
              ? {}
              : {
                  'content-type': 'application/json',
                  'content-length': String(payload.length),
                },
        },
        (response) => {
          const socket = response.socket as TLSSocket
          try {
            const protocol = socket.getProtocol?.()
            if (protocol !== 'TLSv1.3') {
              throw new BootstrapClientError('BOOTSTRAP_TRUST_MISMATCH', 'bootstrap connection is not TLS 1.3')
            }
            const certificate = socket.getPeerCertificate()
            const raw = certificate?.raw
            if (!Buffer.isBuffer(raw) || raw.length === 0) {
              throw new BootstrapClientError('BOOTSTRAP_TRUST_MISMATCH', 'bootstrap server key is not available')
            }
            // `peerCertificate.pubkey` is not guaranteed to be SPKI DER; parse
            // the raw certificate and export SPKI so the pin matches control.
            const peerSpki = new X509Certificate(raw).publicKey.export({
              type: 'spki',
              format: 'der',
            }) as Buffer
            if (sha256Hex(peerSpki) !== this.#trusted.descriptor.bootstrapServerSpkiSha256) {
              throw new BootstrapClientError('BOOTSTRAP_TRUST_MISMATCH', 'bootstrap server pin does not match')
            }
          } catch (error) {
            response.resume()
            request.destroy()
            reject(error)
            return
          }

          const chunks: Buffer[] = []
          let total = 0
          response.on('data', (chunk: Buffer) => {
            total += chunk.length
            if (total > MAX_HTTP_RESPONSE_BYTES) {
              response.destroy()
              reject(new BootstrapClientError('BOOTSTRAP_HTTP_ERROR', 'bootstrap response is too large'))
              return
            }
            chunks.push(chunk)
          })
          response.on('error', () => {
            reject(new BootstrapClientError('BOOTSTRAP_HTTP_ERROR', 'bootstrap response could not be read'))
          })
          response.on('end', () => {
            const status = response.statusCode ?? 0
            const text = Buffer.concat(chunks).toString('utf8')
            let parsed: unknown
            try {
              parsed = text.length === 0 ? undefined : JSON.parse(text)
            } catch {
              parsed = undefined
            }
            if (status < 200 || status >= 300) {
              reject(remoteError(status, parsed))
              return
            }
            try {
              resolve(parse(parsed))
            } catch (error) {
              reject(
                error instanceof BootstrapClientError
                  ? error
                  : new BootstrapClientError('BOOTSTRAP_HTTP_ERROR', 'bootstrap response is invalid'),
              )
            }
          })
        },
      )
      request.setTimeout(HTTP_TIMEOUT_MS, () => {
        request.destroy(new BootstrapClientError('BOOTSTRAP_HTTP_ERROR', 'bootstrap request timed out'))
      })
      request.on('error', (error) => {
        reject(
          error instanceof BootstrapClientError
            ? error
            : new BootstrapClientError('BOOTSTRAP_HTTP_ERROR', 'bootstrap request failed'),
        )
      })
      if (payload !== undefined) request.write(payload)
      request.end()
    })
  }
}

export function parseChallenge(value: unknown): BootstrapChallenge {
  const parsed = bootstrapChallengeSchema.safeParse(value)
  if (!parsed.success) {
    throw new BootstrapClientError('BOOTSTRAP_HTTP_ERROR', 'challenge response is invalid')
  }
  return parsed.data
}

export function parseClaimResult(value: unknown): BootstrapClaimResult {
  const parsed = bootstrapClaimResultSchema.safeParse(value)
  if (!parsed.success) {
    throw new BootstrapClientError('CLAIM_INVALID', 'claim response is invalid')
  }
  return parsed.data
}

export interface ProofInput {
  readonly controlInstanceId: string
  readonly routeId: string
  readonly attemptId: string
  readonly installId: string
  readonly spkiSha256: string
  readonly challengeId: string
}

/** ECDSA P-256/SHA-256 over `<domain>\n<canonical JSON>`, DER encoded. */
export function signProof(input: ProofInput, privateKey: KeyObject): string {
  const message = Buffer.from(`${ENROLLMENT_POP_DOMAIN}\n${canonicalJson({ ...input })}`, 'utf8')
  return sign('sha256', message, { key: privateKey, dsaEncoding: 'der' }).toString('base64')
}

export interface ClaimRequestFields {
  readonly descriptor: BootstrapPublicDescriptor
  readonly attemptId: string
  readonly installId: string
  readonly spkiDer: Buffer
  readonly privateKey: KeyObject
  readonly challengeId: string
}

export function buildClaimBody(
  fields: ClaimRequestFields,
  ticket: string,
  mode?: 'join' | 'recovery',
): Record<string, unknown> {
  const parsed = parseEnrollmentToken(ticket)
  if (!parsed.ok) {
    throw new BootstrapClientError('TICKET_INVALID', 'enrollment token is malformed')
  }
  const spkiSha256 = sha256Hex(fields.spkiDer)
  return {
    attemptId: fields.attemptId,
    installId: fields.installId,
    spkiDer: fields.spkiDer.toString('base64'),
    challengeId: fields.challengeId,
    ...(mode === undefined ? {} : { mode }),
    proof: {
      algorithm: 'ecdsa-p256-sha256',
      signatureBase64: signProof(
        {
          controlInstanceId: fields.descriptor.instanceId,
          routeId: fields.descriptor.routeId,
          attemptId: fields.attemptId,
          installId: fields.installId,
          spkiSha256,
          challengeId: fields.challengeId,
        },
        fields.privateKey,
      ),
    },
    ticketId: parsed.token.ticketId,
    ticketSecret: parsed.token.secret,
  }
}

export function buildResumeBody(fields: ClaimRequestFields): Record<string, unknown> {
  const spkiDerBase64 = fields.spkiDer.toString('base64')
  return {
    installId: fields.installId,
    spkiDer: spkiDerBase64,
    challengeId: fields.challengeId,
    proof: {
      algorithm: 'ecdsa-p256-sha256',
      signatureBase64: signProof(
        {
          controlInstanceId: fields.descriptor.instanceId,
          routeId: fields.descriptor.routeId,
          attemptId: fields.attemptId,
          installId: fields.installId,
          spkiSha256: sha256Hex(fields.spkiDer),
          challengeId: fields.challengeId,
        },
        fields.privateKey,
      ),
    },
  }
}
