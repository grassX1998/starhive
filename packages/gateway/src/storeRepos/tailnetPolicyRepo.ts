import type { DatabaseSync } from 'node:sqlite'

export interface TailnetPolicyRevisionRow {
  revision: number
  modelJson: string
  compiledJson: string
  compiledSha256: string
  message: string
  changesJson: string
  createdAt: string
}

export class TailnetPolicyRepo {
  constructor(private readonly db: DatabaseSync) {}

  getLatestRevision(): TailnetPolicyRevisionRow | undefined {
    const row = this.db
      .prepare(
        `SELECT revision, model_json, compiled_json, compiled_sha256, message, changes_json, created_at
         FROM tailnet_policy_revisions
         ORDER BY revision DESC
         LIMIT 1`,
      )
      .get() as Record<string, unknown> | undefined
    return row === undefined ? undefined : toRow(row)
  }

  getRevision(revision: number): TailnetPolicyRevisionRow | undefined {
    const row = this.db
      .prepare(
        `SELECT revision, model_json, compiled_json, compiled_sha256, message, changes_json, created_at
         FROM tailnet_policy_revisions
         WHERE revision = ?`,
      )
      .get(revision) as Record<string, unknown> | undefined
    return row === undefined ? undefined : toRow(row)
  }

  listRevisions(limit = 50): TailnetPolicyRevisionRow[] {
    const rows = this.db
      .prepare(
        `SELECT revision, model_json, compiled_json, compiled_sha256, message, changes_json, created_at
         FROM tailnet_policy_revisions
         ORDER BY revision DESC
         LIMIT ?`,
      )
      .all(Math.max(1, Math.min(200, Math.floor(limit)))) as Record<string, unknown>[]
    return rows.map(toRow)
  }

  insertRevision(input: {
    modelJson: string
    compiledJson: string
    compiledSha256: string
    message: string
    changesJson: string
    createdAt: string
  }): TailnetPolicyRevisionRow {
    const latest = this.getLatestRevision()
    const nextRevision = (latest?.revision ?? 0) + 1
    this.db
      .prepare(
        `INSERT INTO tailnet_policy_revisions
         (revision, model_json, compiled_json, compiled_sha256, message, changes_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        nextRevision,
        input.modelJson,
        input.compiledJson,
        input.compiledSha256,
        input.message,
        input.changesJson,
        input.createdAt,
      )
    return {
      revision: nextRevision,
      ...input,
    }
  }
}

function toRow(row: Record<string, unknown>): TailnetPolicyRevisionRow {
  return {
    revision: Number(row.revision),
    modelJson: String(row.model_json),
    compiledJson: String(row.compiled_json),
    compiledSha256: String(row.compiled_sha256),
    message: String(row.message),
    changesJson: String(row.changes_json),
    createdAt: String(row.created_at),
  }
}
