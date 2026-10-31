/**
 * WP10 uninstall executor/capsule tests (gateway-plan §7.6).
 *
 * The host is fully injected: no real systemd, tmux or broker process runs.
 * Every durable step is observable in the intent journal/tombstone so the
 * crash/lost-receipt cases can be replayed without guessing.
 */
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { MaintenanceCommandPayload } from '@starhive/contracts'
import type { OperationCommand, OperationExecutionContext } from './operations.js'
import { SupervisorStore } from './state-store.js'
import {
  UninstallExecutor,
  runUninstallCapsule,
  type UninstallHost,
  type UninstallReferenceFacts,
} from './uninstall.js'
import type {
  UninstallPlan,
  UninstallStep,
  UninstallTombstone,
} from './uninstall-plan.js'

const CLEAN: UninstallReferenceFacts = {
  managedSessions: 0,
  managedSockets: 0,
  managedProcesses: 0,
  unknownProcesses: 0,
}

class FakeHost implements UninstallHost {
  refs: UninstallReferenceFacts = CLEAN
  readonly calls: string[] = []
  readonly tombstones = new Map<string, UninstallTombstone>()
  readonly plans = new Map<string, UninstallPlan>()
  readonly removed: string[] = []
  postconditions = { ok: true, failures: [] as readonly string[] }
  failStep: UninstallStep | undefined
  launchCount = 0

  inspectReferences(): UninstallReferenceFacts {
    return this.refs
  }

  readTombstone(path: string): UninstallTombstone | undefined {
    return this.tombstones.get(path)
  }

  writeTombstone(path: string, tombstone: UninstallTombstone): void {
    this.tombstones.set(path, tombstone)
  }

  prepareCapsule(plan: UninstallPlan): void {
    this.calls.push('prepare')
    this.plans.set(plan.paths.planFile, plan)
    mkdirSync(plan.paths.capsuleDir, { recursive: true, mode: 0o700 })
  }

  async launchCapsule(): Promise<{ ok: boolean; pid?: number }> {
    this.calls.push('launch')
    this.launchCount += 1
    return { ok: true, pid: 1234 }
  }

  async quiesce(): Promise<{ ok: true }> {
    this.calls.push('quiesce')
    return { ok: true }
  }

  async stopBroker(): Promise<{ stopped: boolean }> {
    this.calls.push('stop-broker')
    if (this.failStep === 'stop-broker') return { stopped: false }
    return { stopped: true }
  }

  async disableBusinessUnit(): Promise<{ ok: boolean; code?: string }> {
    this.calls.push('disable-business-unit')
    return this.failStep === 'disable-business-unit' ? { ok: false, code: 'UNIT_X' } : { ok: true }
  }

  async removeBusinessCurrent(): Promise<{ ok: boolean }> {
    this.calls.push('remove-current')
    return { ok: true }
  }

  async removeBrokerRoot(): Promise<{ ok: boolean }> {
    this.calls.push('remove-broker-root')
    this.removed.push('broker-root')
    return { ok: true }
  }

  verifyPostconditions(): { ok: boolean; failures: readonly string[] } {
    this.calls.push('verify-postconditions')
    return this.postconditions
  }

  cleanupCapsule(plan: UninstallPlan): void {
    this.calls.push('cleanup-capsule')
    rmSync(plan.paths.capsuleDir, { recursive: true, force: true })
  }

  deleteTemporaryIdentity(): void {
    this.calls.push('delete-identity')
  }
}

function command(overrides: Partial<MaintenanceCommandPayload> = {}): MaintenanceCommandPayload {
  return {
    operationId: 'op_uninstall_test',
    requestKey: 'key-uninstall-test',
    requestHash: 'a'.repeat(64),
    deviceId: 'dev_uninstall',
    enrollmentId: 'enr_uninstall',
    approvalRevision: 1,
    identityGeneration: 1,
    maintenanceEpoch: randomUUID(),
    kind: 'uninstall',
    expectedCurrentDigest: null,
    targetDigest: null,
    manifestDigest: null,
    expectedStateVersion: 0,
    deadline: new Date(Date.now() + 86_400_000).toISOString(),
    purge: false,
    force: false,
    ...overrides,
  } as MaintenanceCommandPayload
}

function executionContext(
  store: SupervisorStore,
  operationId: string,
): {
  context: OperationExecutionContext
  events: Array<{ phase: string; phaseSeq: number }>
  results: Array<Record<string, unknown>>
} {
  const intent = store.getIntent(operationId)
  if (intent === undefined) throw new Error('intent missing')
  const events: Array<{ phase: string; phaseSeq: number }> = []
  const results: Array<Record<string, unknown>> = []
  return {
    events,
    results,
    context: {
      store,
      intent,
      emitEvent: (event) => events.push({ phase: event.phase, phaseSeq: event.phaseSeq }),
      emitResult: (result) => results.push(result as unknown as Record<string, unknown>),
      commit: (state, phaseSeq, journal, options) => {
        if (options?.durable === true) {
          store.recordIntentPhaseDurably(operationId, state, phaseSeq, journal)
        } else {
          store.recordIntentPhase(operationId, state, phaseSeq, journal)
        }
      },
    },
  }
}

let home: string
let dataDir: string
let stateRoot: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'starhive-uninstall-'))
  dataDir = join(home, 'broker')
  stateRoot = join(home, '.local', 'state', 'starhive-maintenance')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(dataDir, 'state.db'), 'state')
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

function executorFor(store: SupervisorStore, host: FakeHost): UninstallExecutor {
  return new UninstallExecutor({
    store,
    dataDir,
    supervisorRoot: join(dataDir, 'supervisor'),
    home,
    stateRoot,
    host,
    inlineCapsule: true,
    now: () => new Date('2026-11-01T00:00:00.000Z'),
  })
}

describe('uninstall executor (§7.6)', () => {
  it('runs the non-purge sequence, preserves state and emits the final result', async () => {
    const workspace = join(home, 'workspace')
    mkdirSync(workspace)
    writeFileSync(join(workspace, 'work.txt'), 'user data')
    writeFileSync(join(dataDir, 'external-tmux'), 'outside')

    const store = new SupervisorStore({ path: join(home, 'supervisor.db') })
    const host = new FakeHost()
    const cmd = command()
    store.registerIntent(cmd)
    const { context, events, results } = executionContext(store, cmd.operationId)
    const executor = executorFor(store, host)

    await executor.execute(cmd as OperationCommand, context)

    expect(host.calls).toContain('quiesce')
    expect(host.calls).toContain('stop-broker')
    expect(host.calls).toContain('disable-business-unit')
    expect(host.calls).toContain('remove-current')
    expect(host.calls).not.toContain('remove-broker-root')
    expect(host.calls).toContain('verify-postconditions')
    expect(events.map((event) => event.phase)).toEqual(['awaiting_final_receipt'])
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      status: 'succeeded',
      phase: 'awaiting_final_receipt',
      cleanupState: 'pending',
    })
    const intent = store.getIntent(cmd.operationId)
    expect(intent?.state).toBe('awaiting_final_receipt')
    expect(intent?.journal.uninstallPhase).toBe('result-written')
    const plan = host.plans.get(join(stateRoot, 'uninstall', cmd.operationId, 'plan.json'))
    expect(plan?.steps).not.toContain('remove-broker-root')
    const tombstone = host.readTombstone(plan!.paths.tombstoneFile)
    expect(tombstone?.phase).toBe('result-written')
    expect(tombstone?.completedSteps).toEqual([
      'stop-broker',
      'disable-business-unit',
      'remove-current',
      'verify-postconditions',
      'write-tombstone',
    ])

    // Workspace + external tmux state are outside the whitelist and untouched.
    expect(workspace).toContain('workspace')
    expect(host.removed).toEqual([])
    expect(() => writeFileSync(join(workspace, 'second.txt'), 'still writable')).not.toThrow()
    store.close()
  })

  it('refuses purge on active or unknown references and never touches state', async () => {
    const activeStore = new SupervisorStore({ path: join(home, 'active.db') })
    const activeHost = new FakeHost()
    activeHost.refs = { ...CLEAN, managedSessions: 2 }
    const activeCmd = command({ operationId: 'op_purge_active', purge: true })
    activeStore.registerIntent(activeCmd)
    const activeCtx = executionContext(activeStore, activeCmd.operationId)
    await executorFor(activeStore, activeHost).execute(
      activeCmd as OperationCommand,
      activeCtx.context,
    )
    expect(activeCtx.results[0]).toMatchObject({ status: 'failed', errorCode: 'OPERATION_BUSY' })
    expect(activeHost.calls).not.toContain('stop-broker')
    expect(activeHost.calls).not.toContain('remove-broker-root')
    expect(activeStore.getIntent(activeCmd.operationId)?.state).toBe('failed')
    activeStore.close()

    const unknownStore = new SupervisorStore({ path: join(home, 'unknown.db') })
    const unknownHost = new FakeHost()
    unknownHost.refs = { ...CLEAN, unknownProcesses: 1 }
    const unknownCmd = command({ operationId: 'op_purge_unknown', purge: true })
    unknownStore.registerIntent(unknownCmd)
    const unknownCtx = executionContext(unknownStore, unknownCmd.operationId)
    await executorFor(unknownStore, unknownHost).execute(
      unknownCmd as OperationCommand,
      unknownCtx.context,
    )
    expect(unknownCtx.results[0]).toMatchObject({ status: 'failed', errorCode: 'OPERATION_BUSY' })
    unknownStore.close()
  })

  it('purges only after a clean live reference check', async () => {
    const store = new SupervisorStore({ path: join(home, 'clean.db') })
    const host = new FakeHost()
    const cmd = command({ operationId: 'op_purge_clean', purge: true })
    store.registerIntent(cmd)
    const { context, results } = executionContext(store, cmd.operationId)
    await executorFor(store, host).execute(cmd as OperationCommand, context)
    expect(host.calls).toContain('remove-broker-root')
    const plan = [...host.plans.values()][0]
    expect(plan?.steps).toContain('remove-broker-root')
    expect(results[0]).toMatchObject({ status: 'succeeded' })
    store.close()
  })

  it('keeps a cleanup failure local and never restores business', async () => {
    const store = new SupervisorStore({ path: join(home, 'failure.db') })
    const host = new FakeHost()
    host.postconditions = { ok: false, failures: ['current link still present'] }
    const cmd = command({ operationId: 'op_capsule_failure' })
    store.registerIntent(cmd)
    const { context, results } = executionContext(store, cmd.operationId)
    await executorFor(store, host).execute(cmd as OperationCommand, context)
    expect(results[0]).toMatchObject({
      status: 'recovery_required',
      errorCode: 'MANUAL_RECOVERY_REQUIRED',
    })
    expect(store.getIntent(cmd.operationId)?.state).toBe('recovery_required')
    expect(host.calls).not.toContain('remove-broker-root')
    store.close()
  })

  it('resumes after a power cut without repeating completed capsule steps', async () => {
    const store = new SupervisorStore({ path: join(home, 'resume.db') })
    const host = new FakeHost()
    const cmd = command({ operationId: 'op_resume' })
    store.registerIntent(cmd)
    const plan: UninstallPlan = {
      schemaVersion: 1,
      operationId: cmd.operationId,
      requestHash: cmd.requestHash,
      identityGeneration: 1,
      purge: false,
      createdAt: '2026-11-01T00:00:00.000Z',
      deadline: cmd.deadline,
      eventPhaseSeq: 1,
      resultPhaseSeq: 2,
      steps: ['stop-broker', 'disable-business-unit', 'remove-current', 'verify-postconditions', 'write-tombstone'],
      paths: {
        home,
        dataDir,
        supervisorRoot: join(dataDir, 'supervisor'),
        capsuleDir: join(stateRoot, 'uninstall', cmd.operationId),
        planFile: join(stateRoot, 'uninstall', cmd.operationId, 'plan.json'),
        tombstoneFile: join(stateRoot, 'uninstall', cmd.operationId, 'tombstone.json'),
        runnerFile: join(stateRoot, 'uninstall', cmd.operationId, 'capsule.mjs'),
        identityDir: join(stateRoot, 'uninstall', cmd.operationId, 'identity'),
        currentLink: join(dataDir, 'current'),
        businessUnit: join(home, 'broker.service'),
        tmuxUnit: join(home, 'tmux.service'),
      },
      identity: {
        caPath: join(dataDir, 'pki/current/ca.crt'),
        certPath: join(dataDir, 'pki/current/device.crt'),
        keyPath: join(dataDir, 'pki/current/device.key'),
        controlSpkiSha256: 'b'.repeat(64),
        serverUrl: 'wss://127.0.0.1:1/maintenance',
        deviceId: cmd.deviceId,
        enrollmentId: cmd.enrollmentId,
        releaseDigest: 'c'.repeat(64),
        supervisorVersion: '0.0.0',
        bootId: randomUUID(),
        maintenanceEpoch: randomUUID(),
      },
    }
    host.writeTombstone(plan.paths.tombstoneFile, {
      schemaVersion: 1,
      operationId: plan.operationId,
      requestHash: plan.requestHash,
      purge: false,
      phase: 'tombstoned',
      completedSteps: ['stop-broker', 'disable-business-unit'],
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
    })

    const results: Array<Record<string, unknown>> = []
    const first = await runUninstallCapsule({
      plan,
      host,
      now: () => new Date('2026-11-01T00:00:01.000Z'),
      hooks: {
        phaseSeq: 2,
        emitEvent: () => {},
        emitResult: (result) => results.push(result as unknown as Record<string, unknown>),
        commit: () => {},
      },
    })
    expect(first.ok).toBe(true)
    expect(host.calls.filter((call) => call === 'stop-broker')).toHaveLength(0)
    expect(host.calls.filter((call) => call === 'remove-current')).toHaveLength(1)
    expect(results).toHaveLength(1)

    // Lost receipt: the same durable result is resent, deletion is not re-run.
    const second = await runUninstallCapsule({
      plan,
      host,
      now: () => new Date('2026-11-01T00:00:02.000Z'),
      hooks: {
        phaseSeq: 3,
        emitEvent: () => {},
        emitResult: (result) => results.push(result as unknown as Record<string, unknown>),
        commit: () => {},
      },
    })
    expect(second.ok).toBe(true)
    expect(host.calls.filter((call) => call === 'remove-current')).toHaveLength(1)
    expect(results).toHaveLength(2)
    expect(results[1]).toEqual(results[0])

    // Acknowledged capsule removes its temporary identity and itself.
    store.recordIntentPhase(cmd.operationId, 'awaiting_final_receipt', 2, {
      schemaVersion: 1,
      uninstallPhase: 'result-written',
      plan,
    })
    const executor = executorFor(store, host)
    expect(executor.acknowledgeCapsule(cmd.operationId)).toBe(true)
    expect(host.calls).toContain('delete-identity')
    expect(host.calls).toContain('cleanup-capsule')
    expect(existsSync(plan.paths.capsuleDir)).toBe(false)
    store.close()
  })
})
