import { describe, expect, it } from 'vitest'
import {
  taskDtoSchema,
  type AgentId,
  type ConversationId,
  type DeviceDto,
  type DeviceId,
  type Principal,
  type TaskId,
  type TaskKind,
  type TaskStatus,
} from '@starhive/contracts'
import type {
  AgentDefinitionRecord,
  ConversationRecord,
} from '../agents/index.js'
import type { TaskView } from '../tasks/index.js'
import type { ProposeTodoInput, ProposeTodoResult } from '../todo/index.js'
import { MainagentToolError } from './context.js'
import type {
  AgentsPort,
  AuditPort,
  DevicesPort,
  DshEventLike,
  DshTranscriptPageLike,
  DshkitPort,
  MainagentConfig,
  PolicyPort,
  TasksPort,
  TodoPort,
} from './ports.js'
import { MAINAGENT_TOOL_NAMES, createMainagentTools } from './tools.js'

const NOW = Date.parse('2026-03-04T05:06:07.000Z')

function asAgentId(value: string): AgentId {
  return value as unknown as AgentId
}
function asDeviceId(value: string): DeviceId {
  return value as unknown as DeviceId
}
function asConversationId(value: string): ConversationId {
  return value as unknown as ConversationId
}
function asTaskId(value: string): TaskId {
  return value as unknown as TaskId
}

const TARGET_AGENT = asAgentId('agt_target1')
const CALLER_AGENT = asAgentId('agt_sender1')
const DEVICE = asDeviceId('dev_node1')
const CONVERSATION = asConversationId('cnv_conv1')
const MAIN_SESSION = asConversationId('cnv_main1')
const NATIVE_SESSION = 'session-00000000-0000-4000-8000-000000000000'

function peerPolicy() {
  return {
    deliverableConversations: [],
    wakeableTargets: [],
    requestableActions: { actions: [], resourceIds: [] },
    replyableData: { classes: ['summary' as const], maxBytes: 1024 },
  }
}

function definition(overrides: Partial<AgentDefinitionRecord> = {}): AgentDefinitionRecord {
  return {
    id: TARGET_AGENT,
    name: 'target agent',
    version: 'v1',
    runtime: 'dsh',
    tools: [],
    peerPolicy: peerPolicy(),
    snapshot: 'a'.repeat(64),
    deviceId: DEVICE,
    ...overrides,
  }
}

function conversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    id: CONVERSATION,
    topicKey: `web-conv:${CONVERSATION}`,
    origin: 'direct',
    agentDefId: TARGET_AGENT,
    deviceId: DEVICE,
    sessionRefs: [{ nodeId: DEVICE, nativeSessionId: 'native-1' }],
    activeSessionIndex: 0,
    createdAt: new Date(NOW).toISOString(),
    ...overrides,
  }
}

function taskView(overrides: {
  taskId?: TaskId
  status?: TaskStatus
  kind?: TaskKind
  principal?: Principal
  rootInteractionId?: string
  cancelRequested?: boolean
} = {}): TaskView {
  const taskId = overrides.taskId ?? (asTaskId('tsk_task1'))
  const createdAt = new Date(NOW).toISOString()
  const rootInteractionId = overrides.rootInteractionId ?? 'root-1'
  const principal = overrides.principal ?? { kind: 'web_user', userId: 'user-1' }
  const task = taskDtoSchema.parse({
    taskId,
    kind: overrides.kind ?? 'job',
    runtime: 'dsh',
    status: overrides.status ?? 'queued',
    delivery: 'pending',
    cancelRequested: overrides.cancelRequested ?? false,
    stalled: false,
    attemptId: 'att_1',
    requestKey: { key: 'k', requestHash: 'a'.repeat(64), callerScope: 'scope' },
    rootInteractionId,
    dispatchTarget: { agentDefId: TARGET_AGENT, version: 'v1', deviceId: DEVICE },
    principal,
    prompt: 'do the thing',
    createdAt,
    updatedAt: createdAt,
  })
  const attempt = {
    attemptId: 'att_1' as never,
    taskId,
    token: 1,
    state: 'dispatched' as const,
    createdAt,
    updatedAt: createdAt,
  }
  return {
    task,
    origin: {
      entry: 'tool_dispatch',
      policyEntry: 'relay',
      rootInteractionId: rootInteractionId as never,
    },
    executionSnapshot: {
      definitionVersion: 'v1',
      inputSnapshotHash: 'b'.repeat(64),
      resolvedTarget: {
        kind: 'new_session',
        deviceId: DEVICE,
        sessionGeneration: 'gen-new',
      },
      frozenAt: createdAt,
    },
    attempt,
    attempts: [attempt],
  }
}

class FakePolicy implements PolicyPort {
  readonly calls: Array<{ kind: string; credentials: unknown }> = []
  principal: Principal = { kind: 'mainagent_session', conversationId: MAIN_SESSION }

  authenticate(kind: string, credentials: unknown): Principal {
    this.calls.push({ kind, credentials })
    if (kind === 'agent') {
      const record = credentials as { agentId?: AgentId }
      return { kind: 'agent', agentId: record.agentId ?? CALLER_AGENT }
    }
    return this.principal
  }
}

class FakeTasks implements TasksPort {
  readonly submits: Array<Parameters<TasksPort['submit']>[0]> = []
  readonly views = new Map<string, TaskView>()
  chain: TaskView[] = []
  failWith: { code: string; message: string } | undefined

  submit(input: Parameters<TasksPort['submit']>[0]) {
    if (this.failWith !== undefined) {
      throw Object.assign(new Error(this.failWith.message), { code: this.failWith.code })
    }
    this.submits.push(input)
    const view = taskView({ taskId: asTaskId(`tsk_created${this.submits.length}`) })
    return { created: true, task: view }
  }

  get(taskId: TaskId): TaskView | undefined {
    return this.views.get(taskId) ?? this.chain.find((view) => view.task.taskId === taskId)
  }

  list(): TaskView[] {
    return [...this.chain]
  }

  requestCancel(_taskId: TaskId, _principal: Principal, _reason?: string) {
    return { accepted: true, cancelRequested: true, status: 'running' as TaskStatus }
  }
}

class FakeAgents implements AgentsPort {
  readonly definitions = new Map<string, AgentDefinitionRecord>([
    [TARGET_AGENT, definition()],
    [CALLER_AGENT, definition({ id: CALLER_AGENT, name: 'caller' })],
  ])
  readonly conversations = new Map<string, ConversationRecord>([
    [CONVERSATION, conversation()],
  ])
  readonly openCalls: Array<Parameters<AgentsPort['openConversation']>[0]> = []

  getDefinition(agentDefId: string, version?: string): AgentDefinitionRecord | undefined {
    const row = this.definitions.get(agentDefId)
    if (row === undefined) return undefined
    return version === undefined || row.version === version ? row : undefined
  }

  listDefinitions(filter: { deviceId?: DeviceId } = {}): AgentDefinitionRecord[] {
    return [...this.definitions.values()].filter(
      (row) => filter.deviceId === undefined || row.deviceId === filter.deviceId,
    )
  }

  openConversation(input: Parameters<AgentsPort['openConversation']>[0]) {
    this.openCalls.push(input)
    const existing = [...this.conversations.values()].find(
      (row) =>
        row.agentDefId === input.agentDefId &&
        row.deviceId === input.deviceId &&
        row.id === CONVERSATION,
    )
    if (existing !== undefined) return { conversation: existing, created: false }
    const created = conversation({
      id: CONVERSATION,
      agentDefId: asAgentId(input.agentDefId),
      deviceId: asDeviceId(input.deviceId),
      sessionRefs: [],
      activeSessionIndex: undefined,
    })
    this.conversations.set(created.id, created)
    return { conversation: created, created: true }
  }

  getConversation(conversationId: string): ConversationRecord | undefined {
    return this.conversations.get(conversationId)
  }

  listConversations(filter: { deviceId?: DeviceId; activeOnly?: boolean } = {}) {
    return [...this.conversations.values()].filter((row) => {
      if (filter.deviceId !== undefined && row.deviceId !== filter.deviceId) return false
      if (filter.activeOnly === true && row.activeSessionIndex === undefined) return false
      return true
    })
  }
}

class FakeDevices implements DevicesPort {
  devices: DeviceDto[] = [
    { id: DEVICE, name: 'node', capabilities: {}, online: true },
    { id: asDeviceId('dev_offline'), name: 'offline', capabilities: {}, online: false },
  ]

  list(): DeviceDto[] {
    return [...this.devices]
  }
}

class FakeTodo implements TodoPort {
  readonly rows: ProposeTodoResult['todo'][] = []

  propose(input: ProposeTodoInput): ProposeTodoResult {
    const existing = this.rows.find((row) => row.dedupKey === input.dedupKey)
    if (existing !== undefined) return { todo: existing, created: false }
    const todo = {
      id: `todo_${this.rows.length + 1}` as never,
      subject: input.subject,
      title: input.title,
      body: input.body,
      dedupKey: input.dedupKey,
      proposedAt: input.proposedAt ?? new Date(NOW).toISOString(),
    }
    this.rows.push(todo)
    return { todo, created: true }
  }

  list() {
    return [...this.rows]
  }
}

class FakeDshkit implements DshkitPort {
  readonly reads: Array<Parameters<DshkitPort['readTranscript']>[0]> = []
  page: DshTranscriptPageLike = {
    events: [],
    nextSeq: 0,
    hasMore: false,
  }

  async readTranscript(options: Parameters<DshkitPort['readTranscript']>[0]) {
    this.reads.push(options)
    return this.page
  }
}

class FakeAudit implements AuditPort {
  readonly rows: Array<{ actor: string; action: string; subject: string; detail?: unknown }> = []

  withTx<T>(fn: () => T): T {
    return fn()
  }

  audit(actor: string, action: string, subject: string, detail?: unknown): number {
    this.rows.push({ actor, action, subject, detail })
    return this.rows.length
  }
}

interface Harness {
  readonly tools: Map<string, ReturnType<typeof createMainagentTools>[number]>
  readonly policy: FakePolicy
  readonly tasks: FakeTasks
  readonly agents: FakeAgents
  readonly devices: FakeDevices
  readonly todo: FakeTodo
  readonly dshkit: FakeDshkit
  readonly audit: FakeAudit
}

function makeHarness(config?: MainagentConfig): Harness {
  const policy = new FakePolicy()
  const tasks = new FakeTasks()
  const agents = new FakeAgents()
  const devices = new FakeDevices()
  const todo = new FakeTodo()
  const dshkit = new FakeDshkit()
  const audit = new FakeAudit()
  const tools = createMainagentTools({
    tasks,
    agents,
    devices,
    todo,
    policy,
    dshkit,
    audit,
    now: () => NOW,
    config: config ?? {},
  })
  return {
    tools: new Map(tools.map((tool) => [tool.name, tool])),
    policy,
    tasks,
    agents,
    devices,
    todo,
    dshkit,
    audit,
  }
}

function execWithSession(sessionId: string = MAIN_SESSION, extra: Record<string, unknown> = {}) {
  return {
    callId: 'call-1',
    agent: { session: { id: sessionId } },
    ...extra,
  }
}

function execWithAgent(agentId = CALLER_AGENT, extra: Record<string, unknown> = {}) {
  return {
    callId: 'call-1',
    agent: { agentId, deviceId: DEVICE },
    ...extra,
  }
}

async function run(
  harness: Harness,
  name: string,
  args: unknown,
  exec: unknown,
): Promise<unknown> {
  const tool = harness.tools.get(name)
  if (tool === undefined) throw new Error(`missing tool ${name}`)
  return tool.execute(args, exec)
}

async function expectToolCode(
  promise: Promise<unknown>,
  code: string,
): Promise<MainagentToolError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(MainagentToolError)
    expect((error as MainagentToolError).code).toBe(code)
    return error as MainagentToolError
  }
  throw new Error(`expected a tool error with code ${code}`)
}

describe('mainagent tool catalog', () => {
  it('registers the nine tools with compiled parameter schemas', () => {
    const harness = makeHarness()
    expect([...harness.tools.keys()]).toEqual([...MAINAGENT_TOOL_NAMES])

    for (const name of MAINAGENT_TOOL_NAMES) {
      const tool = harness.tools.get(name)
      expect(tool?.description.length).toBeGreaterThan(0)
      expect(tool?.parameters).toMatchObject({ type: 'object' })
      expect(typeof tool?.parameters.properties).toBe('object')
    }
    expect(harness.tools.get('starhive_task_dispatch')?.parameters.required).toEqual([
      'agentDefId',
      'version',
      'deviceId',
      'prompt',
    ])
    expect(harness.tools.get('starhive_agent_message')?.parameters.required).toEqual([
      'agentDefId',
      'version',
      'deviceId',
      'prompt',
    ])
  })

  it('nodes_list returns devices and honours onlineOnly', async () => {
    const harness = makeHarness()
    const all = (await run(harness, 'starhive_nodes_list', {}, execWithSession())) as {
      devices: DeviceDto[]
    }
    const online = (await run(
      harness,
      'starhive_nodes_list',
      { onlineOnly: true },
      execWithSession(),
    )) as { devices: DeviceDto[] }

    expect(all.devices).toHaveLength(2)
    expect(online.devices.map((device) => device.id)).toEqual([DEVICE])
  })

  it('agents_list returns definitions plus active conversations', async () => {
    const harness = makeHarness()
    harness.agents.conversations.set('cnv_inactive', conversation({
      id: asConversationId('cnv_inactive'),
      sessionRefs: [],
      activeSessionIndex: undefined,
    }))
    const result = (await run(
      harness,
      'starhive_agents_list',
      { deviceId: DEVICE },
      execWithSession(),
    )) as { agents: unknown[]; conversations: ConversationRecord[]; filters: unknown }

    expect(result.agents).toHaveLength(2)
    expect(result.conversations.map((row) => row.id)).toEqual([CONVERSATION])
    expect(result.filters).toEqual({ deviceId: DEVICE, scenarioId: null })
  })

  it('conversation_open delegates with the topicKey idempotency key', async () => {
    const harness = makeHarness()
    const result = await run(
      harness,
      'starhive_conversation_open',
      { agentDefId: TARGET_AGENT, deviceId: DEVICE, topicKey: 'topic-a' },
      execWithSession(),
    )
    expect(result).toMatchObject({ ok: true, outcome: 'opened', created: false })
    expect(harness.agents.openCalls[0]).toMatchObject({
      agentDefId: TARGET_AGENT,
      deviceId: DEVICE,
      topicKey: 'topic-a',
      origin: 'relayed',
    })
  })
})

describe('mainagent dispatch and status', () => {
  it('derives principal and requestKey from turnId + tool + payload hash', async () => {
    const harness = makeHarness()
    const exec = execWithSession(MAIN_SESSION, { turnId: 'turn-1' })
    const args = {
      agentDefId: TARGET_AGENT,
      version: 'v1',
      deviceId: DEVICE,
      prompt: 'hello',
      // A forged hop must never influence the chain.
      hop: 99,
    }

    const first = (await run(harness, 'starhive_task_dispatch', args, exec)) as {
      idempotencySource: string
      requestKey: string
      hop: number
      outcome: string
    }
    await run(harness, 'starhive_task_dispatch', args, exec)

    expect(harness.policy.calls[0]).toEqual({
      kind: 'mainagent_session',
      credentials: { kind: 'mainagent_session', sessionId: MAIN_SESSION },
    })
    expect(first.idempotencySource).toBe('turn')
    expect(first.hop).toBe(1)
    expect(first.outcome).toBe('accepted')
    expect(first.requestKey.startsWith('turn-1:starhive_task_dispatch:')).toBe(true)
    expect(harness.tasks.submits[0]?.requestKey.key).toBe(
      harness.tasks.submits[1]?.requestKey.key,
    )
    expect(harness.tasks.submits[0]?.entry).toBe('tool_dispatch')
    expect(harness.tasks.submits[0]?.requestKey.callerScope).toBe(
      `mainagent_session:${MAIN_SESSION}`,
    )

    await run(
      harness,
      'starhive_task_dispatch',
      { ...args, prompt: 'different' },
      exec,
    )
    expect(harness.tasks.submits[2]?.requestKey.key).not.toBe(
      harness.tasks.submits[0]?.requestKey.key,
    )
  })

  it('routes a native session through the native branch and native actor scope', async () => {
    const harness = makeHarness()
    harness.policy.principal = {
      kind: 'mainagent_session',
      nativeSessionId: NATIVE_SESSION,
    }

    const result = (await run(
      harness,
      'starhive_task_dispatch',
      { agentDefId: TARGET_AGENT, version: 'v1', deviceId: DEVICE, prompt: 'hello' },
      execWithSession(NATIVE_SESSION),
    )) as { outcome: string }

    expect(harness.policy.calls[0]).toEqual({
      kind: 'mainagent_session',
      credentials: { kind: 'mainagent_session', nativeSessionId: NATIVE_SESSION },
    })
    expect(result.outcome).toBe('accepted')
    expect(harness.tasks.submits[0]?.principal).toEqual({
      kind: 'mainagent_session',
      nativeSessionId: NATIVE_SESSION,
    })
    expect(harness.tasks.submits[0]?.requestKey.callerScope).toBe(
      `mainagent:native:${NATIVE_SESSION}`,
    )
  })

  it('does not treat a native main session as an AgentDefinition for self-dispatch', async () => {
    const harness = makeHarness()
    harness.policy.principal = {
      kind: 'mainagent_session',
      nativeSessionId: NATIVE_SESSION,
    }

    // The main agent owns no AgentDefinition, so even a target that shares the
    // name space is a normal dispatch rather than a self-dispatch.
    const result = (await run(
      harness,
      'starhive_task_dispatch',
      { agentDefId: TARGET_AGENT, version: 'v1', deviceId: DEVICE, prompt: 'hello' },
      execWithSession(NATIVE_SESSION),
    )) as { outcome: string }

    expect(result.outcome).toBe('accepted')
    expect(
      harness.audit.rows.some((row) => row.action === 'mainagent.self_dispatch.deny'),
    ).toBe(false)
  })

  it('blocks a task_dispatch from an agent to itself', async () => {
    const harness = makeHarness()
    await expectToolCode(
      run(
        harness,
        'starhive_task_dispatch',
        { agentDefId: CALLER_AGENT, version: 'v1', deviceId: DEVICE, prompt: 'self' },
        execWithAgent(CALLER_AGENT),
      ),
      'self_dispatch',
    )
  })

  it('keeps self-dispatch for a conversation-backed main session bound to a definition', async () => {
    const harness = makeHarness()
    harness.agents.conversations.set(
      MAIN_SESSION,
      conversation({ id: MAIN_SESSION, agentDefId: CALLER_AGENT }),
    )
    await expectToolCode(
      run(
        harness,
        'starhive_task_dispatch',
        { agentDefId: CALLER_AGENT, version: 'v1', deviceId: DEVICE, prompt: 'self' },
        execWithSession(MAIN_SESSION),
      ),
      'self_dispatch',
    )
  })

  it('passes an optional conversationId through to submit', async () => {    const harness = makeHarness()
    await run(
      harness,
      'starhive_task_dispatch',
      {
        agentDefId: TARGET_AGENT,
        version: 'v1',
        deviceId: DEVICE,
        prompt: 'linked job',
        conversationId: CONVERSATION,
      },
      execWithSession(MAIN_SESSION),
    )

    expect(harness.tasks.submits[0]?.conversationId).toBe(CONVERSATION)
  })

  it('falls back to correlationId and annotates the fallback', async () => {
    const harness = makeHarness()
    const result = (await run(
      harness,
      'starhive_task_dispatch',
      { agentDefId: TARGET_AGENT, version: 'v1', deviceId: DEVICE, prompt: 'hello' },
      execWithSession(MAIN_SESSION, { rootCallId: 'call-9' }),
    )) as { idempotencySource: string; requestKey: string; note?: string }

    expect(result.idempotencySource).toBe('correlation')
    expect(result.requestKey.startsWith('call-9:starhive_task_dispatch:')).toBe(true)
    expect(result.note).toMatch(/correlationId/)
  })

  it('maps business failure and uncertainty without throwing', async () => {
    const harness = makeHarness()
    harness.tasks.views.set(
      asTaskId('tsk_task1'),
      taskView({ taskId: asTaskId('tsk_task1'), status: 'uncertain' }),
    )
    const result = (await run(
      harness,
      'starhive_task_status',
      { taskId: 'tsk_task1' },
      execWithSession(),
    )) as {
      outcome: string
      needsHumanReview?: boolean
      delivery: string
      cancelRequested: boolean
      stalled: boolean
      attempt: unknown
      artifactRefs: string[]
    }

    expect(result).toMatchObject({
      outcome: 'uncertain',
      needsHumanReview: true,
      delivery: 'pending',
      cancelRequested: false,
      stalled: false,
      artifactRefs: [],
    })
    expect(result.attempt).toBeDefined()
  })

  it('cancel returns the fact flag and current status', async () => {
    const harness = makeHarness()
    const result = await run(
      harness,
      'starhive_task_cancel',
      { taskId: 'tsk_task1', reason: 'stop' },
      execWithSession(),
    )
    expect(result).toEqual({
      ok: true,
      outcome: 'cancel_requested',
      cancelRequested: true,
      status: 'running',
    })
  })

  it('wraps a task-domain rejection as a structured tool error', async () => {
    const harness = makeHarness()
    harness.tasks.failWith = { code: 'policy_denied', message: 'not allowed' }
    const error = await expectToolCode(
      run(
        harness,
        'starhive_task_dispatch',
        { agentDefId: TARGET_AGENT, version: 'v1', deviceId: DEVICE, prompt: 'x' },
        execWithSession(),
      ),
      'policy_denied',
    )
    expect(error.message).toBe('not allowed')
  })
})

describe('mainagent todo and transcript', () => {
  it('todo_propose is idempotent on dedupKey', async () => {
    const harness = makeHarness()
    const args = {
      subject: 'review:run-1',
      title: 'Investigate',
      body: 'flaky',
      dedupKey: 'review:run-1:finding-1',
    }
    const first = (await run(harness, 'starhive_todo_propose', args, execWithSession())) as {
      created: boolean
      todo: { id: string }
    }
    const second = (await run(harness, 'starhive_todo_propose', args, execWithSession())) as {
      created: boolean
      todo: { id: string }
    }

    expect(first.created).toBe(true)
    expect(second.created).toBe(false)
    expect(second.todo.id).toBe(first.todo.id)
  })

  it('transcript_read pages the active session with an opaque cursor', async () => {
    const harness = makeHarness()
    const events: DshEventLike[] = [
      { type: 'turn/start', seq: 0, time: NOW, data: {} },
      { type: 'assistant/message', seq: 1, time: NOW, data: { text: 'hi' } },
    ]
    harness.dshkit.page = { events, nextSeq: 2, hasMore: true }

    const first = (await run(
      harness,
      'starhive_transcript_read',
      { conversationId: CONVERSATION, limit: 2 },
      execWithSession(),
    )) as { events: Array<{ streamId: string; seq: number }>; nextCursor?: string }

    expect(first.events.map((event) => event.seq)).toEqual([0, 1])
    expect(first.events[0]?.streamId).toBe('session:native-1')
    expect(first.nextCursor).toBeDefined()
    expect(harness.dshkit.reads[0]).toMatchObject({
      sessionId: 'native-1',
      fromSeq: 0,
      limit: 2,
    })

    harness.dshkit.page = { events: [], nextSeq: 2, hasMore: false }
    const second = (await run(
      harness,
      'starhive_transcript_read',
      { conversationId: CONVERSATION, cursor: first.nextCursor },
      execWithSession(),
    )) as { nextCursor?: string }

    expect(harness.dshkit.reads[1]).toMatchObject({ fromSeq: 2 })
    expect(second.nextCursor).toBeUndefined()
  })
})

describe('mainagent agent_message guards', () => {
  const baseArgs = {
    agentDefId: TARGET_AGENT,
    version: 'v1',
    deviceId: DEVICE,
    prompt: 'ping',
  }

  it('authenticates an agent context and records the hop', async () => {
    const harness = makeHarness()
    const result = (await run(
      harness,
      'starhive_agent_message',
      baseArgs,
      execWithAgent(),
    )) as { hop: number; outcome: string }

    expect(harness.policy.calls[0]?.kind).toBe('agent')
    expect(result).toMatchObject({ hop: 1, outcome: 'accepted' })
    expect(harness.tasks.submits[0]?.entry).toBe('agent_message')
    expect(harness.tasks.submits[0]?.kind).toBe('message')
  })

  it('authenticates a session mapped to a registered definition as an agent', async () => {
    const harness = makeHarness()
    harness.agents.conversations.set(
      MAIN_SESSION,
      conversation({ id: MAIN_SESSION, agentDefId: CALLER_AGENT }),
    )

    await run(harness, 'starhive_agent_message', baseArgs, execWithSession(MAIN_SESSION))

    expect(harness.policy.calls[0]).toEqual({
      kind: 'agent',
      credentials: expect.objectContaining({
        channel: 'transport',
        agentId: CALLER_AGENT,
        deviceId: DEVICE,
      }),
    })
  })

  it('derives a stable requestKey across agent_message retries', async () => {
    const harness = makeHarness()
    const exec = execWithAgent(CALLER_AGENT, { turnId: 'turn-message' })
    await run(harness, 'starhive_agent_message', baseArgs, exec)
    await run(harness, 'starhive_agent_message', baseArgs, exec)

    const firstKey = harness.tasks.submits[0]?.requestKey.key
    expect(firstKey?.startsWith('turn-message:starhive_agent_message:')).toBe(true)
    expect(harness.tasks.submits[1]?.requestKey.key).toBe(firstKey)
  })

  it('blocks self-dispatch by the calling agent definition', async () => {
    const harness = makeHarness()
    await expectToolCode(
      run(
        harness,
        'starhive_agent_message',
        { ...baseArgs, agentDefId: CALLER_AGENT },
        execWithAgent(CALLER_AGENT),
      ),
      'self_dispatch',
    )
    expect(harness.audit.rows.some((row) => row.action === 'mainagent.self_dispatch.deny')).toBe(true)
  })

  it('recomputes hop from the stored chain and ignores forged args', async () => {
    const harness = makeHarness()
    const rootInteractionId = 'root-chain'
    const parent = taskView({
      taskId: asTaskId('tsk_parent'),
      kind: 'message',
      principal: { kind: 'agent', agentId: CALLER_AGENT },
      rootInteractionId,
    })
    harness.agents.definitions.set(
      asAgentId('agt_third'),
      definition({ id: asAgentId('agt_third'), name: 'third' }),
    )
    harness.tasks.chain = [
      parent,
      taskView({
        taskId: asTaskId('tsk_parent2'),
        kind: 'message',
        principal: { kind: 'agent', agentId: CALLER_AGENT },
        rootInteractionId,
      }),
    ]

    // args.hop is deliberately forged to 0; control must ignore it.
    await expectToolCode(
      run(
        harness,
        'starhive_agent_message',
        { ...baseArgs, agentDefId: 'agt_third', hop: 0 },
        execWithAgent(CALLER_AGENT, { parentTaskId: 'tsk_parent', rootInteractionId }),
      ),
      'hop_exceeded',
    )
    expect(harness.audit.rows.some((row) => row.action === 'mainagent.hop_exceeded')).toBe(true)
  })

  it('restricts the second hop to replying to the original sender', async () => {
    const harness = makeHarness()
    const rootInteractionId = 'root-chain'
    const originalSender = asAgentId('agt_original1')
    harness.agents.definitions.set(
      originalSender,
      definition({ id: originalSender, name: 'original sender' }),
    )
    harness.tasks.chain = [
      taskView({
        taskId: asTaskId('tsk_parent'),
        kind: 'message',
        principal: { kind: 'agent', agentId: originalSender },
        rootInteractionId,
      }),
    ]
    harness.agents.definitions.set(
      asAgentId('agt_third'),
      definition({ id: asAgentId('agt_third'), name: 'third' }),
    )

    await expectToolCode(
      run(
        harness,
        'starhive_agent_message',
        { ...baseArgs, agentDefId: 'agt_third' },
        execWithAgent(CALLER_AGENT, { parentTaskId: 'tsk_parent', rootInteractionId }),
      ),
      'reply_target_mismatch',
    )

    const allowed = (await run(
      harness,
      'starhive_agent_message',
      { ...baseArgs, agentDefId: originalSender },
      execWithAgent(CALLER_AGENT, { parentTaskId: 'tsk_parent', rootInteractionId }),
    )) as { hop: number; replyToTaskId?: string }

    expect(allowed.hop).toBe(2)
    expect(allowed.replyToTaskId).toBe('tsk_parent')
  })

  it('enforces the per-principal send budget', async () => {
    const harness = makeHarness({ rateLimitMax: 2, rateLimitWindowMs: 60_000 })
    await run(harness, 'starhive_agent_message', baseArgs, execWithAgent())
    await run(harness, 'starhive_agent_message', baseArgs, execWithAgent())
    await expectToolCode(
      run(harness, 'starhive_agent_message', baseArgs, execWithAgent()),
      'rate_limited',
    )
    expect(harness.audit.rows.some((row) => row.action === 'mainagent.rate_limited')).toBe(true)
  })

  it('refuses a message to a tty runtime', async () => {
    const harness = makeHarness()
    harness.agents.definitions.set(
      TARGET_AGENT,
      definition({ runtime: 'tty' }),
    )
    await expectToolCode(
      run(harness, 'starhive_agent_message', baseArgs, execWithAgent()),
      'unsupported_runtime',
    )
  })
})
