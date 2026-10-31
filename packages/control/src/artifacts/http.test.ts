import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  envelopeV2Schema,
  newCorrelationId,
  newMessageId,
  type EnvelopeV2,
} from '@starhive/contracts'
import { WebSocket } from 'ws'
import { StoreService } from '../core/store/service.js'
import { ControlTransportServer } from '../transport/control/server.js'
import type { AdmissionDecision } from '../transport/control/types.js'
import { ensureControlPki, issueDeviceCertificate, type PkiPaths } from '../transport/pki.js'
import { openArtifactsRepository, publishRelease } from './catalog.js'
import {
  ARTIFACT_BLOB_PREFIX,
  ARTIFACT_MANIFEST_PREFIX,
  ArtifactService,
  createArtifactHttpRoutes,
  type ArtifactAuthorization,
  type ArtifactLimits,
} from './http.js'
import { makeRelease } from './test-helpers.js'

const SILENT = { info: () => {}, warn: () => {}, error: () => {} }
const ENROLLMENT = 'enr_wp07'

type Stack = {
  readonly root: string
  readonly store: StoreService
  readonly pki: PkiPaths
  readonly server: ControlTransportServer
  readonly service: ArtifactService
  readonly digest: string
  readonly blobSha: string
  readonly releaseRoot: string
  readonly decisions: Map<string, AdmissionDecision>
  readonly authorizations: Map<string, ArtifactAuthorization>
  readonly aborted: AbortController
}

let stacks: Stack[] = []

afterEach(async () => {
  for (const stack of stacks.splice(0)) {
    stack.aborted.abort()
    await stack.server.stop()
    stack.store.close()
    rmSync(stack.root, { recursive: true, force: true })
  }
})

async function makeStack(options: { limits?: ArtifactLimits } = {}): Promise<Stack> {
  const root = mkdtempSync(join(tmpdir(), 'starhive-artifacts-http-'))
  const store = new StoreService({ home: join(root, 'control') })
  const pki = ensureControlPki({ home: join(root, 'control'), serverHost: '127.0.0.1' })
  const releaseRoot = join(root, 'release')
  const content = Buffer.alloc(2 * 1024 * 1024, 0x61)
  const manifest = makeRelease(releaseRoot, {
    'runtime/broker/host/app/broker.mjs': [content.toString('utf8'), 0o644],
    'runtime/claude/claude': ['claude fixture', 0o755],
  })
  const repo = openArtifactsRepository(store)
  const published = await publishRelease({
    store,
    repo: repo.repo,
    directory: releaseRoot,
    blobRoot: join(root, 'blobs'),
  })
  const component = published.catalog.releases[manifest.releaseDigest]?.find(
    (item) => item.name === 'dsh-host',
  )
  if (component === undefined) throw new Error('fixture has no dsh-host component')
  const decisions = new Map<string, AdmissionDecision>()
  const authorizations = new Map<string, ArtifactAuthorization>()
  const service = new ArtifactService({
    store,
    blobRoot: join(root, 'blobs'),
    logger: SILENT,
    limits: options.limits ?? {},
    authorization: {
      authorizeArtifactAccess: (deviceId) => authorizations.get(deviceId),
    },
  })
  service.addPublished(published)
  const server = new ControlTransportServer({
    store,
    pki,
    host: '127.0.0.1',
    port: 0,
    path: '/node',
    bootId: '00000000-0000-4000-8000-0000000000ff',
    drainIntervalMs: 0,
    duplicateProbeTimeoutMs: 60,
    ackTimeoutMs: 500,
    logger: SILENT,
    httpRoutes: createArtifactHttpRoutes(service),
    admission: { getAdmission: (deviceId) => decisions.get(deviceId) },
  })
  await server.start()
  server.markConsumersReady()
  const stack: Stack = {
    root,
    store,
    pki,
    server,
    service,
    digest: manifest.releaseDigest,
    blobSha: component.blobSha256,
    releaseRoot,
    decisions,
    authorizations,
    aborted: new AbortController(),
  }
  stacks.push(stack)
  return stack
}

type Device = { deviceId: string; key: string; cert: string }

function device(stack: Stack, deviceId: string): Device {
  const issued = issueDeviceCertificate({
    pki: stack.pki,
    deviceId,
    directory: join(stack.root, 'clients', deviceId),
  })
  return {
    deviceId,
    key: readFileSync(issued.keyPath, 'utf8'),
    cert: readFileSync(issued.certPath, 'utf8'),
  }
}

function admit(
  stack: Stack,
  target: Device,
  state: 'pending' | 'approved' | 'rejected' | 'revoked',
  authorization: ArtifactAuthorization,
): void {
  stack.decisions.set(target.deviceId, {
    deviceId: target.deviceId,
    enrollmentId: ENROLLMENT,
    approvalRevision: 2,
    approvalState: state,
  })
  stack.authorizations.set(target.deviceId, authorization)
}

type Response = {
  readonly status: number
  readonly headers: Record<string, string | string[] | undefined>
  readonly body: Buffer
}

function request(
  stack: Stack,
  target: Device | undefined,
  method: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: '127.0.0.1',
        port: stack.server.port,
        method,
        path,
        ca: readFileSync(stack.pki.caCertPath, 'utf8'),
        rejectUnauthorized: true,
        ...(target === undefined ? {} : { key: target.key, cert: target.cert }),
        headers,
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          }),
        )
      },
    )
    req.on('error', reject)
    req.end()
  })
}

function grant(stack: Stack, expiresAt = new Date(Date.now() + 86_400_000).toISOString()): ArtifactAuthorization {
  return {
    approvalState: 'pending',
    enrollmentId: ENROLLMENT,
    releases: [{ releaseDigest: stack.digest, expiresAt }],
  }
}

function approve(): ArtifactAuthorization {
  return { approvalState: 'approved', enrollmentId: ENROLLMENT, releases: [] }
}

describe('artifact HTTP routes', () => {
  it('serves the granted manifest and blob chunks to a pending device', async () => {
    const stack = await makeStack()
    const pending = device(stack, 'dev_pending')
    admit(stack, pending, 'pending', grant(stack))

    const manifest = await request(stack, pending, 'GET', `${ARTIFACT_MANIFEST_PREFIX}${stack.digest}`)
    expect(manifest.status).toBe(200)
    expect(manifest.headers.etag).toBe(`"sha256-${stack.digest}"`)
    const payload = JSON.parse(manifest.body.toString('utf8')) as {
      releaseDigest: string
      manifest: { releaseDigest: string }
      catalog: { releases: Record<string, unknown[]> }
    }
    expect(payload.releaseDigest).toBe(stack.digest)
    expect(payload.manifest.releaseDigest).toBe(stack.digest)
    expect(payload.catalog.releases[stack.digest]).toHaveLength(4)

    const first = await request(
      stack,
      pending,
      'GET',
      `${ARTIFACT_BLOB_PREFIX}${stack.blobSha}`,
      { range: 'bytes=0-15' },
    )
    expect(first.status).toBe(206)
    expect(first.headers['content-range']).toMatch(/^bytes 0-15\/\d+$/)
    expect(first.headers['x-chunk-sha256']).toBe(
      createHash('sha256').update(first.body).digest('hex'),
    )
    expect(first.body).toHaveLength(16)
  })

  it('rejects foreign/expired grants with the same stable code', async () => {
    const stack = await makeStack()
    const pending = device(stack, 'dev_pending')
    admit(stack, pending, 'pending', grant(stack))
    const foreign = await request(
      stack,
      pending,
      'GET',
      `${ARTIFACT_MANIFEST_PREFIX}${'f'.repeat(64)}`,
    )
    expect(foreign.status).toBe(403)
    expect(JSON.parse(foreign.body.toString('utf8'))).toEqual({
      error: { code: 'ARTIFACT_FORBIDDEN', message: 'ARTIFACT_FORBIDDEN' },
    })

    admit(stack, pending, 'pending', grant(stack, new Date(Date.now() - 1_000).toISOString()))
    const expired = await request(
      stack,
      pending,
      'GET',
      `${ARTIFACT_MANIFEST_PREFIX}${stack.digest}`,
    )
    expect(expired.status).toBe(403)
    const blob = await request(stack, pending, 'GET', `${ARTIFACT_BLOB_PREFIX}${stack.blobSha}`, {
      range: 'bytes=0-1',
    })
    expect(blob.status).toBe(403)
  })

  it('lets approved devices read manifests but only operation-target blobs', async () => {
    const stack = await makeStack()
    const approved = device(stack, 'dev_approved')
    admit(stack, approved, 'approved', approve())
    const manifest = await request(
      stack,
      approved,
      'GET',
      `${ARTIFACT_MANIFEST_PREFIX}${stack.digest}`,
    )
    expect(manifest.status).toBe(200)
    const blob = await request(stack, approved, 'GET', `${ARTIFACT_BLOB_PREFIX}${stack.blobSha}`, {
      range: 'bytes=0-1',
    })
    expect(blob.status).toBe(403)

    admit(stack, approved, 'approved', {
      approvalState: 'approved',
      enrollmentId: ENROLLMENT,
      releases: [{ releaseDigest: stack.digest, expiresAt: null }],
    })
    const granted = await request(
      stack,
      approved,
      'GET',
      `${ARTIFACT_BLOB_PREFIX}${stack.blobSha}`,
      { range: 'bytes=0-1' },
    )
    expect(granted.status).toBe(206)
  })

  it('requires a client certificate and exact paths', async () => {
    const stack = await makeStack()
    await expect(
      request(stack, undefined, 'GET', `${ARTIFACT_MANIFEST_PREFIX}${stack.digest}`),
    ).rejects.toBeTruthy()

    const pending = device(stack, 'dev_pending')
    admit(stack, pending, 'pending', grant(stack))
    for (const path of [
      `${ARTIFACT_MANIFEST_PREFIX}${stack.digest}/`,
      `${ARTIFACT_MANIFEST_PREFIX}${stack.digest}?x=1`,
      `${ARTIFACT_MANIFEST_PREFIX}${stack.digest.toUpperCase()}`,
      `${ARTIFACT_MANIFEST_PREFIX}${'a'.repeat(63)}`,
    ]) {
      const response = await request(stack, pending, 'GET', path)
      expect(response.status, path).toBe(404)
    }
    const post = await request(stack, pending, 'POST', `${ARTIFACT_MANIFEST_PREFIX}${stack.digest}`)
    expect(post.status).toBe(405)
  })

  it('supports middle/suffix ranges, 416, ETag 304 and HEAD', async () => {
    const stack = await makeStack()
    const pending = device(stack, 'dev_pending')
    admit(stack, pending, 'pending', grant(stack))
    const path = `${ARTIFACT_BLOB_PREFIX}${stack.blobSha}`
    const all = await request(stack, pending, 'HEAD', path)
    expect(all.status).toBe(200)
    expect(all.body).toHaveLength(0)
    const size = Number(all.headers['content-length'])

    const middle = await request(stack, pending, 'GET', path, { range: `bytes=3-7` })
    expect(middle.status).toBe(206)
    expect(middle.headers['content-range']).toBe(`bytes 3-7/${String(size)}`)
    expect(middle.body).toHaveLength(5)

    const suffix = await request(stack, pending, 'GET', path, { range: 'bytes=-4' })
    expect(suffix.status).toBe(206)
    expect(suffix.headers['content-range']).toBe(`bytes ${String(size - 4)}-${String(size - 1)}/${String(size)}`)

    for (const range of [`bytes=${String(size)}-`, 'bytes=5-2', 'bytes=0-1,3-4', 'items=0-1']) {
      const response = await request(stack, pending, 'GET', path, { range })
      expect(response.status, range).toBe(416)
      expect(response.headers['content-range']).toBe(`bytes */${String(size)}`)
    }

    const cached = await request(stack, pending, 'GET', path, {
      range: 'bytes=0-1',
      'if-none-match': `"sha256-${stack.blobSha}"`,
    })
    expect(cached.status).toBe(304)
    expect(cached.body).toHaveLength(0)

    const manifest304 = await request(
      stack,
      pending,
      'GET',
      `${ARTIFACT_MANIFEST_PREFIX}${stack.digest}`,
      { 'if-none-match': `"sha256-${stack.digest}"` },
    )
    expect(manifest304.status).toBe(304)
  })

  it('enforces per-device concurrent download limits', async () => {
    const stack = await makeStack({
      limits: { maxConcurrentPerDevice: 1, downloadBytesPerSecond: 1024 * 1024 },
    })
    const pending = device(stack, 'dev_pending')
    admit(stack, pending, 'pending', grant(stack))
    const path = `${ARTIFACT_BLOB_PREFIX}${stack.blobSha}`
    const first = new Promise<number>((resolve, reject) => {
      const req = httpsRequest(
        {
          hostname: '127.0.0.1',
          port: stack.server.port,
          method: 'GET',
          path,
          key: pending.key,
          cert: pending.cert,
          ca: readFileSync(stack.pki.caCertPath, 'utf8'),
          rejectUnauthorized: true,
          headers: { range: `bytes=0-${String(2 * 1024 * 1024 - 1)}` },
          signal: stack.aborted.signal,
        },
        (response) => {
          response.resume()
          resolve(response.statusCode ?? 0)
        },
      )
      req.on('error', reject)
      req.end()
    })
    const status = await first
    expect(status).toBe(206)
    const second = await request(stack, pending, 'GET', path, {
      range: `bytes=0-${String(2 * 1024 * 1024 - 1)}`,
    })
    expect(second.status).toBe(429)
    expect(JSON.parse(second.body.toString('utf8'))).toEqual({
      error: { code: 'RATE_LIMITED', message: 'RATE_LIMITED' },
    })
  })

  it('keeps WebSocket dispatch responsive while a blob streams', async () => {
    const stack = await makeStack({
      limits: { downloadBytesPerSecond: 512 * 1024 },
    })
    const pending = device(stack, 'dev_pending')
    admit(stack, pending, 'pending', grant(stack))
    const path = `${ARTIFACT_BLOB_PREFIX}${stack.blobSha}`
    let downloaded = 0
    const download = new Promise<void>((resolve, reject) => {
      const req = httpsRequest(
        {
          hostname: '127.0.0.1',
          port: stack.server.port,
          method: 'GET',
          path,
          key: pending.key,
          cert: pending.cert,
          ca: readFileSync(stack.pki.caCertPath, 'utf8'),
          rejectUnauthorized: true,
          headers: { range: `bytes=0-${String(2 * 1024 * 1024 - 1)}` },
          signal: stack.aborted.signal,
        },
        (response) => {
          expect(response.statusCode).toBe(206)
          response.on('data', (chunk: Buffer) => {
            downloaded += chunk.length
          })
          response.on('end', resolve)
        },
      )
      req.on('error', reject)
      req.end()
    })
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(downloaded).toBeGreaterThan(0)

    const client = new WebSocket(`wss://127.0.0.1:${String(stack.server.port)}/node`, {
      key: pending.key,
      cert: pending.cert,
      ca: readFileSync(stack.pki.caCertPath, 'utf8'),
      rejectUnauthorized: true,
    })
    const admitted = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 2_000)
      client.on('message', (data) => {
        const frame = JSON.parse(String(data)) as { type?: string; payload?: { phase?: string } }
        if (frame.type === 'device.admission' && frame.payload?.phase === 'pending') {
          clearTimeout(timer)
          resolve(true)
        }
      })
      client.once('open', () => {
        client.send(JSON.stringify(registerEnvelope(pending.deviceId, stack.digest)))
      })
    })
    expect(await admitted).toBe(true)
    client.terminate()
    expect(downloaded).toBeGreaterThan(0)
    expect(downloaded).toBeLessThan(2 * 1024 * 1024)
    stack.aborted.abort()
    await download.catch(() => undefined)
  })
})

function registerEnvelope(deviceId: string, releaseDigest: string): EnvelopeV2 {
  return envelopeV2Schema.parse({
    v: 2,
    type: 'device.register',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: {
      deviceId,
      enrollmentId: ENROLLMENT,
      bootId: '00000000-0000-4000-8000-0000000000aa',
      protocolVersion: 2,
      releaseDigest,
      hostname: 'artifact-http-test',
      platform: 'linux',
      arch: 'x64',
      capabilities: {},
    },
  })
}
