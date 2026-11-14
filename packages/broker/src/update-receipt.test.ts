import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  atomicSymlink,
  toLinkTarget,
  writeTxn,
  type TxnPhase,
} from '@starhive/launcher/txn'
import { afterEach, describe, expect, it } from 'vitest'

import {
  loadPendingUpdateReceipt,
  markUpdateReceiptReported,
  receiptFromTxn,
} from './update-receipt.js'

const roots: string[] = []

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'starhive-broker-receipt-'))
  await mkdir(join(root, 'releases', 'v1'), { recursive: true })
  await mkdir(join(root, 'releases', 'v2'), { recursive: true })
  roots.push(root)
  return root
}

function writeTxnRecord(
  root: string,
  phase: TxnPhase,
  options: { updateId?: string; to?: string; from?: string } = {},
): void {
  writeTxn(root, {
    txnId: 'txn-1',
    from: options.from ?? 'releases/v1',
    to: options.to ?? 'releases/v2',
    phase,
    gen: 1,
    startedAt: new Date().toISOString(),
    ...(options.updateId !== undefined
      ? { meta: { updateId: options.updateId, version: 'v2' } }
      : {}),
  })
}

function pointCurrent(root: string, ref: string): void {
  atomicSymlink(toLinkTarget(root, ref), join(root, 'current'))
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('hello update reconciliation', () => {
  it('committed → succeeded；上报后本地记录 txnId 不再重复', async () => {
    const root = await tempRoot()
    pointCurrent(root, 'releases/v2')
    writeTxnRecord(root, 'committed', { updateId: 'upd-1' })

    const pending = loadPendingUpdateReceipt(root)
    expect(pending).toEqual({
      txnId: 'txn-1',
      receipt: { updateId: 'upd-1', phase: 'committed', result: 'succeeded' },
    })

    markUpdateReceiptReported(root, 'txn-1')
    expect(loadPendingUpdateReceipt(root)).toBeNull()
  })

  it('rolled_back → rolled_back；halted → halted', async () => {
    const root = await tempRoot()
    pointCurrent(root, 'releases/v1')
    writeTxnRecord(root, 'rolled_back', { updateId: 'upd-2' })
    expect(loadPendingUpdateReceipt(root)?.receipt).toEqual({
      updateId: 'upd-2',
      phase: 'rolled_back',
      result: 'rolled_back',
    })

    writeTxnRecord(root, 'halted', { updateId: 'upd-3' })
    expect(loadPendingUpdateReceipt(root)?.receipt).toEqual({
      updateId: 'upd-3',
      phase: 'halted',
      result: 'halted',
    })
  })

  it('confirming 且 current 指向 txn.to 视为候选版本（succeeded），否则 unknown', async () => {
    const root = await tempRoot()
    writeTxnRecord(root, 'confirming', { updateId: 'upd-4' })

    pointCurrent(root, 'releases/v2')
    expect(loadPendingUpdateReceipt(root)?.receipt).toEqual({
      updateId: 'upd-4',
      phase: 'confirming',
      result: 'succeeded',
    })

    pointCurrent(root, 'releases/v1')
    expect(loadPendingUpdateReceipt(root)?.receipt).toEqual({
      updateId: 'upd-4',
      phase: 'confirming',
      result: 'unknown',
    })
  })

  it('无 updateId 的事务不产生回执；switched 映射为 switching', () => {
    expect(receiptFromTxn(null)).toBeNull()
    expect(
      receiptFromTxn({
        txnId: 'halt-1',
        from: null,
        to: null,
        phase: 'halted',
        gen: 0,
        startedAt: new Date().toISOString(),
      }),
    ).toBeNull()

    expect(
      receiptFromTxn(
        {
          txnId: 'txn-switched',
          from: 'releases/v1',
          to: 'releases/v2',
          phase: 'switched',
          gen: 1,
          startedAt: new Date().toISOString(),
          meta: { updateId: 'upd-5' },
        },
        { candidateIsCurrent: true },
      )?.receipt,
    ).toEqual({ updateId: 'upd-5', phase: 'switching', result: 'succeeded' })
  })
})
