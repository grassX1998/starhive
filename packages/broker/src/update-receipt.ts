import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { getCurrentRef, readLastResult, releasePath, atomicWriteFile, type UpdateTxn } from '@starhive/launcher/txn'
import type { UpdatePhase, UpdateReceipt, UpdateResult } from '@starhive/protocol'

/**
 * hello 升级对账。
 *
 * broker 启动时读 launcher 的事务结果，把带 `meta.updateId` 的最近一次事务
 * 作为 hello.update 上报。gateway 接受 hello 即视为确认；本地把 txnId 记入
 * `<root>/state/update-reported.json`，之后重启/重连不再重复上报。
 */
export interface PendingUpdateReceipt {
  txnId: string
  receipt: UpdateReceipt
}

export function reportedPath(root: string): string {
  return join(root, 'state', 'update-reported.json')
}

function resultForPhase(phase: UpdatePhase, candidateIsCurrent: boolean): UpdateResult {
  switch (phase) {
    case 'committed':
      return 'succeeded'
    case 'rolled_back':
      return 'rolled_back'
    case 'halted':
      return 'halted'
    case 'confirming':
    case 'switching':
      // launcher 在拉起候选版本前就把事务写成 confirming。正在运行且 current
      // 指向 txn.to 的进程就是候选版本，按 succeeded 上报；若 ready 前失败，
      // launcher 回滚后旧版本会再上报 rolled_back。
      return candidateIsCurrent ? 'succeeded' : 'unknown'
    default:
      // confirming/switched/prepared 等：本地无法独立判断升级是否成功，
      // 交给 gateway 结合 updates 行与离线超时记为 unknown。
      return 'unknown'
  }
}

/** launcher 事务 phase → 协议 update.phase（`switched` 在协议里叫 `switching`）。 */
function protocolPhase(phase: UpdateTxn['phase']): UpdatePhase {
  return phase === 'switched' ? 'switching' : phase
}

function stringField(meta: Record<string, unknown> | undefined, key: string): string | null {
  const value = meta?.[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** 事务 → 待上报回执；无 updateId 的事务（例如 halt 合成记录）不产生回执。 */
export function receiptFromTxn(
  txn: UpdateTxn | null,
  options: { candidateIsCurrent?: boolean } = {},
): PendingUpdateReceipt | null {
  if (txn === null) return null
  const updateId = stringField(txn.meta, 'updateId')
  if (updateId === null) return null
  const phase = protocolPhase(txn.phase)
  return {
    txnId: txn.txnId,
    receipt: {
      updateId,
      phase,
      result: resultForPhase(phase, options.candidateIsCurrent === true),
    },
  }
}

function readReportedTxnId(root: string): string | null {
  let raw: string
  try {
    raw = readFileSync(reportedPath(root), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    return null
  }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const txnId = (parsed as Record<string, unknown>).txnId
    return typeof txnId === 'string' && txnId.length > 0 ? txnId : null
  } catch {
    return null
  }
}

/**
 * 读取需要在本进程 hello 中携带的回执。事务文件损坏时静默返回 null：
 * launcher 会自行隔离损坏事务，broker 不应因此拒绝启动。
 */
export function loadPendingUpdateReceipt(root: string): PendingUpdateReceipt | null {
  let txn: UpdateTxn | null
  try {
    txn = readLastResult(root)
  } catch {
    return null
  }
  let candidateIsCurrent = false
  if (txn !== null && txn.to !== null) {
    try {
      const current = getCurrentRef(root)
      candidateIsCurrent = current !== null && releasePath(root, current) === releasePath(root, txn.to)
    } catch {
      candidateIsCurrent = false
    }
  }
  const pending = receiptFromTxn(txn, { candidateIsCurrent })
  if (pending === null) return null
  if (readReportedTxnId(root) === pending.txnId) return null
  return pending
}

/** gateway 已接受携带该回执的 hello：记录 txnId，后续不再重复上报。 */
export function markUpdateReceiptReported(root: string, txnId: string): void {
  atomicWriteFile(
    reportedPath(root),
    `${JSON.stringify({ txnId, reportedAt: new Date().toISOString() }, null, 2)}\n`,
    { mode: 0o600 },
  )
}
