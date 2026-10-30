/**
 * agents-domain tables registered with the single-writer store (docs/21 §1.1).
 *
 * - `agent_definitions`: versioned definition rows; the unique
 *   `(agent_def_id, version)` pair is the idempotent seed/upsert gate.
 * - `conversations`: the stable platform conversation identity; `session_refs`
 *   is a JSON column holding the 1:N native-session mapping.
 *
 * @module @starhive/control/agents/repository
 */
import type { Migration } from '../core/store/index.js'

/** Repository name registered with the single-writer store. */
export const AGENTS_REPOSITORY = 'agents'

export const AGENT_DEFINITIONS_TABLE = 'agent_definitions'
export const CONVERSATIONS_TABLE = 'conversations'

export const AGENTS_MIGRATIONS: readonly Migration[] = [
  {
    id: 'agents/0001-initial',
    up({ exec }) {
      exec(`
        CREATE TABLE ${AGENT_DEFINITIONS_TABLE} (
          agent_def_id TEXT NOT NULL,
          version TEXT NOT NULL,
          name TEXT NOT NULL,
          runtime TEXT NOT NULL CHECK (runtime IN ('dsh', 'tty')),
          model_group TEXT,
          tools_json TEXT NOT NULL,
          peer_policy_json TEXT NOT NULL,
          snapshot TEXT NOT NULL CHECK (length(snapshot) = 64),
          device_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (agent_def_id, version)
        ) STRICT;

        CREATE INDEX agent_definitions_device
          ON ${AGENT_DEFINITIONS_TABLE} (device_id);

        CREATE TABLE ${CONVERSATIONS_TABLE} (
          conversation_id TEXT PRIMARY KEY,
          agent_def_id TEXT NOT NULL,
          device_id TEXT NOT NULL,
          topic_key TEXT NOT NULL,
          title TEXT,
          origin TEXT NOT NULL CHECK (origin IN ('direct', 'relayed', 'agent_message')),
          session_refs_json TEXT NOT NULL,
          active_session_index INTEGER,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (agent_def_id, device_id, topic_key)
        ) STRICT;

        CREATE INDEX conversations_agent ON ${CONVERSATIONS_TABLE} (agent_def_id);
        CREATE INDEX conversations_device ON ${CONVERSATIONS_TABLE} (device_id);
      `)
    },
  },
]

/** Every statement the agents domain may execute. */
export const AGENTS_STATEMENTS = {
  // agent definitions
  get_definition: `
    SELECT * FROM ${AGENT_DEFINITIONS_TABLE}
    WHERE agent_def_id = ? AND version = ?
  `,
  list_definitions: `
    SELECT * FROM ${AGENT_DEFINITIONS_TABLE}
    ORDER BY agent_def_id, created_at, version
  `,
  list_definitions_by_device: `
    SELECT * FROM ${AGENT_DEFINITIONS_TABLE}
    WHERE device_id = ?
    ORDER BY agent_def_id, created_at, version
  `,
  upsert_definition: `
    INSERT INTO ${AGENT_DEFINITIONS_TABLE} (
      agent_def_id, version, name, runtime, model_group, tools_json,
      peer_policy_json, snapshot, device_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(agent_def_id, version) DO UPDATE SET
      name = excluded.name,
      runtime = excluded.runtime,
      model_group = excluded.model_group,
      tools_json = excluded.tools_json,
      peer_policy_json = excluded.peer_policy_json,
      snapshot = excluded.snapshot,
      device_id = excluded.device_id,
      updated_at = excluded.updated_at
  `,
  // conversations
  get_conversation: `SELECT * FROM ${CONVERSATIONS_TABLE} WHERE conversation_id = ?`,
  find_conversation: `
    SELECT * FROM ${CONVERSATIONS_TABLE}
    WHERE agent_def_id = ? AND device_id = ? AND topic_key = ?
  `,
  list_conversations: `SELECT * FROM ${CONVERSATIONS_TABLE} ORDER BY created_at, conversation_id`,
  list_conversations_by_agent: `
    SELECT * FROM ${CONVERSATIONS_TABLE} WHERE agent_def_id = ?
    ORDER BY created_at, conversation_id
  `,
  list_conversations_by_device: `
    SELECT * FROM ${CONVERSATIONS_TABLE} WHERE device_id = ?
    ORDER BY created_at, conversation_id
  `,
  insert_conversation: `
    INSERT INTO ${CONVERSATIONS_TABLE} (
      conversation_id, agent_def_id, device_id, topic_key, title, origin,
      session_refs_json, active_session_index, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  append_session_ref: `
    UPDATE ${CONVERSATIONS_TABLE}
    SET session_refs_json = ?, active_session_index = ?, updated_at = ?
    WHERE conversation_id = ?
  `,
  update_conversation_title: `
    UPDATE ${CONVERSATIONS_TABLE}
    SET title = ?, updated_at = ?
    WHERE conversation_id = ?
  `,
} as const

export type AgentsStatementName = keyof typeof AGENTS_STATEMENTS
