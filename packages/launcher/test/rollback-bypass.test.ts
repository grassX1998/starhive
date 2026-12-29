import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  getCurrentRef,
  prepareSwitch,
  readTxn,
  sameRelease,
  stateDir,
  switchCurrent,
  TxnInProgressError,
  writeTxn,
  type TxnPhase,
} from '../src/txn'
import {
  BEHAVIOR,
  cleanupRootProcesses,
  countEvents,
  ensureBuild,
  findLingeringRootPids,
  logHas,
  makeRoot,
  setCurrent,
  startLauncher,
  waitFor,
  writeRelease,
  writeTxnFile,
  type LauncherHandle,
} from './helpers'

ensureBuild()

describe('launcher rollback bypass & txn safety', () => {
  let root: string
  const handles: LauncherHandle[] = []

  beforeEach(() => {
    root = makeRoot().root
  })

  afterEach(async () => {
    for (const handle of handles.splice(0)) {
      await handle.stop().catch(() => undefined)
    }
    try {
      chmodSync(stateDir(root), 0o755)
    } catch {
      // ignore
    }
    await cleanupRootProcesses(root)
    const lingering = findLingeringRootPids(root)
    rmSync(root, { recursive: true, force: true })
    expect(lingering).toEqual([])
  })

  it('enters confirm window and rolls back when child switches current then exits non-75', async () => {
    const v1Ref = 'releases/v1'
    const v2Ref = 'releases/v2'
    const v1Body = `setTimeout(() => { ready(); event('ready_sent') }, 10)
const sentinel = path.join(root, 'switched-once.flag')
if (!fs.existsSync(sentinel)) {
  setTimeout(() => {
    fs.writeFileSync(sentinel, '1')
    txnLib.prepareSwitch({ root, from: ${JSON.stringify(v1Ref)}, to: ${JSON.stringify(v2Ref)}, txnId: 'txn-non75', gen })
    txnLib.switchCurrent({ root, from: ${JSON.stringify(v1Ref)}, to: ${JSON.stringify(v2Ref)}, txnId: 'txn-non75', gen })
    event('switched_non75')
    process.exit(1)
  }, 60)
}
setInterval(() => {}, 1000)
`
    writeRelease(root, 'v1', v1Body)
    writeRelease(root, 'v2', BEHAVIOR.exitBeforeReady)
    setCurrent(root, v1Ref)

    const handle = startLauncher(root, { confirmMs: 1_000, backoffMs: 50, backoffMaxMs: 200 })
    handles.push(handle)

    await waitFor(() => readTxn(root)?.phase === 'rolled_back', 'txn rolled_back after non-75 exit', 10_000)
    expect(logHas(root, 'switched_non75_exit')).toBe(true)
    expect(sameRelease(root, getCurrentRef(root), v1Ref)).toBe(true)
    await waitFor(
      () => countEvents(root, 'v1', 'ready_sent') >= 2,
      'v1 restarted and ready after rollback',
      10_000,
    )
  })

  it('restores previous current link if writeTxn fails inside switchCurrent', () => {
    const v1Ref = 'releases/v1'
    const v2Ref = 'releases/v2'
    mkdirSync(path.join(root, v1Ref), { recursive: true })
    mkdirSync(path.join(root, v2Ref), { recursive: true })
    setCurrent(root, v1Ref)
    prepareSwitch({ root, from: v1Ref, to: v2Ref, txnId: 'txn-write-fail', gen: 1 })

    // 将 state 目录设为只读（若非 root 用户），或将 update-txn.json 替换为非空目录以触发 renameSync 失败。
    const txnFile = path.join(stateDir(root), 'update-txn.json')
    rmSync(txnFile, { force: true })
    mkdirSync(txnFile, { recursive: true })

    expect(() =>
      switchCurrent({ root, from: v1Ref, to: v2Ref, txnId: 'txn-write-fail', gen: 1 }),
    ).toThrow()

    expect(sameRelease(root, getCurrentRef(root), v1Ref)).toBe(true)
  })

  it.each<TxnPhase>(['prepared', 'switched', 'confirming', 'rolling_back'])(
    'prepareSwitch rejects overwriting an in-flight %s transaction',
    phase => {
      writeTxnFile(root, {
        txnId: `txn-active-${phase}`,
        from: 'releases/v1',
        to: 'releases/v2',
        phase,
        gen: 2,
        startedAt: '2026-12-09T00:00:00.000Z',
      })
      expect(() =>
        prepareSwitch({ root, from: 'releases/v2', to: 'releases/v3', txnId: 'txn-reentrant', gen: 2 }),
      ).toThrow(TxnInProgressError)
      const txn = readTxn(root)
      expect(txn?.txnId).toBe(`txn-active-${phase}`)
      expect(txn?.phase).toBe(phase)
    },
  )

  it('recovers confirming txn overwritten as prepared before ready when current still points to candidate', async () => {
    const v1Ref = 'releases/v1'
    const v2Ref = 'releases/v2'
    writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    // 模拟旧版 broker 在发送 ready 前把 update-txn.json 覆写为 prepared，但未切换 current（保持原子写避免读到截断空文件）。
    const overwriteBeforeReady = `
const txnFile = path.join(root, 'state', 'update-txn.json')
const tmpFile = txnFile + '.tmp.' + process.pid
fs.writeFileSync(
  tmpFile,
  JSON.stringify({
    txnId: 'txn-reentrant-old-broker',
    from: 'releases/v2',
    to: 'releases/v3',
    phase: 'prepared',
    gen,
    startedAt: new Date().toISOString(),
  }) + '\\n',
)
fs.renameSync(tmpFile, txnFile)
ready()
event('ready_sent')
setInterval(() => {}, 1000)
`
    writeRelease(root, 'v2', overwriteBeforeReady)
    setCurrent(root, v2Ref)
    writeTxn(root, {
      txnId: 'txn-confirm-v2',
      from: v1Ref,
      to: v2Ref,
      phase: 'switched',
      gen: 1,
      startedAt: '2026-12-09T00:00:00.000Z',
    })

    const handle = startLauncher(root, { confirmMs: 2_000, backoffMs: 50, backoffMaxMs: 200 })
    handles.push(handle)

    await waitFor(() => readTxn(root)?.phase === 'committed', 'txn committed after prepared overwrite', 8_000)
    expect(readTxn(root)?.txnId).toBe('txn-confirm-v2')
    expect(logHas(root, 'ready_recovered_prepared')).toBe(true)
    expect(handle.exited()).toBe(false)
  })

  it('still halts on ready when txn phase was externally corrupted to an incompatible terminal phase', async () => {
    const v1Ref = 'releases/v1'
    const v2Ref = 'releases/v2'
    writeRelease(root, 'v1', BEHAVIOR.readyAndStay)
    const corruptToRolledBack = `
const txnFile = path.join(root, 'state', 'update-txn.json')
const tmpFile = txnFile + '.tmp.' + process.pid
fs.writeFileSync(
  tmpFile,
  JSON.stringify({
    txnId: 'txn-conflict',
    from: 'releases/v1',
    to: 'releases/v2',
    phase: 'rolled_back',
    gen,
    startedAt: new Date().toISOString(),
  }) + '\\n',
)
fs.renameSync(tmpFile, txnFile)
ready()
event('ready_sent')
setInterval(() => {}, 1000)
`
    writeRelease(root, 'v2', corruptToRolledBack)
    setCurrent(root, v2Ref)
    writeTxn(root, {
      txnId: 'txn-confirm-bad',
      from: v1Ref,
      to: v2Ref,
      phase: 'switched',
      gen: 1,
      startedAt: '2026-12-09T00:00:00.000Z',
    })

    const handle = startLauncher(root, {
      confirmMs: 2_000,
      backoffMs: 50,
      backoffMaxMs: 200,
      env: { STARHIVE_SUPERVISOR: 'systemd' },
    })
    handles.push(handle)

    const { code } = await handle.waitExit(8_000)
    expect(code).toBe(78)
    expect(readTxn(root)?.phase).toBe('halted')
    expect(readTxn(root)?.reason).toBe('ready_bad_phase:rolled_back')
  })
})
