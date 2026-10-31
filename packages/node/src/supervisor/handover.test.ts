/**
 * Supervisor handover fault matrix (gateway-plan §7.4/§13, oracle major-2).
 *
 * The helper is a fixed state machine over a durable journal. These tests
 * inject every side effect so failures are deterministic: restart failure,
 * new-supervisor timeout, a helper killed between switch and confirm, and a
 * hard reboot where boot.sh falls back to the old release.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  HANDOVER_JOURNAL_FILE,
  createSupervisorHandoverPort,
  handoverJournalPath,
  handoverLaunchState,
  parseHandoverJournal,
  readHandoverJournal,
  reconcileHandoverOnStartup,
  renderHandoverHelperScript,
  rollbackLaunchState,
  runHandover,
  writeHandoverJournal,
  type HandoverHost,
  type HandoverJournal,
} from './handover.js'
import { readLaunchState, writeLaunchState } from './launch-state.js'

const OLD = '1'.repeat(64)
const NEW = '2'.repeat(64)
const OPERATION = `op_${'a'.repeat(32)}`

let root: string
let launchStatePath: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'starhive-handover-'))
  launchStatePath = join(root, 'launch-state')
  writeLaunchState(launchStatePath, {
    schemaVersion: '1',
    candidateDigest: OLD,
    lastGoodDigest: OLD,
    operationId: 'initial-install',
  })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function journal(overrides: Partial<HandoverJournal> = {}): HandoverJournal {
  const now = new Date().toISOString()
  return {
    schemaVersion: 1,
    operationId: OPERATION,
    oldDigest: OLD,
    newDigest: NEW,
    startTimeoutMs: 1_000,
    phase: 'prepared',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

type WaitResult = 'confirmed' | 'timeout' | 'failed'

class ReplayHost implements HandoverHost {
  restarts = 0
  switchCalls = 0
  restoreCalls = 0
  restartResults: boolean[] = []
  waitResult: WaitResult = 'confirmed'
  current: HandoverJournal | undefined

  constructor(initial: HandoverJournal) {
    this.current = initial
  }

  now(): Date {
    return new Date()
  }
  readJournal(): HandoverJournal | undefined {
    return this.current
  }
  writeJournal(value: HandoverJournal): void {
    this.current = { ...value }
    writeHandoverJournal(root, value)
  }
  switchCurrent(value: HandoverJournal): void {
    this.switchCalls += 1
    writeLaunchState(launchStatePath, handoverLaunchState(value))
    this.current = { ...value }
  }
  restoreCurrent(value: HandoverJournal): void {
    this.restoreCalls += 1
    writeLaunchState(launchStatePath, rollbackLaunchState(value))
    this.current = { ...value }
  }
  async restartMainUnit(): Promise<{ ok: boolean; error?: string }> {
    this.restarts += 1
    const ok = this.restartResults.shift() ?? true
    return ok ? { ok: true } : { ok: false, error: 'systemctl exited with 1' }
  }
  async waitForConfirmation(): Promise<WaitResult> {
    if (this.waitResult === 'confirmed' && this.current !== undefined) {
      this.current = {
        ...this.current,
        phase: 'confirmed',
        confirmedAt: new Date().toISOString(),
      }
      writeHandoverJournal(root, this.current)
    }
    return this.waitResult
  }
}

describe('handover state machine', () => {
  it('switches launch-state, restarts the main unit once and accepts the confirmation', async () => {
    const host = new ReplayHost(journal())
    const outcome = await runHandover(host)

    expect(outcome.phase).toBe('confirmed')
    expect(host.switchCalls).toBe(1)
    expect(host.restarts).toBe(1)
    expect(host.restoreCalls).toBe(0)
    expect(readLaunchState(launchStatePath)).toEqual({
      schemaVersion: '1',
      candidateDigest: NEW,
      lastGoodDigest: OLD,
      operationId: OPERATION,
    })
    expect(readHandoverJournal(root)?.phase).toBe('confirmed')
  })

  it('restores the old supervisor exactly once when the new one never confirms', async () => {
    const host = new ReplayHost(journal())
    host.waitResult = 'timeout'
    const outcome = await runHandover(host)

    expect(outcome.phase).toBe('rolled-back')
    expect(host.restoreCalls).toBe(1)
    expect(host.restarts).toBe(2)
    expect(readLaunchState(launchStatePath)).toEqual({
      schemaVersion: '1',
      candidateDigest: OLD,
      lastGoodDigest: OLD,
      operationId: OPERATION,
    })
    expect(readHandoverJournal(root)?.phase).toBe('rolled-back')
    expect(readHandoverJournal(root)?.failure).toContain('did not confirm')

    // A rerun (helper crash/re-exec) must not roll back or restart again.
    const rerun = await runHandover(host)
    expect(rerun.phase).toBe('rolled-back')
    expect(host.restoreCalls).toBe(1)
    expect(host.restarts).toBe(2)
  })

  it('rolls back once when the main unit restart itself fails', async () => {
    const host = new ReplayHost(journal())
    host.restartResults = [false, true]
    const outcome = await runHandover(host)

    expect(outcome.phase).toBe('rolled-back')
    expect(host.restoreCalls).toBe(1)
    expect(host.restarts).toBe(2)
  })

  it('completes a helper killed after the switch when the new supervisor starts', async () => {
    writeHandoverJournal(root, journal({ phase: 'switched' }))
    writeLaunchState(launchStatePath, {
      schemaVersion: '1',
      candidateDigest: NEW,
      lastGoodDigest: OLD,
      operationId: OPERATION,
    })

    expect(
      reconcileHandoverOnStartup({
        supervisorRoot: root,
        launchStatePath,
        runningDigest: NEW,
      }),
    ).toBe('confirmed')
    expect(readHandoverJournal(root)?.phase).toBe('confirmed')
    expect(readLaunchState(launchStatePath).candidateDigest).toBe(NEW)
  })

  it('finishes a hard-reboot fallback by restoring the old launch-state', () => {
    writeHandoverJournal(root, journal({ phase: 'switched' }))
    writeLaunchState(launchStatePath, {
      schemaVersion: '1',
      candidateDigest: NEW,
      lastGoodDigest: OLD,
      operationId: OPERATION,
    })

    expect(
      reconcileHandoverOnStartup({
        supervisorRoot: root,
        launchStatePath,
        runningDigest: OLD,
      }),
    ).toBe('rolled-back')
    expect(readHandoverJournal(root)?.phase).toBe('rolled-back')
    expect(readLaunchState(launchStatePath)).toEqual({
      schemaVersion: '1',
      candidateDigest: OLD,
      lastGoodDigest: OLD,
      operationId: OPERATION,
    })
  })

  it('leaves an unrelated running release alone', () => {
    writeHandoverJournal(root, journal({ phase: 'switched' }))
    expect(
      reconcileHandoverOnStartup({
        supervisorRoot: root,
        launchStatePath,
        runningDigest: '3'.repeat(64),
      }),
    ).toBe('none')
    expect(readHandoverJournal(root)?.phase).toBe('switched')
  })
})

describe('handover journal strictness and helper', () => {
  it('rejects malformed journals and unknown fields', () => {
    expect(() => parseHandoverJournal({})).toThrow(/malformed/)
    expect(() =>
      parseHandoverJournal({
        ...journal(),
        oldDigest: 'not-a-digest',
      }),
    ).toThrow(/malformed/)
    expect(() =>
      parseHandoverJournal({ ...journal(), extra: 'field' }),
    ).toThrow(/unknown field/)
    expect(() =>
      parseHandoverJournal({ ...journal(), phase: 'running' }),
    ).toThrow(/malformed/)
  })

  it('renders a fixed helper with no argv or dynamic command input', () => {
    const script = renderHandoverHelperScript({
      journalPath: join(root, HANDOVER_JOURNAL_FILE),
      launchStatePath,
      unitName: 'starhive-broker.service',
    })
    expect(script).toContain('starhive-broker.service')
    expect(script).toContain('node:child_process')
    expect(script).toContain("'--user', 'restart', UNIT")
    expect(script).not.toContain('process.argv')
    expect(script).not.toContain('STARHIVE_')
  })

  it('exposes a test seam that never switches or restarts by itself', async () => {
    const host = new ReplayHost(journal())
    writeHandoverJournal(root, host.current as HandoverJournal)
    const port = createSupervisorHandoverPort({
      supervisorRoot: root,
      launchStatePath,
      startHelper: () => ({ ok: true }),
    })
    expect(port.read()?.operationId).toBe(OPERATION)
    expect(port.startHelper(host.current as HandoverJournal).ok).toBe(true)
    expect(existsSync(join(root, HANDOVER_JOURNAL_FILE))).toBe(true)
    expect(readLaunchState(launchStatePath).candidateDigest).toBe(OLD)
    await runHandover(host)
  })
})
