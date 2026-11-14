/**
 * gateway 自升级回滚钩子（随 gateway 制品发布，位于版本目录根）。
 *
 * launcher 在写 phase=rolling_back 后调用：删除 `gateway.db-wal` / `gateway.db-shm`，
 * 再用 `state/db.pre-<txnId>.sqlite` 快照 rename 覆盖 `gateway.db`。
 * 钩子必须幂等：launcher 可能在钩子执行中被 SIGKILL，重启后会再次执行。
 * 不依赖任何 node_modules —— 只使用 node: 内建模块。
 */
import { closeSync, existsSync, fsyncSync, openSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

function fsyncDir(dir) {
  let fd
  try {
    fd = openSync(dir, 'r')
    fsyncSync(fd)
  } catch {
    // 某些文件系统不支持目录 fsync，恢复本身仍然有效。
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // best effort
      }
    }
  }
}

export default async function onRollback({ root, txn, log }) {
  if (typeof txn?.txnId !== 'string' || txn.txnId === '') {
    log('db_restore_skipped', { reason: 'missing_txn_id' })
    return
  }
  const state = join(root, 'state')
  const dbPath = join(state, 'gateway.db')
  const snapshot = join(state, `db.pre-${txn.txnId}.sqlite`)

  rmSync(`${dbPath}-wal`, { force: true })
  rmSync(`${dbPath}-shm`, { force: true })

  if (!existsSync(snapshot)) {
    log('db_snapshot_missing', { txnId: txn.txnId, snapshot })
    return
  }

  renameSync(snapshot, dbPath)
  fsyncDir(state)
  log('db_restored', { txnId: txn.txnId, dbPath })
}
