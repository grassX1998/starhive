import { DatabaseSync } from 'node:sqlite'

export interface DeviceRow {
  id: string
  hostname: string
  secretHash: string
  createdAt: string
  lastSeenAt: string | null
  version: string
  os: string
  arch: string
  configRevApplied: number | null
}

export interface DeviceInsert {
  id: string
  hostname: string
  secretHash: string
  createdAt: string
  lastSeenAt: string | null
  version: string
  os: string
  arch: string
  configRevApplied: number | null
}

export interface DeviceHelloUpdate {
  hostname: string
  version: string
  os: string
  arch: string
  lastSeenAt: string
}

interface Migration {
  version: number
  sql: string
}

/**
 * 只进不退的迁移。新增变更时追加新版本，禁止修改已发布版本的 SQL。
 * schema_version 记录当前已应用的最高版本。
 */
const MIGRATIONS: readonly Migration[] = [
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
] as const

function asString(value: unknown): string {
  return typeof value === 'string' ? value : String(value)
}

function asNullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : asString(value)
}

function asNullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value)
}

function toDeviceRow(row: Record<string, unknown>): DeviceRow {
  return {
    id: asString(row.id),
    hostname: asString(row.hostname),
    secretHash: asString(row.secret_hash),
    createdAt: asString(row.created_at),
    lastSeenAt: asNullableString(row.last_seen_at),
    version: asString(row.version),
    os: asString(row.os),
    arch: asString(row.arch),
    configRevApplied: asNullableNumber(row.config_rev_applied),
  }
}

/** node:sqlite 状态库。所有方法同步；gateway 单进程内无需额外锁。 */
export class Store {
  private readonly db: DatabaseSync

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath)
  }

  migrate(): void {
    this.db.prepare('PRAGMA journal_mode = WAL').get()
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)')

    const row = this.db.prepare('SELECT version FROM schema_version ORDER BY version DESC LIMIT 1').get()
    let current = row === undefined ? 0 : Number(row.version)
    if (row === undefined) {
      this.db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(0)
    }

    const latest = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0
    if (current > latest) {
      throw new Error(
        `database schema version ${current} is newer than this gateway supports (${latest}); refusing to run`,
      )
    }

    for (const migration of MIGRATIONS) {
      if (migration.version <= current) continue
      this.db.exec('BEGIN IMMEDIATE')
      try {
        this.db.exec(migration.sql)
        this.db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(migration.version)
        this.db.exec('COMMIT')
      } catch (error) {
        try {
          this.db.exec('ROLLBACK')
        } catch {
          // 保留原始迁移错误。
        }
        throw error
      }
      current = migration.version
    }
  }

  close(): void {
    if (this.db.isOpen) this.db.close()
  }

  insertDevice(device: DeviceInsert): void {
    this.db
      .prepare(
        `INSERT INTO devices
          (id, hostname, secret_hash, created_at, last_seen_at, version, os, arch, config_rev_applied)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        device.id,
        device.hostname,
        device.secretHash,
        device.createdAt,
        device.lastSeenAt,
        device.version,
        device.os,
        device.arch,
        device.configRevApplied,
      )
  }

  getDevice(id: string): DeviceRow | undefined {
    const row = this.db.prepare('SELECT * FROM devices WHERE id = ?').get(id)
    return row === undefined ? undefined : toDeviceRow(row)
  }

  listDevices(): DeviceRow[] {
    return this.db.prepare('SELECT * FROM devices ORDER BY created_at ASC').all().map(toDeviceRow)
  }

  updateDeviceHello(id: string, hello: DeviceHelloUpdate): void {
    this.db
      .prepare(
        `UPDATE devices
            SET hostname = ?, version = ?, os = ?, arch = ?, last_seen_at = ?
          WHERE id = ?`,
      )
      .run(hello.hostname, hello.version, hello.os, hello.arch, hello.lastSeenAt, id)
  }

  touchDevice(id: string, lastSeenAt: string): void {
    this.db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(lastSeenAt, id)
  }

  setConfigRevApplied(id: string, rev: number): void {
    this.db.prepare('UPDATE devices SET config_rev_applied = ? WHERE id = ?').run(rev, id)
  }

  createJoinToken(token: { hash: string; createdAt: string; expiresAt: string }): void {
    this.db
      .prepare('INSERT INTO join_tokens (hash, created_at, expires_at) VALUES (?, ?, ?)')
      .run(token.hash, token.createdAt, token.expiresAt)
  }

  /**
   * 原子消费 join token 并创建设备。
   * 单条条件 UPDATE 的结果（changes）决定是否消费成功；token 消费与设备插入同一事务。
   */
  enrollDevice(args: {
    tokenHash: string
    now: string
    device: DeviceInsert
  }): boolean {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const consumed = this.db
        .prepare(
          `UPDATE join_tokens
              SET used_at = ?, used_by_device = ?
            WHERE hash = ? AND used_at IS NULL AND expires_at > ?`,
        )
        .run(args.now, args.device.id, args.tokenHash, args.now)
      if (Number(consumed.changes) === 0) {
        this.db.exec('ROLLBACK')
        return false
      }
      this.db
        .prepare(
          `INSERT INTO devices
            (id, hostname, secret_hash, created_at, last_seen_at, version, os, arch, config_rev_applied)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          args.device.id,
          args.device.hostname,
          args.device.secretHash,
          args.device.createdAt,
          args.device.lastSeenAt,
          args.device.version,
          args.device.os,
          args.device.arch,
          args.device.configRevApplied,
        )
      this.db.exec('COMMIT')
      return true
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // 保留原始错误。
      }
      throw error
    }
  }

  createAdminSession(session: { idHash: string; createdAt: string; expiresAt: string }): void {
    this.db
      .prepare('INSERT INTO admin_sessions (id_hash, created_at, expires_at) VALUES (?, ?, ?)')
      .run(session.idHash, session.createdAt, session.expiresAt)
  }

  getAdminSession(idHash: string, now: string): { expiresAt: string } | undefined {
    const row = this.db
      .prepare('SELECT expires_at FROM admin_sessions WHERE id_hash = ? AND expires_at > ?')
      .get(idHash, now)
    if (row === undefined) return undefined
    return { expiresAt: asString(row.expires_at) }
  }

  deleteAdminSession(idHash: string): void {
    this.db.prepare('DELETE FROM admin_sessions WHERE id_hash = ?').run(idHash)
  }
}
