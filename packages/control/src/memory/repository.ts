/**
 * memory-domain tables (docs/21 §1.1, §4.6; docs/16 §1.5/§1.8).
 *
 * Only the mutable queue/watermark state lives in SQLite. Facts themselves are
 * **files** under `STARHIVE_HOME/memory/<scope>/`; `MEMORY.md` is a rebuildable
 * projection. `memory_candidates` is the dedicated confirmation queue (not
 * Todo: Todo is a human decision object, candidate review has its own fields).
 *
 * Watermark discipline: `upsert_watermark` only moves forward. Extraction code
 * calls it *after* candidate/fact writes succeeded, so a failed window can be
 * re-scanned from the old seq (docs/16 §1.8).
 *
 * @module @starhive/control/memory/repository
 */
import type { Migration } from '../core/store/index.js'

export const MEMORY_REPOSITORY = 'memory'
export const MEMORY_CANDIDATES_TABLE = 'memory_candidates'
export const MEMORY_WATERMARKS_TABLE = 'memory_watermarks'

export const MEMORY_MIGRATIONS: readonly Migration[] = [
  {
    id: 'memory/0001-candidates-watermarks',
    up({ exec }) {
      exec(`
        CREATE TABLE ${MEMORY_CANDIDATES_TABLE} (
          id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL,
          native_session_id TEXT,
          from_seq INTEGER,
          to_seq INTEGER,
          scope TEXT NOT NULL
            CHECK (scope IN ('user', 'scenario', 'project', 'agent', 'shared')),
          scope_id TEXT,
          kind TEXT NOT NULL
            CHECK (kind IN ('fact', 'preference', 'rule', 'behavior_constraint')),
          content TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          conflict_key TEXT NOT NULL,
          source_json TEXT NOT NULL,
          status TEXT NOT NULL
            CHECK (status IN ('pending', 'confirmed', 'rejected', 'conflict', 'duplicate')),
          conflict_fact_id TEXT,
          fact_id TEXT,
          created_at TEXT NOT NULL,
          decided_at TEXT,
          decided_by TEXT
        ) STRICT;

        CREATE INDEX memory_candidates_status
          ON ${MEMORY_CANDIDATES_TABLE} (status, created_at);
        CREATE INDEX memory_candidates_conversation
          ON ${MEMORY_CANDIDATES_TABLE} (conversation_id, created_at);

        CREATE TABLE ${MEMORY_WATERMARKS_TABLE} (
          conversation_id TEXT PRIMARY KEY,
          native_session_id TEXT,
          archived_event_seq INTEGER NOT NULL CHECK (archived_event_seq >= 0),
          content_hash TEXT NOT NULL,
          extracted_at TEXT NOT NULL
        ) STRICT;
      `)
    },
  },
]

export const MEMORY_STATEMENTS = {
  insert_candidate: `
    INSERT INTO ${MEMORY_CANDIDATES_TABLE}
      (id, conversation_id, native_session_id, from_seq, to_seq, scope, scope_id, kind,
       content, content_hash, conflict_key, source_json, status, conflict_fact_id, fact_id,
       created_at, decided_at, decided_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  get_candidate: `SELECT * FROM ${MEMORY_CANDIDATES_TABLE} WHERE id = ?`,
  list_candidates: `SELECT * FROM ${MEMORY_CANDIDATES_TABLE} ORDER BY created_at DESC, id DESC`,
  decide_candidate: `
    UPDATE ${MEMORY_CANDIDATES_TABLE}
    SET status = ?, conflict_fact_id = ?, fact_id = ?, decided_at = ?, decided_by = ?
    WHERE id = ? AND status IN ('pending', 'conflict')
  `,
  get_watermark: `SELECT * FROM ${MEMORY_WATERMARKS_TABLE} WHERE conversation_id = ?`,
  list_watermarks: `SELECT * FROM ${MEMORY_WATERMARKS_TABLE}
    ORDER BY conversation_id`,
  upsert_watermark: `
    INSERT INTO ${MEMORY_WATERMARKS_TABLE}
      (conversation_id, native_session_id, archived_event_seq, content_hash, extracted_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (conversation_id) DO UPDATE SET
      native_session_id = excluded.native_session_id,
      archived_event_seq = excluded.archived_event_seq,
      content_hash = excluded.content_hash,
      extracted_at = excluded.extracted_at
    WHERE excluded.archived_event_seq >= ${MEMORY_WATERMARKS_TABLE}.archived_event_seq
  `,
} as const

export type MemoryStatementName = keyof typeof MEMORY_STATEMENTS
