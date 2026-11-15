import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { readTxn, type TxnPhase } from '../src/txn'
import {
  BEHAVIOR,
  countEvents,
  ensureBuild,
  firstEvent,
  isAlive,
  killLingering,
  logHas,
  makeRoot,
  readEvents,
  readUpdateLog,
  removeRoot,
  setCurrent,
  sleep,
  startLauncher,
  waitFor,
  writeRelease,
  writeRollbackHook,
  writeTxnFile,
  type LauncherHandle,
  type LauncherOverrides,
} from './helpers'

let root: string
let handles: LauncherHandle[] = []

beforeAll(() => {
  ensureBuild()
})

beforeEach(() => {
  root = makeRoot().root
  handles = []
})

afterEach(async () => {
  for (const handle of handles) {
    await handle.stop().catch(() => undefined)
  }
  handles = []
  killLingering(root)
  removeRoot(root)
})

afterAll(() => {
  // Defensive: no test root is shared, nothing to do.
})

function launch(overrides: LauncherOverrides = {}): LauncherHandle {
  const handle = startLauncher(root, overrides)
  handles.push(handle)
  return handle
}

async function waitTxnPhase(phase: TxnPhase, timeoutMs = 8_000): Promise<void> {
  await waitFor(() => readTxn(root)?.phase === phase, `txn phase ${phase}`, timeoutMs)
}

function expectCurrent(ref: string): void {
  const target = realpathSync(path.join(root, 'current'))
  expect(path.relative(root, target)).toBe(ref)
}

function findLog(reasonFragment: string): Record<string, unknown> | undefined {
  return readUpdateLog(root).find((entry) => String(entry.reason ?? '').includes(reasonFragment))
}

describe('launcher transaction lifecycle', () => {
  it('forwards args after -- verbatim to the child', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndReportArgs)
    setCurrent(root, v1)
    const childArgs = ['run', '--tmux-socket', 'sh-test-socket', '--drain-ms', '1234']

    launch({ childArgs })
    await waitFor(
      () => firstEvent(root, 'v1', 'child_args') !== undefined,
      'child received passthrough args',
    )
    expect(firstEvent(root, 'v1', 'child_args')?.argv).toEqual(childArgs)
  })

  it('forwards the same args to the old version after a rollback', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndReportArgs)
    const v2 = writeRelease(root, 'v2', BEHAVIOR.neverReady)
    setCurrent(root, v2)
    writeTxnFile(root, {
      txnId: 'txn-args-rollback',
      from: v1,
      to: v2,
      phase: 'switched',
      gen: 1,
      startedAt: new Date().toISOString(),
    })
    const childArgs = ['run', '--tmux-socket', 'sh-test-socket', '--drain-ms', '1234']

    launch({ confirmMs: 300, childArgs })
    await waitTxnPhase('rolled_back')
    await waitFor(
      () => firstEvent(root, 'v1', 'child_args') !== undefined,
      'rollback target received passthrough args',
    )
    expect(firstEvent(root, 'v1', 'child_args')?.argv).toEqual(childArgs)
  })

  it('promotes a switched candidate to committed when ready{gen} matches', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    const v2 = writeRelease(root, 'v2', BEHAVIOR.readyAndStay)
    setCurrent(root, v2)
    writeTxnFile(root, {
      txnId: 'txn-commit',
      from: v1,
      to: v2,
      phase: 'switched',
      gen: 1,
      startedAt: new Date().toISOString(),
    })

    launch({ confirmMs: 1_000 })
    await waitTxnPhase('committed')

    const txn = readTxn(root)
    expect(txn?.from).toBe(v1)
    expect(txn?.to).toBe(v2)
    expectCurrent(v2)
    const start = firstEvent(root, 'v2', 'start')
    expect(start).toBeDefined()
    expect(start?.gen).toBe(txn?.gen)
    expect(logHas(root, 'committed')).toBe(true)
  })

  it('relaunches current after exit 75 and commits the new version', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.exit75AfterSwitch('releases/v1', 'releases/v2'))
    const v2 = writeRelease(root, 'v2', BEHAVIOR.readyAndStay)
    setCurrent(root, v1)

    launch({ confirmMs: 1_000 })
    await waitTxnPhase('committed')

    const txn = readTxn(root)
    expect(txn?.from).toBe(v1)
    expect(txn?.to).toBe(v2)
    expectCurrent(v2)
    expect(logHas(root, 'exit75')).toBe(true)
    expect(countEvents(root, 'v2', 'start')).toBeGreaterThanOrEqual(1)
  })

  it('rolls back on confirm timeout and kills the candidate', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    const v2 = writeRelease(root, 'v2', BEHAVIOR.neverReady)
    setCurrent(root, v2)
    writeTxnFile(root, {
      txnId: 'txn-timeout',
      from: v1,
      to: v2,
      phase: 'switched',
      gen: 1,
      startedAt: new Date().toISOString(),
    })

    launch({ confirmMs: 150, termGraceMs: 100 })
    await waitTxnPhase('rolled_back')

    const candidate = firstEvent(root, 'v2', 'start')
    expect(candidate).toBeDefined()
    await waitFor(() => !isAlive(candidate?.pid ?? 0), 'candidate killed')
    expectCurrent(v1)
    expect(logHas(root, 'confirm_timeout')).toBe(true)
    await waitFor(
      () => countEvents(root, 'v1', 'start') >= 1,
      'old version started after rollback',
    )
  })

  it('rolls back when the candidate exits before ready', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    const v2 = writeRelease(root, 'v2', BEHAVIOR.exitBeforeReady)
    setCurrent(root, v2)
    writeTxnFile(root, {
      txnId: 'txn-crash',
      from: v1,
      to: v2,
      phase: 'switched',
      gen: 1,
      startedAt: new Date().toISOString(),
    })

    launch({ confirmMs: 3_000 })
    await waitTxnPhase('rolled_back')

    expect(findLog('candidate_exited_before_ready')).toBeDefined()
    expectCurrent(v1)
    // rolled_back is persisted before the old release is spawned; wait for its start.
    await waitFor(() => countEvents(root, 'v1', 'start') >= 1, 'old release started')
  })

  it('halts without looping when the rollback target also fails before ready', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.exitBeforeReady)
    const v2 = writeRelease(root, 'v2', BEHAVIOR.exitBeforeReady)
    setCurrent(root, v2)
    writeTxnFile(root, {
      txnId: 'txn-double-fail',
      from: v1,
      to: v2,
      phase: 'switched',
      gen: 1,
      startedAt: new Date().toISOString(),
    })

    const handle = launch({ confirmMs: 3_000 })
    const exit = await handle.waitExit(8_000)
    expect(exit.code).toBe(78)

    const txn = readTxn(root)
    expect(txn?.phase).toBe('halted')
    expect(txn?.reason).toContain('rollback_target_failed')
    expect(logHas(root, 'halt')).toBe(true)
    expect(handle.stderr()).toContain('HALTED')
    expect(countEvents(root, 'v1', 'start')).toBe(1)
    await sleep(300)
    expect(countEvents(root, 'v1', 'start')).toBe(1)
  })

  it('halts when the rollback target is missing', async () => {
    const v2 = writeRelease(root, 'v2', BEHAVIOR.readyAndStay)
    setCurrent(root, v2)
    writeTxnFile(root, {
      txnId: 'txn-missing-from',
      from: 'releases/does-not-exist',
      to: v2,
      phase: 'rolling_back',
      gen: 3,
      startedAt: new Date().toISOString(),
    })

    const handle = launch()
    const exit = await handle.waitExit(8_000)
    expect(exit.code).toBe(78)
    const txn = readTxn(root)
    expect(txn?.phase).toBe('halted')
    expect(txn?.reason).toContain('from_missing')
    expect(countEvents(root, 'v2', 'start')).toBe(0)
  })

  it('ignores ready with a mismatched generation', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    const v2 = writeRelease(root, 'v2', BEHAVIOR.wrongGenReady)
    setCurrent(root, v2)
    writeTxnFile(root, {
      txnId: 'txn-wrong-gen',
      from: v1,
      to: v2,
      phase: 'switched',
      gen: 1,
      startedAt: new Date().toISOString(),
    })

    launch({ confirmMs: 150, termGraceMs: 100 })
    await waitTxnPhase('rolled_back')

    expect(logHas(root, 'ready_gen_mismatch')).toBe(true)
    expect(logHas(root, 'committed')).toBe(false)
    expectCurrent(v1)
  })

  it('restarts a crashed committed version with backoff and never rolls back', async () => {
    const v0 = writeRelease(root, 'v0', BEHAVIOR.readyAndStay)
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyThenExit(80))
    setCurrent(root, v1)
    writeTxnFile(root, {
      txnId: 'txn-crasher',
      from: v0,
      to: v1,
      phase: 'committed',
      gen: 1,
      startedAt: new Date().toISOString(),
    })

    launch({ backoffMs: 50, backoffMaxMs: 200 })
    await waitFor(
      () => countEvents(root, 'v1', 'start') >= 3,
      'committed version restarted at least twice',
    )

    const txn = readTxn(root)
    expect(txn?.phase).toBe('committed')
    expect(txn?.to).toBe(v1)
    expect(logHas(root, 'rollback_start')).toBe(false)
    expect(logHas(root, 'restart_scheduled')).toBe(true)
    expectCurrent(v1)
  })

  it('invokes the rollback hook from the from release', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    const v2 = writeRelease(root, 'v2', BEHAVIOR.neverReady)
    writeRollbackHook(root, v1, 'marker')
    setCurrent(root, v2)
    writeTxnFile(root, {
      txnId: 'txn-hook',
      from: v1,
      to: v2,
      phase: 'switched',
      gen: 1,
      startedAt: new Date().toISOString(),
    })

    launch({ confirmMs: 150, termGraceMs: 100 })
    await waitTxnPhase('rolled_back')

    const marker = JSON.parse(readFileSync(path.join(root, 'hook-invoked.json'), 'utf8')) as {
      txnId: string
      phase: TxnPhase
      from: string
      to: string
    }
    expect(marker.txnId).toBe('txn-hook')
    expect(marker.phase).toBe('rolling_back')
    expect(marker.from).toBe(v1)
    expect(marker.to).toBe(v2)
    expect(logHas(root, 'hook:marker_written')).toBe(true)
  })

  it('forwards SIGTERM to the child and exits cleanly', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    setCurrent(root, v1)

    const handle = launch()
    await waitFor(() => logHas(root, 'ready'), 'child ready')
    handle.proc.kill('SIGTERM')
    const exit = await handle.waitExit(5_000)
    expect(exit.code).toBe(0)
    await waitFor(() => countEvents(root, 'v1', 'sigterm') >= 1, 'child got SIGTERM')
    expect(logHas(root, 'shutdown_complete')).toBe(true)
  })

  it('forwards SIGHUP to the running child and keeps running', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    setCurrent(root, v1)

    const handle = launch()
    await waitFor(() => logHas(root, 'ready'), 'child ready')
    handle.proc.kill('SIGHUP')
    await waitFor(() => countEvents(root, 'v1', 'sighup') >= 1, 'child got SIGHUP')
    expect(logHas(root, 'signal_forward')).toBe(true)
    expect(handle.exited()).toBe(false)
    await handle.stop()
  })

  it('quarantines a corrupt transaction file and halts', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    setCurrent(root, v1)
    writeFileSync(path.join(root, 'state', 'update-txn.json'), '{ this is not json')

    const handle = launch()
    const exit = await handle.waitExit(5_000)
    expect(exit.code).toBe(78)
    expect(readTxn(root)?.phase).toBe('halted')
    expect(logHas(root, 'txn_quarantined')).toBe(true)
    expect(handle.stderr()).toContain('HALTED')
    expect(countEvents(root, 'v1', 'start')).toBe(0)
  })
})

describe('launcher resume after SIGKILL', () => {
  it('finishes at rolled_back when killed during prepared', async () => {
    const v1 = writeRelease(
      root,
      'v1',
      BEHAVIOR.prepareOnceThenStay('releases/v1', 'releases/v2'),
    )
    const v2 = writeRelease(root, 'v2', BEHAVIOR.readyAndStay)
    setCurrent(root, v1)

    const first = launch({ confirmMs: 1_000 })
    await waitFor(() => readTxn(root)?.phase === 'prepared', 'txn prepared')
    await first.killNow()

    launch({ confirmMs: 1_000 })
    await waitTxnPhase('rolled_back')
    expectCurrent(v1)
    expect(logHas(root, 'stale_child_kill')).toBe(true)
    expect(findLog('prepared_not_switched')).toBeDefined()
    await waitFor(
      () => countEvents(root, 'v1', 'start') >= 2,
      'old version started after resume rollback',
    )
    expect(countEvents(root, 'v2', 'start')).toBe(0)
  })

  it('finishes at committed when killed during switched', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.switchOnceThenStay('releases/v1', 'releases/v2'))
    const v2 = writeRelease(root, 'v2', BEHAVIOR.readyAndStay)
    setCurrent(root, v1)

    const first = launch({ confirmMs: 2_000 })
    await waitFor(() => readTxn(root)?.phase === 'switched', 'txn switched')
    await first.killNow()

    launch({ confirmMs: 2_000 })
    await waitTxnPhase('committed')
    expectCurrent(v2)
    expect(readTxn(root)?.to).toBe(v2)
    expect(logHas(root, 'stale_child_kill')).toBe(true)
  })

  it('re-enters confirmation and commits when killed during confirming', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    const v2 = writeRelease(root, 'v2', BEHAVIOR.readyDelayThenStay(700))
    setCurrent(root, v2)
    writeTxnFile(root, {
      txnId: 'txn-confirming-kill',
      from: v1,
      to: v2,
      phase: 'switched',
      gen: 1,
      startedAt: new Date().toISOString(),
    })

    const first = launch({ confirmMs: 3_000 })
    await waitFor(
      () => readTxn(root)?.phase === 'confirming' && countEvents(root, 'v2', 'start') >= 1,
      'confirming with candidate started',
    )
    await first.killNow()

    launch({ confirmMs: 3_000 })
    await waitTxnPhase('committed', 10_000)
    expectCurrent(v2)
    expect(countEvents(root, 'v2', 'start')).toBeGreaterThanOrEqual(2)
  })

  it('completes rolling_back when killed while the hook is running', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    const v2 = writeRelease(root, 'v2', BEHAVIOR.readyAndStay)
    writeRollbackHook(root, v1, 'block-once')
    setCurrent(root, v2)
    writeTxnFile(root, {
      txnId: 'txn-rolling-kill',
      from: v1,
      to: v2,
      phase: 'rolling_back',
      gen: 2,
      startedAt: new Date().toISOString(),
    })

    const first = launch({ hookTimeoutMs: 10_000 })
    await waitFor(
      () => existsSync(path.join(root, 'hook-block-once.flag')),
      'rollback hook blocked',
    )
    await first.killNow()

    launch({ hookTimeoutMs: 10_000 })
    await waitTxnPhase('rolled_back', 10_000)
    expectCurrent(v1)
    const calls = readFileSync(path.join(root, 'hook-calls.log'), 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
    expect(calls.length).toBeGreaterThanOrEqual(2)
    await waitFor(
      () => countEvents(root, 'v1', 'start') >= 1,
      'old version started after resumed rollback',
    )
  })
})

describe('event log', () => {
  it('records launcher lifecycle events as JSON lines', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    setCurrent(root, v1)
    writeTxnFile(root, {
      txnId: 'txn-log',
      from: null,
      to: v1,
      phase: 'committed',
      gen: 1,
      startedAt: new Date().toISOString(),
    })

    const handle = launch()
    await waitFor(() => countEvents(root, 'v1', 'start') === 1, 'v1 started')
    await waitFor(() => logHas(root, 'ready'), 'ready logged')
    await handle.stop()

    const entries = readUpdateLog(root)
    expect(entries.some((entry) => entry.event === 'launcher_start')).toBe(true)
    expect(entries.some((entry) => entry.event === 'spawn')).toBe(true)
    expect(entries.some((entry) => entry.event === 'ready')).toBe(true)
    expect(entries.every((entry) => typeof entry.ts === 'string')).toBe(true)
    expect(readEvents(root).length).toBeGreaterThan(0)
  })
})
