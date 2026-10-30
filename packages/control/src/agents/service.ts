/**
 * `AgentsService` — AgentDefinition versions, Conversation ↔ native-session
 * mapping and the Task dispatch-target resolver (docs/21 §1.1, §3, §4.4, §5).
 *
 * Wiring owned here:
 * - `start()` applies config seeds idempotently, installs the resolver through
 *   the structural `AgentTaskTargets` port (tasks.setTargetResolver), and hands
 *   the definition provider to policy. `stop()` restores tasks' local default.
 * - policy never stores definitions; it reads them through
 *   {@link AgentsService.getRegisteredAgent}.
 *
 * Transaction discipline matches the rest of control: every mutation owns
 * exactly one `store.withTx()`.
 *
 * @module @starhive/control/agents/service
 */
import {
  agentIdSchema,
  conversationIdSchema,
  conversationDtoSchema,
  conversationTitleSchema,
  CONVERSATION_ORIGINS,
  deviceIdSchema,
  newConversationId,
  agentDefinitionDtoSchema,
  sessionRefSchema,
  type AgentId,
  type DeviceId,
  type PeerPolicy,
  type Principal,
  type SessionRef,
} from '@starhive/contracts'
import type { RepositoryHandle, Row, StoreService } from '../core/store/index.js'
import type { ResolvedDefinitionSeed } from './config.js'
import { resolveAgentsConfig, resolveDefinitionSeed, type Config } from './config.js'
import { AgentsError } from './errors.js'
import {
  AGENTS_MIGRATIONS,
  AGENTS_REPOSITORY,
  AGENTS_STATEMENTS,
} from './repository.js'
import type {
  AgentDefinitionFilter,
  AgentDefinitionProvider,
  AgentDefinitionRecord,
  AgentDefinitionSeed,
  AgentDefinitionSink,
  AgentDeviceDirectory,
  AgentResolvedTarget,
  AgentTargetResolutionRequest,
  AgentTargetResolver,
  AgentTaskTargets,
  AttachSessionInput,
  ConversationFilter,
  ConversationRecord,
  OpenConversationInput,
  OpenConversationResult,
} from './types.js'

type AgentsRepository = RepositoryHandle<typeof AGENTS_STATEMENTS>

/** Conversation fields validated by contracts; `sessionRefs` is validated per-entry. */
const conversationBaseSchema = conversationDtoSchema.omit({ sessionRefs: true })

export interface AgentsServiceOptions extends Config {
  readonly store: StoreService
  readonly tasks: AgentTaskTargets
  readonly policy: AgentDefinitionSink
  readonly devices: AgentDeviceDirectory
  /** Milliseconds clock; injectable for deterministic rows/tests. */
  readonly now?: () => number
}

/** Local reimplementation of tasks' default resolver (no compile-time import). */
const fallbackResolver: AgentTargetResolver = (request) => {
  if (request.kind === 'message' && request.runtime === 'tty') {
    throw new AgentsError(
      'unsupported_runtime',
      'message tasks cannot target a tty runtime in M1',
      { kind: request.kind, runtime: request.runtime },
    )
  }
  return {
    kind: 'new_session',
    deviceId: request.dispatchTarget.deviceId,
    sessionGeneration: 'gen-1',
  }
}

function str(row: Row, key: string): string {
  const value = row[key]
  if (typeof value !== 'string') {
    throw new Error(`agents row has a non-string "${key}"`)
  }
  return value
}

function optionalStr(row: Row, key: string): string | undefined {
  const value = row[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function optionalNum(row: Row, key: string): number | undefined {
  const value = row[key]
  return typeof value === 'number' ? value : undefined
}

function parseSessionRefs(raw: string): SessionRef[] {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error('conversations.session_refs_json is not JSON')
  }
  if (!Array.isArray(value)) {
    throw new Error('conversations.session_refs_json is not an array')
  }
  return value.map((entry) => sessionRefSchema.parse(entry))
}

export class AgentsService implements AgentDefinitionProvider {
  readonly store: StoreService

  readonly #repo: AgentsRepository
  readonly #tasks: AgentTaskTargets
  readonly #policy: AgentDefinitionSink
  readonly #devices: AgentDeviceDirectory
  readonly #now: () => number
  readonly #seeds: ResolvedDefinitionSeed[]
  #started = false

  constructor(options: AgentsServiceOptions) {
    this.store = options.store
    this.#tasks = options.tasks
    this.#policy = options.policy
    this.#devices = options.devices
    this.#now = options.now ?? Date.now
    this.#seeds = resolveAgentsConfig(options).definitions
    this.#repo = options.store.registerRepository(AGENTS_REPOSITORY, {
      migrations: AGENTS_MIGRATIONS,
      statements: AGENTS_STATEMENTS,
    })
  }

  /**
   * Idempotently apply the configured seeds, then wire tasks/policy.
   * Calling it twice is safe: definitions are upserted by (id, version).
   */
  start(): void {
    if (this.#started) return
    this.seedDefinitions()
    this.#tasks.setTargetResolver((request) => this.resolveTarget(request))
    this.#tasks.setSessionLinker((input) => {
      this.attachSession(input.conversationId, {
        nodeId: input.deviceId,
        nativeSessionId: input.nativeSessionId,
      })
    })
    this.#policy.setAgentDefinitionProvider(this)
    this.#started = true
  }

  /** Restore tasks' local default resolver/linker; persisted rows stay. */
  stop(): void {
    if (!this.#started) return
    this.#tasks.setTargetResolver(fallbackResolver)
    this.#tasks.setSessionLinker(undefined)
    this.#started = false
  }

  /** Upsert every configured definition. Returns how many rows were written. */
  seedDefinitions(): number {
    return this.#writeDefinitions(this.#seeds)
  }

  /** API form: validate and upsert one definition seed. */
  addDefinition(input: AgentDefinitionSeed): AgentDefinitionRecord {
    const resolved = resolveDefinitionSeed(input, 0)
    this.#writeDefinitions([resolved])
    const written = this.getDefinition(resolved.definition.id, resolved.definition.version)
    if (written === undefined) {
      throw new Error('definition vanished immediately after upsert')
    }
    return written
  }

  /** API form: validate and upsert several definition seeds atomically. */
  addDefinitions(inputs: readonly AgentDefinitionSeed[]): number {
    const resolved = inputs.map((input, index) => resolveDefinitionSeed(input, index))
    return this.#writeDefinitions(resolved)
  }

  #writeDefinitions(seeds: readonly ResolvedDefinitionSeed[]): number {
    if (seeds.length === 0) return 0
    const now = this.#at()
    this.store.withTx(() => {
      for (const seed of seeds) {
        this.#repo.run(
          'upsert_definition',
          seed.definition.id,
          seed.definition.version,
          seed.definition.name,
          seed.definition.runtime,
          seed.definition.modelGroup ?? null,
          JSON.stringify(seed.definition.tools),
          JSON.stringify(seed.definition.peerPolicy),
          seed.definition.snapshot,
          seed.deviceId,
          now,
          now,
        )
      }
      this.store.audit('control:agents', 'agent.definition.seed', 'agent_definitions', {
        rows: seeds.length,
      })
    })
    return seeds.length
  }

  // -------------------------------------------------------------------------
  // AgentDefinitions
  // -------------------------------------------------------------------------

  /** Exact version, or the most recently written version when omitted. */
  getDefinition(agentDefId: string, version?: string): AgentDefinitionRecord | undefined {
    const id = agentIdSchema.safeParse(agentDefId)
    if (!id.success) return undefined
    if (version !== undefined) {
      const row = this.#repo.get('get_definition', id.data, version)
      return row === undefined ? undefined : this.#definitionView(row)
    }
    return this.#latestDefinition(id.data)
  }

  listDefinitions(filter: AgentDefinitionFilter = {}): AgentDefinitionRecord[] {
    const rows = filter.deviceId === undefined
      ? this.#repo.all('list_definitions')
      : this.#repo.all('list_definitions_by_device', filter.deviceId)
    return rows.map((row) => this.#definitionView(row))
  }

  /** `AgentDefinitionProvider` implementation consumed by core-policy. */
  getRegisteredAgent(
    agentId: AgentId,
  ): { agentId: AgentId; deviceId: DeviceId; peerPolicy: PeerPolicy } | undefined {
    const definition = this.#latestDefinition(agentId)
    if (definition === undefined) return undefined
    return {
      agentId: definition.id,
      deviceId: definition.deviceId,
      peerPolicy: definition.peerPolicy,
    }
  }

  #latestDefinition(agentId: AgentId): AgentDefinitionRecord | undefined {
    const rows = this.#repo
      .all('list_definitions')
      .filter((row) => str(row, 'agent_def_id') === agentId)
    if (rows.length === 0) return undefined
    rows.sort((a, b) => {
      const byUpdated = str(a, 'updated_at').localeCompare(str(b, 'updated_at'))
      return byUpdated !== 0 ? byUpdated : str(a, 'version').localeCompare(str(b, 'version'))
    })
    const latest = rows[rows.length - 1]
    return latest === undefined ? undefined : this.#definitionView(latest)
  }

  #definitionView(row: Row): AgentDefinitionRecord {
    const definition = agentDefinitionDtoSchema.parse({
      id: str(row, 'agent_def_id'),
      name: str(row, 'name'),
      version: str(row, 'version'),
      runtime: str(row, 'runtime'),
      ...(optionalStr(row, 'model_group') === undefined
        ? {}
        : { modelGroup: optionalStr(row, 'model_group') }),
      tools: JSON.parse(str(row, 'tools_json')) as unknown,
      peerPolicy: JSON.parse(str(row, 'peer_policy_json')) as unknown,
      snapshot: str(row, 'snapshot'),
    })
    return {
      ...definition,
      deviceId: deviceIdSchema.parse(str(row, 'device_id')),
    }
  }

  // -------------------------------------------------------------------------
  // Conversations
  // -------------------------------------------------------------------------

  /**
   * Open or reuse a conversation. The `(agentDefId, deviceId, topicKey)`
   * unique constraint is the idempotency gate: a retry returns the original
   * conversation without creating a second native-session home.
   */
  openConversation(input: OpenConversationInput): OpenConversationResult {
    const agentDefId = agentIdSchema.safeParse(input.agentDefId)
    const deviceId = deviceIdSchema.safeParse(input.deviceId)
    if (!agentDefId.success) {
      throw new AgentsError('invalid_request', 'agentDefId is not a valid AgentId')
    }
    if (!deviceId.success) {
      throw new AgentsError('invalid_request', 'deviceId is not a valid DeviceId')
    }
    if (typeof input.topicKey !== 'string' || input.topicKey.length === 0) {
      throw new AgentsError('invalid_request', 'topicKey must be a non-empty string')
    }
    let title: string | undefined
    if (input.title !== undefined) {
      const parsedTitle = conversationTitleSchema.safeParse(input.title)
      if (!parsedTitle.success) {
        throw new AgentsError('invalid_request', 'title must be 1..60 characters', {
          issues: parsedTitle.error.issues,
        })
      }
      title = parsedTitle.data
    }
    const origin = input.origin ?? 'direct'
    if (!(CONVERSATION_ORIGINS as readonly string[]).includes(origin)) {
      throw new AgentsError('invalid_request', `unknown conversation origin: ${origin}`)
    }

    const now = this.#at()
    return this.store.withTx(() => {
      const existing = this.#repo.get(
        'find_conversation',
        agentDefId.data,
        deviceId.data,
        input.topicKey,
      )
      if (existing !== undefined) {
        return { conversation: this.#conversationView(existing), created: false }
      }

      const conversationId = newConversationId()
      this.#repo.run(
        'insert_conversation',
        conversationId,
        agentDefId.data,
        deviceId.data,
        input.topicKey,
        title ?? null,
        origin,
        '[]',
        null,
        now,
        now,
      )
      const row = this.#repo.get('get_conversation', conversationId)
      if (row === undefined) {
        throw new Error(`conversation ${conversationId} vanished after insert`)
      }
      this.store.audit('control:agents', 'agent.conversation.open', `conversation:${conversationId}`, {
        agentDefId: agentDefId.data,
        deviceId: deviceId.data,
        topicKey: input.topicKey,
        origin,
      })
      return { conversation: this.#conversationView(row), created: true }
    })
  }

  getConversation(conversationId: string): ConversationRecord | undefined {
    const id = conversationIdSchema.safeParse(conversationId)
    if (!id.success) return undefined
    const row = this.#repo.get('get_conversation', id.data)
    return row === undefined ? undefined : this.#conversationView(row)
  }

  /**
   * Replace a conversation's user-visible title.
   *
   * Manual renames are the only way a non-null title is overwritten; the
   * first-message auto-name is guarded by the caller so a manual title wins.
   */
  rename(
    conversationId: string,
    title: string,
    principal: Principal,
  ): ConversationRecord {
    const id = conversationIdSchema.safeParse(conversationId)
    if (!id.success) {
      throw new AgentsError('invalid_request', 'conversationId is not a valid ConversationId')
    }
    const parsedTitle = conversationTitleSchema.safeParse(title)
    if (!parsedTitle.success) {
      throw new AgentsError('invalid_request', 'title must be 1..60 characters', {
        issues: parsedTitle.error.issues,
      })
    }

    const now = this.#at()
    return this.store.withTx(() => {
      const row = this.#repo.get('get_conversation', id.data)
      if (row === undefined) {
        throw new AgentsError('conversation_not_found', 'conversation does not exist', {
          conversationId: id.data,
        })
      }
      this.#repo.run('update_conversation_title', parsedTitle.data, now, id.data)
      this.store.audit(
        'control:agents',
        'conversation.rename',
        `conversation:${id.data}`,
        { title: parsedTitle.data, principal },
      )
      const fresh = this.#repo.get('get_conversation', id.data)
      if (fresh === undefined) {
        throw new Error(`conversation ${id.data} disappeared during rename`)
      }
      return this.#conversationView(fresh)
    })
  }

  listConversations(filter: ConversationFilter = {}): ConversationRecord[] {
    let rows: Row[]
    if (filter.agentDefId !== undefined) {
      rows = this.#repo.all('list_conversations_by_agent', filter.agentDefId)
    } else if (filter.deviceId !== undefined) {
      rows = this.#repo.all('list_conversations_by_device', filter.deviceId)
    } else {
      rows = this.#repo.all('list_conversations')
    }
    let records = rows.map((row) => this.#conversationView(row))
    if (filter.agentDefId !== undefined && filter.deviceId !== undefined) {
      records = records.filter((record) => record.deviceId === filter.deviceId)
    }
    if (filter.activeOnly === true) {
      records = records.filter((record) => record.activeSessionIndex !== undefined)
    }
    return records
  }

  /**
   * Append one native session (1:N). Re-attaching the same
   * `(nodeId, nativeSessionId)` pair is idempotent and only re-selects it.
   */
  attachSession(
    conversationId: string,
    input: AttachSessionInput,
  ): ConversationRecord {
    const id = conversationIdSchema.safeParse(conversationId)
    if (!id.success) {
      throw new AgentsError('invalid_request', 'conversationId is not a valid ConversationId')
    }
    const nodeId = deviceIdSchema.safeParse(input.nodeId)
    if (!nodeId.success) {
      throw new AgentsError('invalid_request', 'nodeId is not a valid DeviceId')
    }
    if (typeof input.nativeSessionId !== 'string' || input.nativeSessionId.length === 0) {
      throw new AgentsError('invalid_request', 'nativeSessionId must be non-empty')
    }

    const now = this.#at()
    return this.store.withTx(() => {
      const row = this.#repo.get('get_conversation', id.data)
      if (row === undefined) {
        throw new AgentsError('conversation_not_found', 'conversation does not exist', {
          conversationId: id.data,
        })
      }
      const refs = parseSessionRefs(str(row, 'session_refs_json'))
      const existingIndex = refs.findIndex(
        (ref) =>
          ref.nodeId === nodeId.data && ref.nativeSessionId === input.nativeSessionId,
      )
      const index = existingIndex === -1 ? refs.length : existingIndex
      if (existingIndex === -1) {
        refs.push({
          nodeId: nodeId.data,
          nativeSessionId: input.nativeSessionId,
        })
      }
      this.#repo.run(
        'append_session_ref',
        JSON.stringify(refs),
        index,
        now,
        id.data,
      )
      this.store.audit(
        'control:agents',
        'agent.conversation.attach_session',
        `conversation:${id.data}`,
        {
          nodeId: nodeId.data,
          nativeSessionId: input.nativeSessionId,
          index,
          appended: existingIndex === -1,
        },
      )
      const fresh = this.#repo.get('get_conversation', id.data)
      if (fresh === undefined) {
        throw new Error(`conversation ${id.data} disappeared during attach`)
      }
      return this.#conversationView(fresh)
    })
  }

  #conversationView(row: Row): ConversationRecord {
    const active = optionalNum(row, 'active_session_index')
    const base = conversationBaseSchema.parse({
      id: str(row, 'conversation_id'),
      ...(optionalStr(row, 'title') === undefined
        ? {}
        : { title: optionalStr(row, 'title') }),
      topicKey: str(row, 'topic_key'),
      origin: str(row, 'origin'),
      agentDefId: str(row, 'agent_def_id'),
      deviceId: str(row, 'device_id'),
      ...(active === undefined ? {} : { activeSessionIndex: active }),
      createdAt: str(row, 'created_at'),
    })
    return {
      ...base,
      topicKey: str(row, 'topic_key'),
      sessionRefs: parseSessionRefs(str(row, 'session_refs_json')),
    }
  }

  // -------------------------------------------------------------------------
  // Dispatch target resolution
  // -------------------------------------------------------------------------

  /**
   * Freeze the executable target at acceptance time (docs/21 §5).
   *
   * - `message` + `tty` is refused rather than degraded into send-keys.
   * - An unregistered device is refused; a known-but-offline device resolves to
   *   a queueable target (transport keeps delivery pending until it reconnects).
   * - A caller-selected conversation binds inside that conversation.
   * - Otherwise a conversation for `(agentDefId, deviceId)` with an active
   *   native session binds to that session; else the job opens a fresh session.
   *
   * M1's `sessionGeneration` is the session's position inside the conversation
   * (`gen-<n>`); a new session uses `gen-new`. The bridge/connection generation
   * arrives with the tty runtime in M3.
   */
  resolveTarget(request: AgentTargetResolutionRequest): AgentResolvedTarget {
    if (request.kind === 'message' && request.runtime === 'tty') {
      throw new AgentsError(
        'unsupported_runtime',
        'message tasks cannot target a tty runtime in M1',
        { kind: request.kind, runtime: request.runtime },
      )
    }

    const deviceId = request.dispatchTarget.deviceId
    if (!this.#devices.list().some((device) => device.id === deviceId)) {
      throw new AgentsError('device_offline', 'dispatch target device is not registered', {
        deviceId,
      })
    }

    if (request.conversationId !== undefined) {
      const conversation = this.getConversation(request.conversationId)
      if (conversation === undefined) {
        throw new AgentsError('conversation_not_found', 'conversation does not exist', {
          conversationId: request.conversationId,
        })
      }
      if (
        conversation.agentDefId !== request.dispatchTarget.agentDefId ||
        conversation.deviceId !== deviceId
      ) {
        throw new AgentsError(
          'device_mismatch',
          'conversation does not belong to the dispatch target',
          {
            conversationId: request.conversationId,
            expectedAgentDefId: request.dispatchTarget.agentDefId,
            expectedDeviceId: deviceId,
          },
        )
      }
      return this.#targetForConversation(conversation, deviceId)
    }

    const active = this.#activeConversation(request.dispatchTarget.agentDefId, deviceId)
    if (active !== undefined) {
      return this.#targetForConversation(active, deviceId)
    }

    return {
      kind: 'new_session',
      deviceId,
      sessionGeneration: 'gen-new',
    }
  }

  /** Bind the conversation's active session, or open a fresh one in it. */
  #targetForConversation(
    conversation: ConversationRecord,
    deviceId: DeviceId,
  ): AgentResolvedTarget {
    const activeIndex = conversation.activeSessionIndex
    const ref = activeIndex === undefined ? undefined : conversation.sessionRefs[activeIndex]
    if (activeIndex !== undefined && ref !== undefined) {
      return {
        kind: 'native_session',
        deviceId,
        nativeSessionId: ref.nativeSessionId,
        sessionGeneration: `gen-${activeIndex + 1}`,
        conversationId: conversation.id,
      }
    }
    return {
      kind: 'new_session',
      deviceId,
      sessionGeneration: 'gen-new',
      conversationId: conversation.id,
    }
  }

  #activeConversation(
    agentDefId: string,
    deviceId: DeviceId,
  ): ConversationRecord | undefined {
    const conversations = this.listConversations({ agentDefId, deviceId })
    for (let index = conversations.length - 1; index >= 0; index -= 1) {
      const conversation = conversations[index]
      if (conversation === undefined) continue
      const activeIndex = conversation.activeSessionIndex
      if (activeIndex === undefined) continue
      if (conversation.sessionRefs[activeIndex] !== undefined) return conversation
    }
    return undefined
  }

  #at(): string {
    return new Date(this.#now()).toISOString()
  }
}
