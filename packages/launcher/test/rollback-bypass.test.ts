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
} from '../src/txn'
import {
  BEHAVIOR,
  countEvents,
  ensureBuild,
  logHas,
  makeRoot,
  setCurrent,
  startLauncher,
  waitFor,
  writeRelease,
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
      await handle.killNow().catch(() => undefined)
    }
    try {
      chmodSync(stateDir(root), 0o755)
    } catch {
      // ignore
    }
    rmSync(root, { recursive: true, force: true })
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
})
