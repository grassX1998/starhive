import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import path from 'node:path'

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { DEFAULT_EXIT_GRACE_MS, parseArgs, USAGE } from '../src/cli'
import { SwitchExitWatch, type WatchedChild } from '../src/exitWatch'
import { childPidFilePath, clearChildPid, writeChildPid } from '../src/staleChild'
import { notifyExiting, readTxn, type UpdateTxn } from '../src/txn'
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
  readUpdateLog,
  setCurrent,
  sleep,
  startLauncher,
  waitFor,
  writeRelease,
  writeTxnFile,
  type LauncherHandle,
} from './helpers'

describe('cli & txn exit watchdog contracts', () => {
  it('parses --exit-grace-ms with default 15000ms and documents it in USAGE', () => {
    expect(DEFAULT_EXIT_GRACE_MS).toBe(15_000)
    expect(USAGE).toContain('--exit-grace-ms')
    expect(parseArgs(['--root', '/tmp/sh']).exitGraceMs).toBe(15_000)
    expect(parseArgs(['--root', '/tmp/sh', '--exit-grace-ms', '2500']).exitGraceMs).toBe(2_500)
  })

  it('notifyExiting sends IPC payload when connected and returns false safely otherwise', () => {
    const origSend = process.send
    const origConnected = Object.getOwnPropertyDescriptor(process, 'connected')
    const restore = (): void => {
      if (origSend === undefined) Reflect.deleteProperty(process, 'send')
      else process.send = origSend
      if (origConnected !== undefined) Object.defineProperty(process, 'connected', origConnected)
      else Reflect.deleteProperty(process, 'connected')
    }
    try {
      const sent: unknown[] = []
      Object.defineProperty(process, 'connected', { value: true, configurable: true })
      process.send = ((msg: unknown) => {
        sent.push(msg)
        return true
      }) as typeof process.send

      expect(notifyExiting(3, 75, 'upd-1')).toBe(true)
      expect(notifyExiting(4, 1)).toBe(true)
      expect(sent).toEqual([
        { type: 'exiting', gen: 3, code: 75, txnId: 'upd-1' },
        { type: 'exiting', gen: 4, code: 1 },
      ])

      process.send = (() => {
        throw new Error('ipc broken')
      }) as typeof process.send
      expect(notifyExiting(5, 75)).toBe(false)

      Object.defineProperty(process, 'connected', { value: false, configurable: true })
      expect(notifyExiting(5, 75)).toBe(false)
    } finally {
      restore()
    }
  })
})

describe('SwitchExitWatch unit contracts', () => {
  let root: string

  beforeEach(() => {
    root = makeRoot().root
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(root, { recursive: true, force: true })
  })

  it('handles unreaped SIGKILL (2s timeout) by logging warn, calling beginConfirm, and preserving new PID file on late exit', async () => {
    vi.useFakeTimers()
    let nowMs = 1_000_000
    const txn: UpdateTxn = {
      txnId: 'txn-unreaped',
      from: 'releases/v1',
      to: 'releases/v2',
      phase: 'switched',
      gen: 7,
      startedAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    }
    const oldState: WatchedChild = {
      pid: 41001,
      gen: 7,
      entry: path.join(root, 'releases/v1/main.mjs'),
      exited: false,
      suppressed: false,
      exitCode: null,
      signal: null,
    }
    const newState: WatchedChild = {
      pid: 42002,
      gen: 8,
      entry: path.join(root, 'releases/v2/main.mjs'),
      exited: false,
      suppressed: false,
      exitCode: null,
      signal: null,
    }
    writeChildPid(root, oldState)

    let currentChild: WatchedChild | null = oldState
    const kills: Array<{ pid: number; signal: NodeJS.Signals }> = []
    const logs: Array<{ event: string; fields: Record<string, unknown> | undefined }> = []
    const warns: string[] = []
    const confirmed: UpdateTxn[] = []

    const watch = new SwitchExitWatch<WatchedChild>({
      root,
      exitGraceMs: 500,
      reapWaitMs: 2_000,
      reapPollMs: 25,
      now: () => nowMs,
      getMode: () => 'normal',
      getCurrentChild: () => currentChild,
      isShuttingDown: () => false,
      readTxn: () => txn,
      beginConfirm: nextTxn => {
        confirmed.push(nextTxn)
        currentChild = newState
        writeChildPid(root, newState)
      },
      scheduleRestart: () => undefined,
      log: (event, fields) => logs.push({ event, fields }),
      warn: msg => warns.push(msg),
      onError: err => { throw err },
      killGroupImpl: (pid, signal) => {
        kills.push({ pid, signal })
        // 模拟 macOS U / Linux D 态内核阻塞：不置 oldState.exited = true
      },
      sleepImpl: async ms => {
        nowMs += ms
        await Promise.resolve()
      },
    })

    watch.onExitingMessage(oldState, { gen: 7, code: 75, txnId: 'txn-unreaped' })
    // 再次收到 disconnect 不应重置已 armed 定时器
    watch.onChildDisconnect(oldState)

    await vi.advanceTimersByTimeAsync(500)

    expect(oldState.suppressed).toBe(true)
    expect(kills).toEqual([{ pid: 41001, signal: 'SIGKILL' }])
    expect(confirmed).toEqual([txn])
    expect(logs.some(e => e.event === 'switch_exit_timeout')).toBe(true)
    const unreaped = logs.find(e => e.event === 'switch_exit_sigkill_unreaped')
    expect(unreaped?.fields).toMatchObject({ pid: 41001, gen: 7, txnId: 'txn-unreaped' })
    expect(warns.some(w => w.includes('41001') && w.includes('txn-unreaped'))).toBe(true)

    // 模拟旧进程迟到 exit：因 suppressed=true 被忽略，且 clearChildPid 按 PID 比对不误删新 PID 文件
    oldState.exited = true
    clearChildPid(root, oldState.pid)
    expect(existsSync(childPidFilePath(root))).toBe(true)
    const pidRecord = JSON.parse(readFileSync(childPidFilePath(root), 'utf8')) as { pid: number }
    expect(pidRecord.pid).toBe(42002)
    expect(currentChild).toBe(newState)
  })

  it('disk poll skips readTxn when statSync mtimeMs is unchanged and triggers immediately when updatedAt + exitGraceMs elapsed', async () => {
    vi.useFakeTimers()
    const nowMs = 2_000_000
    let mtimeMs = 1_990_000
    let diskTxn: UpdateTxn = {
      txnId: 'txn-committed',
      from: 'releases/v0',
      to: 'releases/v1',
      phase: 'committed',
      gen: 2,
      startedAt: new Date(nowMs - 30_000).toISOString(),
      updatedAt: new Date(nowMs - 30_000).toISOString(),
    }
    const state: WatchedChild = {
      pid: 43001,
      gen: 2,
      entry: path.join(root, 'releases/v1/main.mjs'),
      exited: false,
      suppressed: false,
      exitCode: null,
      signal: null,
    }
    let readCount = 0
    const kills: NodeJS.Signals[] = []
    const confirmed: string[] = []

    const watch = new SwitchExitWatch<WatchedChild>({
      root,
      exitGraceMs: 5_000,
      pollIntervalMs: 1_000,
      reapWaitMs: 50,
      reapPollMs: 10,
      now: () => nowMs,
      statSyncImpl: () => ({ mtimeMs }),
      getMode: () => 'normal',
      getCurrentChild: () => state,
      isShuttingDown: () => false,
      readTxn: () => {
        readCount += 1
        return diskTxn
      },
      beginConfirm: txn => confirmed.push(txn.txnId),
      scheduleRestart: () => undefined,
      log: () => undefined,
      warn: () => undefined,
      onError: err => { throw err },
      killGroupImpl: (_pid, signal) => {
        kills.push(signal)
        state.exited = true
      },
      sleepImpl: async () => undefined,
    })

    watch.startNormalPoll(state)
    await vi.advanceTimersByTimeAsync(3_100)
    // mtime 未变：仅首轮读一次 committed，后续 2 次巡检 0 次 readTxn，且绝不触发强杀
    expect(readCount).toBe(1)
    expect(kills).toEqual([])

    // 模拟旧版 broker 写入 phase=switched（updatedAt 已超过 exitGraceMs），立即触发强杀
    mtimeMs = 2_000_000
    diskTxn = {
      txnId: 'txn-old-broker-switched',
      from: 'releases/v1',
      to: 'releases/v2',
      phase: 'switched',
      gen: 2,
      startedAt: new Date(nowMs - 10_000).toISOString(),
      updatedAt: new Date(nowMs - 6_000).toISOString(),
    }
    await vi.advanceTimersByTimeAsync(1_000)
    expect(readCount).toBe(3) // 1 (committed) + 1 (poll read) + 1 (timeout verify)
    expect(kills).toEqual(['SIGKILL'])
    expect(confirmed).toEqual(['txn-old-broker-switched'])
    watch.clear()
  })
})

describe('launcher switch-exit watchdog runtime e2e', () => {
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
    for (const handle of handles.splice(0)) {
      await handle.stop().catch(() => undefined)
    }
    await cleanupRootProcesses(root)
    const lingering = findLingeringRootPids(root)
    rmSync(root, { recursive: true, force: true })
    expect(lingering).toEqual([])
  })

  function expectCurrent(ref: string): void {
    const target = realpathSync(path.join(root, 'current'))
    expect(path.relative(root, target)).toBe(ref)
  }

  it('SIGKILLs hung child after exiting IPC + exitGraceMs and commits new version without sending SIGTERM', async () => {
    const v1 = writeRelease(
      root,
      'v1',
      `process.removeAllListeners('SIGTERM')
process.on('SIGTERM', () => { event('unexpected_sigterm') })
setTimeout(() => { ready(); event('ready_sent') }, 10)
setTimeout(() => {
  txnLib.prepareSwitch({ root, from: 'releases/v1', to: 'releases/v2', txnId: 'txn-ipc-hang', gen })
  txnLib.switchCurrent({ root, from: 'releases/v1', to: 'releases/v2', txnId: 'txn-ipc-hang', gen })
  txnLib.notifyExiting(gen, 75, 'txn-ipc-hang')
  event('exiting_ipc_hung')
}, 50)
setInterval(() => {}, 1000)
`,
    )
    const v2 = writeRelease(root, 'v2', BEHAVIOR.readyAndStay)
    setCurrent(root, v1)

    const handle = startLauncher(root, { confirmMs: 1_500, exitGraceMs: 200 })
    handles.push(handle)

    await waitFor(() => readTxn(root)?.phase === 'committed', 'committed after exiting IPC SIGKILL')
    const oldStart = firstEvent(root, 'v1', 'start')
    expect(oldStart).toBeDefined()
    await waitFor(() => !isAlive(oldStart?.pid ?? 0), 'old hung v1 reaped')
    expectCurrent(v2)
    expect(countEvents(root, 'v1', 'unexpected_sigterm')).toBe(0)
    expect(logHas(root, 'child_exiting')).toBe(true)
    expect(logHas(root, 'switch_exit_timeout')).toBe(true)
    expect(logHas(root, 'switch_exit_sigkill_reaped')).toBe(true)
    expect(countEvents(root, 'v2', 'ready_sent')).toBeGreaterThanOrEqual(1)
  })

  it('SIGKILLs hung legacy child (no exiting IPC) via disk txn poll and commits new version', async () => {
    const v1 = writeRelease(
      root,
      'v1',
      `setTimeout(() => { ready(); event('ready_sent') }, 10)
setTimeout(() => {
  txnLib.prepareSwitch({ root, from: 'releases/v1', to: 'releases/v2', txnId: 'txn-disk-hang', gen })
  txnLib.switchCurrent({ root, from: 'releases/v1', to: 'releases/v2', txnId: 'txn-disk-hang', gen })
  event('switched_no_ipc')
}, 50)
setInterval(() => {}, 1000)
`,
    )
    const v2 = writeRelease(root, 'v2', BEHAVIOR.readyAndStay)
    setCurrent(root, v1)

    const handle = startLauncher(root, {
      confirmMs: 1_500,
      exitGraceMs: 150,
      env: { STARHIVE_LAUNCHER_TXN_POLL_MS: '60' },
    })
    handles.push(handle)

    await waitFor(() => readTxn(root)?.phase === 'committed', 'committed via disk poll SIGKILL')
    expectCurrent(v2)
    const armed = readUpdateLog(root).find(e => e.event === 'switch_exit_watch_armed')
    expect(armed?.trigger).toBe('disk_poll')
    expect(logHas(root, 'switch_exit_timeout')).toBe(true)
    expect(logHas(root, 'switch_exit_sigkill_reaped')).toBe(true)
  })

  it('SIGKILLs hung child when IPC disconnects after phase=switched and commits new version', async () => {
    const v1 = writeRelease(
      root,
      'v1',
      `setTimeout(() => { ready(); event('ready_sent') }, 10)
setTimeout(() => {
  txnLib.prepareSwitch({ root, from: 'releases/v1', to: 'releases/v2', txnId: 'txn-disc-hang', gen })
  txnLib.switchCurrent({ root, from: 'releases/v1', to: 'releases/v2', txnId: 'txn-disc-hang', gen })
  event('switched_disconnect')
  process.disconnect?.()
}, 50)
setInterval(() => {}, 1000)
`,
    )
    const v2 = writeRelease(root, 'v2', BEHAVIOR.readyAndStay)
    setCurrent(root, v1)

    // 使用默认 5s 磁盘巡检，确保是由 ipc_disconnect 而非 disk_poll 触发
    const handle = startLauncher(root, { confirmMs: 1_500, exitGraceMs: 180 })
    handles.push(handle)

    await waitFor(() => readTxn(root)?.phase === 'committed', 'committed via disconnect SIGKILL')
    expectCurrent(v2)
    const armed = readUpdateLog(root).find(e => e.event === 'switch_exit_watch_armed')
    expect(armed?.trigger).toBe('ipc_disconnect')
    expect(logHas(root, 'switch_exit_timeout')).toBe(true)
  })

  it.each(['no_txn', 'committed'] as const)(
    'never falsely kills a healthy normal child when state is %s',
    async scenario => {
      const v1 = writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
      setCurrent(root, v1)
      if (scenario === 'committed') {
        writeTxnFile(root, {
          txnId: 'txn-normal-ok',
          from: null,
          to: v1,
          phase: 'committed',
          gen: 1,
          startedAt: new Date().toISOString(),
        })
      }

      const handle = startLauncher(root, {
        exitGraceMs: 100,
        env: { STARHIVE_LAUNCHER_TXN_POLL_MS: '40' },
      })
      handles.push(handle)

      await waitFor(() => logHas(root, 'ready'), 'normal child ready')
      const initial = firstEvent(root, 'v1', 'start')
      expect(initial).toBeDefined()

      await sleep(350)
      expect(handle.exited()).toBe(false)
      expect(isAlive(initial?.pid ?? 0)).toBe(true)
      expect(countEvents(root, 'v1', 'start')).toBe(1)
      expect(logHas(root, 'switch_exit_watch_armed')).toBe(false)
      expect(logHas(root, 'switch_exit_timeout')).toBe(false)
    },
  )
})
