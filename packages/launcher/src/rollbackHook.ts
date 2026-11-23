import { existsSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { currentLink, releasePath, type UpdateTxn } from './txn'

export interface RollbackHookOptions {
  root: string
  txn: UpdateTxn
  hookTimeoutMs: number
  log: (event: string, fields?: Record<string, unknown>) => void
}

/**
 * Hook convention: `<from>/rollback-hook.mjs` first (the old, known-good
 * release owns the DB snapshot restore), falling back to
 * `<root>/current/rollback-hook.mjs` (the failed candidate) for older
 * releases that predate the convention.
 */
export function resolveRollbackHook(root: string, txn: UpdateTxn): string | null {
  if (txn.from !== null) {
    const candidate = path.join(releasePath(root, txn.from), 'rollback-hook.mjs')
    if (existsSync(candidate)) return candidate
  }
  const current = path.join(currentLink(root), 'rollback-hook.mjs')
  if (existsSync(current)) return current
  return null
}

export async function runRollbackHook(opts: RollbackHookOptions): Promise<void> {
  const { root, txn, hookTimeoutMs, log } = opts
  const hook = resolveRollbackHook(root, txn)
  if (hook === null) {
    log('rollback_hook_absent', { txnId: txn.txnId })
    return
  }
  log('rollback_hook_start', { hook, txnId: txn.txnId })
  const context = {
    root,
    txn,
    from: txn.from,
    to: txn.to,
    log: (event: string, fields: Record<string, unknown> = {}) => {
      log(`hook:${event}`, fields)
    },
  }
  let timer: NodeJS.Timeout | undefined
  try {
    const mod = (await import(`${pathToFileURL(hook).href}?t=${Date.now()}`)) as {
      default?: unknown
      onRollback?: unknown
    }
    const fn = typeof mod.default === 'function' ? mod.default : mod.onRollback
    if (typeof fn !== 'function') {
      log('rollback_hook_invalid', { hook })
      return
    }
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`rollback hook timed out after ${hookTimeoutMs}ms`))
      }, hookTimeoutMs)
    })
    await Promise.race([(fn as (ctx: typeof context) => unknown)(context), timeout])
    log('rollback_hook_done', { hook })
  } catch (error) {
    log('rollback_hook_error', { hook, error: String(error) })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
