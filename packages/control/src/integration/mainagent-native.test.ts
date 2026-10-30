/**
 * Native main-session integration: real `PolicyService` + mainagent tool face
 * (docs/21 §4.4 B1).
 *
 * This test deliberately lives outside the `mainagent/` domain: it wires a
 * real policy service into the tool face, which is a cross-domain integration
 * edge that the compile-dependency whitelist keeps out of production modules.
 */
import { describe, expect, it } from 'vitest'
import {
  taskDtoSchema,
  type AgentId,
  type DeviceDto,
  type DeviceId,
  type Principal,
  type TaskId,
  type TaskStatus,
} from '@starhive/contracts'
import type { AgentDefinitionRecord, ConversationRecord } from '../agents/index.js'
import { PolicyService } from '../core/policy/index.js'
import { rawRows, useTempStores } from '../core/store/test-helpers.js'
import type { ProposeTodoInput, ProposeTodoResult } from '../todo/index.js'
import type { TaskView } from '../tasks/index.js'
import type {
  AgentsPort,
  DevicesPort,
  DshTranscriptPageLike,
  DshkitPort,
  TasksPort,
  TodoPort,
} from '../mainagent/ports.js'
import { createMainagentTools } from '../mainagent/tools.js'

const stores = useTempStores()

const NOW = Date.parse('2026-03-04T05:06:07.000Z')
const NATIVE_SESSION = 'session-00000000-0000-4000-8000-000000000000'
const TARGET_AGENT = 'agt_target1' as AgentId
const DEVICE = 'dev_node1' as DeviceId

function peerPolicy() {
  return {
    deliverableConversations: [],
    wakeableTargets: [],
    requestableActions: { actions: [], resourceIds: [] },
    replyableData: { classes: ['summary' as const], maxBytes: 1024 },
  }
}

const DEFINITION: AgentDefinitionRecord = {
  id: TARGET_AGENT,
  name: 'target agent',
  version: 'v1',
  runtime: 'dsh',
  tools: [],
  peerPolicy: peerPolicy(),
  snapshot: 'a'.repeat(64),
  deviceId: DEVICE,
}

class FakeTasks implements TasksPort {
  readonly submits: Array<Parameters<TasksPort['submit']>[0]> = []

  submit(input: Parameters<TasksPort['submit']>[0]) {
    this.submits.push(input)
    return { created: true, task: taskView(input.principal) }
  }

  get(_taskId: TaskId): TaskView | undefined {
    return undefined
  }

  list(): TaskView[] {
    return []
  }

  requestCancel(_taskId: TaskId, _principal: Principal, _reason?: string) {
    return { accepted: true, cancelRequested: true, status: 'running' as TaskStatus }
  }
}

class FakeAgents implements AgentsPort {
  getDefinition(agentDefId: string, version?: string): AgentDefinitionRecord | undefined {
    return agentDefId === TARGET_AGENT && (version === undefined || version === 'v1')
      ? DEFINITION
      : undefined
  }

  listDefinitions(): AgentDefinitionRecord[] {
    return [DEFINITION]
  }

  openConversation(): never {
    throw new Error('openConversation is not used by this test')
  }

  /** A native main session has no platform Conversation mapping. */
  getConversation(_conversationId: string): ConversationRecord | undefined {
    return undefined
  }

  listConversations(): ConversationRecord[] {
    return []
  }
}

class FakeDevices implements DevicesPort {
  list(): DeviceDto[] {
    return []
  }
}

class FakeTodo implements TodoPort {
  readonly rows: ProposeTodoResult['todo'][] = []

  propose(input: ProposeTodoInput): ProposeTodoResult {
    const todo = {
      id: `todo_${this.rows.length + 1}`,
      subject: input.subject,
      title: input.title,
      body: input.body,
      dedupKey: input.dedupKey,
      proposedAt: input.proposedAt ?? new Date(NOW).toISOString(),
    } as ProposeTodoResult['todo']
    this.rows.push(todo)
    return { todo, created: true }
  }

  list(): ProposeTodoResult['todo'][] {
    return [...this.rows]
  }
}

class FakeDshkit implements DshkitPort {
  async readTranscript(): Promise<DshTranscriptPageLike> {
    return { events: [], nextSeq: 0, hasMore: false }
  }
}

function taskView(principal: Principal): TaskView {
  const createdAt = new Date(NOW).toISOString()
  const taskId = 'tsk_native1' as TaskId
  const attempt = {
    attemptId: 'att_1' as never,
    taskId,
    token: 1,
    state: 'dispatched' as const,
    createdAt,
    updatedAt: createdAt,
  }
  return {
    task: taskDtoSchema.parse({
      taskId,
      kind: 'job',
      runtime: 'dsh',
      status: 'queued',
      delivery: 'pending',
      cancelRequested: false,
      stalled: false,
      attemptId: 'att_1',
      requestKey: { key: 'k', requestHash: 'a'.repeat(64), callerScope: 'scope' },
      rootInteractionId: 'root-1',
      dispatchTarget: { agentDefId: TARGET_AGENT, version: 'v1', deviceId: DEVICE },
      principal,
      prompt: 'do the thing',
      createdAt,
      updatedAt: createdAt,
    }),
    origin: {
      entry: 'tool_dispatch',
      policyEntry: 'relay',
      rootInteractionId: 'root-1' as never,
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

function makeHarness() {
  const store = stores.openStore({ home: stores.tempHome() })
  const policy = new PolicyService({ store, now: () => NOW })
  const tasks = new FakeTasks()
  const todo = new FakeTodo()
  const tools = createMainagentTools({
    tasks,
    agents: new FakeAgents(),
    devices: new FakeDevices(),
    todo,
    policy,
    dshkit: new FakeDshkit(),
    audit: store,
    now: () => NOW,
  })
  return {
    store,
    tasks,
    todo,
    tools: new Map(tools.map((tool) => [tool.name, tool])),
  }
}

function nativeExec(turnId = 'turn-native') {
  return { callId: 'call-1', turnId, agent: { session: { id: NATIVE_SESSION } } }
}

function run(
  harness: ReturnType<typeof makeHarness>,
  name: string,
  args: unknown,
  exec: unknown,
): Promise<unknown> {
  const tool = harness.tools.get(name)
  if (tool === undefined) throw new Error(`missing tool ${name}`)
  return tool.execute(args, exec)
}

describe('native main session through the real policy', () => {
  it('authenticates a native session and marks the audit row', async () => {
    const harness = makeHarness()
    await run(
      harness,
      'starhive_task_dispatch',
      { agentDefId: TARGET_AGENT, version: 'v1', deviceId: DEVICE, prompt: 'hello' },
      nativeExec(),
    )

    expect(
      rawRows(harness.store.dbPath, 'SELECT id, kind FROM policy_principals'),
    ).toEqual([{ id: `mainagent:native:${NATIVE_SESSION}`, kind: 'mainagent_session' }])
    const audit = harness.store.listAudit({ action: 'policy.authenticate' })[0]
    expect(audit?.actor).toBe(`mainagent:native:${NATIVE_SESSION}`)
    expect(audit?.subject).toBe(`principal:mainagent:native:${NATIVE_SESSION}`)
    expect(audit?.detail).toMatchObject({
      kind: 'mainagent_session',
      sessionKind: 'native',
    })
  })

  it('dispatches a Task with the native principal and native caller scope', async () => {
    const harness = makeHarness()
    const result = (await run(
      harness,
      'starhive_task_dispatch',
      { agentDefId: TARGET_AGENT, version: 'v1', deviceId: DEVICE, prompt: 'hello' },
      nativeExec(),
    )) as { ok: boolean; outcome: string }

    expect(result).toMatchObject({ ok: true, outcome: 'accepted' })
    expect(harness.tasks.submits[0]?.principal).toEqual({
      kind: 'mainagent_session',
      nativeSessionId: NATIVE_SESSION,
    })
    expect(harness.tasks.submits[0]?.requestKey.callerScope).toBe(
      `mainagent:native:${NATIVE_SESSION}`,
    )
    // The main agent owns no AgentDefinition: no self-dispatch denial.
    const denials = harness.store
      .listAudit({ action: 'mainagent.self_dispatch.deny' })
    expect(denials).toEqual([])
  })

  it('proposes a todo from a native context', async () => {
    const harness = makeHarness()
    const result = (await run(
      harness,
      'starhive_todo_propose',
      {
        subject: 'native:work',
        title: 'Follow up',
        body: 'from the native main session',
        dedupKey: 'native:work:1',
      },
      nativeExec(),
    )) as { ok: boolean; outcome: string; created: boolean }

    expect(result).toMatchObject({ ok: true, outcome: 'proposed', created: true })
    expect(harness.todo.rows).toHaveLength(1)
  })
})
