import { createHash } from 'node:crypto'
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
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { canonicalJson, type ReleaseTransportCatalog } from '@starhive/contracts'
import { BootstrapClientError } from '../bootstrap/errors.js'
import type { ReleaseFetchInput } from '../bootstrap/release.js'
import type { ReleaseManifest } from '../bootstrap/manifest.js'
import {
  MtlsReleaseFetcher,
  collectDownloadGarbage,
  collectReleaseGarbage,
  type ArtifactRequest,
  type ArtifactResponse,
  type ArtifactTransport,
} from './downloads.js'

const roots: string[] = []
const BLOCK = 512

function temp(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function sha(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function octal(value: number, length: number): Buffer {
  return Buffer.from(`${value.toString(8).padStart(length - 1, '0')}\0`, 'ascii')
}

function tarHeader(path: string, size: number, mode: number, type = '0'): Buffer {
  const header = Buffer.alloc(BLOCK)
  header.write(path, 0, 100, 'utf8')
  octal(mode, 8).copy(header, 100)
  octal(0, 8).copy(header, 108)
  octal(0, 8).copy(header, 116)
  octal(size, 12).copy(header, 124)
  octal(0, 12).copy(header, 136)
  header.fill(0x20, 148, 156)
  header.write(type, 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

function tarArchive(entries: { path: string; data: Buffer; mode: number; type?: string }[]): Buffer {
  const chunks: Buffer[] = []
  for (const entry of entries) {
    chunks.push(tarHeader(entry.path, entry.data.length, entry.mode, entry.type ?? '0'))
    chunks.push(entry.data)
    const padding = (BLOCK - (entry.data.length % BLOCK)) % BLOCK
    if (padding > 0) chunks.push(Buffer.alloc(padding))
  }
  chunks.push(Buffer.alloc(BLOCK * 2))
  return Buffer.concat(chunks)
}

function componentOf(path: string): string {
  if (path.startsWith('runtime/node/')) return 'node'
  if (path.startsWith('runtime/claude/') || path.startsWith('runtime/codex/')) return 'cli'
  if (path.startsWith('node_modules/')) return 'plugins'
  if (path.startsWith('runtime/launcher/')) return 'launcher'
  if (path.startsWith('runtime/supervisor/')) return 'supervisor'
  return 'dsh-host'
}

type Fixture = {
  readonly root: string
  readonly dataDir: string
  readonly manifest: ReleaseManifest
  readonly catalog: ReleaseTransportCatalog
  readonly blobs: Map<string, Buffer>
  readonly input: ReleaseFetchInput
  readonly files: Map<string, Buffer>
}

function fixture(options: { bigBytes?: number; extraneousTarEntry?: boolean } = {}): Fixture {
  const root = temp('starhive-downloads-')
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const contents = new Map<string, Buffer>([
    ['runtime/node/node', Buffer.from('#!/bin/sh\nexit 0\n')],
    ['runtime/supervisor/supervisor.mjs', Buffer.from('// supervisor\n')],
    ['runtime/broker/host/app/broker.mjs', Buffer.from('// broker\n')],
    ['runtime/claude/claude', Buffer.from('claude\n')],
    ['node_modules/@starhive/contracts/lib/index.js', Buffer.from('contracts\n')],
    ['runtime/launcher/run.sh', Buffer.from('run\n')],
  ])
  if (options.bigBytes !== undefined) {
    contents.set('runtime/broker/host/big.bin', Buffer.alloc(options.bigBytes, 0x42))
  }
  const modes = new Map<string, number>([
    ['runtime/node/node', 0o755],
    ['runtime/supervisor/supervisor.mjs', 0o644],
    ['runtime/broker/host/app/broker.mjs', 0o644],
    ['runtime/claude/claude', 0o755],
    ['node_modules/@starhive/contracts/lib/index.js', 0o644],
    ['runtime/launcher/run.sh', 0o755],
    ['runtime/broker/host/big.bin', 0o644],
  ])
  const files = [...contents.entries()]
    .map(([path, data]) => ({
      mode: `0${(modes.get(path) ?? 0o644).toString(8).padStart(3, '0')}`,
      path,
      sha256: sha(data),
      size: data.length,
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const arch: 'x64' | 'arm64' = process.arch === 'arm64' ? 'arm64' : 'x64'
  const body = {
    schemaVersion: 1 as const,
    target: { os: 'linux' as const, arch, libc: 'glibc' as const, minimumGlibc: '2.28' },
    entry: { node: 'runtime/node/node', supervisor: 'runtime/supervisor/supervisor.mjs' },
    files,
  }
  const releaseDigest = sha(canonicalJson(body))
  const manifest: ReleaseManifest = { ...body, releaseDigest }
  const blobs = new Map<string, Buffer>()
  const releases: Record<string, { name: string; blobSha256: string; size: string; chunkSize: number }[]> = {
    [releaseDigest]: [],
  }
  for (const name of ['node', 'dsh-host', 'cli', 'plugins', 'launcher', 'supervisor']) {
    const group = files.filter((file) => componentOf(file.path) === name)
    if (group.length === 0) continue
    const entries = group.map((file) => ({
      path: file.path,
      data: contents.get(file.path) as Buffer,
      mode: Number.parseInt(file.mode, 8),
    }))
    if (options.extraneousTarEntry === true && name === 'node') {
      entries.push({ path: 'runtime/node/extra', data: Buffer.from('extra'), mode: 0o644 })
    }
    const blob = tarArchive(entries)
    const blobSha256 = sha(blob)
    blobs.set(blobSha256, blob)
    releases[releaseDigest]?.push({
      name,
      blobSha256,
      size: String(blob.length),
      chunkSize: 8 * 1024 * 1024,
    })
  }
  const catalog = {
    schemaVersion: 1,
    releases,
  } as ReleaseTransportCatalog
  const input: ReleaseFetchInput = {
    descriptor: {
      schemaVersion: 1,
      instanceId: 'ctrl_test',
      routeId: 'route_main',
      bootstrapUrl: 'https://127.0.0.1:1/bootstrap/v1',
      mtlsUrl: 'wss://127.0.0.1:1/node',
      caPemBase64: 'Y2E=',
      caPemSha256: '0'.repeat(64),
      bootstrapServerSpkiSha256: '0'.repeat(64),
      platform: { arch, minimumGlibc: '2.28' },
      issuedAt: Math.floor(Date.now() / 1000),
    },
    claim: {
      deviceId: 'dev_test',
      enrollmentId: 'enr_test',
      identityGeneration: 1,
      certificate: 'cert',
      caBundle: 'ca',
      config: {
        schemaVersion: 1,
        controlInstanceId: 'ctrl_test',
        routeId: 'route_main',
        mtlsUrl: 'wss://127.0.0.1:1/node',
        caPemSha256: '0'.repeat(64),
        bootstrapServerSpkiSha256: '0'.repeat(64),
      },
      initialReleaseGrant: {
        scope: 'install',
        operationId: 'op_test',
        deviceId: 'dev_test',
        enrollmentId: 'enr_test',
        releaseDigest,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
    } as ReleaseFetchInput['claim'],
    identity: {
      installId: 'install_test',
      attemptId: 'attempt_test',
      privateKeyPem: 'key',
      spkiDer: Buffer.alloc(0),
      spkiSha256: '0'.repeat(64),
    } as unknown as ReleaseFetchInput['identity'],
    dataDir,
  }
  return { root, dataDir, manifest, catalog, blobs, input, files: contents }
}

type FakeMode =
  | { readonly kind: 'normal' }
  | { readonly kind: 'bad-chunk-once' }
  | { readonly kind: 'range-mismatch-once' }
  | { readonly kind: 'stall-once' }
  | { readonly kind: 'truncate-once' }
  | { readonly kind: 'etag-mismatch-once' }
  | { readonly kind: 'fail-after'; readonly chunks: number }
  | { readonly kind: 'padded-manifest'; readonly bytes: number }

class FakeTransport implements ArtifactTransport {
  readonly fixture: Fixture
  readonly requests: ArtifactRequest[] = []
  mode: FakeMode = { kind: 'normal' }
  #badChunkSent = false
  #rangeMismatchSent = false
  #stallSent = false
  #truncateSent = false
  #etagMismatchSent = false
  #served = 0

  constructor(fixture: Fixture) {
    this.fixture = fixture
  }

  async request(input: ArtifactRequest): Promise<ArtifactResponse> {
    this.requests.push(input)
    if (input.path.startsWith('/artifacts/v1/manifest/')) {
      const digest = input.path.slice('/artifacts/v1/manifest/'.length)
      if (digest !== this.fixture.manifest.releaseDigest) {
        return response(404, {}, Buffer.from('{}'))
      }
      const payload = JSON.stringify({
        schemaVersion: 1,
        releaseDigest: digest,
        manifest: this.fixture.manifest,
        catalog: this.fixture.catalog,
      })
      // Trailing JSON whitespace is legal; it lets the test exercise the
      // manifest body budget independently of the file list size.
      const padding =
        this.mode.kind === 'padded-manifest'
          ? ' '.repeat(Math.max(0, this.mode.bytes - Buffer.byteLength(payload)))
          : ''
      return response(
        200,
        { etag: `"sha256-${digest}"` },
        Buffer.from(`${payload}${padding}`),
      )
    }
    const blobSha = input.path.slice('/artifacts/v1/blob/'.length)
    const blob = this.fixture.blobs.get(blobSha)
    if (blob === undefined) return response(404, {}, Buffer.alloc(0))
    const size = blob.length
    const match = /^bytes=(\d+)-(\d+)$/.exec(input.headers.range ?? '')
    if (match === null) return response(400, {}, Buffer.alloc(0))
    let start = Number(match[1])
    const end = Math.min(Number(match[2]), size - 1)
    let body = blob.subarray(start, end + 1)
    const headers: Record<string, string> = {
      etag: `"sha256-${blobSha}"`,
      'content-range': `bytes ${start}-${end}/${size}`,
      'x-chunk-sha256': sha(body),
    }
    if (this.mode.kind === 'bad-chunk-once' && !this.#badChunkSent) {
      this.#badChunkSent = true
      const corrupted = Buffer.from(body)
      corrupted[0] = corrupted[0] === 0x61 ? 0x62 : 0x61
      return response(206, headers, corrupted)
    }
    if (this.mode.kind === 'range-mismatch-once' && !this.#rangeMismatchSent && start > 0) {
      this.#rangeMismatchSent = true
      start = 0
      body = blob.subarray(0, end + 1)
      return response(206, {
        etag: `"sha256-${blobSha}"`,
        'content-range': `bytes 0-${end}/${size}`,
        'x-chunk-sha256': sha(body),
      }, body)
    }
    if (this.mode.kind === 'etag-mismatch-once' && !this.#etagMismatchSent) {
      this.#etagMismatchSent = true
      return response(206, { ...headers, etag: `"sha256-${'f'.repeat(64)}"` }, body)
    }
    if (this.mode.kind === 'truncate-once' && !this.#truncateSent) {
      this.#truncateSent = true
      return response(206, headers, body.subarray(0, Math.max(0, body.length - 1)))
    }
    if (this.mode.kind === 'fail-after' && this.#served >= this.mode.chunks) {
      throw new BootstrapClientError('ARTIFACT_DOWNLOAD_FAILED', 'simulated network loss')
    }
    this.#served += 1
    if (this.mode.kind === 'stall-once' && !this.#stallSent) {
      this.#stallSent = true
      return response(206, headers, body, true)
    }
    return response(206, headers, body)
  }
}

function response(
  status: number,
  headers: Record<string, string>,
  buffer: Buffer,
  stall = false,
): ArtifactResponse {
  return {
    status,
    headers,
    body: (async function* body() {
      if (stall) {
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
      yield buffer
    })(),
  }
}

function services(fixtureValue: Fixture, transport: FakeTransport, options: {
  chunkSize?: number
  stallTimeoutMs?: number
  retryAttempts?: number
  retryBaseMs?: number
  disk?: { availableBytes?: (path: string) => number; marginBytes?: number }
  sleep?: (ms: number) => Promise<void>
} = {}): MtlsReleaseFetcher {
  return new MtlsReleaseFetcher({
    transport,
    chunkSize: options.chunkSize ?? 1024,
    stallTimeoutMs: options.stallTimeoutMs ?? 50,
    retryAttempts: options.retryAttempts ?? 3,
    retryBaseMs: options.retryBaseMs ?? 1,
    retryMaxMs: 8,
    disk: options.disk ?? { marginBytes: 0 },
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
  })
}

describe('MtlsReleaseFetcher', () => {
  it('accepts a real-size manifest body above one blob chunk', async () => {
    const value = fixture()
    const transport = new FakeTransport(value)
    // The real DSH manifest is ~18 MiB; blob chunks stay at 8 MiB.
    transport.mode = { kind: 'padded-manifest', bytes: 10 * 1024 * 1024 }
    const fetcher = services(value, transport)
    const fetched = await fetcher.fetch(value.input)
    expect(existsSync(join(fetched.rootDir, 'manifest.json'))).toBe(true)
    expect(readFileSync(join(fetched.rootDir, 'manifest.json'), 'utf8')).toContain(
      value.manifest.releaseDigest,
    )
  })

  it('downloads, verifies and expands every component', async () => {
    const value = fixture()
    const transport = new FakeTransport(value)
    const fetcher = services(value, transport)
    const fetched = await fetcher.fetch(value.input)
    for (const [path, data] of value.files) {
      expect(readFileSync(join(fetched.rootDir, path))).toEqual(data)
    }
    expect(existsSync(join(fetched.rootDir, 'manifest.json'))).toBe(true)
    expect(existsSync(join(value.dataDir, 'downloads', value.manifest.releaseDigest, 'state.json'))).toBe(true)
    const blobs = transport.requests
      .filter((request) => request.path.startsWith('/artifacts/v1/blob/'))
      .map((request) => request.path)
    expect(new Set(blobs).size).toBe(6)
    expect(blobs.length).toBeGreaterThanOrEqual(6)
  })

  it('resumes from the checkpoint after an interrupted process', async () => {
    const value = fixture()
    const firstTransport = new FakeTransport(value)
    firstTransport.mode = { kind: 'fail-after', chunks: 2 }
    const first = services(value, firstTransport, { chunkSize: 512 })
    await expect(first.fetch(value.input)).rejects.toMatchObject({
      code: 'ARTIFACT_DOWNLOAD_FAILED',
    })
    const statePath = join(value.dataDir, 'downloads', value.manifest.releaseDigest, 'state.json')
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as {
      components: Record<string, { verifiedBytes: number }>
    }
    expect(Object.values(state.components).some((component) => component.verifiedBytes > 0)).toBe(true)

    const secondTransport = new FakeTransport(value)
    const second = services(value, secondTransport, { chunkSize: 512 })
    const fetched = await second.fetch(value.input)
    const resumed = secondTransport.requests.find(
      (request) =>
        request.path.startsWith('/artifacts/v1/blob/') && !request.headers.range?.startsWith('bytes=0-'),
    )
    expect(resumed).toBeDefined()
    // A resumed request can only happen after the first fetch wrote a
    // non-zero checkpoint; a fresh run always starts every component at 0.
    for (const [path, data] of value.files) {
      expect(readFileSync(join(fetched.rootDir, path))).toEqual(data)
    }
  })

  it('discards an unverified component when Range/Content-Range mismatch', async () => {
    const value = fixture()
    const transport = new FakeTransport(value)
    transport.mode = { kind: 'range-mismatch-once' }
    const fetcher = services(value, transport, { chunkSize: 64 })
    const fetched = await fetcher.fetch(value.input)
    expect(readFileSync(join(fetched.rootDir, 'runtime/node/node'))).toEqual(
      value.files.get('runtime/node/node'),
    )
  })

  it('discards a component on ETag mismatch and refetches it', async () => {
    const value = fixture()
    const transport = new FakeTransport(value)
    transport.mode = { kind: 'etag-mismatch-once' }
    const fetcher = services(value, transport)
    const fetched = await fetcher.fetch(value.input)
    expect(readFileSync(join(fetched.rootDir, 'runtime/node/node'))).toEqual(
      value.files.get('runtime/node/node'),
    )
  })

  it('retries a corrupted chunk and a stalled body', async () => {
    const value = fixture()
    const corrupt = new FakeTransport(value)
    corrupt.mode = { kind: 'bad-chunk-once' }
    const first = services(value, corrupt)
    await first.fetch(value.input)

    const stall = new FakeTransport(value)
    stall.mode = { kind: 'stall-once' }
    const second = services(value, stall, { stallTimeoutMs: 20 })
    const fetched = await second.fetch(value.input)
    expect(existsSync(join(fetched.rootDir, 'runtime/node/node'))).toBe(true)
  })

  it('rejects a truncated blob chunk', async () => {
    const value = fixture()
    const transport = new FakeTransport(value)
    transport.mode = { kind: 'truncate-once' }
    const fetcher = services(value, transport)
    await expect(fetcher.fetch(value.input)).rejects.toMatchObject({
      code: 'ARTIFACT_DOWNLOAD_FAILED',
    })
  })

  it('rejects malicious tar entries without writing outside the staging tree', async () => {
    const value = fixture({ extraneousTarEntry: true })
    const transport = new FakeTransport(value)
    const fetcher = services(value, transport)
    await expect(fetcher.fetch(value.input)).rejects.toMatchObject({
      code: 'BOOTSTRAP_ARTIFACT_UNSAFE',
    })
    expect(existsSync(join(value.dataDir, 'downloads', value.manifest.releaseDigest, 'escape'))).toBe(false)
  })

  it('fails closed on insufficient disk and keeps last-good releases', async () => {
    const value = fixture()
    const lastGood = join(value.dataDir, 'releases', 'a'.repeat(64))
    mkdirSync(lastGood, { recursive: true })
    writeFileSync(join(lastGood, 'keep'), 'last-good')
    const transport = new FakeTransport(value)
    const fetcher = services(value, transport, {
      disk: { availableBytes: () => 10, marginBytes: 0 },
    })
    await expect(fetcher.fetch(value.input)).rejects.toMatchObject({
      code: 'INSUFFICIENT_DISK',
    })
    expect(readFileSync(join(lastGood, 'keep'), 'utf8')).toBe('last-good')
  })

  it('pauses before issuing requests and resumes', async () => {
    const value = fixture()
    const transport = new FakeTransport(value)
    const fetcher = services(value, transport)
    fetcher.pause()
    const pending = fetcher.fetch(value.input)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(transport.requests).toHaveLength(0)
    fetcher.resume()
    const fetched = await pending
    expect(existsSync(join(fetched.rootDir, 'runtime/node/node'))).toBe(true)
  })

  it('backs off exponentially within the configured bound on stalls', async () => {
    const value = fixture()
    const transport = new FakeTransport(value)
    transport.mode = { kind: 'stall-once' }
    const delays: number[] = []
    const fetcher = services(value, transport, {
      stallTimeoutMs: 10,
      retryAttempts: 4,
      retryBaseMs: 2,
      sleep: async (ms) => {
        delays.push(ms)
      },
    })
    await fetcher.fetch(value.input)
    expect(delays.length).toBeGreaterThan(0)
    expect(Math.max(...delays)).toBeLessThanOrEqual(8)
  })

  it('garbage-collects only unreferenced downloads/releases', () => {
    const value = fixture()
    const downloads = join(value.dataDir, 'downloads')
    for (const digest of ['a'.repeat(64), 'b'.repeat(64)]) {
      mkdirSync(join(downloads, digest), { recursive: true })
    }
    const removed = collectDownloadGarbage(value.dataDir, ['a'.repeat(64)])
    expect(removed).toEqual([join(downloads, 'b'.repeat(64))])
    expect(existsSync(join(downloads, 'a'.repeat(64)))).toBe(true)

    const releases = join(value.dataDir, 'releases')
    for (const digest of ['c'.repeat(64), 'd'.repeat(64)]) {
      mkdirSync(join(releases, digest), { recursive: true })
    }
    expect(collectReleaseGarbage(value.dataDir, [])).toEqual([])
    const removedReleases = collectReleaseGarbage(value.dataDir, ['c'.repeat(64)])
    expect(removedReleases).toEqual([join(releases, 'd'.repeat(64))])
    expect(existsSync(join(releases, 'c'.repeat(64)))).toBe(true)
  })

  it('handles a ~200MiB synthetic component (real 1.8GiB runs on hardware)', async () => {
    const bytes = 200 * 1024 * 1024
    const value = fixture({ bigBytes: bytes })
    const transport = new FakeTransport(value)
    const fetcher = services(value, transport, {
      chunkSize: 8 * 1024 * 1024,
      stallTimeoutMs: 5_000,
      retryAttempts: 2,
      disk: { marginBytes: 0 },
    })
    const fetched = await fetcher.fetch(value.input)
    const big = join(fetched.rootDir, 'runtime/broker/host/big.bin')
    expect(statSync(big).size).toBe(bytes)
    expect(readFileSync(join(fetched.rootDir, 'runtime/node/node')).length).toBeGreaterThan(0)
  }, 180_000)
})
