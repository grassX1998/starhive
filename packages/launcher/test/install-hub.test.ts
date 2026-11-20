import { readlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  assertSwitchSafe,
  readInstallTxn,
  switchCurrentToRelease,
} from '../../../scripts/install-hub.mjs'
import {
  BEHAVIOR,
  makeRoot,
  readEvents,
  readUpdateLog,
  removeRoot,
  setCurrent,
  startLauncher,
  waitFor,
  writeRelease,
  writeTxnFile,
  type LauncherHandle,
} from './helpers'

const STARTED_AT = '2026-11-20T00:00:00.000Z'

function currentTarget(root: string): string {
  return readlinkSync(path.join(root, 'current'))
}

describe('install-hub release switch', () => {
  it('rewrites a committed transaction for the new release so the launcher cannot relink to the old one', async () => {
    const { root } = makeRoot()
    let launcher: LauncherHandle | undefined
    try {
      // 复现事故现场：上一次 Web 更新留下 committed(A -> B)，current 已指向 B。
      writeRelease(root, 'A', BEHAVIOR.readyAndStay)
      writeRelease(root, 'B', BEHAVIOR.readyAndStay)
      writeRelease(root, 'C', BEHAVIOR.readyAndStay)
      setCurrent(root, 'releases/B')
      writeTxnFile(root, {
        txnId: 'web-update-old',
        from: 'releases/A',
        to: 'releases/B',
        phase: 'committed',
        gen: 7,
        startedAt: STARTED_AT,
        meta: { updateId: 'old-update-id', version: 'B', kind: 'gateway' },
      })

      expect(switchCurrentToRelease(root, 'C')).toBe(path.join(root, 'releases', 'C'))
      expect(currentTarget(root)).toBe('releases/C')
      const txn = readInstallTxn(root)
      if (txn === null) throw new Error('install-hub did not write a transaction')
      expect(txn).toMatchObject({
        phase: 'committed',
        from: 'releases/B',
        to: 'releases/C',
        gen: 7,
      })
      expect(txn.txnId).not.toBe('web-update-old')
      // 旧 updateId 保留，新 gateway 启动时仍能把上一次升级记录对账成终态。
      expect(txn.meta).toMatchObject({
        updateId: 'old-update-id',
        source: 'install-hub',
        version: 'C',
      })

      // 模拟 launcher 启动恢复：committed 事务的 to 必须是新版本，不能被切回 B。
      launcher = startLauncher(root, { confirmMs: 300 })
      await waitFor(
        () => readEvents(root).some(event => event.name === 'C' && event.msg === 'start'),
        'launcher starts release C',
        10_000,
      )
      expect(readUpdateLog(root).filter(entry => entry.event === 'current_relinked')).toEqual([])
      expect(currentTarget(root)).toBe('releases/C')
    } finally {
      await launcher?.stop()
      removeRoot(root)
    }
  }, 30_000)

  it('also replaces a completed rolled_back transaction', () => {
    const { root } = makeRoot()
    try {
      writeRelease(root, 'A', BEHAVIOR.readyAndStay)
      writeRelease(root, 'C', BEHAVIOR.readyAndStay)
      setCurrent(root, 'releases/A')
      writeTxnFile(root, {
        txnId: 'rolled-back',
        from: 'releases/A',
        to: 'releases/B',
        phase: 'rolled_back',
        gen: 3,
        startedAt: STARTED_AT,
        reason: 'candidate_exited_before_ready',
      })

      switchCurrentToRelease(root, 'C')
      expect(readInstallTxn(root)).toMatchObject({
        phase: 'committed',
        from: 'releases/A',
        to: 'releases/C',
      })
      expect(currentTarget(root)).toBe('releases/C')
    } finally {
      removeRoot(root)
    }
  })

  it('only relinks current on a fresh install and does not invent a transaction', () => {
    const { root } = makeRoot()
    try {
      writeRelease(root, 'A', BEHAVIOR.readyAndStay)
      writeRelease(root, 'C', BEHAVIOR.readyAndStay)
      setCurrent(root, 'releases/A')
      expect(readInstallTxn(root)).toBeNull()

      switchCurrentToRelease(root, 'C')
      expect(currentTarget(root)).toBe('releases/C')
      expect(readInstallTxn(root)).toBeNull()
    } finally {
      removeRoot(root)
    }
  })

  const unfinishedPhases = ['prepared', 'switched', 'confirming', 'rolling_back', 'halted'] as const
  it.each(unfinishedPhases)(
    'refuses to switch while a %s transaction is unfinished',
    phase => {
      const { root } = makeRoot()
      try {
        writeRelease(root, 'A', BEHAVIOR.readyAndStay)
        writeRelease(root, 'C', BEHAVIOR.readyAndStay)
        setCurrent(root, 'releases/A')
        writeTxnFile(root, {
          txnId: `txn-${phase}`,
          from: 'releases/A',
          to: 'releases/B',
          phase,
          gen: 3,
          startedAt: STARTED_AT,
          reason: phase === 'halted' ? 'candidate_missing' : undefined,
        })

        expect(() => switchCurrentToRelease(root, 'C')).toThrow(/not finished/)
        expect(currentTarget(root)).toBe('releases/A')
        expect(readInstallTxn(root)).toMatchObject({ phase, txnId: `txn-${phase}` })
      } finally {
        removeRoot(root)
      }
    },
  )

  it('refuses to switch on an unreadable transaction file', () => {
    const { root } = makeRoot()
    try {
      writeRelease(root, 'A', BEHAVIOR.readyAndStay)
      writeRelease(root, 'C', BEHAVIOR.readyAndStay)
      setCurrent(root, 'releases/A')
      writeFileSync(path.join(root, 'state', 'update-txn.json'), '{not json')

      expect(() => switchCurrentToRelease(root, 'C')).toThrow(/refusing to switch releases/)
      expect(currentTarget(root)).toBe('releases/A')
    } finally {
      removeRoot(root)
    }
  })

  it('exposes the same guard through assertSwitchSafe', () => {
    expect(() => assertSwitchSafe({ phase: 'prepared', txnId: 'x' })).toThrow(/not finished/)
    expect(() => assertSwitchSafe(null)).not.toThrow()
    expect(() => assertSwitchSafe({ phase: 'committed', txnId: 'x' })).not.toThrow()
    expect(() => assertSwitchSafe({ phase: 'rolled_back', txnId: 'x' })).not.toThrow()
  })
})
