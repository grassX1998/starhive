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
import { MIGRATIONS } from '../../core/store.js'
import type {
  BrokerInspection,
  BrokerOwnershipFacts,
  BrokerScanResult,
  BrokerStopOwnedResult,
} from '../broker-process.js'
import type { QuiesceResult, OtaBrokerPort } from '../ota.js'

export const ZERO_DIGEST = '0'.repeat(64)

/**
 * Schema version a real broker reports: the max applied migration of its own
 * store. The fake broker below writes this value through the same ready-marker
 * line a production launcher uses, so the supervisor baseline path is exercised
 * without an injected probe fact.
 */
export const CORE_SCHEMA_VERSION = MIGRATIONS.reduce(
  (max, migration) => Math.max(max, migration.version),
  0,
)

export interface FixtureFile {
  readonly path: string
  readonly contents: string | Buffer
  readonly mode: string
}

const FAKE_BROKER_SOURCE = (
  crash: boolean,
  stateVersion: number | undefined,
): string => `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
if (${crash ? 'true' : 'false'}) process.exit(7)
const nonce = process.env.STARHIVE_BROKER_NONCE
const readyPath = process.env.STARHIVE_FAKE_READY_PATH
if (!nonce || !readyPath) process.exit(8)
const stat = readFileSync('/proc/self/stat', 'utf8')
const close = stat.lastIndexOf(')')
const start = stat.slice(close + 1).trim().split(/\\s+/)[19]
const stateVersion = ${stateVersion === undefined ? 'undefined' : String(stateVersion)}
const lines = [String(process.pid), start, nonce]
if (stateVersion !== undefined) lines.push(String(stateVersion))
mkdirSync(readyPath.replace(/\\/[^/]+$/, ''), { recursive: true })
writeFileSync(readyPath, lines.join('\\n') + '\\n')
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
  /** Override the schema fact reported by the fake ready marker; null omits it. */
  readonly brokerStateVersion?: number | null
  /** Extra files (data files are arbitrary; run.sh is generated). */
  readonly extraFiles?: readonly FixtureFile[]
}): ReleaseFixture {
  const runScript = `#!/usr/bin/env bash
exec ${JSON.stringify(process.execPath)} "$(dirname "$0")/fake-broker.mjs"
`
  const brokerStateVersion =
    options.brokerStateVersion === undefined
      ? CORE_SCHEMA_VERSION
      : (options.brokerStateVersion ?? undefined)
  const files: FixtureFile[] = [
    { path: 'runtime/node/node', contents: '#!/bin/sh\nexit 0\n', mode: '0755' },
    { path: 'runtime/supervisor/supervisor.mjs', contents: '// supervisor\n', mode: '0644' },
    { path: 'runtime/launcher/run.sh', contents: runScript, mode: '0755' },
    {
      path: 'runtime/launcher/fake-broker.mjs',
      contents: FAKE_BROKER_SOURCE(options.crashBroker === true, brokerStateVersion),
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
  /** Shared fake OS process table; a "restarted" broker reuses it. */
  readonly table?: FakeProcessTable
  readonly onStopOwned?: (facts: BrokerOwnershipFacts) => void | Promise<void>
  readonly onInspect?: (facts: BrokerOwnershipFacts) => BrokerInspection | undefined
  readonly stopOwnedResult?: (
    facts: BrokerOwnershipFacts,
  ) => BrokerStopOwnedResult | undefined
  readonly onCheckpoint?: () => void | Promise<void>
  readonly onAwaitReady?: (pid: number, nonce: string) => void | Promise<void>
  /** Override the scan verdict (simulates an unreadable /proc candidate). */
  readonly scanOwnedResult?: (
    options: { readonly nonce: string; readonly digest: string; readonly bootId?: string },
  ) => BrokerScanResult | undefined
  /** Schema version the fake ready marker reports (omit: no fourth line). */
  readonly readyStateVersion?: number
}

/** One fake broker process in the in-memory OS model. */
export interface FakeProcessRecord {
  readonly pid: number
  readonly digest: string
  readonly nonce: string
  readonly startTime: number
  readonly bootId: string
  alive: boolean
}

/** Minimal process table so restart tests can share "still-running" facts. */
export class FakeProcessTable {
  #nextPid = 0
  #boot = 0
  readonly records = new Map<number, FakeProcessRecord>()

  get bootId(): string {
    return `boot-${this.#boot}`
  }

  spawn(digest: string, nonce: string): FakeProcessRecord {
    const record: FakeProcessRecord = {
      pid: ++this.#nextPid,
      digest,
      nonce,
      startTime: 1_000 + this.#nextPid,
      bootId: this.bootId,
      alive: true,
    }
    this.records.set(record.pid, record)
    return record
  }

  kill(pid: number): void {
    const record = this.records.get(pid)
    if (record !== undefined) record.alive = false
  }

  alive(digest?: string): FakeProcessRecord[] {
    return [...this.records.values()].filter(
      (record) => record.alive && (digest === undefined || record.digest === digest),
    )
  }

  /** A hard reboot kills every process and changes the kernel boot id. */
  resetBoot(): void {
    for (const record of this.records.values()) record.alive = false
    this.#boot += 1
  }

  inspect(facts: BrokerOwnershipFacts): BrokerInspection {
    if (facts.bootId !== undefined && facts.bootId !== this.bootId) {
      return { status: 'gone', reason: 'boot_changed' }
    }
    const record = this.records.get(facts.pid)
    if (record === undefined || !record.alive) return { status: 'gone', reason: 'exited' }
    if (facts.startTime !== undefined && facts.startTime !== record.startTime) {
      return { status: 'gone', reason: 'pid_reused' }
    }
    if (record.nonce !== facts.nonce) {
      return { status: 'gone', reason: 'nonce_mismatch' }
    }
    return { status: 'owned', pid: record.pid, startTime: record.startTime }
  }

  scan(
    options: { readonly nonce: string; readonly digest: string; readonly bootId?: string },
  ): BrokerScanResult {
    if (options.bootId !== undefined && options.bootId !== this.bootId) {
      return { status: 'none' }
    }
    const matches = [...this.records.values()].filter(
      (record) =>
        record.alive && record.nonce === options.nonce && record.digest === options.digest,
    )
    if (matches.length === 0) return { status: 'none' }
    if (matches.length > 1) return { status: 'unknown', reason: 'multiple nonce matches' }
    const match = matches[0] as FakeProcessRecord
    return { status: 'owned', pid: match.pid, startTime: match.startTime }
  }
}

/** In-memory broker port used by unit tests. */
export class RecordingBroker implements OtaBrokerPort {
  started: { digest: string; nonce: string; pid: number }[] = []
  stopped: { force: boolean }[] = []
  stoppedOwned: BrokerOwnershipFacts[] = []
  uncertain: string[][] = []
  checkpoints = 0
  quiesceCalls = 0
  readonly table: FakeProcessTable
  #pid = 0
  #running = false
  readonly #options: RecordingBrokerOptions

  constructor(options: RecordingBrokerOptions = {}) {
    this.#options = options
    this.table = options.table ?? new FakeProcessTable()
  }

  async start(
    digest: string,
    nonce: string,
  ): Promise<
    | { ok: true; pid: number; startTime?: number; bootId?: string }
    | { ok: false; error: string }
  > {
    if (this.#options.startGate !== undefined) await this.#options.startGate(digest)
    if (this.#options.failStartFor?.has(digest) === true) {
      return { ok: false, error: 'fixture start failure' }
    }
    const record = this.table.spawn(digest, nonce)
    this.#pid = record.pid
    this.#running = true
    this.started.push({ digest, nonce, pid: record.pid })
    this.#options.onStart?.(digest)
    return {
      ok: true,
      pid: record.pid,
      startTime: record.startTime,
      bootId: record.bootId,
    }
  }

  async awaitReady(
    pid: number,
    nonce: string,
    _timeoutMs: number,
  ): Promise<{ ok: true; stateVersion?: number } | { ok: false; code: string }> {
    await this.#options.onAwaitReady?.(pid, nonce)
    const record = this.table.records.get(pid)
    if (
      record !== undefined &&
      this.#options.failReadyFor?.has(record.digest) === true
    ) {
      return { ok: false, code: 'BROKER_NOT_READY' }
    }
    return {
      ok: true,
      ...(this.#options.readyStateVersion === undefined
        ? {}
        : { stateVersion: this.#options.readyStateVersion }),
    }
  }

  async quiesce(): Promise<QuiesceResult> {
    this.quiesceCalls += 1
    this.#options.onQuiesce?.()
    return this.#options.quiesceResult ?? { ok: true, drained: true, uncertainTaskIds: [] }
  }

  async stop(options: { force: boolean }): Promise<{ stopped: boolean; forced: boolean }> {
    this.stopped.push({ force: options.force })
    if (this.#pid > 0) this.table.kill(this.#pid)
    this.#running = false
    return { stopped: true, forced: options.force }
  }

  async checkpoint(): Promise<void> {
    this.checkpoints += 1
    await this.#options.onCheckpoint?.()
  }

  async markUncertain(taskIds: readonly string[]): Promise<void> {
    this.uncertain.push([...taskIds])
  }

  async inspectOwned(facts: BrokerOwnershipFacts): Promise<BrokerInspection> {
    return this.#options.onInspect?.(facts) ?? this.table.inspect(facts)
  }

  async scanOwned(options: {
    nonce: string
    digest: string
    bootId?: string
  }): Promise<BrokerScanResult> {
    return this.#options.scanOwnedResult?.(options) ?? this.table.scan(options)
  }

  async stopOwned(
    facts: BrokerOwnershipFacts,
    _options?: { force?: boolean; timeoutMs?: number },
  ): Promise<BrokerStopOwnedResult> {
    this.stoppedOwned.push(facts)
    await this.#options.onStopOwned?.(facts)
    const override = this.#options.stopOwnedResult?.(facts)
    if (override !== undefined) return override
    const inspection = await this.inspectOwned(facts)
    if (inspection.status === 'unknown') {
      return { status: 'unknown', reason: inspection.reason }
    }
    if (inspection.status === 'gone') {
      if (inspection.reason === 'pid_reused' || inspection.reason === 'nonce_mismatch') {
        return { status: 'unknown', reason: inspection.reason }
      }
      return { status: 'stopped', forced: false }
    }
    this.table.kill(facts.pid)
    this.#running = false
    return { status: 'stopped', forced: true }
  }

  running(): boolean {
    return this.#running
  }

  pid(): number | undefined {
    return this.#running ? this.#pid : undefined
  }

  /** Simulated external SIGKILL (a real test can also kill a real process). */
  crash(pid?: number): void {
    if (pid !== undefined) {
      this.table.kill(pid)
    } else if (this.#pid > 0) {
      this.table.kill(this.#pid)
    }
    this.#running = false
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
