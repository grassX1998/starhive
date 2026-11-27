import type { DatabaseSync } from 'node:sqlite'

interface Migration {
  version: number
  sql?: string
  apply?: (db: DatabaseSync) => void
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>
  return rows.some(row => row.name === column)
}

function ensureAutoUpdateSchema(db: DatabaseSync): void {
  if (!hasColumn(db, 'devices', 'auto_update')) {
    db.exec('ALTER TABLE devices ADD COLUMN auto_update INTEGER NOT NULL DEFAULT 0;')
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `)
}

function ensureMeshSchema(db: DatabaseSync): void {
  const columns: ReadonlyArray<[string, string]> = [
    ['tailnet_ip', 'TEXT'],
    ['tailnet_name', 'TEXT'],
    ['peer_port', 'INTEGER'],
    ['web_enabled', 'INTEGER NOT NULL DEFAULT 0'],
    ['web_bind', 'TEXT'],
    ['web_port', 'INTEGER'],
    ['cert_serial', 'TEXT'],
    ['cert_expires_at', 'TEXT'],
  ]
  for (const [col, def] of columns) {
    if (!hasColumn(db, 'devices', col)) {
      db.exec(`ALTER TABLE devices ADD COLUMN ${col} ${def};`)
    }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS revoked_devices (
      device_id TEXT PRIMARY KEY,
      revoked_at TEXT NOT NULL,
      reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_revoked_devices_at ON revoked_devices (revoked_at);
  `)
}

function ensureTailnetPolicySchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tailnet_policy_revisions (
      revision INTEGER PRIMARY KEY,
      model_json TEXT NOT NULL,
      compiled_json TEXT NOT NULL,
      compiled_sha256 TEXT NOT NULL,
      message TEXT NOT NULL,
      changes_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tailnet_policy_created_at
      ON tailnet_policy_revisions (created_at);
  `)
}

function ensureDeviceDisplayNameSchema(db: DatabaseSync): void {
  if (!hasColumn(db, 'devices', 'display_name')) {
    db.exec('ALTER TABLE devices ADD COLUMN display_name TEXT;')
  }
}

/**
 * 只进不退的迁移。新增变更时追加新版本，禁止修改已发布版本的 SQL。
 * schema_version 记录当前已应用的最高版本。
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE devices (
        id TEXT PRIMARY KEY,
        hostname TEXT NOT NULL,
        secret_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT,
        version TEXT NOT NULL,
        os TEXT NOT NULL,
        arch TEXT NOT NULL,
        config_rev_applied INTEGER
      );
      CREATE INDEX idx_devices_last_seen ON devices(last_seen_at);

      CREATE TABLE join_tokens (
        hash TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        used_by_device TEXT
      );
      CREATE INDEX idx_join_tokens_expires ON join_tokens(expires_at);

      CREATE TABLE admin_sessions (
        id_hash TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE INDEX idx_admin_sessions_expires ON admin_sessions(expires_at);

      CREATE TABLE updates (
        update_id TEXT PRIMARY KEY,
        target TEXT NOT NULL,
        from_version TEXT NOT NULL,
        to_version TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        finished_at TEXT,
        detail TEXT
      );
      CREATE INDEX idx_updates_target ON updates(target);
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE updates ADD COLUMN phase TEXT;
    `,
  },
  {
    version: 3,
    sql: `
      CREATE TABLE state_counters (
        name TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      );
    `,
  },
  {
    version: 4,
    sql: `
      ALTER TABLE devices ADD COLUMN home TEXT;
    `,
  },
  {
    version: 5,
    sql: `
      ALTER TABLE devices ADD COLUMN tools TEXT;
    `,
  },
  {
    version: 6,
    sql: `
      CREATE TABLE net_issuances (
        id TEXT PRIMARY KEY,
        key_id TEXT NOT NULL,
        join_token_hash TEXT,
        tag TEXT NOT NULL,
        created_at TEXT NOT NULL,
        node_id TEXT
      );
      CREATE INDEX idx_net_issuances_join_token ON net_issuances(join_token_hash);
      CREATE INDEX idx_net_issuances_node ON net_issuances(node_id);
    `,
  },
  {
    version: 7,
    sql: `
      ALTER TABLE devices ADD COLUMN caps TEXT;
    `,
  },
  {
    version: 8,
    sql: `
      CREATE TABLE projects (
        device_id TEXT NOT NULL,
        path TEXT NOT NULL,
        added_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, path)
      );
    `,
  },
  {
    // Phase C：引擎安装状态与按设备的安装策略。旧版 hub 遇到更高 schema 会拒绝启动。
    version: 9,
    sql: `
      ALTER TABLE devices ADD COLUMN engines TEXT;
      ALTER TABLE devices ADD COLUMN engine_policy TEXT;
    `,
  },
  {
    // Agent 配置中心 v2：设备 × 对话 Token 用量账本。
    version: 10,
    sql: `
      CREATE TABLE usage_ledger (
        device_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        cwd TEXT NOT NULL,
        engine TEXT NOT NULL,
        auth_mode TEXT NOT NULL,
        provider_id TEXT,
        model TEXT,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        reasoning_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        total_tokens INTEGER NOT NULL,
        native_cost_usd REAL,
        PRIMARY KEY (device_id, chat_id, seq)
      );
      CREATE INDEX idx_usage_ledger_ts ON usage_ledger (ts);
      CREATE INDEX idx_usage_ledger_device_ts ON usage_ledger (device_id, ts);
    `,
  },
  {
    // GitHub Release 同步与每设备/Hub 独立自动更新开关（默认关闭）。
    version: 11,
    apply: ensureAutoUpdateSchema,
  },
  {
    // 兼容历史上已占用过 schema_version=11 的生产库，幂等补齐 auto_update 与 gateway_settings。
    version: 12,
    apply: ensureAutoUpdateSchema,
  },
  {
    // mesh.v1：幂等补齐设备直连端点、本地 Web 配置、mTLS 证书记录与吊销列表。
    version: 13,
    apply: ensureMeshSchema,
  },
  {
    // tailnet.policy.v1：域内 Tailnet 网络策略模型、编译快照与发布历史。
    version: 14,
    apply: ensureTailnetPolicySchema,
  },
  {
    // 设备自定义显示名（独立于 OS 上报的 hostname，重连不覆盖）。
    version: 15,
    apply: ensureDeviceDisplayNameSchema,
  },
] as const

export function runStoreMigrations(db: DatabaseSync): void {
  db.prepare('PRAGMA journal_mode = WAL').get()
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)')

  const row = db.prepare('SELECT version FROM schema_version ORDER BY version DESC LIMIT 1').get()
  let current = row === undefined ? 0 : Number(row.version)
  if (row === undefined) {
    db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(0)
  }

  const latest = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0
  if (current > latest) {
    throw new Error(
      `database schema version ${current} is newer than this gateway supports (${latest}); refusing to run`,
    )
  }

  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue
    db.exec('BEGIN IMMEDIATE')
    try {
      if (migration.sql !== undefined) db.exec(migration.sql)
      migration.apply?.(db)
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(migration.version)
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // 保留原始迁移错误。
      }
      throw error
    }
    current = migration.version
  }
}
