import { describe, expect, it } from 'vitest'
import {
  OTA_PATHS,
  cleanupCopy,
  isRecoveryBlocked,
  operationKind,
  phaseCopy,
  phaseProgress,
} from './lifecycle'

describe('OTA kind×phase copy', () => {
  it('upgrade succeeded / rolled_back / awaiting_connection have distinct meanings', () => {
    expect(phaseCopy('upgrade', 'succeeded').title).toBe('升级已完成')
    expect(phaseCopy('upgrade', 'rolled_back').title).toBe('已恢复原可用版本')
    expect(phaseCopy('upgrade', 'rolled_back').copy).toContain('升级未成功')
    expect(phaseCopy('upgrade', 'awaiting_connection').copy).toContain('只有目标 digest')
  })

  it('rollback succeeded is not an upgrade success and points at the old digest', () => {
    expect(phaseCopy('rollback', 'succeeded').title).toBe('回滚已完成')
    expect(phaseCopy('rollback', 'succeeded').copy).toContain('current 指向回滚目标')
    expect(phaseCopy('rollback', 'queued').copy).not.toContain('激活')
  })

  it('uninstall never uses activation wording', () => {
    for (const state of OTA_PATHS.uninstall) {
      expect(phaseCopy('uninstall', state).copy).not.toContain('等待目标版本')
      expect(phaseCopy('uninstall', state).copy).not.toContain('业务版本')
    }
    expect(phaseCopy('uninstall', 'queued').title).toBe('卸载已排队')
    expect(phaseCopy('uninstall', 'awaiting_final_receipt').copy).toContain('不能作为卸载完成证据')
  })

  it('unknown kind/phase falls back to a safe refresh copy', () => {
    expect(phaseCopy(undefined, 'mystery').title).toBe('状态待确认')
    expect(phaseCopy('upgrade', 'mystery').title).toBe('状态待确认')
  })

  it('does not invent an uninstalling wire state', () => {
    expect(OTA_PATHS.uninstall).not.toContain('uninstalling')
    expect(phaseCopy('uninstall', 'uninstalling').title).toBe('状态待确认')
  })
})

describe('cleanup and recovery', () => {
  it('keeps cleanup independent from uninstall success', () => {
    expect(cleanupCopy('confirmed')?.title).toBe('清理已确认')
    expect(cleanupCopy('pending')?.copy).toContain('不重复卸载')
    expect(cleanupCopy('unverified')?.copy).toContain('只读复核')
    expect(cleanupCopy(undefined)).toBeUndefined()
  })

  it('marks recovery states as blocked without blind retry copy', () => {
    expect(isRecoveryBlocked({ state: 'recovery_required' } as never)).toBe(true)
    expect(isRecoveryBlocked({ state: 'rollback_failed' } as never)).toBe(true)
    expect(isRecoveryBlocked({ state: 'failed' } as never)).toBe(false)
  })

  it('reports progress index only for the kind-specific path', () => {
    expect(phaseProgress('upgrade', 'installing').index).toBe(4)
    expect(phaseProgress('rollback', 'installing').index).toBe(-1)
    expect(phaseProgress('uninstall', 'awaiting_final_receipt').index).toBe(2)
  })

  it('maps install operations to the upgrade path and ignores rotate-identity', () => {
    expect(operationKind({ kind: 'install' } as never)).toBeUndefined()
    expect(operationKind({ kind: 'upgrade' } as never)).toBe('upgrade')
    expect(operationKind({ kind: 'rotate-identity' } as never)).toBeUndefined()
  })
})
