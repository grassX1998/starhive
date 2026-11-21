import { DatabaseSync } from 'node:sqlite'

import {
  deviceCapsSchema,
  deviceToolsSchema,
  engineInstallPolicySchema,
  engineStatusMapSchema,
  type DeviceCap,
  type DeviceTools,
  type EngineInstallPolicy,
  type EngineStatusMap,
  type UpdateStatus,
} from '@starhive/protocol'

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
  /** 设备用户 home 目录（broker hello 上报）；旧设备可能为 null。 */
  home: string | null
  /** broker hello 上报的 agent 工具可用性；旧设备可能为 null。 */
  tools: DeviceTools | null
  /** broker hello 上报的能力（fs/git/chat）；旧 broker 为 null。 */
  caps: DeviceCap[] | null
  /** broker 上报的三引擎安装状态（Phase C）；未上报为 null。 */
  engines: EngineStatusMap | null
  /** 引擎安装策略（auto/manual/off）；未设置为 null（视为 auto）。 */
  enginePolicy: EngineInstallPolicy | null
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
  home?: string | null
  tools?: DeviceTools | null
  caps?: DeviceCap[] | null
}

export interface DeviceHelloUpdate {
  hostname: string
  version: string
  os: string
  arch: string
  lastSeenAt: string
  /** 省略时保留已持久化的 home（兼容旧 broker）。 */
  home?: string | null
  /** 省略时保留已持久化的 tools（兼容旧 broker）。 */
  tools?: DeviceTools | null
  /** hello.caps；旧 broker 省略时传 null 清空旧能力声明。 */
  caps?: DeviceCap[] | null
  /** hello/heartbeat 上报的引擎状态；未协商 engines.v1 时传 null 清空旧值。 */
  engines?: EngineStatusMap | null
}

export interface UpdateRow {
  updateId: string
  target: string
  from: string
  to: string
  status: UpdateStatus
  createdAt: string
  finishedAt: string | null
  detail: string | null
  /** 最近一次上报的执行 phase（prepared/downloading/...），仅用于展示。 */
  phase: string | null
}

export interface UpdateInsert {
  updateId: string
  target: string
  from: string
  to: string
  status: UpdateStatus
  createdAt: string
  phase?: string | null
}

export interface UpdateQuery {
  target?: string
  status?: UpdateStatus
  limit?: number
}

export interface UpdatePatch {
  status?: UpdateStatus
  finishedAt?: string | null
  detail?: string | null
  phase?: string | null
}

/** tailnet 签发记录：pre-auth key ↔ join token ↔ headscale node。 */
export interface NetIssuanceRow {
  id: string
  keyId: string
  joinTokenHash: string | null
  tag: string
  createdAt: string
  nodeId: string | null
}

export interface JoinTokenRow {
  hash: string
  createdAt: string
  expiresAt: string
  usedAt: string | null
  usedByDevice: string | null
}

/** 项目行：设备 + 文件夹绝对路径。addedAt 为 epoch 毫秒，对外 DTO 转 ISO 时间戳。 */
export interface ProjectRow {
  deviceId: string
  path: string
  addedAt: number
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

function asTools(value: unknown): DeviceTools | null {
  if (typeof value !== 'string' || value === '') return null
  try {
    const parsed = deviceToolsSchema.safeParse(JSON.parse(value) as unknown)
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function asCaps(value: unknown): DeviceCap[] | null {
  if (typeof value !== 'string' || value === '') return null
  try {
    const parsed = deviceCapsSchema.safeParse(JSON.parse(value) as unknown)
    return parsed.success ? [...parsed.data] : null
  } catch {
    return null
  }
}

function serializeCaps(caps: DeviceCap[] | null | undefined): string | null {
  return caps === undefined || caps === null ? null : JSON.stringify(caps)
}

function asEngines(value: unknown): EngineStatusMap | null {
  if (typeof value !== 'string' || value === '') return null
  try {
    const parsed = engineStatusMapSchema.safeParse(JSON.parse(value) as unknown)
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

function serializeEngines(engines: EngineStatusMap | null | undefined): string | null {
  return engines === undefined || engines === null ? null : JSON.stringify(engines)
}

function asEnginePolicy(value: unknown): EngineInstallPolicy | null {
  if (typeof value !== 'string' || value === '') return null
  const parsed = engineInstallPolicySchema.safeParse(value)
  return parsed.success ? parsed.data : null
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
    home: asNullableString(row.home),
    tools: asTools(row.tools),
    caps: asCaps(row.caps),
    engines: asEngines(row.engines),
    enginePolicy: asEnginePolicy(row.engine_policy),
  }
}

function toUpdateRow(row: Record<string, unknown>): UpdateRow {  return {
    updateId: asString(row.update_id),
    target: asString(row.target),
    from: asString(row.from_version),
    to: asString(row.to_version),
    status: asString(row.status) as UpdateStatus,
    createdAt: asString(row.created_at),
    finishedAt: asNullableString(row.finished_at),
    detail: asNullableString(row.detail),
    phase: asNullableString(row.phase),
  }
}

function toNetIssuanceRow(row: Record<string, unknown>): NetIssuanceRow {
  return {
    id: asString(row.id),
    keyId: asString(row.key_id),
    joinTokenHash: asNullableString(row.join_token_hash),
    tag: asString(row.tag),
    createdAt: asString(row.created_at),
    nodeId: asNullableString(row.node_id),
  }
}

function toJoinTokenRow(row: Record<string, unknown>): JoinTokenRow {
  return {
    hash: asString(row.hash),
    createdAt: asString(row.created_at),
    expiresAt: asString(row.expires_at),
    usedAt: asNullableString(row.used_at),
    usedByDevice: asNullableString(row.used_by_device),
  }
}

function toProjectRow(row: Record<string, unknown>): ProjectRow {
  return {
    deviceId: asString(row.device_id),
    path: asString(row.path),
    addedAt: Number(row.added_at),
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
          (id, hostname, secret_hash, created_at, last_seen_at, version, os, arch, config_rev_applied, home, tools, caps)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        device.home ?? null,
        device.tools === undefined || device.tools === null ? null : JSON.stringify(device.tools),
        serializeCaps(device.caps),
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
            SET hostname = ?, version = ?, os = ?, arch = ?, last_seen_at = ?,
                home = COALESCE(?, home),
                tools = COALESCE(?, tools),
                caps = ?,
                engines = ?
          WHERE id = ?`,
      )
      .run(
        hello.hostname,
        hello.version,
        hello.os,
        hello.arch,
        hello.lastSeenAt,
        hello.home ?? null,
        hello.tools === undefined || hello.tools === null ? null : JSON.stringify(hello.tools),
        serializeCaps(hello.caps),
        serializeEngines(hello.engines),
        id,
      )
  }

  /** 更新设备引擎状态；null 清空（未协商 engines.v1 或设备未上报）。 */
  setDeviceEngines(id: string, engines: EngineStatusMap | null): void {
    this.db
      .prepare('UPDATE devices SET engines = ? WHERE id = ?')
      .run(serializeEngines(engines), id)
  }

  /** 设备引擎安装策略；未设置时返回默认 auto。 */
  getEnginePolicy(id: string): EngineInstallPolicy {
    const row = this.db.prepare('SELECT engine_policy FROM devices WHERE id = ?').get(id)
    return asEnginePolicy(row?.engine_policy) ?? 'auto'
  }

  setEnginePolicy(id: string, policy: EngineInstallPolicy): void {
    this.db.prepare('UPDATE devices SET engine_policy = ? WHERE id = ?').run(policy, id)
  }

  /** 移除设备（吊销凭据）：同事务级联删除该设备的项目，再删除设备行与凭据摘要。 */
  deleteDevice(id: string): boolean {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('DELETE FROM projects WHERE device_id = ?').run(id)
      const result = this.db.prepare('DELETE FROM devices WHERE id = ?').run(id)
      this.db.exec('COMMIT')
      return Number(result.changes) > 0
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // 保留原始错误。
      }
      throw error
    }
  }

  /** 添加项目；同一 (device_id, path) 已存在时保留原记录（幂等）。 */
  addProject(deviceId: string, path: string, addedAt: number): ProjectRow {
    this.db
      .prepare(
        `INSERT INTO projects (device_id, path, added_at) VALUES (?, ?, ?)
         ON CONFLICT(device_id, path) DO NOTHING`,
      )
      .run(deviceId, path, addedAt)
    const row = this.db
      .prepare('SELECT * FROM projects WHERE device_id = ? AND path = ?')
      .get(deviceId, path)
    if (row === undefined) {
      throw new Error(`project insert did not persist: ${deviceId}:${path}`)
    }
    return toProjectRow(row)
  }

  listProjects(): ProjectRow[] {
    return this.db
      .prepare('SELECT * FROM projects ORDER BY added_at ASC, device_id ASC, path ASC')
      .all()
      .map(toProjectRow)
  }

  /** 删除项目；不存在返回 false（调用方仍按成功处理）。 */
  deleteProject(deviceId: string, path: string): boolean {
    const result = this.db
      .prepare('DELETE FROM projects WHERE device_id = ? AND path = ?')
      .run(deviceId, path)
    return Number(result.changes) > 0
  }

  createNetIssuance(issuance: {
    id: string
    keyId: string
    joinTokenHash: string | null
    tag: string
    createdAt: string
  }): void {
    this.db
      .prepare(
        `INSERT INTO net_issuances (id, key_id, join_token_hash, tag, created_at, node_id)
         VALUES (?, ?, ?, ?, ?, NULL)`,
      )
      .run(issuance.id, issuance.keyId, issuance.joinTokenHash, issuance.tag, issuance.createdAt)
  }

  getNetIssuance(id: string): NetIssuanceRow | undefined {
    const row = this.db.prepare('SELECT * FROM net_issuances WHERE id = ?').get(id)
    return row === undefined ? undefined : toNetIssuanceRow(row)
  }

  getNetIssuanceByJoinTokenHash(hash: string): NetIssuanceRow | undefined {
    const row = this.db
      .prepare('SELECT * FROM net_issuances WHERE join_token_hash = ? ORDER BY created_at DESC LIMIT 1')
      .get(hash)
    return row === undefined ? undefined : toNetIssuanceRow(row)
  }

  listNetIssuances(): NetIssuanceRow[] {
    return this.db.prepare('SELECT * FROM net_issuances ORDER BY created_at ASC').all().map(toNetIssuanceRow)
  }

  setNetIssuanceNodeId(id: string, nodeId: string): void {
    this.db.prepare('UPDATE net_issuances SET node_id = ? WHERE id = ?').run(nodeId, id)
  }

  getJoinToken(hash: string): JoinTokenRow | undefined {
    const row = this.db.prepare('SELECT * FROM join_tokens WHERE hash = ?').get(hash)
    return row === undefined ? undefined : toJoinTokenRow(row)
  }

  /** 设备 enroll 时消费的 join token（用于找到对应 tailnet 签发记录）。 */
  findJoinTokenByDevice(deviceId: string): JoinTokenRow | undefined {
    const row = this.db
      .prepare('SELECT * FROM join_tokens WHERE used_by_device = ? ORDER BY used_at DESC LIMIT 1')
      .get(deviceId)
    return row === undefined ? undefined : toJoinTokenRow(row)
  }

  touchDevice(id: string, lastSeenAt: string): void {
    this.db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(lastSeenAt, id)
  }

  setConfigRevApplied(id: string, rev: number): void {
    this.db.prepare('UPDATE devices SET config_rev_applied = ? WHERE id = ?').run(rev, id)
  }

  /** 读取持久化计数器（例如 broker 连接代际）；不存在返回 undefined。 */
  getCounter(name: string): number | undefined {
    const row = this.db.prepare('SELECT value FROM state_counters WHERE name = ?').get(name)
    return row === undefined ? undefined : Number(row.value)
  }

  /** 写入持久化计数器（upsert）。 */
  setCounter(name: string, value: number): void {
    this.db
      .prepare(
        `INSERT INTO state_counters (name, value) VALUES (?, ?)
         ON CONFLICT(name) DO UPDATE SET value = excluded.value`,
      )
      .run(name, value)
  }

  createJoinToken(token: { hash: string; createdAt: string; expiresAt: string }): void {
    this.db
      .prepare('INSERT INTO join_tokens (hash, created_at, expires_at) VALUES (?, ?, ?)')
      .run(token.hash, token.createdAt, token.expiresAt)
  }

  /** join token 是否仍可用（未使用且未过期）；用于安装脚本与下载鉴权，不消费令牌。 */
  isJoinTokenUsable(hash: string, now: string): boolean {
    const row = this.db
      .prepare('SELECT hash FROM join_tokens WHERE hash = ? AND used_at IS NULL AND expires_at > ?')
      .get(hash, now)
    return row !== undefined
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
            (id, hostname, secret_hash, created_at, last_seen_at, version, os, arch, config_rev_applied, home, tools, caps)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          args.device.home ?? null,
          args.device.tools === undefined || args.device.tools === null
            ? null
            : JSON.stringify(args.device.tools),
          serializeCaps(args.device.caps),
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

  createUpdate(update: UpdateInsert): void {
    this.db
      .prepare(
        `INSERT INTO updates
          (update_id, target, from_version, to_version, status, created_at, phase)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        update.updateId,
        update.target,
        update.from,
        update.to,
        update.status,
        update.createdAt,
        update.phase ?? null,
      )
  }

  getUpdate(updateId: string): UpdateRow | undefined {
    const row = this.db.prepare('SELECT * FROM updates WHERE update_id = ?').get(updateId)
    return row === undefined ? undefined : toUpdateRow(row)
  }

  listUpdates(query: UpdateQuery = {}): UpdateRow[] {
    const conditions: string[] = []
    const params: (string | number)[] = []
    if (query.target !== undefined) {
      conditions.push('target = ?')
      params.push(query.target)
    }
    if (query.status !== undefined) {
      conditions.push('status = ?')
      params.push(query.status)
    }
    const where = conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`
    const limit = query.limit ?? 100
    const rows = this.db
      .prepare(`SELECT * FROM updates${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...params, limit)
    return rows.map(toUpdateRow)
  }

  /** 同一 target 正在进行中的升级（pending/running/unknown）。 */
  findActiveUpdate(target: string): UpdateRow | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM updates
          WHERE target = ? AND status IN ('pending', 'running', 'unknown')
          ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(target)
    return row === undefined ? undefined : toUpdateRow(row)
  }

  /** 任一 broker（target != 'gateway'）正在进行中的升级。 */
  findActiveBrokerUpdate(): UpdateRow | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM updates
          WHERE target != 'gateway' AND status IN ('pending', 'running', 'unknown')
          ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get()
    return row === undefined ? undefined : toUpdateRow(row)
  }

  findActiveGatewayUpdate(): UpdateRow | undefined {
    return this.findActiveUpdate('gateway')
  }

  updateUpdate(updateId: string, patch: UpdatePatch): void {
    const assignments: string[] = []
    const params: (string | null)[] = []
    if (patch.status !== undefined) {
      assignments.push('status = ?')
      params.push(patch.status)
    }
    if (patch.finishedAt !== undefined) {
      assignments.push('finished_at = ?')
      params.push(patch.finishedAt)
    }
    if (patch.detail !== undefined) {
      assignments.push('detail = ?')
      params.push(patch.detail)
    }
    if (patch.phase !== undefined) {
      assignments.push('phase = ?')
      params.push(patch.phase)
    }
    if (assignments.length === 0) return
    params.push(updateId)
    this.db.prepare(`UPDATE updates SET ${assignments.join(', ')} WHERE update_id = ?`).run(...params)
  }

  /**
   * VACUUM INTO 一致性快照（包含 WAL 内容）。目标文件必须不存在；
   * node:sqlite 不允许参数化 VACUUM，路径按 SQL 字符串转义。
   */
  vacuumInto(filePath: string): void {
    this.db.exec(`VACUUM INTO '${filePath.replace(/'/g, "''")}'`)
  }
}
