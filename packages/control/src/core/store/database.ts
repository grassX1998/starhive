import { DatabaseSync } from 'node:sqlite'

/**
 * SQLite bind/result value shapes used by the restricted repository handles.
 *
 * Deliberately redeclared instead of importing `node:sqlite`'s ambient types:
 * the package surface must not leak the raw database module.
 */
export type SqlValue = null | number | bigint | string | Uint8Array
export type Row = Record<string, SqlValue>
export interface RunResult {
  readonly changes: number | bigint
  readonly lastInsertRowid: number | bigint
}

export type PreparedStatement = ReturnType<DatabaseSync['prepare']>

/**
 * Owner of the single SQLite handle.
 *
 * Internal to `src/core/store`: it is intentionally **not** re-exported from
 * the package entry, and repository handles only expose registered statements.
 */
export class StoreDatabase {
  readonly path: string
  readonly #db: DatabaseSync

  constructor(path: string) {
    this.path = path
    this.#db = new DatabaseSync(path, {
      enableForeignKeyConstraints: true,
      timeout: 5_000,
    })
    // WAL is required by docs/21 §4.1. Not a transaction, so it may run here.
    this.#db.exec('PRAGMA journal_mode = WAL')
  }

  get isOpen(): boolean {
    return this.#db.isOpen
  }

  get isTransaction(): boolean {
    return this.#db.isTransaction
  }

  exec(sql: string): void {
    this.#db.exec(sql)
  }

  prepare(sql: string): PreparedStatement {
    return this.#db.prepare(sql)
  }

  close(): void {
    if (this.#db.isOpen) this.#db.close()
  }
}

/**
 * Transaction boundary for the one store.
 *
 * `withTx` is deliberately non-reentrant: nested calls would hide which
 * business operation actually owns the commit. Callbacks must be synchronous so
 * a promise cannot outlive the transaction it was started in.
 */
export class TransactionManager {
  readonly #db: StoreDatabase

  constructor(db: StoreDatabase) {
    this.#db = db
  }

  get active(): boolean {
    return this.#db.isTransaction
  }

  run<T>(fn: () => T): T {
    if (this.active) {
      throw new Error('withTx() does not support nested transactions')
    }
    this.#db.exec('BEGIN IMMEDIATE')
    let value: T
    try {
      value = fn()
    } catch (error) {
      this.rollback()
      throw error
    }
    if (value !== null && typeof value === 'object' && 'then' in value) {
      this.rollback()
      throw new Error('withTx() callback must be synchronous')
    }
    this.#db.exec('COMMIT')
    return value
  }

  /** Guard for append-only APIs that are only meaningful inside a transaction. */
  requireActive(operation: string): void {
    if (!this.active) {
      throw new Error(`${operation} must be called inside withTx()`)
    }
  }

  private rollback(): void {
    try {
      this.#db.exec('ROLLBACK')
    } catch {
      // ROLLBACK after an implicit abort can fail; the original error wins.
    }
  }
}
