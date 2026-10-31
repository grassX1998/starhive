/**
 * Device-side operation-scoped artifact downloader (oracle-plan §7.2, WP07).
 *
 * Replaces the WP05 fail-closed fetch seam. The device presents the certificate
 * issued by the bootstrap claim and pulls the immutable component blobs over
 * the same mTLS listener (`/artifacts/v1/*`) — never a bearer URL or query
 * token.
 *
 * Durability rules:
 *   - bounded chunks (default 8MiB) with a per-chunk SHA-256 and an fsync'd
 *     checkpoint after every chunk;
 *   - a restart truncates to the last checkpoint, so a `kill -9` resumes;
 *   - Range start / Content-Range / ETag mismatch discards only that
 *     component's unverified bytes and refetches it from zero;
 *   - a stalled connection (~120s without progress) backs off exponentially
 *     up to 30s; the overall operation budget comes from the grant (24h);
 *   - blobs are ustar archives expanded into a fresh directory after digest
 *     verification, rejecting traversal, links, devices and setuid bits; the
 *     WP05 manifest tree verifier runs before anything is returned;
 *   - disk budget is checked before download and before extraction and never
 *     deletes a last-good release to make room.
 *
 * @module @starhive/node/supervisor/downloads
 */
import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
  truncateSync,
  writeSync,
} from 'node:fs'
import { request as httpsRequest } from 'node:https'
import type { IncomingMessage } from 'node:http'
import type { TLSSocket } from 'node:tls'
import { X509Certificate } from 'node:crypto'
import { dirname, join } from 'node:path'
import {
  RELEASE_CHUNK_MAX_BYTES,
  releaseTransportCatalogSchema,
  type ReleaseComponent,
  type ReleaseTransportCatalog,
} from '@starhive/contracts'
import { BootstrapClientError } from '../bootstrap/errors.js'
import type { FetchedRelease, ReleaseFetchInput, ReleaseFetcher } from '../bootstrap/release-types.js'
import {
  MAX_MANIFEST_BYTES,
  computeReleaseDigest,
  isManifestSizeAllowed,
  isSafeRelativePath,
  parseReleaseManifest,
  type FileRecord,
  type ReleaseManifest,
} from '../bootstrap/manifest.js'
import { verifyReleaseTree } from '../bootstrap/install.js'
import { atomicWriteJson, ensurePrivateDir, fsyncDirectory } from '../bootstrap/state.js'

export const DOWNLOAD_STATE_SCHEMA_VERSION = 1
export const DEFAULT_CHUNK_SIZE = RELEASE_CHUNK_MAX_BYTES
export const DEFAULT_STALL_TIMEOUT_MS = 120_000
export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
export const DEFAULT_RETRY_ATTEMPTS = 5
export const DEFAULT_RETRY_BASE_MS = 1_000
export const DEFAULT_RETRY_MAX_MS = 30_000
const MAX_TAR_BLOCK = 512

/** One HTTP response body as a byte stream (test seam). */
export interface ArtifactResponse {
  readonly status: number
  readonly headers: Readonly<Record<string, string | undefined>>
  readonly body: AsyncIterable<Buffer>
}

export interface ArtifactRequest {
  readonly method: 'GET'
  readonly path: string
  readonly headers: Readonly<Record<string, string>>
  readonly signal: AbortSignal
}

/** Swappable transport: the default is real mTLS; tests inject a fake. */
export interface ArtifactTransport {
  request(input: ArtifactRequest): Promise<ArtifactResponse>
}

export interface ReleaseDownloadOptions {
  readonly transport?: ArtifactTransport
  readonly chunkSize?: number
  readonly concurrency?: number
  readonly connectTimeoutMs?: number
  readonly stallTimeoutMs?: number
  readonly retryAttempts?: number
  readonly retryBaseMs?: number
  readonly retryMaxMs?: number
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
  readonly disk?: {
    /** Test seam; production uses `statfs` on the data directory. */
    readonly availableBytes?: (path: string) => number
    /** Defaults to max(256MiB, 10% of the expanded release). */
    readonly marginBytes?: number
  }
  readonly logger?: {
    info(message: string, meta?: unknown): void
    warn(message: string, meta?: unknown): void
  }
  /** Aggregate download progress; throttling is the caller's responsibility. */
  readonly onProgress?: (progress: {
    readonly downloadedBytes: number
    readonly totalBytes: number
  }) => void
}

export interface DownloadComponentState {
  blobSha256: string
  size: number
  verifiedBytes: number
  complete: boolean
}

export interface DownloadState {
  schemaVersion: 1
  releaseDigest: string
  components: Record<string, DownloadComponentState>
  updatedAt: string
}

class RangeMismatch extends Error {}
class StallTimeout extends Error {}

function hashBuffer(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

function hashFile(path: string): string {
  const hash = createHash('sha256')
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(1024 * 1024)
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null)
      if (read === 0) break
      hash.update(buffer.subarray(0, read))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

function fileSize(path: string): number | undefined {
  try {
    const stat = lstatSync(path)
    return stat.isFile() && !stat.isSymbolicLink() ? stat.size : undefined
  } catch {
    return undefined
  }
}

function header(response: ArtifactResponse, name: string): string | undefined {
  return response.headers[name.toLowerCase()]
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Default mTLS transport. The certificate, key and CA come from the persisted
 * bootstrap claim; the server SPKI is pinned to the descriptor's control key.
 */
export class MtlsArtifactTransport implements ArtifactTransport {
  readonly #input: ReleaseFetchInput
  readonly #connectTimeoutMs: number

  constructor(input: ReleaseFetchInput, options: { connectTimeoutMs?: number } = {}) {
    this.#input = input
    this.#connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  }

  #origin(): { readonly hostname: string; readonly port: string } {
    const url = new URL(this.#input.claim.config.mtlsUrl)
    if (url.protocol !== 'wss:') {
      throw new BootstrapClientError('ARTIFACT_DOWNLOAD_FAILED', 'mtls URL is not wss')
    }
    return { hostname: url.hostname, port: url.port }
  }

  request(input: ArtifactRequest): Promise<ArtifactResponse> {
    const origin = this.#origin()
    return new Promise<ArtifactResponse>((resolve, reject) => {
      const request = httpsRequest(
        {
          hostname: origin.hostname,
          port: origin.port,
          path: input.path,
          method: input.method,
          key: this.#input.identity.privateKeyPem,
          cert: this.#input.claim.certificate,
          ca: this.#input.claim.caBundle,
          rejectUnauthorized: true,
          minVersion: 'TLSv1.3',
          maxVersion: 'TLSv1.3',
          headers: input.headers,
          signal: input.signal,
        },
        (response) => {
          const socket = response.socket as TLSSocket
          try {
            const protocol = socket.getProtocol?.()
            if (protocol !== 'TLSv1.3') {
              throw new BootstrapClientError(
                'ARTIFACT_DOWNLOAD_FAILED',
                'artifact connection is not TLS 1.3',
              )
            }
            const certificate = socket.getPeerCertificate()
            if (certificate?.raw === undefined || !Buffer.isBuffer(certificate.raw)) {
              throw new BootstrapClientError(
                'ARTIFACT_DOWNLOAD_FAILED',
                'artifact server certificate is unavailable',
              )
            }
            const spki = new X509Certificate(certificate.raw).publicKey.export({
              type: 'spki',
              format: 'der',
            }) as Buffer
            if (hashBuffer(spki) !== this.#input.descriptor.bootstrapServerSpkiSha256) {
              throw new BootstrapClientError(
                'ARTIFACT_DOWNLOAD_FAILED',
                'artifact server pin does not match',
              )
            }
          } catch (error) {
            response.resume()
            request.destroy()
            reject(error)
            return
          }
          const headers: Record<string, string | undefined> = {}
          for (const [name, value] of Object.entries(response.headers)) {
            headers[name.toLowerCase()] = Array.isArray(value) ? value[0] : value
          }
          resolve({
            status: response.statusCode ?? 0,
            headers,
            body: response as unknown as AsyncIterable<Buffer>,
          })
        },
      )
      request.setTimeout(this.#connectTimeoutMs, () => {
        request.destroy(
          new BootstrapClientError('ARTIFACT_DOWNLOAD_FAILED', 'artifact connect timed out'),
        )
      })
      request.on('error', (error) => {
        reject(
          error instanceof BootstrapClientError
            ? error
            : new BootstrapClientError('ARTIFACT_DOWNLOAD_FAILED', 'artifact request failed'),
        )
      })
      request.end()
    })
  }
}

/** Read one body with a stall watchdog; returns the concatenated bytes. */
async function readBody(
  body: AsyncIterable<Buffer>,
  stallTimeoutMs: number,
  maxBytes: number,
): Promise<Buffer> {
  const iterator = body[Symbol.asyncIterator]()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const stalled = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new StallTimeout('artifact chunk stalled')),
          stallTimeoutMs,
        )
      })
      let next: IteratorResult<Buffer>
      try {
        next = await Promise.race([iterator.next(), stalled])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
      if (next.done === true) break
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value)
      chunks.push(chunk)
      total += chunk.length
      if (total > maxBytes) {
        throw new RangeMismatch('artifact body exceeds its bound')
      }
    }
  } catch (error) {
    await iterator.return?.(undefined)
    throw error
  }
  return Buffer.concat(chunks, total)
}

type ContentRange = { readonly start: number; readonly end: number; readonly total: number }

function parseContentRange(value: string | undefined): ContentRange | undefined {
  const match = value === undefined ? null : /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value)
  if (match === null) return undefined
  const start = Number(match[1])
  const end = Number(match[2])
  const total = Number(match[3])
  if (![start, end, total].every((item) => Number.isSafeInteger(item) && item >= 0)) {
    return undefined
  }
  return { start, end, total }
}

// ---------------------------------------------------------------------------
// Safe ustar expansion
// ---------------------------------------------------------------------------

function readBlock(fd: number, position: number): Buffer | undefined {
  const block = Buffer.alloc(MAX_TAR_BLOCK)
  const read = readSync(fd, block, 0, MAX_TAR_BLOCK, position)
  if (read === 0) return undefined
  if (read !== MAX_TAR_BLOCK) throw unsafe('component archive is truncated')
  return block
}

function cString(block: Buffer, offset: number, length: number): string {
  const slice = block.subarray(offset, offset + length)
  const nul = slice.indexOf(0)
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString('utf8')
}

function octalNumber(block: Buffer, offset: number, length: number, label: string): number {
  const text = cString(block, offset, length).trim()
  if (text === '' || !/^[0-7]+$/.test(text)) throw unsafe(`component tar ${label} is invalid`)
  return Number.parseInt(text, 8)
}

function unsafe(message: string): BootstrapClientError {
  return new BootstrapClientError('BOOTSTRAP_ARTIFACT_UNSAFE', message)
}

function verifyTarHeader(block: Buffer): { path: string; mode: number; size: number } {
  const name = cString(block, 0, 100)
  const prefix = cString(block, 345, 155)
  const path = prefix === '' ? name : `${prefix}/${name}`
  if (!isSafeRelativePath(path)) throw unsafe('component tar entry path is unsafe')
  const type = block.subarray(156, 157).toString('ascii')
  if (type !== '0' && type !== '\0') throw unsafe('component tar entry is not a regular file')
  const mode = octalNumber(block, 100, 8, 'mode')
  if (mode > 0o777 || (mode & 0o7000) !== 0) throw unsafe('component tar entry mode is unsafe')
  const size = octalNumber(block, 124, 12, 'size')
  const stored = octalNumber(block, 148, 8, 'checksum')
  let sum = 0
  for (let at = 0; at < MAX_TAR_BLOCK; at += 1) {
    sum += at >= 148 && at < 156 ? 0x20 : block[at] ?? 0
  }
  if (sum !== stored) throw unsafe('component tar checksum is invalid')
  return { path, mode, size }
}

/**
 * Expand one component blob into `stage`, requiring exactly the manifest
 * records (no extra entries, no links/devices, no traversal or setuid).
 */
export function extractComponentArchive(
  archivePath: string,
  files: readonly FileRecord[],
  stage: string,
): void {
  const fd = openSync(archivePath, 'r')
  const size = fstatSync(fd).size
  let position = 0
  try {
    for (const record of files) {
      const block = readBlock(fd, position)
      if (block === undefined) throw unsafe('component tar is missing an entry')
      position += MAX_TAR_BLOCK
      const entry = verifyTarHeader(block)
      if (entry.path !== record.path) throw unsafe('component tar entry does not match the manifest')
      if (entry.size !== record.size) throw unsafe('component tar entry size does not match')
      if (entry.mode !== Number.parseInt(record.mode, 8)) {
        throw unsafe('component tar entry mode does not match')
      }
      const target = join(stage, record.path)
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
      const out = openSync(target, 'wx', 0o600)
      const hash = createHash('sha256')
      try {
        let remaining = record.size
        const buffer = Buffer.alloc(1024 * 1024)
        while (remaining > 0) {
          const want = Math.min(buffer.length, remaining)
          const read = readSync(fd, buffer, 0, want, position)
          if (read === 0) throw unsafe('component tar entry is truncated')
          hash.update(buffer.subarray(0, read))
          writeSync(out, buffer.subarray(0, read))
          position += read
          remaining -= read
        }
        fsyncSync(out)
      } finally {
        closeSync(out)
      }
      if (hash.digest('hex') !== record.sha256) {
        throw new BootstrapClientError(
          'ARTIFACT_DIGEST_MISMATCH',
          'component file digest does not match the manifest',
        )
      }
      chmodSync(target, Number.parseInt(record.mode, 8))
      const padding = (MAX_TAR_BLOCK - (record.size % MAX_TAR_BLOCK)) % MAX_TAR_BLOCK
      if (padding > 0) {
        if (position + padding > size) throw unsafe('component tar padding is truncated')
        position += padding
      }
    }
    // Everything after the last expected entry must be zero end-of-archive
    // padding; a hidden extra entry is rejected.
    while (position < size) {
      const block = readBlock(fd, position)
      if (block === undefined) break
      if (block.some((byte) => byte !== 0)) throw unsafe('component tar has extra entries')
      position += MAX_TAR_BLOCK
    }
  } finally {
    closeSync(fd)
  }
}

// ---------------------------------------------------------------------------
// Fetcher
// ---------------------------------------------------------------------------

/**
 * Checkpointed component downloader. A fresh instance with the same `dataDir`
 * resumes from the persisted state, which is how a crashed bootstrap continues.
 */
export class MtlsReleaseFetcher implements ReleaseFetcher {
  readonly #options: Required<
    Pick<
      ReleaseDownloadOptions,
      | 'chunkSize'
      | 'concurrency'
      | 'connectTimeoutMs'
      | 'stallTimeoutMs'
      | 'retryAttempts'
      | 'retryBaseMs'
      | 'retryMaxMs'
    >
  > & ReleaseDownloadOptions
  #paused = false
  readonly #waiters: (() => void)[] = []
  #stateWrite: Promise<void> = Promise.resolve()

  constructor(options: ReleaseDownloadOptions = {}) {
    this.#options = {
      ...options,
      chunkSize: Math.min(options.chunkSize ?? DEFAULT_CHUNK_SIZE, RELEASE_CHUNK_MAX_BYTES),
      concurrency: Math.max(1, Math.min(options.concurrency ?? 1, 4)),
      connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      stallTimeoutMs: options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS,
      retryAttempts: Math.max(1, options.retryAttempts ?? DEFAULT_RETRY_ATTEMPTS),
      retryBaseMs: options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS,
      retryMaxMs: options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS,
    }
  }

  pause(): void {
    this.#paused = true
  }

  resume(): void {
    if (!this.#paused) return
    this.#paused = false
    for (const wake of this.#waiters.splice(0)) wake()
  }

  get paused(): boolean {
    return this.#paused
  }

  async #waitWhilePaused(): Promise<void> {
    while (this.#paused) {
      await new Promise<void>((resolve) => this.#waiters.push(resolve))
    }
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now()
  }

  #sleep(ms: number): Promise<void> {
    return (this.#options.sleep ?? sleepDefault)(ms)
  }

  #backoff(attempt: number): number {
    const delay = Math.min(
      this.#options.retryMaxMs,
      this.#options.retryBaseMs * 2 ** Math.max(0, attempt),
    )
    return delay
  }

  #available(path: string): number {
    const injected = this.#options.disk?.availableBytes?.(path)
    if (injected !== undefined) return injected
    const stats = statfsSync(path)
    return stats.bavail * stats.bsize
  }

  #needDisk(path: string, required: number): void {
    if (this.#available(path) < required) {
      throw new BootstrapClientError(
        'INSUFFICIENT_DISK',
        'not enough free disk for the release download/extraction',
      )
    }
  }

  #margin(expanded: number): number {
    const injected = this.#options.disk?.marginBytes
    if (injected !== undefined) return injected
    return Math.max(256 * 1024 * 1024, Math.floor(expanded / 10))
  }

  #downloadsDir(input: ReleaseFetchInput, digest: string): string {
    const directory = join(input.dataDir, 'downloads', digest)
    ensurePrivateDir(join(input.dataDir, 'downloads'))
    ensurePrivateDir(directory)
    return directory
  }

  #statePath(directory: string): string {
    return join(directory, 'state.json')
  }

  #loadState(directory: string, digest: string): DownloadState {
    const path = this.#statePath(directory)
    if (!existsSync(path)) {
      return {
        schemaVersion: DOWNLOAD_STATE_SCHEMA_VERSION,
        releaseDigest: digest,
        components: {},
        updatedAt: new Date(this.#now()).toISOString(),
      }
    }
    try {
      const value = JSON.parse(readFileSync(path, 'utf8')) as DownloadState
      if (
        value.schemaVersion !== DOWNLOAD_STATE_SCHEMA_VERSION ||
        value.releaseDigest !== digest ||
        typeof value.components !== 'object' ||
        value.components === null
      ) {
        throw new Error('state mismatch')
      }
      return value
    } catch {
      // A corrupt checkpoint is discarded; verified blobs are re-fetched.
      rmSync(directory, { recursive: true, force: true })
      ensurePrivateDir(directory)
      return {
        schemaVersion: DOWNLOAD_STATE_SCHEMA_VERSION,
        releaseDigest: digest,
        components: {},
        updatedAt: new Date(this.#now()).toISOString(),
      }
    }
  }

  #persist(directory: string, state: DownloadState): void {
    state.updatedAt = new Date(this.#now()).toISOString()
    const snapshot: DownloadState = JSON.parse(JSON.stringify(state)) as DownloadState
    this.#stateWrite = this.#stateWrite.then(() => {
      atomicWriteJson(this.#statePath(directory), snapshot)
    })
  }

  async #awaitStateWrites(): Promise<void> {
    await this.#stateWrite
  }

  #componentPath(directory: string, name: string): string {
    return join(directory, `${name}.tar`)
  }

  async #fetchManifest(
    transport: ArtifactTransport,
    digest: string,
    deadline: number,
  ): Promise<{ manifest: ReleaseManifest; catalog: ReleaseTransportCatalog }> {
    const response = await this.#requestWithRetry(transport, `/artifacts/v1/manifest/${digest}`, {}, deadline)
    if (response.status === 403) {
      throw new BootstrapClientError('ARTIFACT_FORBIDDEN', 'release manifest is not authorized')
    }
    if (response.status === 404) {
      throw new BootstrapClientError('RELEASE_MISSING', 'release manifest does not exist')
    }
    if (response.status !== 200) {
      throw new BootstrapClientError(
        'ARTIFACT_DOWNLOAD_FAILED',
        `release manifest request failed with status ${response.status}`,
      )
    }
    const body = await readBody(response.body, this.#options.stallTimeoutMs, MAX_MANIFEST_BYTES)
    if (!isManifestSizeAllowed(body.length)) {
      throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'manifest response is too large')
    }
    let payload: unknown
    try {
      payload = JSON.parse(body.toString('utf8'))
    } catch {
      throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'manifest response is not JSON')
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'manifest response shape is invalid')
    }
    const record = payload as Record<string, unknown>
    if (record.schemaVersion !== 1 || record.releaseDigest !== digest) {
      throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'manifest response belongs to another release')
    }
    const manifest = parseReleaseManifest(record.manifest)
    if (manifest.releaseDigest !== digest) {
      throw new BootstrapClientError('ARTIFACT_DIGEST_MISMATCH', 'manifest digest does not match the grant')
    }
    if (computeReleaseDigest(manifest) !== manifest.releaseDigest) {
      throw new BootstrapClientError('ARTIFACT_DIGEST_MISMATCH', 'manifest digest does not match its contents')
    }
    const catalog = releaseTransportCatalogSchema.parse(record.catalog)
    if (catalog.releases[digest] === undefined) {
      throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'catalog has no entry for this release')
    }
    return { manifest, catalog }
  }

  async #requestWithRetry(
    transport: ArtifactTransport,
    path: string,
    headers: Record<string, string>,
    deadline: number,
  ): Promise<ArtifactResponse> {
    for (let attempt = 0; ; attempt += 1) {
      await this.#waitWhilePaused()
      if (this.#now() > deadline) {
        throw new BootstrapClientError(
          'DOWNLOAD_DEADLINE_EXCEEDED',
          'release download exceeded the operation deadline',
        )
      }
      const controller = new AbortController()
      try {
        return await transport.request({
          method: 'GET',
          path,
          headers,
          signal: controller.signal,
        })
      } catch (error) {
        controller.abort()
        if (attempt + 1 >= this.#options.retryAttempts) throw error
        this.#options.logger?.warn('artifact request retry', { path, attempt })
        await this.#sleep(this.#backoff(attempt))
      }
    }
  }

  async #downloadChunk(
    transport: ArtifactTransport,
    component: ReleaseComponent,
    start: number,
    end: number,
    deadline: number,
  ): Promise<Buffer> {
    const response = await this.#requestWithRetry(
      transport,
      `/artifacts/v1/blob/${component.blobSha256}`,
      { range: `bytes=${start}-${end}` },
      deadline,
    )
    if (response.status === 403) {
      throw new BootstrapClientError('ARTIFACT_FORBIDDEN', 'release blob is not authorized')
    }
    if (response.status === 416) throw new RangeMismatch('range is unsatisfiable')
    if (response.status !== 206) {
      throw new RangeMismatch(`blob request returned ${response.status}, expected 206`)
    }
    const expectedSize = Number(component.size)
    if (header(response, 'etag') !== `"sha256-${component.blobSha256}"`) {
      throw new RangeMismatch('blob ETag does not match the catalog')
    }
    const contentRange = parseContentRange(header(response, 'content-range'))
    if (
      contentRange === undefined ||
      contentRange.start !== start ||
      contentRange.end !== end ||
      contentRange.total !== expectedSize
    ) {
      throw new RangeMismatch('Content-Range does not match the requested range')
    }
    let buffer: Buffer
    try {
      buffer = await readBody(
        response.body,
        this.#options.stallTimeoutMs,
        RELEASE_CHUNK_MAX_BYTES + 1024,
      )
    } catch (error) {
      if (error instanceof StallTimeout) throw error
      throw new BootstrapClientError('ARTIFACT_DOWNLOAD_FAILED', 'blob body could not be read')
    }
    if (buffer.length !== end - start + 1) {
      throw new BootstrapClientError('ARTIFACT_DOWNLOAD_FAILED', 'blob chunk is truncated')
    }
    const expectedChunk = header(response, 'x-chunk-sha256')
    if (expectedChunk === undefined || expectedChunk !== hashBuffer(buffer)) {
      throw new RangeMismatch('blob chunk digest does not match the served range')
    }
    return buffer
  }

  async #downloadComponent(
    transport: ArtifactTransport,
    directory: string,
    state: DownloadState,
    component: ReleaseComponent,
    deadline: number,
    wholeAttempt = 0,
    progress?: { add(delta: number): void },
  ): Promise<void> {
    const name = component.name
    const path = this.#componentPath(directory, name)
    const size = Number(component.size)
    const existing = state.components[name]
    const checkpoint =
      existing !== undefined &&
      existing.blobSha256 === component.blobSha256 &&
      existing.size === size &&
      existing.verifiedBytes >= 0 &&
      existing.verifiedBytes <= size
        ? { ...existing }
        : { blobSha256: component.blobSha256, size, verifiedBytes: 0, complete: false }
    state.components[name] = checkpoint
    const actual = fileSize(path)
    if (actual === undefined) checkpoint.verifiedBytes = 0
    else if (actual < checkpoint.verifiedBytes) checkpoint.verifiedBytes = actual
    if (checkpoint.verifiedBytes > 0 && actual !== undefined) truncateSync(path, checkpoint.verifiedBytes)
    if (actual === undefined) {
      const fd = openSync(path, 'w', 0o600)
      closeSync(fd)
    }
    this.#persist(directory, state)

    let wholeAttempts = wholeAttempt
    while (checkpoint.verifiedBytes < size) {
      await this.#waitWhilePaused()
      if (this.#now() > deadline) {
        throw new BootstrapClientError(
          'DOWNLOAD_DEADLINE_EXCEEDED',
          'release download exceeded the operation deadline',
        )
      }
      const start = checkpoint.verifiedBytes
      const end = Math.min(start + this.#options.chunkSize - 1, size - 1)
      let attempts = 0
      let buffer: Buffer | undefined
      for (;;) {
        try {
          buffer = await this.#downloadChunk(transport, component, start, end, deadline)
          break
        } catch (error) {
          if (error instanceof RangeMismatch) {
            // The server no longer matches the catalog: discard the unverified
            // component prefix and refetch from zero.
            checkpoint.verifiedBytes = 0
            checkpoint.complete = false
            truncateSync(path, 0)
            this.#persist(directory, state)
            wholeAttempts += 1
            if (wholeAttempts >= this.#options.retryAttempts) {
              throw new BootstrapClientError(
                'ARTIFACT_RANGE_MISMATCH',
                'artifact range does not match the catalog',
              )
            }
            await this.#sleep(this.#backoff(wholeAttempts - 1))
            break
          }
          if (error instanceof StallTimeout) {
            attempts += 1
            if (attempts >= this.#options.retryAttempts) {
              throw new BootstrapClientError(
                'ARTIFACT_DOWNLOAD_FAILED',
                'artifact download made no progress',
              )
            }
            await this.#sleep(Math.min(this.#options.retryMaxMs, this.#backoff(attempts - 1)))
            continue
          }
          throw error
        }
      }
      if (buffer === undefined) continue
      const fd = openSync(path, 'r+')
      try {
        let offset = 0
        while (offset < buffer.length) {
          offset += writeSync(fd, buffer, offset, buffer.length - offset, start + offset)
        }
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      const previous = checkpoint.verifiedBytes
      checkpoint.verifiedBytes = end + 1
      progress?.add(end + 1 - previous)
      this.#persist(directory, state)
      this.#options.logger?.info('artifact chunk stored', {
        component: name,
        bytes: checkpoint.verifiedBytes,
        total: size,
      })
    }

    if (hashFile(path) !== component.blobSha256) {
      // A checkpoint from an older/corrupt attempt is never trusted.
      truncateSync(path, 0)
      checkpoint.verifiedBytes = 0
      checkpoint.complete = false
      this.#persist(directory, state)
      wholeAttempts += 1
      if (wholeAttempts >= this.#options.retryAttempts) {
        throw new BootstrapClientError(
          'ARTIFACT_DIGEST_MISMATCH',
          'component blob digest does not match the catalog',
        )
      }
      return this.#downloadComponent(
        transport,
        directory,
        state,
        component,
        deadline,
        wholeAttempts,
        progress,
      )
    }
    checkpoint.complete = true
    this.#persist(directory, state)
  }

  #filesFor(manifest: ReleaseManifest, component: ReleaseComponent): FileRecord[] {
    const prefix = component.name
    return manifest.files.filter((file) => componentOf(file.path) === prefix)
  }

  #extract(
    directory: string,
    manifest: ReleaseManifest,
    components: readonly ReleaseComponent[],
  ): string {
    const final = join(directory, 'release')
    if (existsSync(final)) {
      try {
        verifyReleaseTree(final, manifest)
        return final
      } catch {
        rmSync(final, { recursive: true, force: true })
      }
    }
    const stage = join(directory, `.release-${process.pid}-${Date.now()}`)
    rmSync(stage, { recursive: true, force: true })
    mkdirSync(stage, { recursive: true, mode: 0o700 })
    try {
      const expected = new Set(manifest.files.map((file) => file.path))
      for (const component of components) {
        const files = this.#filesFor(manifest, component)
        extractComponentArchive(
          this.#componentPath(directory, component.name),
          files,
          stage,
        )
        for (const file of files) expected.delete(file.path)
      }
      if (expected.size > 0) {
        throw new BootstrapClientError(
          'BOOTSTRAP_MANIFEST_INVALID',
          'catalog does not cover every release file',
        )
      }
      const manifestPath = join(stage, 'manifest.json')
      const fd = openSync(manifestPath, 'wx', 0o600)
      try {
        writeSync(fd, JSON.stringify(manifest))
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      fsyncDirectory(stage)
      verifyReleaseTree(stage, manifest)
      renameSync(stage, final)
      fsyncDirectory(directory)
      return final
    } catch (error) {
      rmSync(stage, { recursive: true, force: true })
      throw error
    }
  }

  async fetch(input: ReleaseFetchInput): Promise<FetchedRelease> {
    const grant = input.claim.initialReleaseGrant
    const digest = grant.releaseDigest
    if (digest === null) {
      throw new BootstrapClientError('RELEASE_MISSING', 'initial grant has no release')
    }
    const deadline = Date.parse(grant.expiresAt)
    if (!Number.isFinite(deadline)) {
      throw new BootstrapClientError('RELEASE_MISSING', 'initial grant has no valid deadline')
    }
    const directory = this.#downloadsDir(input, digest)
    const transport =
      this.#options.transport ??
      new MtlsArtifactTransport(input, { connectTimeoutMs: this.#options.connectTimeoutMs })
    const { manifest, catalog } = await this.#fetchManifest(transport, digest, deadline)
    if (manifest.target.arch !== input.descriptor.platform.arch) {
      throw new BootstrapClientError('UNSUPPORTED_PLATFORM', 'release architecture does not match')
    }
    if (manifest.target.minimumGlibc !== input.descriptor.platform.minimumGlibc) {
      throw new BootstrapClientError('BOOTSTRAP_TRUST_MISMATCH', 'release libc bound does not match')
    }
    const components = catalog.releases[digest] ?? []
    if (components.length === 0) {
      throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'catalog has no components')
    }
    const state = this.#loadState(directory, digest)
    const expanded = manifest.files.reduce((total, file) => total + file.size, 0)
    const remaining = components.reduce((total, component) => {
      const saved = state.components[component.name]
      const verified =
        saved !== undefined && saved.blobSha256 === component.blobSha256 ? saved.verifiedBytes : 0
      return total + Math.max(0, Number(component.size) - verified)
    }, 0)
    this.#needDisk(directory, remaining + this.#margin(expanded))

    const totalBytes = components.reduce((total, component) => total + Number(component.size), 0)
    let downloadedBytes = Math.max(0, totalBytes - remaining)
    const progress = {
      add: (delta: number): void => {
        downloadedBytes += delta
        this.#options.onProgress?.({ downloadedBytes, totalBytes })
      },
    }
    const queue = [...components]
    const workers = Array.from(
      { length: Math.min(this.#options.concurrency, queue.length) },
      async () => {
        for (;;) {
          const component = queue.shift()
          if (component === undefined) return
          await this.#downloadComponent(
            transport,
            directory,
            state,
            component,
            deadline,
            0,
            progress,
          )
        }
      },
    )
    await Promise.all(workers)
    await this.#awaitStateWrites()

    this.#needDisk(directory, expanded + this.#margin(expanded))
    const rootDir = this.#extract(directory, manifest, components)
    // Checkpoint state is deliberately kept: the blobs are reusable for resume
    // and explicit GC, never deleted to make room for a failed extraction.
    return { rootDir }
  }
}

/** Same grouping rule as the control catalog (single source is the prefix set). */
export function componentOf(path: string): string {
  if (path.startsWith('runtime/node/')) return 'node'
  if (path.startsWith('runtime/claude/') || path.startsWith('runtime/codex/')) return 'cli'
  if (path.startsWith('node_modules/')) return 'plugins'
  if (path.startsWith('runtime/launcher/')) return 'launcher'
  if (path.startsWith('runtime/supervisor/')) return 'supervisor'
  return 'dsh-host'
}

/**
 * Explicit cache GC. Only unreferenced download directories are removed;
 * callers pass every digest referenced by current/previous/running sessions.
 * Nothing is removed by default (an empty reference set is a no-op).
 */
export function collectDownloadGarbage(
  dataDir: string,
  referenced: Iterable<string>,
): string[] {
  const keep = new Set(referenced)
  if (keep.size === 0) return []
  const root = join(dataDir, 'downloads')
  if (!existsSync(root)) return []
  const removed: string[] = []
  for (const name of readdirSync(root)) {
    if (keep.has(name)) continue
    const path = join(root, name)
    const stat = lstatSync(path)
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue
    rmSync(path, { recursive: true, force: true })
    removed.push(path)
  }
  return removed
}

/** Release GC is deliberately separate; never called implicitly by download. */
export function collectReleaseGarbage(
  dataDir: string,
  referenced: Iterable<string>,
): string[] {
  const keep = new Set(referenced)
  if (keep.size === 0) return []
  const root = join(dataDir, 'releases')
  if (!existsSync(root)) return []
  const removed: string[] = []
  for (const name of readdirSync(root)) {
    if (keep.has(name) || name.startsWith('.')) continue
    const path = join(root, name)
    const stat = lstatSync(path)
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue
    rmSync(path, { recursive: true, force: true })
    removed.push(path)
  }
  return removed
}
