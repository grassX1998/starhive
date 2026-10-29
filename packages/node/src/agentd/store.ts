/**
 * node-agentd binding store (docs/21 §1.2, §4.4).
 *
 * One SQLite file (`agentd.db`) owns the durable
 * instance ↔ definition revision ↔ socket/session/pane/generation binding and
 * the isolated-session markers. The handle never leaves this module.
 *
 * @module @starhive/node/agentd/store
 */
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  AgentInstanceBinding,
  AgentInstanceState,
  AgentdLogger,
  IsolatedSession,
} from './types.js'

interface Migration {
  version: number
  name: string
  up: readonly string[]
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'agent-bindings-isolated',
    up: [
      `CREATE TABLE IF NOT EXISTS agent_bindings (
         instance_id           TEXT NOT NULL PRIMARY KEY,
         agent_definition_id   TEXT NOT NULL,
         definition_revision   TEXT NOT NULL,
         socket                TEXT NOT NULL,
         session_name          TEXT NOT NULL,
         session_id            TEXT,
         pane_id               TEXT,
         generation            INTEGER NOT NULL CHECK (generation >= 0),
         state                 TEXT NOT NULL CHECK (state IN ('claimed', 'lost')),
         updated_at            TEXT NOT NULL
       )`,
      // tmux session ids restart at $0 when a server restarts, so they are not a
      // durable unique key; bindings are keyed by instanceId and matched by the
      // full (sessionName, sessionId, paneId) tuple during reconciliation.
      `CREATE INDEX IF NOT EXISTS agent_bindings_session
         ON agent_bindings (socket, session_id)`,
      `CREATE INDEX IF NOT EXISTS agent_bindings_state ON agent_bindings (state)`,
      `CREATE TABLE IF NOT EXISTS agent_isolated_sessions (
         socket       TEXT NOT NULL,
         session_name TEXT NOT NULL,
         session_id   TEXT NOT NULL,
         first_seen_at TEXT NOT NULL,
         updated_at   TEXT NOT NULL,
         PRIMARY KEY (socket, session_name)
       )`,
    ],
  },
]

export interface AgentdStoreOptions {
  path: string
  logger?: AgentdLogger
}

function nowIso(): string {
  return new Date().toISOString()
}

function applyMigrations(db: DatabaseSync, logger?: AgentdLogger): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER NOT NULL PRIMARY KEY,
    name       TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`)
  const applied = new Set(
    db
      .prepare('SELECT version FROM schema_migrations')
      .all()
      .map((row) => Number(row.version)),
  )
  for (const migration of [...MIGRATIONS].sort((a, b) => a.version - b.version)) {
    if (applied.has(migration.version)) continue
    db.exec('BEGIN')
    try {
      for (const statement of migration.up) db.exec(statement)
      db.prepare(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
      ).run(migration.version, migration.name, nowIso())
      db.exec('COMMIT')
      logger?.info('[starhive-node-agentd] applied migration', {
        version: migration.version,
        name: migration.name,
      })
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}

function optionalString(value: unknown): string | undefined {
  return value == null ? undefined : String(value)
}

function rowToBinding(row: Record<string, unknown>): AgentInstanceBinding {
  const sessionId = optionalString(row.session_id)
  const paneId = optionalString(row.pane_id)
  return {
    instanceId: String(row.instance_id),
    agentDefinitionId: String(row.agent_definition_id),
    definitionRevision: String(row.definition_revision),
    socket: String(row.socket),
    sessionName: String(row.session_name),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(paneId === undefined ? {} : { paneId }),
    generation: Number(row.generation),
    state: String(row.state) as AgentInstanceState,
    updatedAt: String(row.updated_at),
  }
}

function rowToIsolated(row: Record<string, unknown>): IsolatedSession {
  return {
    socket: String(row.socket),
    sessionName: String(row.session_name),
    sessionId: String(row.session_id),
    firstSeenAt: String(row.first_seen_at),
    updatedAt: String(row.updated_at),
  }
}

export class AgentdStore {
  private readonly db: DatabaseSync
  private closed = false

  constructor(options: AgentdStoreOptions) {
    if (options.path !== ':memory:') mkdirSync(dirname(options.path), { recursive: true })
    this.db = new DatabaseSync(options.path)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec('PRAGMA busy_timeout = 5000')
    applyMigrations(this.db, options.logger)
  }

  appliedMigrations(): number[] {
    return this.db
      .prepare('SELECT version FROM schema_migrations ORDER BY version')
      .all()
      .map((row) => Number(row.version))
  }

  getBinding(instanceId: string): AgentInstanceBinding | undefined {
    const row = this.db
      .prepare('SELECT * FROM agent_bindings WHERE instance_id = ?')
      .get(instanceId)
    return row === undefined ? undefined : rowToBinding(row)
  }

  listBindings(): AgentInstanceBinding[] {
    return this.db
      .prepare('SELECT * FROM agent_bindings ORDER BY instance_id')
      .all()
      .map(rowToBinding)
  }

  upsertBinding(binding: AgentInstanceBinding): void {
    this.db
      .prepare(
        `INSERT INTO agent_bindings (
           instance_id, agent_definition_id, definition_revision, socket,
           session_name, session_id, pane_id, generation, state, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(instance_id) DO UPDATE SET
           agent_definition_id = excluded.agent_definition_id,
           definition_revision = excluded.definition_revision,
           socket = excluded.socket,
           session_name = excluded.session_name,
           session_id = excluded.session_id,
           pane_id = excluded.pane_id,
           generation = excluded.generation,
           state = excluded.state,
           updated_at = excluded.updated_at`,
      )
      .run(
        binding.instanceId,
        binding.agentDefinitionId,
        binding.definitionRevision,
        binding.socket,
        binding.sessionName,
        binding.sessionId ?? null,
        binding.paneId ?? null,
        binding.generation,
        binding.state,
        binding.updatedAt,
      )
  }

  setBindingState(instanceId: string, state: AgentInstanceState, updatedAt = nowIso()): void {
    this.db
      .prepare('UPDATE agent_bindings SET state = ?, updated_at = ? WHERE instance_id = ?')
      .run(state, updatedAt, instanceId)
  }

  findBindingBySessionId(sessionId: string): AgentInstanceBinding | undefined {
    const row = this.db
      .prepare('SELECT * FROM agent_bindings WHERE session_id = ?')
      .get(sessionId)
    return row === undefined ? undefined : rowToBinding(row)
  }

  listIsolated(socket?: string): IsolatedSession[] {
    const rows =
      socket === undefined
        ? this.db.prepare('SELECT * FROM agent_isolated_sessions ORDER BY session_name').all()
        : this.db
            .prepare(
              'SELECT * FROM agent_isolated_sessions WHERE socket = ? ORDER BY session_name',
            )
            .all(socket)
    return rows.map(rowToIsolated)
  }

  /**
   * Replace the isolated marker set for one socket with the current observation.
   * `firstSeenAt` survives repeated reconciliations.
   */
  syncIsolated(
    socket: string,
    observed: readonly { sessionName: string; sessionId: string }[],
  ): IsolatedSession[] {
    const existing = new Map(
      this.listIsolated(socket).map((row) => [row.sessionName, row] as const),
    )
    const keep = new Set(observed.map((entry) => entry.sessionName))
    const at = nowIso()

    this.db.exec('BEGIN')
    try {
      for (const sessionName of existing.keys()) {
        if (keep.has(sessionName)) continue
        this.db
          .prepare(
            'DELETE FROM agent_isolated_sessions WHERE socket = ? AND session_name = ?',
          )
          .run(socket, sessionName)
      }
      for (const entry of observed) {
        const prior = existing.get(entry.sessionName)
        this.db
          .prepare(
            `INSERT INTO agent_isolated_sessions (
               socket, session_name, session_id, first_seen_at, updated_at
             ) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(socket, session_name) DO UPDATE SET
               session_id = excluded.session_id,
               updated_at = excluded.updated_at`,
          )
          .run(socket, entry.sessionName, entry.sessionId, prior?.firstSeenAt ?? at, at)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return this.listIsolated(socket)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
