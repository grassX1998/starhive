import type { DatabaseSync } from 'node:sqlite'

import {
  asString,
  toJoinTokenRow,
  toNetIssuanceRow,
  type DeviceInsert,
  type JoinTokenRow,
  type NetIssuanceRow,
} from './types.js'
import type { DevicesAndProjectsRepo } from './devicesRepo.js'

export class AuthAndNetRepo {
  constructor(
    private readonly db: DatabaseSync,
    private readonly devices: DevicesAndProjectsRepo,
  ) {}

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

  findJoinTokenByDevice(deviceId: string): JoinTokenRow | undefined {
    const row = this.db
      .prepare('SELECT * FROM join_tokens WHERE used_by_device = ? ORDER BY used_at DESC LIMIT 1')
      .get(deviceId)
    return row === undefined ? undefined : toJoinTokenRow(row)
  }

  getCounter(name: string): number | undefined {
    const row = this.db.prepare('SELECT value FROM state_counters WHERE name = ?').get(name)
    return row === undefined ? undefined : Number(row.value)
  }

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

  isJoinTokenUsable(hash: string, now: string): boolean {
    const row = this.db
      .prepare('SELECT hash FROM join_tokens WHERE hash = ? AND used_at IS NULL AND expires_at > ?')
      .get(hash, now)
    return row !== undefined
  }

  enrollDevice(args: { tokenHash: string; now: string; device: DeviceInsert }): boolean {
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
      this.devices.insertDevice(args.device)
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
