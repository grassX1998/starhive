/**
 * Local recovery CLI contract (gateway-plan §7.6/§7.7, WP10).
 *
 * Only the fixed action whitelist is reachable; there is no shell/argv escape.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseArgs } from './cli.js'
import { clearTombstone, inspectRecovery, isRecoveryAction } from './recovery.js'
import {
  UNINSTALL_DIR,
  writeTombstone,
  type UninstallTombstone,
} from '../supervisor/uninstall-plan.js'

let home: string
let stateRoot: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'starhive-recovery-'))
  stateRoot = join(home, '.local', 'state', 'starhive-maintenance')
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

function capsule(operationId: string): {
  dir: string
  tombstone: string
} {
  const dir = join(stateRoot, UNINSTALL_DIR, operationId)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return { dir, tombstone: join(dir, 'tombstone.json') }
}

function tombstone(operationId: string): UninstallTombstone {
  return {
    schemaVersion: 1,
    operationId,
    requestHash: 'a'.repeat(64),
    purge: false,
    phase: 'tombstoned',
    completedSteps: ['stop-broker'],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
}

describe('local recovery whitelist', () => {
  it('accepts only the fixed flags without a descriptor', () => {
    const recovery = parseArgs(['--recovery'])
    expect(recovery.listRecovery).toBe(true)
    expect(recovery.descriptorBase64).toBeUndefined()

    const resume = parseArgs(['--resume-uninstall', '--operation-id', 'op_uninstall'])
    expect(resume.resumeUninstall).toBe(true)
    expect(resume.operationId).toBe('op_uninstall')

    expect(() => parseArgs(['--clear-tombstone'])).toThrow(/requires --operation-id/)
    expect(() => parseArgs(['--arbitrary-shell'])).toThrow(/unknown argument/)
    expect(isRecoveryAction('resume-uninstall')).toBe(true)
    expect(isRecoveryAction('rm -rf /')).toBe(false)
  })

  it('lists only known actions and reads capsule tombstones without mutating', () => {
    const first = capsule('op_one')
    writeTombstone(first.tombstone, tombstone('op_one'))
    capsule('op_two')

    const inspection = inspectRecovery({ dataDir: home, stateRoot })
    expect(inspection.actions.map((action) => action.action)).toEqual([
      'repair-identity',
      'resume-uninstall',
      'clear-tombstone',
      'resume-uninstall',
      'clear-tombstone',
    ])
    expect(
      inspection.actions.find((action) => action.operationId === 'op_one')?.tombstonePhase,
    ).toBe('tombstoned')
    expect(existsSync(first.tombstone)).toBe(true)
  })

  it('clears a reviewed tombstone explicitly and never restores business', () => {
    const op = capsule('op_clear')
    writeTombstone(op.tombstone, tombstone('op_clear'))
    clearTombstone({ stateRoot, operationId: 'op_clear' })
    expect(existsSync(op.tombstone)).toBe(false)
    expect(() => clearTombstone({ stateRoot, operationId: 'op_missing' })).toThrow(
      /no uninstall capsule/,
    )
  })
})
