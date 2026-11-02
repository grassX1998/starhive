/**
 * WP08 OTA executor unit tests (gateway-plan §7.3, §7.7, §11.1).
 *
 * These tests drive the executor directly with a recording broker port and
 * synthetic release trees; the full maintenance WebSocket path is covered by
 * `ota-e2e.test.ts`.
 */
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MaintenanceReconcilePayload } from '@starhive/contracts'
import { installRelease, releaseImmutableSnapshotDir } from '../bootstrap/install.js'
import { readLaunchState, writeLaunchState } from './launch-state.js'
import { OtaLifecycle, type ActivationJournal } from './ota.js'
import { SupervisorStore } from './state-store.js'
import {
  FakeReleaseFetcher,
  RecordingBroker,
  ZERO_DIGEST,
  buildReleaseFixture,
  phases,
  rollbackCommand,
  upgradeCommand,
  type ReleaseFixture,
} from './test-helpers/ota-fixtures.js'

const DEVICE_ID = 'dev_testnode'
const ENROLLMENT_ID = 'enr_test'
const EPOCH = '00000000-0000-4000-8000-000000000001'

let root: string
let dataDir: string
let supervisorRoot: string
let oldRelease: ReleaseFixture
let newRelease: ReleaseFixture
let store: SupervisorStore
let broker: RecordingBroker
let fetcher: FakeReleaseFetcher
let lifecycle: OtaLifecycle
let events: { phase: string; phaseSeq: number; errorCode?: string }[]
let launchStatePath: string
let timeline: string[]

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'starhive-ota-'))
  dataDir = root
  supervisorRoot = join(root, 'supervisor')
  oldRelease = buildReleaseFixture({
    rootDir: join(root, 'fixtures', 'old'),
    extraFiles: [
      { path: 'fixture/marker.txt', contents: 'old', mode: '0644' },
      // The running broker regenerates this file inside the release tree.
      {
        path: 'runtime/launcher/profile/cordis.yml',
        contents: 'profile: old\n',
        mode: '0664',
      },
    ],
  })
  newRelease = buildReleaseFixture({
    rootDir: join(root, 'fixtures', 'new'),
    crashBroker: false,
    extraFiles: [{ path: 'fixture/marker.txt', contents: 'new', mode: '0644' }],
  })
  installRelease(dataDir, oldRelease.rootDir, oldRelease.manifest)
  launchStatePath = join(supervisorRoot, 'launch-state')
  writeLaunchState(launchStatePath, {
    schemaVersion: '1',
    candidateDigest: oldRelease.digest,
    lastGoodDigest: ZERO_DIGEST,
    operationId: 'initial-install',
  })
  writeFileSync(
    join(dataDir, 'config.json'),
    JSON.stringify({
      schemaVersion: 1,
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      releaseDigest: oldRelease.digest,
      preserved: 'identity-material',
    }),
    { mode: 0o600 },
  )
  store = new SupervisorStore({ path: join(supervisorRoot, 'state', 'supervisor.db') })
  store.setMeta('currentDigest', oldRelease.digest)
  store.setMeta('stateVersion', '1')
  store.recordReleaseCompatibility(oldRelease.digest, 1)
  events = []
  timeline = []
  broker = new RecordingBroker({
    onQuiesce: () => {
      timeline.push('quiesce')
      const intent = store.getIntent('op-upgrade')
      timeline.push(`journal-state:${String(intent?.state)}`)
      timeline.push(`launch:${readLaunchState(launchStatePath).candidateDigest}`)
    },
    onStart: (digest) => {
      timeline.push(`start:${digest}`)
      timeline.push(`launch:${readLaunchState(launchStatePath).candidateDigest}`)
    },
  })
  fetcher = new FakeReleaseFetcher(new Map([[newRelease.digest, newRelease.rootDir]]))
  lifecycle = new OtaLifecycle({
    dataDir,
    supervisorRoot,
    store,
    deviceId: DEVICE_ID,
    enrollmentId: ENROLLMENT_ID,
    fetcher: fetcher.fetch,
    broker,
    emitEvent: (_intent, event) => events.push(event as never),
    diskAvailable: () => 1_000_000_000_000,
    tmuxCheck: () => ({ ok: true }),
    sleep: async () => {},
    readyTimeoutMs: 100,
  })
  const original = store.recordIntentPhaseDurably.bind(store)
  vi.spyOn(store, 'recordIntentPhaseDurably').mockImplementation(
    (operationId, state, phaseSeq, journal, at) => {
      timeline.push(`durable:${state}`)
      return original(operationId, state, phaseSeq, journal, at)
    },
  )
})

afterEach(() => {
  try {
    store.close()
  } catch {
    // already closed
  }
  rmSync(root, { recursive: true, force: true })
})

async function runUpgrade(options: { force?: boolean } = {}): Promise<void> {
  const command = upgradeCommand({
    operationId: 'op-upgrade',
    currentDigest: oldRelease.digest,
    targetDigest: newRelease.digest,
    force: options.force,
  })
  const registration = store.registerIntent(command)
  if (registration.outcome !== 'inserted') throw new Error('intent was not inserted')
  await lifecycle.resumeIntent(registration.intent)
}

function intent(operationId = 'op-upgrade') {
  return store.getIntent(operationId)
}

describe('upgrade executor', () => {
  it('runs every phase and switches launch-state atomically', async () => {
    await runUpgrade()

    expect(phases(events as never)).toEqual([
      'staging',
      'verifying',
      'installing',
      'activating',
      'awaiting_connection',
    ])
    const state = readLaunchState(launchStatePath)
    expect(state.candidateDigest).toBe(newRelease.digest)
    expect(state.lastGoodDigest).toBe(oldRelease.digest)
    expect(store.getMeta('currentDigest')).toBe(newRelease.digest)
    expect(store.releaseCompatibility()[newRelease.digest]).toBe(1)
    // The broker launcher reads this value; it switches with launch-state and
    // every other config field is preserved.
    const config = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'))
    expect(config.releaseDigest).toBe(newRelease.digest)
    expect(config.preserved).toBe('identity-material')
    expect(config.deviceId).toBe(DEVICE_ID)
    expect(broker.started.map((entry) => entry.digest)).toEqual([newRelease.digest])
    expect(broker.stopped[0]?.force).toBe(false)
    expect(broker.checkpoints).toBeGreaterThanOrEqual(1)
    expect(intent()?.state).toBe('awaiting_connection')
    // The mutation slot stays occupied until control confirms `succeeded`.
    expect(store.mutationLockHolder()).toBe('op-upgrade')
  })

  it('persists the activation journal durably before the switch and quiesce', async () => {
    await runUpgrade()

    const durableAt = timeline.indexOf('durable:activating')
    expect(durableAt).toBeGreaterThanOrEqual(0)
    const quiesceAt = timeline.indexOf('quiesce')
    expect(quiesceAt).toBeGreaterThan(durableAt)
    // During quiesce launch-state is still the old release.
    expect(timeline[timeline.indexOf('quiesce') + 1]).toBe('journal-state:activating')
    expect(timeline[timeline.indexOf('quiesce') + 2]).toBe(`launch:${oldRelease.digest}`)
    // The candidate is started only after launch-state names it.
    expect(timeline).toContain(`start:${newRelease.digest}`)
    expect(timeline[timeline.indexOf(`start:${newRelease.digest}`) + 1]).toBe(
      `launch:${newRelease.digest}`,
    )
    const journal = intent()?.journal as Record<string, unknown>
    expect(journal.oldDigest).toBe(oldRelease.digest)
    expect(journal.newDigest).toBe(newRelease.digest)
    expect(journal.stateVersion).toBe(1)
    expect(journal.oldConfig).toBeDefined()
    expect(journal.newConfig).toBeDefined()
  })

  it('rolls back to last-good exactly once when the candidate is not healthy', async () => {
    broker = new RecordingBroker({ failReadyFor: new Set([newRelease.digest]) })
    lifecycle = new OtaLifecycle({
      dataDir,
      supervisorRoot,
      store,
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      fetcher: fetcher.fetch,
      broker,
      emitEvent: (_intent, event) => events.push(event as never),
      diskAvailable: () => 1_000_000_000_000,
      tmuxCheck: () => ({ ok: true }),
      sleep: async () => {},
      readyTimeoutMs: 100,
    })
    await runUpgrade()

    expect(phases(events as never)).toContain('rolling_back')
    expect(phases(events as never)).toContain('rolled_back')
    expect(broker.started.map((entry) => entry.digest)).toEqual([
      newRelease.digest,
      oldRelease.digest,
    ])
    expect(readLaunchState(launchStatePath).candidateDigest).toBe(oldRelease.digest)
    expect(store.getMeta('currentDigest')).toBe(oldRelease.digest)
    expect(intent()?.state).toBe('rolled_back')
    expect(store.mutationLockHolder()).toBeUndefined()

    // A second resume must not run another activation (at most one rollback).
    const persisted = intent()
    if (persisted !== undefined) await lifecycle.resumeIntent(persisted)
    expect(broker.started).toHaveLength(2)
  })

  it('restores runtime-mutated last-good files before automatic compensation', async () => {
    const profilePath = join(
      dataDir,
      'releases',
      oldRelease.digest,
      'runtime/launcher/profile/cordis.yml',
    )
    // The old release has been running, so its profile no longer matches the
    // manifest; automatic compensation must restore it before switching back.
    writeFileSync(profilePath, 'profile: rewritten while running\n', { mode: 0o644 })
    const port = new RecordingBroker({ failReadyFor: new Set([newRelease.digest]) })
    lifecycle = new OtaLifecycle({
      dataDir,
      supervisorRoot,
      store,
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      fetcher: fetcher.fetch,
      broker: port,
      emitEvent: (_intent, event) => events.push(event as never),
      diskAvailable: () => 1_000_000_000_000,
      tmuxCheck: () => ({ ok: true }),
      sleep: async () => {},
      readyTimeoutMs: 100,
    })
    await runUpgrade()

    expect(intent()?.state).toBe('rolled_back')
    expect(readFileSync(profilePath, 'utf8')).toBe('profile: old\n')
    const journal = intent()?.journal as ActivationJournal
    expect(journal.rollbackPath).toBe('auto')
    expect(journal.runtimeRestore).toEqual([
      expect.objectContaining({
        path: 'runtime/launcher/profile/cordis.yml',
        afterSha256: expect.any(String),
      }),
    ])
    expect(port.started.map((entry) => entry.digest)).toEqual([
      newRelease.digest,
      oldRelease.digest,
    ])
  })

  it('keeps automatic compensation gated when the last-good snapshot is missing', async () => {
    const profilePath = join(
      dataDir,
      'releases',
      oldRelease.digest,
      'runtime/launcher/profile/cordis.yml',
    )
    rmSync(releaseImmutableSnapshotDir(dataDir, oldRelease.digest), { recursive: true, force: true })
    writeFileSync(profilePath, 'profile: rewritten while running\n', { mode: 0o644 })
    const port = new RecordingBroker({ failReadyFor: new Set([newRelease.digest]) })
    lifecycle = new OtaLifecycle({
      dataDir,
      supervisorRoot,
      store,
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      fetcher: fetcher.fetch,
      broker: port,
      emitEvent: (_intent, event) => events.push(event as never),
      diskAvailable: () => 1_000_000_000_000,
      tmuxCheck: () => ({ ok: true }),
      sleep: async () => {},
      readyTimeoutMs: 100,
    })
    await runUpgrade()

    expect(intent()?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe('op-upgrade')
    expect(readFileSync(profilePath, 'utf8')).toBe('profile: rewritten while running\n')
    // Never switched to the unverified target: only the failed candidate ran.
    expect(port.started.map((entry) => entry.digest)).toEqual([newRelease.digest])
  })

  it('does not loop when last-good also fails to start', async () => {
    broker = new RecordingBroker({
      failReadyFor: new Set([newRelease.digest, oldRelease.digest]),
    })
    lifecycle = new OtaLifecycle({
      dataDir,
      supervisorRoot,
      store,
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      fetcher: fetcher.fetch,
      broker,
      emitEvent: (_intent, event) => events.push(event as never),
      diskAvailable: () => 1_000_000_000_000,
      tmuxCheck: () => ({ ok: true }),
      sleep: async () => {},
      readyTimeoutMs: 100,
    })
    await runUpgrade()
    expect(intent()?.state).toBe('rollback_failed')
    expect(broker.started).toHaveLength(2)
    const persisted = intent()
    if (persisted !== undefined) await lifecycle.resumeIntent(persisted)
    expect(broker.started).toHaveLength(2)
  })

  it('stops at OPERATION_BUSY unless force is explicit, then marks tasks uncertain', async () => {
    broker = new RecordingBroker({
      quiesceResult: { ok: false, busy: true, reason: 'task is committing' },
    })
    lifecycle = new OtaLifecycle({
      dataDir,
      supervisorRoot,
      store,
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      fetcher: fetcher.fetch,
      broker,
      emitEvent: (_intent, event) => events.push(event as never),
      diskAvailable: () => 1_000_000_000_000,
      tmuxCheck: () => ({ ok: true }),
      sleep: async () => {},
      readyTimeoutMs: 100,
    })
    await runUpgrade()

    expect(intent()?.state).toBe('activating')
    expect(events[events.length - 1]?.errorCode).toBe('OPERATION_BUSY')
    expect(broker.started).toHaveLength(0)
    expect(broker.stopped).toHaveLength(0)
    expect(store.mutationLockHolder()).toBe('op-upgrade')

    await lifecycle.forceOperation('op-upgrade')
    expect(intent()?.state).toBe('awaiting_connection')
    expect(broker.stopped.at(-1)?.force).toBe(true)
    expect(broker.uncertain.length).toBeGreaterThan(0)
    expect((intent()?.journal as Record<string, unknown>).uncertainTasks).toBe(true)
  })

  it('records uncertain task ids and never replays them', async () => {
    broker = new RecordingBroker({
      quiesceResult: { ok: true, drained: true, uncertainTaskIds: ['task-1', 'task-2'] },
    })
    lifecycle = new OtaLifecycle({
      dataDir,
      supervisorRoot,
      store,
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      fetcher: fetcher.fetch,
      broker,
      emitEvent: (_intent, event) => events.push(event as never),
      diskAvailable: () => 1_000_000_000_000,
      tmuxCheck: () => ({ ok: true }),
      sleep: async () => {},
      readyTimeoutMs: 100,
    })
    await runUpgrade()
    expect(broker.uncertain).toEqual([['task-1', 'task-2']])
    const journal = intent()?.journal as Record<string, unknown>
    expect(journal.uncertainTaskIds).toEqual(['task-1', 'task-2'])
    // Only the candidate broker is started; no task replay path is invoked.
    expect(broker.started).toHaveLength(1)
  })

  it('blocks activation when the managed tmux server is inside the broker cgroup', async () => {
    lifecycle = new OtaLifecycle({
      dataDir,
      supervisorRoot,
      store,
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      fetcher: fetcher.fetch,
      broker,
      emitEvent: (_intent, event) => events.push(event as never),
      diskAvailable: () => 1_000_000_000_000,
      tmuxCheck: () => ({ ok: false, code: 'TMUX_INSIDE_BROKER_CGROUP' }),
      sleep: async () => {},
      readyTimeoutMs: 100,
    })
    await runUpgrade()
    expect(events[events.length - 1]?.phase).toBe('recovery_required')
    expect(events[events.length - 1]?.errorCode).toBe('MANUAL_RECOVERY_REQUIRED')
    expect(broker.started).toHaveLength(0)
    expect(readLaunchState(launchStatePath).candidateDigest).toBe(oldRelease.digest)
    expect(store.mutationLockHolder()).toBe('op-upgrade')
  })

  it('does not replay tty input across the restart', async () => {
    store.insertInbox({
      messageId: 'msg-1',
      type: 'task.status' as never,
      payload: {},
      sentAt: new Date().toISOString(),
    } as never)
    await runUpgrade()
    expect(store.listInbox().filter((row) => row.type.startsWith('tty.'))).toHaveLength(0)
    expect(
      store.listUnackedOutbox().filter((row) => row.envelope.type.startsWith('tty.')),
    ).toHaveLength(0)
  })

  it('resumes from a persisted installing phase without re-downloading', async () => {
    const command = upgradeCommand({
      operationId: 'op-resume',
      currentDigest: oldRelease.digest,
      targetDigest: newRelease.digest,
    })
    const registration = store.registerIntent(command)
    if (registration.outcome !== 'inserted') throw new Error('intent was not inserted')
    store.recordIntentPhase(registration.intent.operationId, 'installing', 4, {
      schemaVersion: 1,
      phase: 'installing',
      oldDigest: oldRelease.digest,
      newDigest: newRelease.digest,
      stateVersion: 1,
      stagingRoot: newRelease.rootDir,
      manifestDigest: newRelease.digest,
      oldConfig: {},
      newConfig: {},
    })
    const persisted = store.getIntent('op-resume')
    if (persisted === undefined) throw new Error('intent missing')
    await lifecycle.resumeIntent(persisted)

    expect(fetcher.calls).toHaveLength(0)
    expect(phases(events as never)).toEqual(['activating', 'awaiting_connection'])
    expect(store.getMeta('currentDigest')).toBe(newRelease.digest)
    expect(intent('op-resume')?.state).toBe('awaiting_connection')
  })
})

describe('rollback executor', () => {
  beforeEach(() => {
    installRelease(dataDir, newRelease.rootDir, newRelease.manifest)
    writeLaunchState(launchStatePath, {
      schemaVersion: '1',
      candidateDigest: newRelease.digest,
      lastGoodDigest: oldRelease.digest,
      operationId: 'previous-upgrade',
    })
    store.setMeta('currentDigest', newRelease.digest)
    store.recordReleaseCompatibility(newRelease.digest, 1)
    fetcher = new FakeReleaseFetcher(new Map())
    lifecycle = new OtaLifecycle({
      dataDir,
      supervisorRoot,
      store,
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      fetcher: fetcher.fetch,
      broker,
      emitEvent: (_intent, event) => events.push(event as never),
      diskAvailable: () => 1_000_000_000_000,
      tmuxCheck: () => ({ ok: true }),
      sleep: async () => {},
      readyTimeoutMs: 100,
    })
  })

  function startRollback(): void {
    const command = rollbackCommand({
      operationId: 'op-rollback',
      currentDigest: newRelease.digest,
      targetDigest: oldRelease.digest,
    })
    store.registerIntent(command)
  }

  it('switches to a compatible retained release', async () => {
    startRollback()
    const persisted = store.getIntent('op-rollback')
    if (persisted === undefined) throw new Error('intent missing')
    await lifecycle.resumeIntent(persisted)

    expect(phases(events as never)).toEqual([
      'verifying',
      'activating',
      'awaiting_connection',
    ])
    expect(broker.started.map((entry) => entry.digest)).toEqual([oldRelease.digest])
    const launched = readLaunchState(launchStatePath)
    expect(launched.candidateDigest).toBe(oldRelease.digest)
    // Fixed target: the release being rolled back from is not a boot fallback.
    expect(launched.lastGoodDigest).toBe(oldRelease.digest)
    expect(JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')).releaseDigest).toBe(
      oldRelease.digest,
    )
    expect(store.getMeta('currentDigest')).toBe(oldRelease.digest)
    expect(intent('op-rollback')?.state).toBe('awaiting_connection')
  })

  it('refuses a schema-incompatible target without touching the broker or meta', async () => {
    store.setMeta('stateVersion', '2')
    startRollback()
    const persisted = store.getIntent('op-rollback')
    if (persisted === undefined) throw new Error('intent missing')
    await lifecycle.resumeIntent(persisted)

    const last = events[events.length - 1]
    expect(last?.phase).toBe('rollback_failed')
    expect(last?.errorCode).toBe('ROLLBACK_INCOMPATIBLE')
    expect(broker.started).toHaveLength(0)
    expect(broker.stopped).toHaveLength(0)
    expect(store.getMeta('currentDigest')).toBe(newRelease.digest)
    expect(readLaunchState(launchStatePath).candidateDigest).toBe(newRelease.digest)
    expect(intent('op-rollback')?.state).toBe('rollback_failed')
  })

  it('refuses a target with no verified compatibility record', async () => {
    store.setMeta('releaseCompatibility', JSON.stringify({}))
    startRollback()
    const persisted = store.getIntent('op-rollback')
    if (persisted === undefined) throw new Error('intent missing')
    await lifecycle.resumeIntent(persisted)
    expect(events[events.length - 1]?.errorCode).toBe('ROLLBACK_INCOMPATIBLE')
  })

  it('rebuilds a missing target manifest from the verified tree', async () => {
    rmSync(join(dataDir, 'releases', oldRelease.digest, 'manifest.json'))
    startRollback()
    const persisted = store.getIntent('op-rollback')
    if (persisted === undefined) throw new Error('intent missing')
    await lifecycle.resumeIntent(persisted)

    // Legacy installs without a persisted manifest stay usable through the
    // strict digest rebuild; the rebuilt manifest is never written back here.
    expect(events[events.length - 1]?.errorCode).toBeUndefined()
    expect(intent('op-rollback')?.state).toBe('awaiting_connection')
    expect(readLaunchState(launchStatePath).candidateDigest).toBe(oldRelease.digest)
    expect(existsSync(join(dataDir, 'releases', oldRelease.digest, 'manifest.json'))).toBe(false)
  })

  it('refuses a corrupt target manifest instead of treating it as missing', async () => {
    writeFileSync(join(dataDir, 'releases', oldRelease.digest, 'manifest.json'), '{broken')
    startRollback()
    const persisted = store.getIntent('op-rollback')
    if (persisted === undefined) throw new Error('intent missing')
    await lifecycle.resumeIntent(persisted)

    expect(events[events.length - 1]?.errorCode).toBe('ROLLBACK_INCOMPATIBLE')
    expect(broker.started).toHaveLength(0)
    expect(readLaunchState(launchStatePath).candidateDigest).toBe(newRelease.digest)
  })

  function lifecycleWith(port: RecordingBroker): OtaLifecycle {
    return new OtaLifecycle({
      dataDir,
      supervisorRoot,
      store,
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      fetcher: fetcher.fetch,
      broker: port,
      emitEvent: (_intent, event) => events.push(event as never),
      diskAvailable: () => 1_000_000_000_000,
      tmuxCheck: () => ({ ok: true }),
      sleep: async () => {},
      readyTimeoutMs: 100,
    })
  }

  async function runRollbackTo(
    operationId: string,
    target: ReleaseFixture,
  ): Promise<void> {
    writeLaunchState(launchStatePath, {
      schemaVersion: '1',
      candidateDigest: newRelease.digest,
      lastGoodDigest: target.digest,
      operationId: 'previous-upgrade',
    })
    store.setMeta('currentDigest', newRelease.digest)
    const command = rollbackCommand({
      operationId,
      currentDigest: newRelease.digest,
      targetDigest: target.digest,
      stateVersion: 1,
    })
    const registration = store.registerIntent(command)
    if (registration.outcome !== 'inserted') throw new Error('intent was not inserted')
    await lifecycle.resumeIntent(registration.intent)
  }

  it('restores a runtime-mutated release file from the install snapshot before rollback', async () => {
    const profilePath = join(
      dataDir,
      'releases',
      oldRelease.digest,
      'runtime/launcher/profile/cordis.yml',
    )
    const snapshotDir = releaseImmutableSnapshotDir(dataDir, oldRelease.digest)
    const snapshotProfile = join(snapshotDir, 'runtime/launcher/profile/cordis.yml')
    // The install snapshot is private and bound to the manifest bytes.
    expect(statSync(snapshotProfile).mode & 0o777).toBe(0o600)
    const manifestRecord = oldRelease.manifest.files.find(
      (file) => file.path === 'runtime/launcher/profile/cordis.yml',
    )
    const snapshotRecord = JSON.parse(readFileSync(join(snapshotDir, 'snapshot.json'), 'utf8'))
    expect(snapshotRecord).toMatchObject({
      schemaVersion: 1,
      releaseDigest: oldRelease.digest,
      files: [
        {
          path: 'runtime/launcher/profile/cordis.yml',
          sha256: manifestRecord?.sha256,
          size: manifestRecord?.size,
        },
      ],
    })

    // The broker rewrote the file in place while the release was running.
    writeFileSync(profilePath, 'profile: rewritten\n', { mode: 0o644 })
    const port = new RecordingBroker()
    lifecycle = lifecycleWith(port)
    await runRollbackTo('op-runtime-restore', oldRelease)

    expect(readFileSync(profilePath, 'utf8')).toBe('profile: old\n')
    expect(statSync(profilePath).mode & 0o777).toBe(0o664)
    expect(intent('op-runtime-restore')?.state).toBe('awaiting_connection')
    const journal = intent('op-runtime-restore')?.journal as ActivationJournal
    expect(journal.runtimeRestore).toEqual([
      {
        path: 'runtime/launcher/profile/cordis.yml',
        beforeSha256: expect.any(String),
        afterSha256: manifestRecord?.sha256,
      },
    ])
    const verifying = events.filter((event) => event.phase === 'verifying').at(-1) as
      | { detail?: string }
      | undefined
    expect(verifying?.detail).toContain('restored runtime/launcher/profile/cordis.yml')
    expect(port.started.map((entry) => entry.digest)).toEqual([oldRelease.digest])
  })

  it('fails closed when a drifted release has no install snapshot', async () => {
    const profilePath = join(
      dataDir,
      'releases',
      oldRelease.digest,
      'runtime/launcher/profile/cordis.yml',
    )
    rmSync(releaseImmutableSnapshotDir(dataDir, oldRelease.digest), { recursive: true, force: true })
    writeFileSync(profilePath, 'profile: runtime drift\n', { mode: 0o644 })
    const port = new RecordingBroker()
    lifecycle = lifecycleWith(port)
    await runRollbackTo('op-no-snapshot', oldRelease)

    expect(intent('op-no-snapshot')?.state).toBe('recovery_required')
    const journal = intent('op-no-snapshot')?.journal as ActivationJournal
    expect(journal.failure).toMatchObject({ code: 'RECOVERY_REQUIRED' })
    expect(store.mutationLockHolder()).toBe('op-no-snapshot')
    // Never guessed, never overwritten without a verified snapshot.
    expect(readFileSync(profilePath, 'utf8')).toBe('profile: runtime drift\n')
    expect(port.started).toHaveLength(0)
  })

  it('refuses to restore from a corrupt snapshot and leaves the release untouched', async () => {
    const profilePath = join(
      dataDir,
      'releases',
      oldRelease.digest,
      'runtime/launcher/profile/cordis.yml',
    )
    const snapshotProfile = join(
      releaseImmutableSnapshotDir(dataDir, oldRelease.digest),
      'runtime/launcher/profile/cordis.yml',
    )
    writeFileSync(snapshotProfile, 'profile: corrupt snapshot\n', { mode: 0o600 })
    writeFileSync(profilePath, 'profile: runtime drift\n', { mode: 0o644 })
    const port = new RecordingBroker()
    lifecycle = lifecycleWith(port)
    await runRollbackTo('op-corrupt-snapshot', oldRelease)

    expect(intent('op-corrupt-snapshot')?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe('op-corrupt-snapshot')
    expect(readFileSync(profilePath, 'utf8')).toBe('profile: runtime drift\n')
    expect(port.started).toHaveLength(0)
  })

  it('refuses a symlinked repair target before writing outside the release', async () => {
    const releaseRoot = join(dataDir, 'releases', oldRelease.digest)
    const profilePath = join(releaseRoot, 'runtime/launcher/profile/cordis.yml')
    const outside = join(root, 'outside-profile.yml')
    writeFileSync(outside, 'outside bytes\n')
    rmSync(profilePath)
    symlinkSync(outside, profilePath)
    const port = new RecordingBroker()
    lifecycle = lifecycleWith(port)
    await runRollbackTo('op-symlink-file', oldRelease)

    expect(intent('op-symlink-file')?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe('op-symlink-file')
    // The restore refused before the first write: the link target is intact.
    expect(readFileSync(outside, 'utf8')).toBe('outside bytes\n')
    expect(port.started).toHaveLength(0)
  })

  it('refuses a symlinked parent directory before writing through it', async () => {
    const releaseRoot = join(dataDir, 'releases', oldRelease.digest)
    const profileDir = join(releaseRoot, 'runtime/launcher/profile')
    const moved = join(root, 'profile-outside')
    renameSync(profileDir, moved)
    symlinkSync(moved, profileDir)
    writeFileSync(join(moved, 'cordis.yml'), 'outside parent bytes\n')
    const port = new RecordingBroker()
    lifecycle = lifecycleWith(port)
    await runRollbackTo('op-symlink-parent', oldRelease)

    expect(intent('op-symlink-parent')?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe('op-symlink-parent')
    expect(readFileSync(join(moved, 'cordis.yml'), 'utf8')).toBe('outside parent bytes\n')
    expect(port.started).toHaveLength(0)
  })

  it('refuses a symlinked release digest root before writing outside the releases tree', async () => {
    const releaseRoot = join(dataDir, 'releases', oldRelease.digest)
    const profilePath = join(releaseRoot, 'runtime/launcher/profile/cordis.yml')
    writeFileSync(profilePath, 'profile: runtime drift\n', { mode: 0o644 })
    const moved = join(root, 'release-tree-outside')
    renameSync(releaseRoot, moved)
    symlinkSync(moved, releaseRoot)
    const outsideProfile = join(moved, 'runtime/launcher/profile/cordis.yml')
    const outsideBefore = readFileSync(outsideProfile, 'utf8')
    const port = new RecordingBroker()
    lifecycle = lifecycleWith(port)
    await runRollbackTo('op-symlink-root', oldRelease)

    expect(intent('op-symlink-root')?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe('op-symlink-root')
    // The restore refused before any byte: the swapped tree outside is intact.
    expect(readFileSync(outsideProfile, 'utf8')).toBe(outsideBefore)
    expect(port.started).toHaveLength(0)
  })

  it('does not touch an unmodified release tree', async () => {
    const profilePath = join(
      dataDir,
      'releases',
      oldRelease.digest,
      'runtime/launcher/profile/cordis.yml',
    )
    const before = readFileSync(profilePath, 'utf8')
    const mtime = statSync(profilePath).mtimeMs
    lifecycle = lifecycleWith(new RecordingBroker())
    await runRollbackTo('op-pristine', oldRelease)

    expect(intent('op-pristine')?.state).toBe('awaiting_connection')
    expect(readFileSync(profilePath, 'utf8')).toBe(before)
    expect(statSync(profilePath).mtimeMs).toBe(mtime)
    const journal = intent('op-pristine')?.journal as ActivationJournal
    expect(journal.runtimeRestore).toBeUndefined()
  })

  it('accepts a proven-legacy launcher on process liveness and journals the evidence', async () => {
    const legacy = buildReleaseFixture({
      rootDir: join(root, 'fixtures', 'legacy-launcher'),
      extraFiles: [
        {
          path: 'runtime/launcher/launcher.mjs',
          contents: '// legacy launcher: reads config.releaseDigest only\n',
          mode: '0644',
        },
      ],
    })
    installRelease(dataDir, legacy.rootDir, legacy.manifest)
    store.recordReleaseCompatibility(legacy.digest, 1)
    // Marker absence at runtime is NOT the downgrade trigger: awaitReady
    // deliberately fails for this release.
    const port = new RecordingBroker({ failReadyFor: new Set([legacy.digest]) })
    lifecycle = lifecycleWith(port)

    await runRollbackTo('op-legacy', legacy)

    expect(intent('op-legacy')?.state).toBe('awaiting_connection')
    expect(port.started.map((entry) => entry.digest)).toEqual([legacy.digest])
    const journal = intent('op-legacy')?.journal as ActivationJournal
    expect(journal.rollbackPath).toBe('explicit')
    expect(journal.candidateHealth).toMatchObject({
      level: 'legacy-no-marker',
      digest: legacy.digest,
    })
    expect(
      (journal.candidateHealth as { evidence: { probe: string } }).evidence.probe,
    ).toMatch(/neither broker-ready nor STARHIVE_BROKER_NONCE/)
    expect(events[events.length - 1]?.phase).toBe('awaiting_connection')
    expect((events[events.length - 1] as { detail?: string }).detail).toContain(
      'health=legacy-no-marker',
    )
  })

  it('keeps the strict marker gate when automatic compensation targets a legacy release', async () => {
    const legacy = buildReleaseFixture({
      rootDir: join(root, 'fixtures', 'legacy-auto-rollback'),
      extraFiles: [
        {
          path: 'runtime/launcher/launcher.mjs',
          contents: '// legacy launcher: reads config.releaseDigest only\n',
          mode: '0644',
        },
      ],
    })
    installRelease(dataDir, legacy.rootDir, legacy.manifest)
    store.recordReleaseCompatibility(legacy.digest, 1)
    // Upgrade from the legacy release to the new one; the candidate never gets
    // ready, so the automatic compensation must restore the legacy release.
    writeLaunchState(launchStatePath, {
      schemaVersion: '1',
      candidateDigest: legacy.digest,
      lastGoodDigest: ZERO_DIGEST,
      operationId: 'initial-install',
    })
    store.setMeta('currentDigest', legacy.digest)
    fetcher = new FakeReleaseFetcher(new Map([[newRelease.digest, newRelease.rootDir]]))
    const port = new RecordingBroker({ failReadyFor: new Set([newRelease.digest]) })
    lifecycle = lifecycleWith(port)

    const command = upgradeCommand({
      operationId: 'op-auto-legacy',
      currentDigest: legacy.digest,
      targetDigest: newRelease.digest,
      stateVersion: 1,
    })
    store.registerIntent(command)
    const persisted = store.getIntent('op-auto-legacy')
    if (persisted === undefined) throw new Error('intent missing')
    await lifecycle.resumeIntent(persisted)

    // No liveness-only downgrade: control projects `rolled_back` as terminal
    // without waiting for target active, so the operation stays open.
    expect(intent('op-auto-legacy')?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe('op-auto-legacy')
    expect(events[events.length - 1]).toMatchObject({
      phase: 'recovery_required',
      errorCode: 'RECOVERY_REQUIRED',
    })
    const journal = intent('op-auto-legacy')?.journal as ActivationJournal
    expect(journal.rollbackPath).toBe('auto')
    expect(journal.rollbackHealth).toMatchObject({
      level: 'legacy-no-marker',
      digest: legacy.digest,
    })
    expect(
      (journal.rollbackHealth as { evidence: Record<string, unknown> }).evidence,
    ).toMatchObject({ rollbackPath: 'auto' })
    expect(readLaunchState(launchStatePath).candidateDigest).toBe(legacy.digest)
  })

  it('never downgrades a marker-capable release when its marker write fails', async () => {
    const marker = buildReleaseFixture({
      rootDir: join(root, 'fixtures', 'marker-launcher'),
      extraFiles: [
        {
          path: 'runtime/launcher/launcher.mjs',
          contents: '// writes run/broker-ready bound to STARHIVE_BROKER_NONCE\n',
          mode: '0644',
        },
      ],
    })
    installRelease(dataDir, marker.rootDir, marker.manifest)
    store.recordReleaseCompatibility(marker.digest, 1)
    const port = new RecordingBroker({
      failReadyFor: new Set([marker.digest, newRelease.digest]),
    })
    lifecycle = lifecycleWith(port)

    await runRollbackTo('op-marker-fail', marker)

    expect(intent('op-marker-fail')?.state).toBe('rollback_failed')
    const journal = intent('op-marker-fail')?.journal as ActivationJournal
    expect(journal.candidateHealth).toMatchObject({ level: 'ready-marker' })
    expect(
      (journal.candidateHealth as { evidence?: unknown }).evidence,
    ).toBeUndefined()
    // The legacy criterion was never used: no liveness-only acceptance.
    expect(port.started.map((entry) => entry.digest)).toEqual([marker.digest])
  })

  it('keeps the strict marker gate for a marker-capable release that becomes healthy', async () => {
    const marker = buildReleaseFixture({
      rootDir: join(root, 'fixtures', 'marker-healthy'),
      extraFiles: [
        {
          path: 'runtime/launcher/launcher.mjs',
          contents: '// writes run/broker-ready bound to STARHIVE_BROKER_NONCE\n',
          mode: '0644',
        },
      ],
    })
    installRelease(dataDir, marker.rootDir, marker.manifest)
    store.recordReleaseCompatibility(marker.digest, 1)
    const port = new RecordingBroker()
    lifecycle = lifecycleWith(port)

    await runRollbackTo('op-marker-ok', marker)

    expect(intent('op-marker-ok')?.state).toBe('awaiting_connection')
    const journal = intent('op-marker-ok')?.journal as ActivationJournal
    expect(journal.candidateHealth).toMatchObject({ level: 'ready-marker' })
    expect((journal.candidateHealth as { evidence?: unknown }).evidence).toBeUndefined()
    expect(port.started.map((entry) => entry.digest)).toEqual([marker.digest])
  })
})

describe('reconcile after a lost acknowledgement', () => {
  function lifecycleWith(port: RecordingBroker): OtaLifecycle {
    return new OtaLifecycle({
      dataDir,
      supervisorRoot,
      store,
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      fetcher: fetcher.fetch,
      broker: port,
      emitEvent: (_intent, event) => events.push(event as never),
      diskAvailable: () => 1_000_000_000_000,
      tmuxCheck: () => ({ ok: true }),
      sleep: async () => {},
      readyTimeoutMs: 100,
    })
  }

  function successReceipts() {
    return store.listUnackedOutbox().filter((row) => {
      const envelope = row.envelope as { type?: string; payload?: unknown }
      return (
        envelope.type === 'maintenance.event' &&
        (envelope.payload as { phase?: string }).phase === 'succeeded'
      )
    })
  }

  function settledReconcilePayload(): MaintenanceReconcilePayload {
    return {
      deviceId: DEVICE_ID as MaintenanceReconcilePayload['deviceId'],
      enrollmentId: ENROLLMENT_ID as MaintenanceReconcilePayload['enrollmentId'],
      approvalRevision: 3,
      identityGeneration: 1,
      maintenanceEpoch: EPOCH,
      currentDigest: oldRelease.digest,
      stateVersion: 1,
      operations: [
        {
          operationId: 'op-upgrade',
          requestHash: intent()?.requestHash as string,
          kind: 'upgrade',
          state: 'succeeded',
          phaseSeq: 2,
          currentDigest: oldRelease.digest,
          targetDigest: newRelease.digest,
          stateVersion: 1,
          identityGeneration: 1,
        },
      ],
      generatedAt: new Date().toISOString(),
    }
  }

  it('adopts control current digest and releases the mutation slot', async () => {
    await runUpgrade()
    const payload: MaintenanceReconcilePayload = {
      deviceId: DEVICE_ID as MaintenanceReconcilePayload['deviceId'],
      enrollmentId: ENROLLMENT_ID as MaintenanceReconcilePayload['enrollmentId'],
      approvalRevision: 3,
      identityGeneration: 1,
      maintenanceEpoch: EPOCH,
      currentDigest: newRelease.digest,
      stateVersion: 1,
      operations: [],
      generatedAt: new Date().toISOString(),
    }
    await lifecycle.reconcile(payload)
    expect(intent()?.state).toBe('succeeded')
    expect(store.mutationLockHolder()).toBeUndefined()
    expect(phases(events as never)).toContain('succeeded')
  })

  it('finalizes from the settled row and ignores a duplicate reconcile frame', async () => {
    await runUpgrade()
    const payload: MaintenanceReconcilePayload = {
      deviceId: DEVICE_ID as MaintenanceReconcilePayload['deviceId'],
      enrollmentId: ENROLLMENT_ID as MaintenanceReconcilePayload['enrollmentId'],
      approvalRevision: 3,
      identityGeneration: 1,
      maintenanceEpoch: EPOCH,
      currentDigest: oldRelease.digest,
      stateVersion: 1,
      operations: [
        {
          operationId: 'op-upgrade',
          requestHash: intent()?.requestHash as string,
          kind: 'upgrade',
          state: 'succeeded',
          phaseSeq: 2,
          currentDigest: oldRelease.digest,
          targetDigest: newRelease.digest,
          stateVersion: 1,
          identityGeneration: 1,
        },
      ],
      generatedAt: new Date().toISOString(),
    }

    await lifecycle.reconcile(payload)
    expect(intent()?.state).toBe('succeeded')
    expect(store.mutationLockHolder()).toBeUndefined()
    expect(phases(events as never)).toContain('succeeded')

    // Durable frames may be replayed: the terminal intent is no longer active,
    // so the duplicate must not advance the sequence or emit another event.
    const phaseSeq = intent()?.phaseSeq
    const eventCount = events.length
    await lifecycle.reconcile(payload)
    expect(intent()?.phaseSeq).toBe(phaseSeq)
    expect(events).toHaveLength(eventCount)
    expect(store.mutationLockHolder()).toBeUndefined()
  })

  it('commits the reconcile success, receipt and unlock in one transaction', async () => {
    await runUpgrade()
    const payload = settledReconcilePayload()
    await lifecycle.reconcile(payload)
    expect(intent()?.state).toBe('succeeded')
    expect(store.mutationLockHolder()).toBeUndefined()
    expect(successReceipts()).toHaveLength(1)
    const committedSeq = intent()?.phaseSeq

    // Crash right after the commit, before any flush or ack: the reopened
    // store still shows one terminal state, one receipt and a free slot.
    store.close()
    store = new SupervisorStore({ path: join(supervisorRoot, 'state', 'supervisor.db') })
    expect(store.getIntent('op-upgrade')?.state).toBe('succeeded')
    expect(store.mutationLockHolder()).toBeUndefined()
    expect(successReceipts()).toHaveLength(1)

    lifecycle = lifecycleWith(new RecordingBroker())
    await lifecycle.reconcile(payload)
    expect(store.getIntent('op-upgrade')?.phaseSeq).toBe(committedSeq)
    expect(store.mutationLockHolder()).toBeUndefined()
    expect(successReceipts()).toHaveLength(1)
  })

  it('rolls back the terminal state and lock when the receipt cannot be written', async () => {
    await runUpgrade()
    const payload = settledReconcilePayload()
    const db = new DatabaseSync(join(supervisorRoot, 'state', 'supervisor.db'))
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec(`CREATE TRIGGER fail_receipt BEFORE INSERT ON outbox
             WHEN NEW.type = 'maintenance.event'
              AND NEW.envelope LIKE '%"phase":"succeeded"%'
             BEGIN SELECT RAISE(ABORT, 'injected receipt failure'); END`)
    try {
      await lifecycle.reconcile(payload)
    } finally {
      db.exec('DROP TRIGGER fail_receipt')
      db.close()
    }
    // The receipt step failed inside the transaction: nothing was committed.
    expect(intent()?.state).toBe('awaiting_connection')
    expect(store.mutationLockHolder()).toBe('op-upgrade')
    expect(successReceipts()).toHaveLength(0)

    // The same reconcile retries cleanly and writes exactly one receipt.
    await lifecycle.reconcile(payload)
    expect(intent()?.state).toBe('succeeded')
    expect(store.mutationLockHolder()).toBeUndefined()
    expect(successReceipts()).toHaveLength(1)
  })

  it('never guesses when control reports a different release after the switch', async () => {
    await runUpgrade()
    await lifecycle.reconcile({
      deviceId: DEVICE_ID as MaintenanceReconcilePayload['deviceId'],
      enrollmentId: ENROLLMENT_ID as MaintenanceReconcilePayload['enrollmentId'],
      approvalRevision: 3,
      identityGeneration: 1,
      maintenanceEpoch: EPOCH,
      currentDigest: oldRelease.digest,
      stateVersion: 1,
      operations: [],
      generatedAt: new Date().toISOString(),
    })
    expect(intent()?.state).toBe('recovery_required')
    expect(store.mutationLockHolder()).toBe('op-upgrade')
  })
})

describe('schema version single source', () => {
  function lifecycleWith(port: RecordingBroker): OtaLifecycle {
    return new OtaLifecycle({
      dataDir,
      supervisorRoot,
      store,
      deviceId: DEVICE_ID,
      enrollmentId: ENROLLMENT_ID,
      fetcher: fetcher.fetch,
      broker: port,
      emitEvent: (_intent, event) => events.push(event as never),
      diskAvailable: () => 1_000_000_000_000,
      tmuxCheck: () => ({ ok: true }),
      sleep: async () => {},
      readyTimeoutMs: 100,
    })
  }

  it('records the broker marker and refuses a rollback the target cannot cover', async () => {
    broker = new RecordingBroker({ readyStateVersion: 4 })
    lifecycle = lifecycleWith(broker)
    await runUpgrade()

    expect(intent()?.state).toBe('awaiting_connection')
    // The upgrade candidate's own ready marker becomes the device baseline:
    // one source for both the compat map and the current schema version.
    expect(store.brokerStateVersion()).toBe(4)
    expect(store.releaseCompatibility()[newRelease.digest]).toBe(4)

    // Control confirms the upgrade, which releases the mutation slot.
    await lifecycle.reconcile({
      deviceId: DEVICE_ID as MaintenanceReconcilePayload['deviceId'],
      enrollmentId: ENROLLMENT_ID as MaintenanceReconcilePayload['enrollmentId'],
      approvalRevision: 3,
      identityGeneration: 1,
      maintenanceEpoch: EPOCH,
      currentDigest: newRelease.digest,
      stateVersion: 4,
      operations: [],
      generatedAt: new Date().toISOString(),
    })
    expect(store.mutationLockHolder()).toBeUndefined()

    // The retained release was only ever proven at schema ceiling 3.
    store.recordReleaseCompatibility(oldRelease.digest, 3)
    const command = rollbackCommand({
      operationId: 'op-gate-baseline',
      currentDigest: newRelease.digest,
      targetDigest: oldRelease.digest,
      stateVersion: 4,
    })
    store.registerIntent(command)
    const persisted = store.getIntent('op-gate-baseline')
    if (persisted === undefined) throw new Error('intent missing')
    await lifecycle.resumeIntent(persisted)

    expect(events[events.length - 1]).toMatchObject({
      phase: 'rollback_failed',
      errorCode: 'ROLLBACK_INCOMPATIBLE',
    })
    expect(intent('op-gate-baseline')?.state).toBe('rollback_failed')
    // The gate refused before touching the broker or the release pointer.
    expect(broker.started.map((entry) => entry.digest)).toEqual([newRelease.digest])
    expect(readLaunchState(launchStatePath).candidateDigest).toBe(newRelease.digest)
  })
})
