/**
 * Agent display-alias metadata (WP09b).
 *
 * A managed instance's tmux/agent identity is owned by node-agentd; the web
 * alias is pure control data (docs/21 §3). It lives in its own repository so a
 * control restart keeps the name without touching the node binding store.
 *
 * @module @starhive/control/devices/agent-metadata
 */
import type {
  Migration,
  RepositoryHandle,
  StoreService,
} from '../core/store/index.js'

/** Repository name registered with the single-writer store. */
export const AGENT_METADATA_REPOSITORY = 'device-agent-metadata'

/** Alias rows are keyed by the node-minted opaque instanceId. */
export const DEVICE_AGENT_ALIASES_TABLE = 'device_agent_aliases'

export const DEVICE_AGENT_ALIAS_MIGRATIONS: readonly Migration[] = [
  {
    id: 'device-agent-metadata/0001-initial',
    up({ exec }) {
      exec(`
        CREATE TABLE ${DEVICE_AGENT_ALIASES_TABLE} (
          instance_id TEXT PRIMARY KEY,
          display_name TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
      `)
    },
  },
]

const STATEMENTS = {
  get_alias: `
    SELECT * FROM ${DEVICE_AGENT_ALIASES_TABLE}
    WHERE instance_id = ?
  `,
  list_aliases: `
    SELECT * FROM ${DEVICE_AGENT_ALIASES_TABLE}
  `,
  upsert_alias: `
    INSERT INTO ${DEVICE_AGENT_ALIASES_TABLE}
      (instance_id, display_name, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(instance_id) DO UPDATE SET
      display_name = excluded.display_name,
      updated_at = excluded.updated_at
  `,
} as const

type AliasStatements = typeof STATEMENTS

/**
 * Open the alias repository, reusing a registration from another service
 * instance on the same store (plugin reload / tests).
 */
export function openAgentAliasRepository(store: StoreService): RepositoryHandle<AliasStatements> {
  try {
    return store.repo(AGENT_METADATA_REPOSITORY) as RepositoryHandle<AliasStatements>
  } catch {
    return store.registerRepository(AGENT_METADATA_REPOSITORY, {
      migrations: DEVICE_AGENT_ALIAS_MIGRATIONS,
      statements: STATEMENTS,
    })
  }
}

/** Persistent instanceId → display-name overlay. */
export class AgentAliasStore {
  readonly #repo: RepositoryHandle<AliasStatements>
  readonly #store: StoreService
  readonly #now: () => number

  constructor(options: { store: StoreService; now?: () => number }) {
    this.#store = options.store
    this.#repo = openAgentAliasRepository(options.store)
    this.#now = options.now ?? Date.now
  }

  get(instanceId: string): string | undefined {
    const row = this.#repo.get('get_alias', instanceId)
    const value = row?.display_name
    return typeof value === 'string' && value.length > 0 ? value : undefined
  }

  list(): Map<string, string> {
    const aliases = new Map<string, string>()
    for (const row of this.#repo.all('list_aliases')) {
      const instanceId = row.instance_id
      const displayName = row.display_name
      if (typeof instanceId === 'string' && typeof displayName === 'string') {
        aliases.set(instanceId, displayName)
      }
    }
    return aliases
  }

  set(instanceId: string, displayName: string, actor = 'control:devices'): void {
    const at = new Date(this.#now()).toISOString()
    this.#store.withTx(() => {
      this.#repo.run('upsert_alias', instanceId, displayName, at)
      this.#store.audit(actor, 'agent.rename', `agent-instance:${instanceId}`, {
        displayName,
      })
    })
  }
}
