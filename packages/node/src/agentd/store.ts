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
  AgentCommandIntent,
  AgentInstanceBinding,
  AgentInstanceState,
  AgentIntentAction,
  AgentIntentState,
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
  {
    version: 2,
    name: 'workspace-binding-and-intents',
    up: [
      // WP07 freezes the creation inputs on the binding. Nullable so an existing
      // M3 binding stays readable; new managed rows always fill them.
      `ALTER TABLE agent_bindings ADD COLUMN socket_id TEXT`,
      `ALTER TABLE agent_bindings ADD COLUMN agent_kind TEXT`,
      `ALTER TABLE agent_bindings ADD COLUMN workspace_id TEXT`,
      `ALTER TABLE agent_bindings ADD COLUMN canonical_path TEXT`,
      `ALTER TABLE agent_bindings ADD COLUMN fs_dev TEXT`,
      `ALTER TABLE agent_bindings ADD COLUMN fs_ino TEXT`,
      `ALTER TABLE agent_bindings ADD COLUMN template_version TEXT`,
      `ALTER TABLE agent_bindings ADD COLUMN release_digest TEXT`,
      `CREATE INDEX IF NOT EXISTS agent_bindings_workspace
         ON agent_bindings (canonical_path, state)`,
      // Intent is written before any tmux side effect and is keyed by the
      // control requestKey; a replay returns the stored result and never
      // creates a second session. operationId is unique for the same reason.
      `CREATE TABLE IF NOT EXISTS agent_intents (
         request_key      TEXT NOT NULL PRIMARY KEY,
         operation_id     TEXT NOT NULL,
         request_hash     TEXT NOT NULL,
         action           TEXT NOT NULL CHECK (action IN ('create', 'terminate')),
         instance_id      TEXT NOT NULL,
         state            TEXT NOT NULL,
         session_name     TEXT,
         socket           TEXT,
         socket_id        TEXT,
         workspace_id     TEXT,
         canonical_path   TEXT,
         fs_dev           TEXT,
         fs_ino           TEXT,
         agent_kind       TEXT,
         template_version TEXT,
         release_digest   TEXT,
         result_json      TEXT,
         created_at       TEXT NOT NULL,
         updated_at       TEXT NOT NULL
       )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS agent_intents_operation
         ON agent_intents (operation_id)`,
      `CREATE INDEX IF NOT EXISTS agent_intents_instance
         ON agent_intents (instance_id)`,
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
  const socketId = optionalString(row.socket_id)
  const agentKind = optionalString(row.agent_kind)
  const workspaceId = optionalString(row.workspace_id)
  const canonicalPath = optionalString(row.canonical_path)
  const fsDev = optionalString(row.fs_dev)
  const fsIno = optionalString(row.fs_ino)
  const templateVersion = optionalString(row.template_version)
  const releaseDigest = optionalString(row.release_digest)
  return {
    instanceId: String(row.instance_id),
    agentDefinitionId: String(row.agent_definition_id),
    definitionRevision: String(row.definition_revision),
    socket: String(row.socket),
    ...(socketId === undefined ? {} : { socketId }),
    sessionName: String(row.session_name),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(paneId === undefined ? {} : { paneId }),
    generation: Number(row.generation),
    state: String(row.state) as AgentInstanceState,
    ...(agentKind === 'claude' || agentKind === 'codex' ? { agentKind } : {}),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(canonicalPath === undefined ? {} : { canonicalPath }),
    ...(fsDev === undefined ? {} : { fsDev }),
    ...(fsIno === undefined ? {} : { fsIno }),
    ...(templateVersion === undefined ? {} : { templateVersion }),
    ...(releaseDigest === undefined ? {} : { releaseDigest }),
    updatedAt: String(row.updated_at),
  }
}

function rowToIntent(row: Record<string, unknown>): AgentCommandIntent {
  const optional = (key: string): string | undefined => optionalString(row[key])
  const intent: AgentCommandIntent = {
    requestKey: String(row.request_key),
    operationId: String(row.operation_id),
    requestHash: String(row.request_hash),
    action: String(row.action) as AgentIntentAction,
    instanceId: String(row.instance_id),
    state: String(row.state) as AgentIntentState,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
  const sessionName = optional('session_name')
  if (sessionName !== undefined) intent.sessionName = sessionName
  const socket = optional('socket')
  if (socket !== undefined) intent.socket = socket
  const socketId = optional('socket_id')
  if (socketId !== undefined) intent.socketId = socketId
  const workspaceId = optional('workspace_id')
  if (workspaceId !== undefined) intent.workspaceId = workspaceId
  const canonicalPath = optional('canonical_path')
  if (canonicalPath !== undefined) intent.canonicalPath = canonicalPath
  const fsDev = optional('fs_dev')
  if (fsDev !== undefined) intent.fsDev = fsDev
  const fsIno = optional('fs_ino')
  if (fsIno !== undefined) intent.fsIno = fsIno
  const agentKind = optional('agent_kind')
  if (agentKind === 'claude' || agentKind === 'codex') intent.agentKind = agentKind
  const templateVersion = optional('template_version')
  if (templateVersion !== undefined) intent.templateVersion = templateVersion
  const releaseDigest = optional('release_digest')
  if (releaseDigest !== undefined) intent.releaseDigest = releaseDigest
  const resultJson = optional('result_json')
  if (resultJson !== undefined) intent.resultJson = resultJson
  return intent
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
           socket_id, session_name, session_id, pane_id, generation, state,
           agent_kind, workspace_id, canonical_path, fs_dev, fs_ino,
           template_version, release_digest, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(instance_id) DO UPDATE SET
           agent_definition_id = excluded.agent_definition_id,
           definition_revision = excluded.definition_revision,
           socket = excluded.socket,
           socket_id = excluded.socket_id,
           session_name = excluded.session_name,
           session_id = excluded.session_id,
           pane_id = excluded.pane_id,
           generation = excluded.generation,
           state = excluded.state,
           agent_kind = excluded.agent_kind,
           workspace_id = excluded.workspace_id,
           canonical_path = excluded.canonical_path,
           fs_dev = excluded.fs_dev,
           fs_ino = excluded.fs_ino,
           template_version = excluded.template_version,
           release_digest = excluded.release_digest,
           updated_at = excluded.updated_at`,
      )
      .run(
        binding.instanceId,
        binding.agentDefinitionId,
        binding.definitionRevision,
        binding.socket,
        binding.socketId ?? null,
        binding.sessionName,
        binding.sessionId ?? null,
        binding.paneId ?? null,
        binding.generation,
        binding.state,
        binding.agentKind ?? null,
        binding.workspaceId ?? null,
        binding.canonicalPath ?? null,
        binding.fsDev ?? null,
        binding.fsIno ?? null,
        binding.templateVersion ?? null,
        binding.releaseDigest ?? null,
        binding.updatedAt,
      )
  }

  /** Bindings frozen to one canonical workspace (managed ownership). */
  listBindingsByWorkspace(canonicalPath: string): AgentInstanceBinding[] {
    return this.db
      .prepare(
        'SELECT * FROM agent_bindings WHERE canonical_path = ? ORDER BY instance_id',
      )
      .all(canonicalPath)
      .map(rowToBinding)
  }

  getIntentByRequestKey(requestKey: string): AgentCommandIntent | undefined {
    const row = this.db
      .prepare('SELECT * FROM agent_intents WHERE request_key = ?')
      .get(requestKey)
    return row === undefined ? undefined : rowToIntent(row)
  }

  getIntentByOperationId(operationId: string): AgentCommandIntent | undefined {
    const row = this.db
      .prepare('SELECT * FROM agent_intents WHERE operation_id = ?')
      .get(operationId)
    return row === undefined ? undefined : rowToIntent(row)
  }

  upsertIntent(intent: AgentCommandIntent): void {
    this.db
      .prepare(
        `INSERT INTO agent_intents (
           request_key, operation_id, request_hash, action, instance_id, state,
           session_name, socket, socket_id, workspace_id, canonical_path,
           fs_dev, fs_ino, agent_kind, template_version, release_digest,
           result_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(request_key) DO UPDATE SET
           operation_id = excluded.operation_id,
           request_hash = excluded.request_hash,
           action = excluded.action,
           instance_id = excluded.instance_id,
           state = excluded.state,
           session_name = excluded.session_name,
           socket = excluded.socket,
           socket_id = excluded.socket_id,
           workspace_id = excluded.workspace_id,
           canonical_path = excluded.canonical_path,
           fs_dev = excluded.fs_dev,
           fs_ino = excluded.fs_ino,
           agent_kind = excluded.agent_kind,
           template_version = excluded.template_version,
           release_digest = excluded.release_digest,
           result_json = excluded.result_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        intent.requestKey,
        intent.operationId,
        intent.requestHash,
        intent.action,
        intent.instanceId,
        intent.state,
        intent.sessionName ?? null,
        intent.socket ?? null,
        intent.socketId ?? null,
        intent.workspaceId ?? null,
        intent.canonicalPath ?? null,
        intent.fsDev ?? null,
        intent.fsIno ?? null,
        intent.agentKind ?? null,
        intent.templateVersion ?? null,
        intent.releaseDigest ?? null,
        intent.resultJson ?? null,
        intent.createdAt,
        intent.updatedAt,
      )
  }

  setBindingState(instanceId: string, state: AgentInstanceState, updatedAt = nowIso()): void {
    this.db
      .prepare('UPDATE agent_bindings SET state = ?, updated_at = ? WHERE instance_id = ?')
      .run(state, updatedAt, instanceId)
  }

  findBindingBySessionId(sessionId: string): AgentInstanceBinding | undefined {
    // tmux session ids restart at `$0` with every server incarnation and the
    // binding table keeps historical (lost) rows. Prefer the live claimed row
    // so a stale `$N` cannot shadow the session a fresh create just bound.
    const row = this.db
      .prepare(
        `SELECT * FROM agent_bindings WHERE session_id = ?
         ORDER BY CASE state WHEN 'claimed' THEN 0 ELSE 1 END, updated_at DESC
         LIMIT 1`,
      )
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
