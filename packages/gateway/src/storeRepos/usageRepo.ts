import type { DatabaseSync } from 'node:sqlite'

import type { EngineName, UsageAuthMode, UsageLedgerRecord } from '@starhive/protocol'

export interface UsageLedgerRow {
  deviceId: string
  chatId: string
  seq: number
  ts: number
  cwd: string
  engine: EngineName
  authMode: UsageAuthMode
  providerId?: string
  model?: string
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  totalTokens: number
  nativeCostUsd?: number
}

export interface UsageLedgerFilter {
  sinceMs?: number
  deviceId?: string
  engine?: EngineName
  authMode?: UsageAuthMode
}

export class UsageRepo {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
  }

  /**
   * 批量幂等写入用量账本；按 `(device_id, chat_id, seq)` 主键去重并返回本次实际插入行数。
   */
  insertBatch(deviceId: string, records: readonly UsageLedgerRecord[]): number {
    if (records.length === 0) return 0
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO usage_ledger (
        device_id, chat_id, seq, ts, cwd, engine, auth_mode, provider_id, model,
        input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens, total_tokens, native_cost_usd
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      let inserted = 0
      for (const item of records) {
        const parsedTs = Date.parse(item.ts)
        const tsMs = Number.isFinite(parsedTs) ? parsedTs : 0
        const res = stmt.run(
          deviceId,
          item.chatId,
          item.seq,
          tsMs,
          item.cwd,
          item.engine,
          item.authMode,
          item.providerId ?? null,
          item.model ?? null,
          item.inputTokens,
          item.outputTokens,
          item.reasoningTokens,
          item.cacheReadTokens,
          item.cacheWriteTokens,
          item.totalTokens,
          item.nativeCostUsd ?? null,
        )
        inserted += Number(res.changes ?? 0)
      }
      this.db.exec('COMMIT')
      return inserted
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // 保留原始错误
      }
      throw error
    }
  }

  query(filter: UsageLedgerFilter = {}): UsageLedgerRow[] {
    const clauses: string[] = []
    const params: (string | number)[] = []
    if (filter.sinceMs !== undefined) {
      clauses.push('ts >= ?')
      params.push(filter.sinceMs)
    }
    if (filter.deviceId !== undefined) {
      clauses.push('device_id = ?')
      params.push(filter.deviceId)
    }
    if (filter.engine !== undefined) {
      clauses.push('engine = ?')
      params.push(filter.engine)
    }
    if (filter.authMode !== undefined) {
      clauses.push('auth_mode = ?')
      params.push(filter.authMode)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const sql = `
      SELECT
        device_id, chat_id, seq, ts, cwd, engine, auth_mode, provider_id, model,
        input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens, total_tokens, native_cost_usd
      FROM usage_ledger
      ${where}
      ORDER BY ts DESC, seq DESC
    `
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>
    return rows.map(row => ({
      deviceId: String(row.device_id),
      chatId: String(row.chat_id),
      seq: Number(row.seq),
      ts: Number(row.ts),
      cwd: String(row.cwd),
      engine: row.engine as EngineName,
      authMode: row.auth_mode as UsageAuthMode,
      ...(typeof row.provider_id === 'string' && row.provider_id.length > 0
        ? { providerId: row.provider_id }
        : {}),
      ...(typeof row.model === 'string' && row.model.length > 0 ? { model: row.model } : {}),
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      reasoningTokens: Number(row.reasoning_tokens),
      cacheReadTokens: Number(row.cache_read_tokens),
      cacheWriteTokens: Number(row.cache_write_tokens),
      totalTokens: Number(row.total_tokens),
      ...(typeof row.native_cost_usd === 'number' && Number.isFinite(row.native_cost_usd)
        ? { nativeCostUsd: row.native_cost_usd }
        : {}),
    }))
  }
}
