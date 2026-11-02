import type { StoreDatabase } from './database.js'
import { nowIso } from './util.js'

/** Narrow surface handed to migrations: SQL statements, nothing else. */
export interface MigrationExecutor {
  exec(sql: string): void
}

/**
 * One ordered schema migration.
 *
 * `id` is globally unique and conventionally prefixed with its owner
 * (`core/...`, `tasks/...`) so independently registered repositories cannot
 * collide on a numeric range.
 */
export interface Migration {
  readonly id: string
  up(db: MigrationExecutor): void
}

const MIGRATION_TABLE = 'schema_migrations'

/** Create the migration ledger if this is a fresh database. */
export function ensureMigrationTable(db: StoreDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${MIGRATION_TABLE} (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    ) STRICT
  `)
}

/**
 * Apply every migration not yet recorded, each in its own transaction.
 *
 * A failing migration rolls back completely: neither its DDL/DML nor its ledger
 * row survives. Re-running with the same list is a no-op (the idempotency
 * promise in docs/21 §4.1).
 */
export function runMigrations(
  db: StoreDatabase,
  migrations: readonly Migration[],
): string[] {
  const seen = new Set<string>()
  for (const migration of migrations) {
    if (migration.id.length === 0) throw new Error('migration id must not be empty')
    if (seen.has(migration.id)) throw new Error(`duplicate migration id: ${migration.id}`)
    seen.add(migration.id)
  }

  const applied = new Set(
    db
      .prepare(`SELECT id FROM ${MIGRATION_TABLE}`)
      .all()
      .map((row) => String(row.id)),
  )
  const insertLedger = db.prepare(
    `INSERT INTO ${MIGRATION_TABLE} (id, applied_at) VALUES (?, ?)`,
  )
  const appliedNow: string[] = []

  for (const migration of migrations) {
    if (applied.has(migration.id)) continue

    db.exec('BEGIN IMMEDIATE')
    try {
      migration.up({ exec: (sql) => db.exec(sql) })
      insertLedger.run(migration.id, nowIso())
      db.exec('COMMIT')
      appliedNow.push(migration.id)
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // The explicit ROLLBACK may already have happened implicitly.
      }
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`migration "${migration.id}" failed: ${detail}`, { cause: error })
    }
  }

  return appliedNow
}

/**
 * Built-in schema owned by core-store itself.
 *
 * - `outbox` / `audit_log`: the two append-only streams committed together with
 *   business writes (docs/21 §4.1).
 * - `intent`: file-publish protocol state (pending → registered → cleared).
 * - `file_registry`: committed (hash, size) for each published relative path.
 * - `example_items`: placeholder business table proving repository registration
 *   and transaction rollback without pulling a real domain into M0.
 */
export const BUILTIN_MIGRATIONS: readonly Migration[] = [
  {
    id: 'core/0001-initial',
    up({ exec }) {
      exec(`
        CREATE TABLE outbox (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          topic TEXT NOT NULL,
          payload TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX outbox_pending ON outbox (status, id);

        CREATE TABLE audit_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          actor TEXT NOT NULL,
          action TEXT NOT NULL,
          subject TEXT NOT NULL,
          detail TEXT,
          created_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE intent (
          id TEXT PRIMARY KEY,
          rel_path TEXT NOT NULL,
          tmp_path TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('pending', 'registered')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE file_registry (
          rel_path TEXT PRIMARY KEY,
          hash TEXT NOT NULL,
          size INTEGER NOT NULL,
          registered_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE example_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          value TEXT NOT NULL,
          created_at TEXT NOT NULL
        ) STRICT;
      `)
    },
  },
  {
    id: 'core/0002-outbox-priority',
    up({ exec }) {
      // docs/21 §4.4: control messages (lease/cancel/receipt, tty input/control)
      // must outrank bulk traffic; negative values stay legal for low-priority
      // producers and ties preserve insertion order (`id`).
      exec(`
        ALTER TABLE outbox ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
        CREATE INDEX outbox_pending_priority ON outbox (status, priority DESC, id);
      `)
    },
  },
  {
    /**
     * Pre-v2 pending rows have no authenticated authorship. They are isolated
     * as `legacy_unverified` instead of being replayed; the status must be a
     * legal table value before a domain can quarantine such rows.
     */
    id: 'core/0003-outbox-legacy-unverified',
    up({ exec }) {
      exec(`
        CREATE TABLE outbox_next (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          topic TEXT NOT NULL,
          payload TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK (status IN ('pending', 'done', 'legacy_unverified')),
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          priority INTEGER NOT NULL DEFAULT 0
        ) STRICT;

        INSERT INTO outbox_next
          (id, topic, payload, status, attempts, last_error, created_at, updated_at, priority)
        SELECT id, topic, payload, status, attempts, last_error, created_at, updated_at, priority
        FROM outbox;

        DROP TABLE outbox;
        ALTER TABLE outbox_next RENAME TO outbox;

        CREATE INDEX outbox_pending ON outbox (status, id);
        CREATE INDEX outbox_pending_priority ON outbox (status, priority DESC, id);
        CREATE INDEX outbox_blocked ON outbox (status, id);
      `)
    },
  },
  {
    /**
     * GW-P2 §1: one durable row for the non-retreating clock guard. The pause
     * marker lives here (not in a business table) so a rolling-back business
     * transaction can never clear it.
     */
    id: 'core/0004-clock-guard',
    up({ exec }) {
      exec(`
        CREATE TABLE clock_guard_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          watermark_ms INTEGER NOT NULL,
          paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
          reason TEXT,
          paused_at TEXT,
          updated_at TEXT NOT NULL
        ) STRICT;
      `)
    },
  },
  {
    /**
     * B1: per-row retry backoff. A row that a consumer cannot deliver yet
     * (paused clock / past deadline) records `next_attempt_at` and is skipped
     * by selection until then, so blocked rows cannot fill the batch limit and
     * starve later recovery frames.
     */
    id: 'core/0005-outbox-next-attempt',
    up({ exec }) {
      exec(`
        ALTER TABLE outbox ADD COLUMN next_attempt_at TEXT;
        CREATE INDEX outbox_pending_attempt
          ON outbox (status, next_attempt_at, priority DESC, id);
      `)
    },
  },
  {
    /**
     * GW-P2 §1 fence: an authorization window opened by `assertSafe()` is
     * marked here in the same independent commit as the watermark. A process
     * killed before `settle()` leaves the fence set, so startup pauses with
     * `FENCE_UNCLEARED` instead of silently missing a detection that was
     * rolled back with the business transaction.
     */
    id: 'core/0006-clock-guard-fence',
    up({ exec }) {
      exec(`
        ALTER TABLE clock_guard_state ADD COLUMN fence_at TEXT;
        ALTER TABLE clock_guard_state ADD COLUMN fence_ctx TEXT;
      `)
    },
  },
]
