import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { AuditLog } from './audit.js'
import { StoreDatabase, TransactionManager } from './database.js'
import { FilePublisher, type IntentRecoveryReport, type OrphanPolicy, type PublishedFile } from './files.js'
import { BUILTIN_MIGRATIONS, ensureMigrationTable, runMigrations } from './migrations.js'
import { Outbox } from './outbox.js'
import { RepositoryRegistry, type RepositoryDefinition, type RepositoryHandle, type StatementMap } from './repository.js'
import { resolveHome, resolvePath } from './util.js'

/** Cordis service key consumed by downstream control plugins via `inject`. */
export const SERVICE_NAME = 'starhive.store'

/** One read-only audit row returned by {@link StoreService.listAudit}. */
export interface AuditRecord {
  readonly id: number
  readonly actor: string
  readonly action: string
  readonly subject: string
  /** Parsed `detail` JSON, omitted when the row has no detail. */
  readonly detail?: unknown
  readonly createdAt: string
}

/** Read-only audit filter (newest first, bounded by `limit`). */
export interface AuditListFilter {
  /** Exact subject match, e.g. `todo:todo_…` or `task:tsk_…`. */
  readonly subject?: string
  /** Exact action match, e.g. `todo.decide`. */
  readonly action?: string
  readonly limit?: number
}

export interface StoreOptions {
  /** STARHIVE_HOME override; defaults to env or `~/.local/share/starhive`. */
  readonly home?: string
  /** Database file; relative paths resolve against `home`. */
  readonly dbPath?: string
  /** Recovery policy for intents that never reached the registration step. */
  readonly orphanPolicy?: OrphanPolicy
}

/**
 * The only owner of the SQLite handle (docs/21 §1.1).
 *
 * Domains never see `DatabaseSync`; they register SQL statements once and use
 * the returned restricted handle. Business writes, outbox appends and audit
 * rows are committed together through {@link withTx}.
 */
export class StoreService {
  readonly home: string
  readonly dbPath: string
  readonly outbox: Outbox

  readonly #db: StoreDatabase
  readonly #tx: TransactionManager
  readonly #repositories: RepositoryRegistry
  readonly #audit: AuditLog
  readonly #files: FilePublisher

  constructor(options: StoreOptions = {}) {
    this.home = resolveHome(options.home)
    this.dbPath =
      options.dbPath === undefined
        ? path.join(this.home, 'starhive.db')
        : resolvePath(options.dbPath, this.home)

    mkdirSync(path.dirname(this.dbPath), { recursive: true })
    this.#db = new StoreDatabase(this.dbPath)

    try {
      ensureMigrationTable(this.#db)
      runMigrations(this.#db, BUILTIN_MIGRATIONS)

      this.#tx = new TransactionManager(this.#db)
      this.#repositories = new RepositoryRegistry(this.#db, this.#tx)
      this.outbox = new Outbox(this.#db, this.#tx)
      this.#audit = new AuditLog(this.#db, this.#tx)
      this.#files = new FilePublisher(
        this.#db,
        this.#tx,
        this.home,
        options.orphanPolicy ?? 'discard',
      )
    } catch (error) {
      this.#db.close()
      throw error
    }
  }

  get isOpen(): boolean {
    return this.#db.isOpen
  }

  /**
   * Run `fn` as one transaction. Business writes + `outbox.append` + `audit`
   * inside the callback either all commit or all roll back.
   */
  withTx<T>(fn: () => T): T {
    return this.#tx.run(fn)
  }

  /** Register a domain's migrations/statements and get its restricted handle. */
  registerRepository<S extends StatementMap>(
    name: string,
    definition: RepositoryDefinition<S>,
  ): RepositoryHandle<S> {
    return this.#repositories.register(name, definition)
  }

  /** Re-read an already registered repository handle by name. */
  repo(name: string): RepositoryHandle {
    return this.#repositories.get(name)
  }

  /** True when a domain registered this repository in the current process. */
  hasRepository(name: string): boolean {
    return this.#repositories.has(name)
  }

  /** Append an audit row (transaction-only). */
  audit(actor: string, action: string, subject: string, detail?: unknown): number {
    return this.#audit.append(actor, action, subject, detail)
  }

  /**
   * Read the append-only audit stream (newest first). Read-only and deliberately
   * outside `withTx()`: projections may query while writes are not active.
   */
  listAudit(filter: AuditListFilter = {}): AuditRecord[] {
    if (!this.#db.isOpen) throw new Error('store is closed')
    const limit = filter.limit ?? 100
    if (!Number.isInteger(limit) || limit <= 0 || limit > 500) {
      throw new Error('audit limit must be an integer in 1..500')
    }
    const subject = filter.subject ?? null
    const action = filter.action ?? null
    const rows = this.#db
      .prepare(
        `SELECT id, actor, action, subject, detail, created_at
         FROM audit_log
         WHERE (? IS NULL OR subject = ?) AND (? IS NULL OR action = ?)
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(subject, subject, action, action, limit)

    return rows.map((row) => {
      const detail = row.detail
      let parsed: unknown
      if (typeof detail === 'string') {
        try {
          parsed = JSON.parse(detail)
        } catch {
          parsed = detail
        }
      }
      return {
        id: Number(row.id),
        actor: String(row.actor),
        action: String(row.action),
        subject: String(row.subject),
        ...(parsed === undefined ? {} : { detail: parsed }),
        createdAt: String(row.created_at),
      }
    })
  }

  /** Publish a file via the intent protocol (docs/21 §4.1). */
  publishFile(
    relPath: string,
    writeFn: (tmpPath: string) => void | Promise<void>,
  ): Promise<PublishedFile> {
    return this.#files.publishFile(relPath, writeFn)
  }

  /** Complete or clean up intent rows left by a previous process. */
  recoverIntents(policy?: OrphanPolicy): IntentRecoveryReport {
    return this.#files.recoverIntents(policy)
  }

  /**
   * Consistent snapshot via `VACUUM INTO`. Refuses to overwrite an existing
   * file so a backup path typo cannot destroy an older snapshot.
   */
  backup(dest: string): string {
    if (this.#tx.active) throw new Error('backup() must run outside a transaction')
    const resolved = path.resolve(dest)
    if (existsSync(resolved)) {
      throw new Error(`backup destination already exists: ${resolved}`)
    }
    mkdirSync(path.dirname(resolved), { recursive: true })
    this.#db.prepare('VACUUM INTO ?').run(resolved)
    return resolved
  }

  close(): void {
    this.#db.close()
  }
}
