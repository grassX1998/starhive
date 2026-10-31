/**
 * Operation-scoped mTLS artifact HTTP routes (oracle-plan §7.2, WP07).
 *
 * Mounted on `ControlTransportServer` (TLS 1.3, `requestCert: true`). The
 * listener has already verified the certificate, admission decision and exact
 * path before these handlers run. Routes:
 *
 *   GET|HEAD /artifacts/v1/manifest/<releaseDigest>  JSON manifest + catalog
 *   GET|HEAD /artifacts/v1/blob/<sha256>             immutable bytes, Range/206
 *
 * Authorization is bound to the certificate identity and an operation scope,
 * never to a bearer URL or query token. A pending device may read the release
 * digest of its initial install grant; an approved device may read any
 * published manifest and the blobs of its operation target (the OTA scope slot
 * is WP08). Unknown/unpublished digests and foreign operations return the same
 * stable 403 so the routes do not become a release-existence oracle.
 *
 * There is no redirect, no directory listing and no query/encoded variant.
 *
 * @module @starhive/control/artifacts/http
 */
import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  RELEASE_CHUNK_MAX_BYTES,
  releaseTransportCatalogSchema,
  type ReleaseTransportCatalog,
} from '@starhive/contracts'
import {
  loadPublishedReleases,
  openArtifactsRepository,
  parseReleaseManifest,
  type PublishedRelease,
  type ReleaseManifest,
} from './catalog.js'
import type { StoreService } from '../core/store/index.js'

export const ARTIFACT_MANIFEST_PREFIX = '/artifacts/v1/manifest/'
export const ARTIFACT_BLOB_PREFIX = '/artifacts/v1/blob/'
export const ARTIFACT_SEGMENT_PATTERN = /^[0-9a-f]{64}$/
export const ARTIFACT_MAX_RANGE_BYTES = RELEASE_CHUNK_MAX_BYTES

/** One release this authenticated identity may download. */
export interface ArtifactReleasePermission {
  readonly releaseDigest: string
  /** Grant expiry (ISO). `null`/absent means an approved operation target. */
  readonly expiresAt?: string | null
}

/** Authorization view returned by the devices domain (read-only port). */
export interface ArtifactAuthorization {
  readonly approvalState: 'pending' | 'approved' | 'rejected' | 'revoked'
  readonly enrollmentId: string
  readonly releases: readonly ArtifactReleasePermission[]
}

export interface ArtifactAuthorizationPort {
  authorizeArtifactAccess(deviceId: string): ArtifactAuthorization | undefined
}

export interface ArtifactLogger {
  info(message: string, meta?: unknown): void
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void
}

/** Structural route shape accepted by the transport listener. */
export interface ArtifactHttpRoute {
  readonly pathPrefix: string
  readonly httpMethods: readonly string[]
  readonly segmentPattern: RegExp
  readonly handler: (
    request: IncomingMessage,
    response: ServerResponse,
    context: { readonly deviceId: string; readonly enrollmentId?: string },
  ) => void | Promise<void>
}

export interface ArtifactLimits {
  readonly requestsPerMinute?: number
  readonly maxConcurrentDownloads?: number
  readonly maxConcurrentPerDevice?: number
  /** Optional per-response throttle (bytes/sec); 0 means unthrottled. */
  readonly downloadBytesPerSecond?: number
}

export interface ArtifactServiceOptions {
  readonly store: StoreService
  readonly blobRoot: string
  readonly authorization?: ArtifactAuthorizationPort
  readonly logger?: ArtifactLogger
  readonly limits?: ArtifactLimits
  readonly now?: () => number
}

type BlobRef = {
  readonly path: string
  readonly size: number
  readonly releases: Set<string>
}

const NOOP_LOGGER: ArtifactLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

function headerValue(
  headers: IncomingMessage['headers'],
  name: string,
): string | undefined {
  const value = headers[name]
  if (Array.isArray(value)) return value[0]
  return value
}

function sendJson(
  response: ServerResponse,
  status: number,
  payload: unknown,
  extra: Record<string, string> = {},
): void {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extra,
  })
  response.end(body)
}

function sendError(response: ServerResponse, status: number, code: string, message = code): void {
  if (response.headersSent) {
    response.destroy()
    return
  }
  sendJson(response, status, { error: { code, message } })
}

type ParsedRange =
  | { readonly kind: 'full' }
  | { readonly kind: 'partial'; readonly start: number; readonly end: number }
  | { readonly kind: 'unsatisfiable' }

function parseRange(value: string | undefined, size: number): ParsedRange {
  if (value === undefined) return { kind: 'full' }
  const match = /^bytes=(\d*)-(\d*)$/.exec(value)
  if (match === null) return { kind: 'unsatisfiable' }
  const rawStart = match[1] ?? ''
  const rawEnd = match[2] ?? ''
  if (rawStart === '' && rawEnd === '') return { kind: 'unsatisfiable' }
  if (rawStart === '') {
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' }
    const start = Math.max(0, size - suffix)
    return { kind: 'partial', start, end: size - 1 }
  }
  const start = Number(rawStart)
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) {
    return { kind: 'unsatisfiable' }
  }
  const end = rawEnd === '' ? size - 1 : Number(rawEnd)
  if (!Number.isSafeInteger(end) || end < start) return { kind: 'unsatisfiable' }
  return { kind: 'partial', start, end: Math.min(end, size - 1) }
}

/**
 * Catalog-backed artifact service. It holds no request state beyond bounded
 * rate/concurrency counters; release and blob bytes are immutable on disk.
 */
export class ArtifactService {
  readonly blobRoot: string
  readonly #logger: ArtifactLogger
  readonly #now: () => number
  readonly #limits: Required<ArtifactLimits>
  readonly #releases = new Map<string, PublishedRelease>()
  readonly #blobs = new Map<string, BlobRef>()
  readonly #buckets = new Map<string, { windowStart: number; count: number }>()
  readonly #deviceActive = new Map<string, number>()
  #active = 0
  #authorization: ArtifactAuthorizationPort | undefined

  constructor(options: ArtifactServiceOptions) {
    this.blobRoot = options.blobRoot
    this.#logger = options.logger ?? NOOP_LOGGER
    this.#now = options.now ?? Date.now
    this.#limits = {
      requestsPerMinute: options.limits?.requestsPerMinute ?? 240,
      maxConcurrentDownloads: options.limits?.maxConcurrentDownloads ?? 8,
      maxConcurrentPerDevice: options.limits?.maxConcurrentPerDevice ?? 2,
      downloadBytesPerSecond: options.limits?.downloadBytesPerSecond ?? 0,
    }
    this.#authorization = options.authorization
    const repo = openArtifactsRepository(options.store)
    for (const release of loadPublishedReleases(repo.repo)) this.#index(release)
  }

  setAuthorizationProvider(provider: ArtifactAuthorizationPort | undefined): void {
    this.#authorization = provider
  }

  get published(): readonly PublishedRelease[] {
    return [...this.#releases.values()]
  }

  /** Test/CLI seam: index a release already persisted by `publishRelease`. */
  addPublished(release: PublishedRelease): void {
    this.#index(release)
  }

  #index(release: PublishedRelease): void {
    this.#releases.set(release.releaseDigest, release)
    const components = release.catalog.releases[release.releaseDigest] ?? []
    for (const component of components) {
      const existing = this.#blobs.get(component.blobSha256)
      if (existing !== undefined) {
        existing.releases.add(release.releaseDigest)
        continue
      }
      this.#blobs.set(component.blobSha256, {
        path: `${this.blobRoot}/${component.blobSha256}`,
        size: Number(component.size),
        releases: new Set([release.releaseDigest]),
      })
    }
  }

  #view(deviceId: string): ArtifactAuthorization | undefined {
    const authorization = this.#authorization
    if (authorization === undefined) return undefined
    try {
      const view = authorization.authorizeArtifactAccess(deviceId)
      if (view === undefined) return undefined
      if (view.approvalState === 'rejected' || view.approvalState === 'revoked') {
        return undefined
      }
      return view
    } catch {
      return undefined
    }
  }

  #permitted(
    view: ArtifactAuthorization | undefined,
    kind: 'manifest' | 'blob',
    digest: string,
  ): boolean {
    if (view === undefined) return false
    const now = this.#now()
    const granted = view.releases.some((release) => {
      if (release.releaseDigest !== digest) return false
      if (release.expiresAt === undefined || release.expiresAt === null) return true
      const expiry = Date.parse(release.expiresAt)
      return Number.isFinite(expiry) && expiry > now
    })
    if (granted) return true
    return kind === 'manifest' && view.approvalState === 'approved'
  }

  #rateAllowed(deviceId: string): boolean {
    const now = this.#now()
    let bucket = this.#buckets.get(deviceId)
    if (bucket === undefined || now - bucket.windowStart >= 60_000) {
      bucket = { windowStart: now, count: 0 }
      this.#buckets.set(deviceId, bucket)
    }
    bucket.count += 1
    if (bucket.count > this.#limits.requestsPerMinute) return false
    if (this.#buckets.size > 10_000) {
      for (const [key, value] of this.#buckets) {
        if (now - value.windowStart >= 120_000) this.#buckets.delete(key)
      }
    }
    return true
  }

  #acquireDownload(deviceId: string): (() => void) | undefined {
    const perDevice = this.#deviceActive.get(deviceId) ?? 0
    if (perDevice >= this.#limits.maxConcurrentPerDevice) return undefined
    if (this.#active >= this.#limits.maxConcurrentDownloads) return undefined
    this.#deviceActive.set(deviceId, perDevice + 1)
    this.#active += 1
    return () => {
      const active = this.#deviceActive.get(deviceId) ?? 0
      if (active <= 1) this.#deviceActive.delete(deviceId)
      else this.#deviceActive.set(deviceId, active - 1)
      this.#active = Math.max(0, this.#active - 1)
    }
  }

  async handleManifest(
    request: IncomingMessage,
    response: ServerResponse,
    deviceId: string,
  ): Promise<void> {
    if (!this.#rateAllowed(deviceId)) {
      sendError(response, 429, 'RATE_LIMITED')
      return
    }
    const digest = (request.url ?? '').slice(ARTIFACT_MANIFEST_PREFIX.length)
    if (!ARTIFACT_SEGMENT_PATTERN.test(digest)) {
      sendError(response, 404, 'ARTIFACT_NOT_FOUND')
      return
    }
    const view = this.#view(deviceId)
    if (!this.#permitted(view, 'manifest', digest)) {
      this.#logger.warn('[starhive-artifacts] manifest refused', { deviceId })
      sendError(response, 403, 'ARTIFACT_FORBIDDEN')
      return
    }
    const release = this.#releases.get(digest)
    if (release === undefined) {
      sendError(response, 404, 'ARTIFACT_NOT_FOUND')
      return
    }
    const catalog: ReleaseTransportCatalog = release.catalog
    const body = JSON.stringify({
      schemaVersion: 1,
      releaseDigest: digest,
      manifest: release.manifest,
      catalog,
    })
    const etag = `"sha256-${digest}"`
    if (headerValue(request.headers, 'if-none-match')?.split(',').map((part) => part.trim()).includes(etag) === true) {
      response.writeHead(304, {
        etag,
        'cache-control': 'private, max-age=0, must-revalidate',
        'x-content-type-options': 'nosniff',
      })
      response.end()
      return
    }
    response.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      etag,
      'cache-control': 'private, max-age=0, must-revalidate',
      'x-content-type-options': 'nosniff',
    })
    if (request.method === 'HEAD') response.end()
    else response.end(body)
  }

  async handleBlob(
    request: IncomingMessage,
    response: ServerResponse,
    deviceId: string,
  ): Promise<void> {
    if (!this.#rateAllowed(deviceId)) {
      sendError(response, 429, 'RATE_LIMITED')
      return
    }
    const digest = (request.url ?? '').slice(ARTIFACT_BLOB_PREFIX.length)
    if (!ARTIFACT_SEGMENT_PATTERN.test(digest)) {
      sendError(response, 403, 'ARTIFACT_FORBIDDEN')
      return
    }
    const view = this.#view(deviceId)
    const authorized = [...this.#releases.values()].some(
      (release) =>
        (release.catalog.releases[release.releaseDigest] ?? []).some(
          (component) =>
            component.blobSha256 === digest &&
            this.#permitted(view, 'blob', release.releaseDigest),
        ),
    )
    if (!authorized) {
      this.#logger.warn('[starhive-artifacts] blob refused', { deviceId })
      sendError(response, 403, 'ARTIFACT_FORBIDDEN')
      return
    }
    const blob = this.#blobs.get(digest)
    if (blob === undefined) {
      sendError(response, 404, 'ARTIFACT_NOT_FOUND')
      return
    }
    const etag = `"sha256-${digest}"`
    if (headerValue(request.headers, 'if-none-match')?.split(',').map((part) => part.trim()).includes(etag) === true) {
      response.writeHead(304, {
        etag,
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
      })
      response.end()
      return
    }
    const range = parseRange(headerValue(request.headers, 'range'), blob.size)
    if (range.kind === 'unsatisfiable') {
      response.writeHead(416, {
        'content-range': `bytes */${blob.size}`,
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      response.end(JSON.stringify({ error: { code: 'RANGE_NOT_SATISFIABLE' } }))
      return
    }
    if (range.kind === 'partial' && range.end - range.start + 1 > ARTIFACT_MAX_RANGE_BYTES) {
      response.writeHead(416, {
        'content-range': `bytes */${blob.size}`,
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      response.end(JSON.stringify({ error: { code: 'RANGE_NOT_SATISFIABLE' } }))
      return
    }
    const releaseSlot = this.#acquireDownload(deviceId)
    if (releaseSlot === undefined) {
      sendError(response, 429, 'RATE_LIMITED')
      return
    }
    try {
      const start = range.kind === 'partial' ? range.start : 0
      const end = range.kind === 'partial' ? range.end : blob.size - 1
      const length = end - start + 1
      if (request.method === 'HEAD') {
        response.writeHead(range.kind === 'partial' ? 206 : 200, {
          'content-type': 'application/octet-stream',
          'content-length': String(length),
          ...(range.kind === 'partial'
            ? { 'content-range': `bytes ${start}-${end}/${blob.size}` }
            : {}),
          'accept-ranges': 'bytes',
          etag,
          'cache-control': 'private, max-age=31536000, immutable',
          'x-content-type-options': 'nosniff',
        })
        response.end()
        return
      }
      if (range.kind === 'full') {
        await this.#streamFile(response, blob, 0, blob.size - 1, {
          'content-type': 'application/octet-stream',
          'content-length': String(blob.size),
          'accept-ranges': 'bytes',
          etag,
          'cache-control': 'private, max-age=31536000, immutable',
          'x-content-type-options': 'nosniff',
        })
        return
      }
      // Bounded range: hash the exact slice so the device can verify each
      // transport chunk before appending it to its checkpoint.
      const buffer = Buffer.allocUnsafe(length)
      const fd = openSync(blob.path, 'r')
      try {
        readSync(fd, buffer, 0, length, start)
      } finally {
        closeSync(fd)
      }
      const chunkSha = createHash('sha256').update(buffer).digest('hex')
      await this.#writeChunk(response, buffer, {
        'content-type': 'application/octet-stream',
        'content-length': String(length),
        'content-range': `bytes ${start}-${end}/${blob.size}`,
        'accept-ranges': 'bytes',
        etag,
        'x-chunk-sha256': chunkSha,
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
      })
    } finally {
      releaseSlot()
    }
  }

  async #streamFile(
    response: ServerResponse,
    blob: BlobRef,
    start: number,
    end: number,
    headers: Record<string, string>,
  ): Promise<void> {
    const length = end - start + 1
    const buffer = Buffer.allocUnsafe(Math.min(length, 1024 * 1024))
    const fd = openSync(blob.path, 'r')
    response.writeHead(200, headers)
    try {
      let offset = start
      while (offset <= end) {
        const want = Math.min(buffer.length, end - offset + 1)
        const read = readSync(fd, buffer, 0, want, offset)
        if (read === 0) break
        offset += read
        if (!response.write(buffer.subarray(0, read))) {
          await new Promise<void>((resolve) => response.once('drain', resolve))
        }
        await this.#throttlePause(read)
      }
      response.end()
    } finally {
      closeSync(fd)
    }
  }

  async #writeChunk(
    response: ServerResponse,
    buffer: Buffer,
    headers: Record<string, string>,
  ): Promise<void> {
    response.writeHead(206, headers)
    const rate = this.#limits.downloadBytesPerSecond
    if (rate <= 0) {
      response.end(buffer)
      return
    }
    const slice = Math.max(16 * 1024, Math.floor(rate / 10))
    for (let offset = 0; offset < buffer.length; offset += slice) {
      const part = buffer.subarray(offset, Math.min(buffer.length, offset + slice))
      if (!response.write(part)) await new Promise<void>((resolve) => response.once('drain', resolve))
      await this.#throttlePause(part.length)
    }
    response.end()
  }

  async #throttlePause(bytes: number): Promise<void> {
    const rate = this.#limits.downloadBytesPerSecond
    if (rate <= 0) return
    await new Promise<void>((resolve) => setTimeout(resolve, Math.ceil((bytes / rate) * 1_000)))
  }

  /** Diagnostics: immutable blob count and size (never content). */
  blobSnapshot(): { readonly sha256: string; readonly size: number }[] {
    return [...this.#blobs.entries()].map(([sha256, blob]) => ({ sha256, size: blob.size }))
  }
}

/** Build the two exact-prefix routes mounted by `ControlTransportServer`. */
export function createArtifactHttpRoutes(service: ArtifactService): ArtifactHttpRoute[] {
  return [
    {
      pathPrefix: ARTIFACT_MANIFEST_PREFIX,
      httpMethods: ['GET', 'HEAD'],
      segmentPattern: ARTIFACT_SEGMENT_PATTERN,
      handler: (request, response, context) =>
        service.handleManifest(request, response, context.deviceId),
    },
    {
      pathPrefix: ARTIFACT_BLOB_PREFIX,
      httpMethods: ['GET', 'HEAD'],
      segmentPattern: ARTIFACT_SEGMENT_PATTERN,
      handler: (request, response, context) =>
        service.handleBlob(request, response, context.deviceId),
    },
  ]
}

/** Re-exported so callers can validate stored catalog JSON without details. */
export function parseStoredCatalog(value: unknown): ReleaseTransportCatalog {
  return releaseTransportCatalogSchema.parse(value)
}

/** Re-exported manifest parser; kept here for the plugin/CLI assembly. */
export { parseReleaseManifest, type ReleaseManifest }
