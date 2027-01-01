import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { readTxn } from '../packages/launcher/src/txn.ts'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const INSTALL_WIN_PATH = path.join(REPO_ROOT, 'scripts', 'install-win.ps1')

describe('scripts/install-win.ps1 update-txn sync', () => {
  it('stops StarhiveBroker, switches current, atomically writes committed update-txn.json, then restarts StarhiveBroker', () => {
    const script = readFileSync(INSTALL_WIN_PATH, 'utf8')

    expect(script).toContain('function Sync-CommittedUpdateTxn(')
    expect(script).toContain('.update-txn.json.tmp-')
    expect(script).toContain('Move-Item -LiteralPath $tmpTxn -Destination $txnPath -Force')
    expect(script).toMatch(/phase\s*=\s*"committed"/)

    const stopIdx = script.indexOf('Stop-ScheduledTask -TaskName $brokerTaskName')
    const switchIdx = script.indexOf('Switch-NtfsJunction (Join-Path $Root "current") $targetReleaseDir')
    const syncIdx = script.indexOf('Sync-CommittedUpdateTxn -StateDir $stateDir')
    const startIdx = script.indexOf('Start-ScheduledTask -TaskName $brokerTaskName')

    expect(stopIdx).toBeGreaterThan(-1)
    expect(switchIdx).toBeGreaterThan(stopIdx)
    expect(syncIdx).toBeGreaterThan(switchIdx)
    expect(startIdx).toBeGreaterThan(syncIdx)
  })

  it('produces a committed transaction schema accepted by launcher readTxn', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'starhive-install-win-txn-'))
    try {
      mkdirSync(path.join(root, 'state'), { recursive: true })
      const nowIso = '2026-12-28T13:00:00.000Z'
      // Matches the exact object serialized by Sync-CommittedUpdateTxn in scripts/install-win.ps1
      const sampleTxn = {
        txnId: 'install-win-0123456789ab',
        from: 'releases/0.39.0',
        to: 'releases/0.40.0',
        phase: 'committed',
        gen: 4,
        startedAt: nowIso,
        updatedAt: nowIso,
        meta: {
          source: 'install-win.ps1',
          version: '0.40.0',
        },
      }
      writeFileSync(path.join(root, 'state', 'update-txn.json'), `${JSON.stringify(sampleTxn, null, 2)}\n`)
      const parsed = readTxn(root)
      expect(parsed).toEqual(sampleTxn)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
