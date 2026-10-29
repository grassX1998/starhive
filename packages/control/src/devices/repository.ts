/**
 * devices domain tables, registered with the single-writer store (docs/21 §1.1).
 *
 * Only durable facts live here: identity, display name, merged capabilities and
 * the last sighting timestamp. `online` is derived from the transport registry
 * at query time (docs/21 §3) and is never stored.
 *
 * @module @starhive/control/devices/repository
 */
import type { Migration } from '../core/store/index.js'

/** Repository name registered with the single-writer store. */
export const DEVICES_REPOSITORY = 'devices'

/** Table owned by this repository; migrations are namespaced by plugin. */
export const DEVICES_TABLE = 'devices'

/** Durable device row schema. */
export const DEVICES_MIGRATIONS: readonly Migration[] = [
  {
    id: 'devices/0001-initial',
    up({ exec }) {
      exec(`
        CREATE TABLE ${DEVICES_TABLE} (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          capabilities_json TEXT NOT NULL,
          last_seen_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;

        CREATE INDEX devices_last_seen ON ${DEVICES_TABLE} (last_seen_at);
      `)
    },
  },
]

/** Every statement the devices domain may execute. */
export const DEVICES_STATEMENTS = {
  get_device: `SELECT * FROM ${DEVICES_TABLE} WHERE id = ?`,
  list_devices: `SELECT * FROM ${DEVICES_TABLE} ORDER BY id`,
  /** Sighting upsert: the durable display name is owned by self-registration. */
  upsert_seen: `
    INSERT INTO ${DEVICES_TABLE}
      (id, name, capabilities_json, last_seen_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      capabilities_json = excluded.capabilities_json,
      last_seen_at = excluded.last_seen_at,
      updated_at = excluded.updated_at
  `,
  /** Self-registration: idempotent, refreshes the configured name/capabilities. */
  upsert_self: `
    INSERT INTO ${DEVICES_TABLE}
      (id, name, capabilities_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      capabilities_json = excluded.capabilities_json,
      updated_at = excluded.updated_at
  `,
} as const

export type DevicesStatementName = keyof typeof DEVICES_STATEMENTS
