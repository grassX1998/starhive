import { spawn, type ChildProcess } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { childPidFilePath } from '../src/staleChild'
import { readTxn, type TxnPhase } from '../src/txn'
import {
  BEHAVIOR,
  cleanupRootProcesses,
  countEvents,
  ensureBuild,
  findLingeringRootPids,
  firstEvent,
  isAlive,
  logHas,
  makeRoot,
  readEvents,
  readUpdateLog,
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
let extras: ChildProcess[] = []
const fakeBins: string[] = []

function fakeDarwinIdentityBin(bootSec: string, lstart: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'starhive-launcher-fakebin-'))
  fakeBins.push(dir)
  writeFileSync(
    path.join(dir, 'sysctl'),
    `#!/bin/sh\nprintf '{ sec = ${bootSec}, usec = 0 } Wed Nov 20 10:00:00 2026\\n'\n`,
    { mode: 0o755 },
  )
  writeFileSync(path.join(dir, 'ps'), `#!/bin/sh\nprintf '%s\\n' '${lstart}'\n`, {
    mode: 0o755,
  })
  return dir
}

function darwinEnv(fakeBin: string): NodeJS.ProcessEnv {
  return {
    STARHIVE_LAUNCHER_PROC_PLATFORM: 'darwin',
    PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
  }
}

function writeChildPidFile(
  record: { pid: number; gen?: number; entry?: string; bootId?: string; pidStart?: string },
): void {
  writeFileSync(
    childPidFilePath(root),
    `${JSON.stringify({ gen: 1, entry: 'releases/v1/main.mjs', ...record })}\n`,
    { mode: 0o600 },
  )
}

function spawnSleeper(): ChildProcess {
  const child = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' })
  extras.push(child)
  return child
}

function pidOf(child: ChildProcess): number {
  if (child.pid === undefined) throw new Error('sleeper has no pid')
  return child.pid
}

beforeAll(() => {
  ensureBuild()
})

beforeEach(() => {
  root = makeRoot().root
  handles = []
  extras = []
})

afterEach(async () => {
  for (const handle of handles) {
    await handle.stop().catch(() => undefined)
  }
  handles = []
  const lingeringExtras: number[] = []
  for (const child of extras) {
    const pid = child.pid
    if (typeof pid !== 'number' || pid <= 0) continue
    if (process.platform !== 'win32') {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        // 非进程组长或已退出时回退单进程信号
      }
    }
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
    const deadline = Date.now() + 1_000
    while (isAlive(pid) && Date.now() < deadline) await sleep(20)
    if (isAlive(pid)) lingeringExtras.push(pid)
  }
  extras = []
  await cleanupRootProcesses(root)
  const lingering = findLingeringRootPids(root)
  rmSync(root, { recursive: true, force: true })
  while (fakeBins.length > 0) {
    const dir = fakeBins.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
  expect(lingeringExtras).toEqual([])
  expect(lingering).toEqual([])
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
    // 事务文件先于更新日志落盘，跨进程读取需等待日志追加完成
    await waitFor(() => logHas(root, 'committed'), 'committed event in update log')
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

  it('halts and reaps a hung rollback target after post_rollback confirmMs timeout', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.neverReady)
    const v2 = writeRelease(root, 'v2', BEHAVIOR.exitBeforeReady)
    setCurrent(root, v2)
    writeTxnFile(root, {
      txnId: 'txn-post-rollback-timeout',
      from: v1,
      to: v2,
      phase: 'switched',
      gen: 1,
      startedAt: new Date().toISOString(),
    })

    const handle = launch({ confirmMs: 150, termGraceMs: 100 })
    const exit = await handle.waitExit(8_000)
    expect(exit.code).toBe(78)

    const rollbackChild = firstEvent(root, 'v1', 'start')
    expect(rollbackChild).toBeDefined()
    await waitFor(() => !isAlive(rollbackChild?.pid ?? 0), 'hung rollback target killed')

    const txn = readTxn(root)
    expect(txn?.phase).toBe('halted')
    expect(txn?.reason).toBe('post_rollback_timeout')
    expect(logHas(root, 'post_rollback_timeout')).toBe(true)
    expect(logHas(root, 'halt')).toBe(true)
    expect(countEvents(root, 'v1', 'start')).toBe(1)
  })

  it('clears postRollbackTimer after rollback target becomes ready without killing normal process', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    const v2 = writeRelease(root, 'v2', BEHAVIOR.exitBeforeReady)
    setCurrent(root, v2)
    writeTxnFile(root, {
      txnId: 'txn-post-rollback-ready',
      from: v1,
      to: v2,
      phase: 'switched',
      gen: 1,
      startedAt: new Date().toISOString(),
    })

    const handle = launch({ confirmMs: 180, termGraceMs: 100 })
    await waitTxnPhase('rolled_back')
    await waitFor(() => logHas(root, 'rollback_target_ready'), 'rollback target ready')

    const rollbackChild = firstEvent(root, 'v1', 'start')
    expect(rollbackChild).toBeDefined()

    // 等待超过 confirmMs，确认定时器已被清除且不会误杀已切回 normal 的旧版本进程
    await sleep(400)
    expect(handle.exited()).toBe(false)
    expect(isAlive(rollbackChild?.pid ?? 0)).toBe(true)
    expect(readTxn(root)?.phase).toBe('rolled_back')
    expect(logHas(root, 'post_rollback_timeout')).toBe(false)
    expect(logHas(root, 'halt')).toBe(false)
    await handle.stop()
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

    const handle = launch({ termGraceMs: 3_000 })
    await waitFor(() => logHas(root, 'ready'), 'child ready')
    handle.proc.kill('SIGTERM')
    const exit = await handle.waitExit(5_000)
    expect(exit.code).toBe(0)
    await waitFor(() => countEvents(root, 'v1', 'sigterm') >= 1, 'child got SIGTERM')
    expect(logHas(root, 'shutdown_complete')).toBe(true)
    expect(logHas(root, 'child_sigkill')).toBe(false)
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
    await waitFor(
      () =>
        readTxn(root)?.phase === 'prepared' &&
        existsSync(childPidFilePath(root)) &&
        logHas(root, 'spawn'),
      'txn prepared with child pid persisted',
    )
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
    await waitFor(
      () =>
        readTxn(root)?.phase === 'switched' &&
        existsSync(childPidFilePath(root)) &&
        logHas(root, 'spawn'),
      'txn switched with child pid persisted',
    )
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
      () =>
        readTxn(root)?.phase === 'confirming' &&
        countEvents(root, 'v2', 'start') >= 1 &&
        existsSync(childPidFilePath(root)) &&
        logHas(root, 'spawn'),
      'confirming with candidate started and child pid persisted',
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

describe('launcher halted exit codes', () => {
  it('keeps exiting 78 under systemd when resuming a halted transaction', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    setCurrent(root, v1)
    writeTxnFile(root, {
      txnId: 'txn-halted-systemd',
      from: null,
      to: null,
      phase: 'halted',
      gen: 1,
      startedAt: new Date().toISOString(),
      reason: 'manual',
    })

    const handle = launch({ env: { STARHIVE_SUPERVISOR: 'systemd' } })
    const exit = await handle.waitExit(8_000)
    expect(exit.code).toBe(78)
    expect(readTxn(root)?.phase).toBe('halted')
    expect(countEvents(root, 'v1', 'start')).toBe(0)
  })

  it('exits 0 under launchd when entering halted so KeepAlive does not loop', async () => {
    const v2 = writeRelease(root, 'v2', BEHAVIOR.readyAndStay)
    setCurrent(root, v2)
    writeTxnFile(root, {
      txnId: 'txn-halt-launchd',
      from: 'releases/does-not-exist',
      to: v2,
      phase: 'rolling_back',
      gen: 2,
      startedAt: new Date().toISOString(),
    })

    const handle = launch({ env: { STARHIVE_SUPERVISOR: 'launchd' } })
    const exit = await handle.waitExit(8_000)
    expect(exit.code).toBe(0)
    const txn = readTxn(root)
    expect(txn?.phase).toBe('halted')
    expect(txn?.reason).toContain('from_missing')
    expect(handle.stderr()).toContain('HALTED')
    expect(logHas(root, 'halt')).toBe(true)
    expect(countEvents(root, 'v2', 'start')).toBe(0)
  })

  it('exits 0 under launchd when resuming a halted transaction', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    setCurrent(root, v1)
    writeTxnFile(root, {
      txnId: 'txn-halted-launchd',
      from: null,
      to: null,
      phase: 'halted',
      gen: 1,
      startedAt: new Date().toISOString(),
      reason: 'manual',
    })

    const handle = launch({ env: { STARHIVE_SUPERVISOR: 'launchd' } })
    const exit = await handle.waitExit(8_000)
    expect(exit.code).toBe(0)
    expect(logHas(root, 'halt_resume')).toBe(true)
    expect(countEvents(root, 'v1', 'start')).toBe(0)
  })
})

describe('darwin stale child identity', () => {
  it('waits without signalling or spawning when the stale identity is unknown', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    setCurrent(root, v1)
    const sleeper = spawnSleeper()
    writeChildPidFile({ pid: pidOf(sleeper) })

    const fakeBin = fakeDarwinIdentityBin('123', 'Wed Jan  1 00:00:00 2020')
    launch({ env: darwinEnv(fakeBin) })

    await sleep(500)
    expect(isAlive(pidOf(sleeper))).toBe(true)
    expect(countEvents(root, 'v1', 'start')).toBe(0)
    expect(logHas(root, 'stale_child_unknown_identity')).toBe(true)
  })

  it('clears a mismatched identity without killing the process, then starts', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    setCurrent(root, v1)
    const sleeper = spawnSleeper()
    writeChildPidFile({
      pid: pidOf(sleeper),
      bootId: '123',
      pidStart: 'Wed Jan  1 00:00:00 2020',
    })

    const fakeBin = fakeDarwinIdentityBin('123', 'Thu Jan  2 00:00:00 2020')
    launch({ env: darwinEnv(fakeBin) })

    await waitFor(() => countEvents(root, 'v1', 'start') >= 1, 'current version started')
    expect(isAlive(pidOf(sleeper))).toBe(true)
    expect(findLog('pid_start_mismatch')).toBeDefined()
  })

  it('clears the record when the boot id no longer matches', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    setCurrent(root, v1)
    const sleeper = spawnSleeper()
    writeChildPidFile({
      pid: pidOf(sleeper),
      bootId: '999',
      pidStart: 'Wed Jan  1 00:00:00 2020',
    })

    const fakeBin = fakeDarwinIdentityBin('123', 'Wed Jan  1 00:00:00 2020')
    launch({ env: darwinEnv(fakeBin) })

    await waitFor(() => countEvents(root, 'v1', 'start') >= 1, 'current version started')
    expect(isAlive(pidOf(sleeper))).toBe(true)
    expect(findLog('boot_mismatch')).toBeDefined()
  })

  it('kills the stale child when boot id and process start time both match', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    setCurrent(root, v1)
    const sleeper = spawnSleeper()
    writeChildPidFile({
      pid: pidOf(sleeper),
      bootId: '123',
      pidStart: 'Wed Jan  1 00:00:00 2020',
    })

    const fakeBin = fakeDarwinIdentityBin('123', 'Wed Jan  1 00:00:00 2020')
    launch({ env: darwinEnv(fakeBin) })

    await waitFor(() => !isAlive(pidOf(sleeper)), 'stale child killed')
    await waitFor(() => countEvents(root, 'v1', 'start') >= 1, 'current version started')
    expect(logHas(root, 'stale_child_kill')).toBe(true)
  })
})

describe('launcher restart after an install repair touched current', () => {
  it('relinks to the candidate when confirming resumes and current points at the old release', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    const v2 = writeRelease(root, 'v2', BEHAVIOR.readyAndStay)
    // 修复安装把 current 切回了旧版本，但事务仍处于 confirming(to=v2)。
    setCurrent(root, v1)
    writeTxnFile(root, {
      txnId: 'txn-confirm-repair',
      from: v1,
      to: v2,
      phase: 'confirming',
      gen: 3,
      startedAt: new Date().toISOString(),
    })

    launch({ confirmMs: 1_000 })
    await waitTxnPhase('committed')
    expectCurrent(v2)
    expect(readTxn(root)?.to).toBe(v2)
    expect(countEvents(root, 'v2', 'start')).toBeGreaterThanOrEqual(1)
  })

  it('finishes the rollback even when current was switched to the candidate', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    const v2 = writeRelease(root, 'v2', BEHAVIOR.readyAndStay)
    // 修复安装把 current 切到了候选版本，但事务仍处于 rolling_back(from=v1)。
    setCurrent(root, v2)
    writeTxnFile(root, {
      txnId: 'txn-rolling-repair',
      from: v1,
      to: v2,
      phase: 'rolling_back',
      gen: 4,
      startedAt: new Date().toISOString(),
    })

    launch()
    await waitTxnPhase('rolled_back')
    expectCurrent(v1)
    await waitFor(() => countEvents(root, 'v1', 'start') >= 1, 'old version started')
  })

  it('waits for in-flight rollback hook on shutdown and skips spawning post_rollback child', async () => {
    const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    const v2 = writeRelease(root, 'v2', BEHAVIOR.exitBeforeReady)
    writeFileSync(
      path.join(root, v2, 'rollback-hook.mjs'),
      `import fs from 'node:fs'
import path from 'node:path'
export default async function onRollback(ctx) {
  fs.writeFileSync(path.join(ctx.root, 'hook-started.flag'), 'started')
  await new Promise((r) => setTimeout(r, 250))
  fs.writeFileSync(path.join(ctx.root, 'hook-finished.flag'), 'finished')
}
`,
    )
    setCurrent(root, v2)
    writeTxnFile(root, {
      txnId: 'txn-shutdown-during-rollback',
      from: v1,
      to: v2,
      phase: 'confirming',
      gen: 5,
      startedAt: new Date().toISOString(),
    })

    const handle = launch({ confirmMs: 2_000, hookTimeoutMs: 5_000 })
    await waitFor(() => existsSync(path.join(root, 'hook-started.flag')), 'rollback hook started')

    // Send SIGTERM while rollback hook is still running
    handle.proc.kill('SIGTERM')
    const exit = await handle.waitExit(5_000)

    expect(exit.code).toBe(0)
    expect(existsSync(path.join(root, 'hook-finished.flag'))).toBe(true)
    expect(readTxn(root)?.phase).toBe('rolled_back')
    expectCurrent(v1)
    expect(logHas(root, 'rollback_spawn_skipped_shutdown')).toBe(true)
    expect(countEvents(root, 'v1', 'start')).toBe(0)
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
