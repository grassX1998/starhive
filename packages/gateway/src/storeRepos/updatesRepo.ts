import type { DatabaseSync } from 'node:sqlite'

import {
  toUpdateRow,
  type UpdateInsert,
  type UpdatePatch,
  type UpdateQuery,
  type UpdateRow,
} from './types.js'

export class UpdatesRepo {
  constructor(private readonly db: DatabaseSync) {}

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

  /** 查询某目标针对某版本的最近一次更新记录（用于自动更新防失败循环）。 */
  findLatestUpdateForVersion(target: string, toVersion: string): UpdateRow | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM updates
          WHERE target = ? AND to_version = ?
          ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(target, toVersion)
    return row === undefined ? undefined : toUpdateRow(row)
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
}
