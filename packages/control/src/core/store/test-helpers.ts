import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach } from 'vitest'
import { StoreService, type StoreOptions } from './service.js'
import type { SqlValue } from './database.js'

/**
 * Per-suite temp-home lifecycle: every directory and store is removed/closed
 * in reverse order after each test, so a failing assertion cannot leak handles.
 */
export function useTempStores(): {
  tempHome: () => string
  openStore: (options: { home: string } & Omit<StoreOptions, 'home'>) => StoreService
} {
  const cleanups: Array<() => void> = []
  afterEach(() => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  })

  return {
    tempHome(): string {
      const dir = mkdtempSync(path.join(tmpdir(), 'starhive-control-'))
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
      return dir
    },
    openStore(options): StoreService {
      const store = new StoreService(options)
      cleanups.push(() => store.close())
      return store
    },
  }
}

/** Read rows through an independent connection (assertion-only). */
export function rawRows(
  dbPath: string,
  sql: string,
  ...params: SqlValue[]
): Array<Record<string, unknown>> {
  const db = new DatabaseSync(dbPath)
  try {
    return db.prepare(sql).all(...params) as Array<Record<string, unknown>>
  } finally {
    db.close()
  }
}

/** Write through an independent connection (simulating another process/crash). */
export function rawExec(dbPath: string, sql: string, ...params: SqlValue[]): void {
  const db = new DatabaseSync(dbPath)
  try {
    db.prepare(sql).run(...params)
  } finally {
    db.close()
  }
}
