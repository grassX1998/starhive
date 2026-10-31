/**
 * WP08 test fixtures: tiny synthetic release trees and recording broker ports.
 *
 * These are test tooling only. The release trees contain the same runtime entry
 * paths `installRelease` requires, but the "broker" is a fake Node script that
 * writes a three-line ready handshake — no real 1.8GiB artifact is needed.
 *
 * @module @starhive/node/supervisor/test-helpers/ota-fixtures
 */
import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  MaintenanceCommandPayload,
  MaintenanceEventPayload,
} from '@starhive/contracts'
import { BootstrapClientError } from '../../bootstrap/errors.js'
import {
  computeReleaseDigest,
  type FileRecord,
  type ReleaseManifest,
} from '../../bootstrap/manifest.js'
import type { FetchedRelease, ReleaseFetchInput } from '../../bootstrap/release-types.js'
import type { QuiesceResult, OtaBrokerPort } from '../ota.js'

export const ZERO_DIGEST = '0'.repeat(64)

export interface FixtureFile {
  readonly path: string
  readonly contents: string | Buffer
  readonly mode: string
}

const FAKE_BROKER_SOURCE = (crash: boolean): string => `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
if (${crash ? 'true' : 'false'}) process.exit(7)
const nonce = process.env.STARHIVE_BROKER_NONCE
const readyPath = process.env.STARHIVE_FAKE_READY_PATH
if (!nonce || !readyPath) process.exit(8)
const stat = readFileSync('/proc/self/stat', 'utf8')
const close = stat.lastIndexOf(')')
const start = stat.slice(close + 1).trim().split(/\\s+/)[19]
mkdirSync(readyPath.replace(/\\/[^/]+$/, ''), { recursive: true })
writeFileSync(readyPath, \`\${process.pid}\\n\${start}\\n\${nonce}\\n\`)
setInterval(() => {}, 1000)
`

/** A minimal release tree with a fake broker launcher. */
export interface ReleaseFixture {
  readonly rootDir: string
  readonly manifest: ReleaseManifest
  readonly digest: string
}

export function buildReleaseFixture(options: {
  readonly rootDir: string
  readonly crashBroker?: boolean
  /** Extra files (data files are arbitrary; run.sh is generated). */
  readonly extraFiles?: readonly FixtureFile[]
}): ReleaseFixture {
  const runScript = `#!/usr/bin/env bash
exec ${JSON.stringify(process.execPath)} "$(dirname "$0")/fake-broker.mjs"
`
  const files: FixtureFile[] = [
    { path: 'runtime/node/node', contents: '#!/bin/sh\nexit 0\n', mode: '0755' },
    { path: 'runtime/supervisor/supervisor.mjs', contents: '// supervisor\n', mode: '0644' },
    { path: 'runtime/launcher/run.sh', contents: runScript, mode: '0755' },
    {
      path: 'runtime/launcher/fake-broker.mjs',
      contents: FAKE_BROKER_SOURCE(options.crashBroker === true),
      mode: '0644',
    },
    ...(options.extraFiles ?? []),
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))

  const records: FileRecord[] = files.map((file) => {
    const data = Buffer.from(file.contents)
    return {
      mode: file.mode,
      path: file.path,
      sha256: createHash('sha256').update(data).digest('hex'),
      size: data.length,
    }
  })
  const body = {
    schemaVersion: 1 as const,
    target: {
      os: 'linux' as const,
      arch: 'x64' as const,
      libc: 'glibc' as const,
      minimumGlibc: '2.28',
    },
    entry: { node: 'runtime/node/node', supervisor: 'runtime/supervisor/supervisor.mjs' },
    files: records,
  }
  const releaseDigest = computeReleaseDigest(body)
  const manifest: ReleaseManifest = { ...body, releaseDigest }
  for (const file of files) {
    const target = join(options.rootDir, file.path)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    writeFileSync(target, file.contents)
    chmodSync(target, Number.parseInt(file.mode, 8))
  }
  writeFileSync(join(options.rootDir, 'manifest.json'), JSON.stringify(manifest))
  return { rootDir: options.rootDir, manifest, digest: releaseDigest }
}

/** Persist the manifest beside an already-published release tree. */
export function ensureInstalledManifest(dataDir: string, fixture: ReleaseFixture): void {
  const path = join(dataDir, 'releases', fixture.digest, 'manifest.json')
  writeFileSync(path, JSON.stringify(fixture.manifest), { mode: 0o600 })
  chmodSync(path, 0o600)
}

/** Fetcher that serves prepared roots and records every digest request. */
export class FakeReleaseFetcher {
  readonly calls: string[] = []
  readonly #releases: Map<string, string>

  constructor(releases: ReadonlyMap<string, string>) {
    this.#releases = new Map(releases)
  }

  fetch = async (input: ReleaseFetchInput): Promise<FetchedRelease> => {
    const digest = input.claim.initialReleaseGrant.releaseDigest
    if (digest === null) {
      throw new BootstrapClientError('RELEASE_MISSING', 'no release digest in the input')
    }
    this.calls.push(digest)
    const rootDir = this.#releases.get(digest)
    if (rootDir === undefined) {
      throw new BootstrapClientError('RELEASE_MISSING', 'fixture release is missing')
    }
    return { rootDir }
  }
}

export interface RecordingBrokerOptions {
  readonly failStartFor?: ReadonlySet<string>
  readonly failReadyFor?: ReadonlySet<string>
  readonly quiesceResult?: QuiesceResult
  readonly onQuiesce?: () => void
  readonly onStart?: (digest: string) => void
  readonly startGate?: (digest: string) => Promise<void>
}

/** In-memory broker port used by unit tests. */
export class RecordingBroker implements OtaBrokerPort {
  started: { digest: string; nonce: string; pid: number }[] = []
  stopped: { force: boolean }[] = []
  uncertain: string[][] = []
  checkpoints = 0
  quiesceCalls = 0
  #pid = 0
  #running = false
  readonly #options: RecordingBrokerOptions

  constructor(options: RecordingBrokerOptions = {}) {
    this.#options = options
  }

  async start(
    digest: string,
    nonce: string,
  ): Promise<{ ok: true; pid: number } | { ok: false; error: string }> {
    if (this.#options.startGate !== undefined) await this.#options.startGate(digest)
    if (this.#options.failStartFor?.has(digest) === true) {
      return { ok: false, error: 'fixture start failure' }
    }
    this.#pid += 1
    this.#running = true
    this.started.push({ digest, nonce, pid: this.#pid })
    this.#options.onStart?.(digest)
    return { ok: true, pid: this.#pid }
  }

  async awaitReady(
    _pid: number,
    _nonce: string,
    _timeoutMs: number,
  ): Promise<{ ok: true } | { ok: false; code: string }> {
    if (this.#options.failReadyFor?.has(this.started[this.started.length - 1]?.digest ?? '') === true) {
      return { ok: false, code: 'BROKER_NOT_READY' }
    }
    return { ok: true }
  }

  async quiesce(): Promise<QuiesceResult> {
    this.quiesceCalls += 1
    this.#options.onQuiesce?.()
    return this.#options.quiesceResult ?? { ok: true, drained: true, uncertainTaskIds: [] }
  }

  async stop(options: { force: boolean }): Promise<{ stopped: boolean; forced: boolean }> {
    this.stopped.push({ force: options.force })
    this.#running = false
    return { stopped: true, forced: options.force }
  }

  async checkpoint(): Promise<void> {
    this.checkpoints += 1
  }

  async markUncertain(taskIds: readonly string[]): Promise<void> {
    this.uncertain.push([...taskIds])
  }

  running(): boolean {
    return this.#running
  }

  pid(): number | undefined {
    return this.#running ? this.#pid : undefined
  }
}

/** Build a schema-valid upgrade command for a fixture pair. */
export function upgradeCommand(options: {
  operationId: string
  currentDigest: string
  targetDigest: string
  stateVersion?: number
  force?: boolean
  deadlineMs?: number
}): MaintenanceCommandPayload {
  return {
    operationId: options.operationId,
    requestKey: `key-${options.operationId}`,
    requestHash: createHash('sha256').update(options.operationId).digest('hex'),
    deviceId: 'dev_testnode',
    enrollmentId: 'enr_test',
    approvalRevision: 3,
    identityGeneration: 1,
    maintenanceEpoch: '00000000-0000-4000-8000-000000000001',
    kind: 'upgrade',
    expectedCurrentDigest: options.currentDigest,
    targetDigest: options.targetDigest,
    manifestDigest: options.targetDigest,
    expectedStateVersion: options.stateVersion ?? 1,
    deadline: new Date(Date.now() + (options.deadlineMs ?? 3_600_000)).toISOString(),
    purge: false,
    force: options.force ?? false,
  } as MaintenanceCommandPayload
}

/** Build a schema-valid independent supervisor upgrade command. */
export function supervisorUpgradeCommand(options: {
  operationId: string
  currentDigest: string
  targetDigest: string
  stateVersion?: number
  force?: boolean
}): MaintenanceCommandPayload {
  return {
    ...upgradeCommand(options),
    kind: 'supervisor-upgrade',
  } as MaintenanceCommandPayload
}

/** Build a schema-valid rollback command (manifestDigest must be null). */
export function rollbackCommand(options: {
  operationId: string
  currentDigest: string
  targetDigest: string
  stateVersion?: number
  force?: boolean
}): MaintenanceCommandPayload {
  return {
    ...upgradeCommand({ ...options, deadlineMs: 3_600_000 }),
    kind: 'rollback',
    manifestDigest: null,
  }
}

/** Synthetic event state assertion helper (kept for readable tests). */
export function phases(events: readonly MaintenanceEventPayload[]): string[] {
  return events.map((event) => event.phase)
}

export function readText(path: string): string {
  return readFileSync(path, 'utf8')
}
