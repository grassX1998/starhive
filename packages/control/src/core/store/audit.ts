import type { PreparedStatement, StoreDatabase, TransactionManager } from './database.js'
import { nowIso } from './util.js'

/**
 * Append-only audit stream.
 *
 * Like the outbox, an audit row is only legal inside `withTx()` so it commits or
 * rolls back with the business write it describes (docs/21 §4.1).
 */
export class AuditLog {
  readonly #tx: TransactionManager
  readonly #insert: PreparedStatement

  constructor(db: StoreDatabase, tx: TransactionManager) {
    this.#tx = tx
    this.#insert = db.prepare(`
      INSERT INTO audit_log (actor, action, subject, detail, created_at)
      VALUES (?, ?, ?, ?, ?)
    `)
  }

  /** Append one audit event. Returns the audit row id. */
  append(actor: string, action: string, subject: string, detail?: unknown): number {
    this.#tx.requireActive('audit()')
    if (actor.length === 0) throw new Error('audit actor must not be empty')
    if (action.length === 0) throw new Error('audit action must not be empty')
    if (subject.length === 0) throw new Error('audit subject must not be empty')

    let serialized: string | null = null
    if (detail !== undefined) {
      const json = JSON.stringify(detail)
      if (json === undefined) throw new Error('audit detail must be JSON-serializable')
      serialized = json
    }
    const result = this.#insert.run(actor, action, subject, serialized, nowIso())
    return Number(result.lastInsertRowid)
  }
}
