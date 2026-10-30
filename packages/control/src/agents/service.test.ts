import { describe, expect, it } from 'vitest'
import { type AgentId, type DeviceId, type PeerPolicy } from '@starhive/contracts'
import { useTempStores } from '../core/store/test-helpers.js'
import { PolicyService } from '../core/policy/index.js'
import { AgentsError } from './errors.js'
import { AgentsService, type AgentsServiceOptions } from './service.js'
import type {
  AgentDefinitionSeed,
  AgentDefinitionSink,
  AgentDeviceDirectory,
  AgentSessionLinker,
  AgentTargetResolutionRequest,
  AgentTargetResolver,
  AgentTaskTargets,
} from './types.js'

const { tempHome, openStore } = useTempStores()

const AGENT_ID = 'agt_seed1' as AgentId
const DEVICE_ID = 'dev_node1' as DeviceId
const OTHER_DEVICE_ID = 'dev_node2' as DeviceId
const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z')

function peerPolicy(): PeerPolicy {
  return {
    deliverableConversations: [],
    wakeableTargets: [],
    requestableActions: { actions: [], resourceIds: [] },
    replyableData: { classes: ['summary'], maxBytes: 1024 },
  }
}

function seed(overrides: Partial<AgentDefinitionSeed> = {}): AgentDefinitionSeed {
  return {
    agentDefId: AGENT_ID,
    deviceId: DEVICE_ID,
    name: 'seed agent',
    version: 'v1',
    runtime: 'dsh',
    tools: [],
    peerPolicy: peerPolicy(),
    snapshot: 'a'.repeat(64),
    ...overrides,
  }
}

class FakeTasks implements AgentTaskTargets {
  resolver: AgentTargetResolver | undefined
  linker: AgentSessionLinker | undefined
  calls = 0

  setTargetResolver(resolver: AgentTargetResolver): void {
    this.resolver = resolver
    this.calls += 1
  }

  setSessionLinker(linker: AgentSessionLinker | undefined): void {
    this.linker = linker
    this.calls += 1
  }
}

class FakePolicy implements AgentDefinitionSink {
  provider: import('./types.js').AgentDefinitionProvider | undefined
  calls = 0

  setAgentDefinitionProvider(provider: import('./types.js').AgentDefinitionProvider): void {
    this.provider = provider
    this.calls += 1
  }
}

class FakeDevices implements AgentDeviceDirectory {
  readonly online = new Map<string, boolean>()

  list(): ReadonlyArray<{ readonly id: string; readonly online: boolean }> {
    return [...this.online].map(([id, isOnline]) => ({ id, online: isOnline }))
  }

  set(deviceId: string, isOnline: boolean): void {
    this.online.set(deviceId, isOnline)
  }
}

interface Harness {
  readonly store: ReturnType<typeof openStore>
  readonly tasks: FakeTasks
  readonly policy: FakePolicy
  readonly devices: FakeDevices
  readonly service: AgentsService
}

function makeService(
  options: Partial<Omit<AgentsServiceOptions, 'store'>> & {
    definitions?: AgentDefinitionSeed[]
  } = {},
): Harness {
  const store = openStore({ home: tempHome() })
  const tasks = new FakeTasks()
  const policy = new FakePolicy()
  const devices = new FakeDevices()
  devices.set(DEVICE_ID, true)
  devices.set(OTHER_DEVICE_ID, true)
  const service = new AgentsService({
    store,
    tasks,
    policy,
    devices,
    now: () => BASE_MS,
    definitions: options.definitions ?? [],
  })
  return { store, tasks, policy, devices, service }
}

function request(
  overrides: Partial<AgentTargetResolutionRequest> = {},
): AgentTargetResolutionRequest {
  return {
    taskId: 'tsk_job1' as AgentTargetResolutionRequest['taskId'],
    kind: 'job',
    runtime: 'dsh',
    dispatchTarget: {
      agentDefId: AGENT_ID,
      version: 'v1',
      deviceId: DEVICE_ID,
    },
    ...overrides,
  }
}

function expectAgentsCode(fn: () => unknown, code: string): void {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(AgentsError)
    expect((error as AgentsError).code).toBe(code)
    return
  }
  throw new Error(`expected an AgentsError with code ${code}`)
}

describe('agents definitions', () => {
  it('upserts config seeds idempotently and lists the latest version', () => {
    const { service } = makeService({ definitions: [seed()] })
    service.start()
    service.seedDefinitions()
    service.seedDefinitions()

    expect(service.listDefinitions()).toHaveLength(1)
    expect(service.getDefinition(AGENT_ID)?.version).toBe('v1')
    expect(service.getDefinition(AGENT_ID, 'v1')?.deviceId).toBe(DEVICE_ID)
  })

  it('add() validates against the contracts DTO and stores a new version', () => {
    const { service } = makeService()
    service.addDefinition(seed())
    service.addDefinition(seed({ version: 'v2', name: 'second', runtime: 'tty' }))

    expect(service.listDefinitions().map((row) => row.version)).toEqual(['v1', 'v2'])
    // Latest is chosen by updated_at; both rows share the frozen test clock, so
    // the version tie-breaker selects v2.
    expect(service.getDefinition(AGENT_ID)?.version).toBe('v2')
  })

  it('rejects a seed whose definition fields do not match the contract', () => {
    const { service } = makeService()
    expect(() => service.addDefinition(seed({ snapshot: 'not-a-hash' }))).toThrow(
      /agentDefinitionSchema/,
    )
  })

  it('exposes the registered agent view to policy and wires the resolver', () => {
    const { service, policy, tasks } = makeService({ definitions: [seed()] })
    service.start()

    expect(policy.calls).toBe(1)
    expect(policy.provider?.getRegisteredAgent(AGENT_ID)).toMatchObject({
      agentId: AGENT_ID,
      deviceId: DEVICE_ID,
      peerPolicy: peerPolicy(),
    })
    expect(policy.provider?.getRegisteredAgent('agt_missing' as AgentId)).toBeUndefined()

    // resolver + session linker
    expect(tasks.calls).toBe(2)
    expect(tasks.resolver?.(request()).kind).toBe('new_session')
    expect(tasks.linker).toBeTypeOf('function')
  })

  it('restores the local default resolver on stop', () => {
    const { service, tasks } = makeService({ definitions: [seed()] })
    service.start()
    service.stop()

    expect(tasks.resolver?.(request())).toMatchObject({
      kind: 'new_session',
      deviceId: DEVICE_ID,
      sessionGeneration: 'gen-1',
    })
    expect(() =>
      tasks.resolver?.(request({ kind: 'message', runtime: 'tty' })),
    ).toThrow(/tty/)
    expect(tasks.linker).toBeUndefined()
  })
})

describe('agents conversations', () => {
  it('opens idempotently by (agentDefId, deviceId, topicKey)', () => {
    const { service } = makeService()
    const first = service.openConversation({
      agentDefId: AGENT_ID,
      deviceId: DEVICE_ID,
      topicKey: 'topic-a',
    })
    const second = service.openConversation({
      agentDefId: AGENT_ID,
      deviceId: DEVICE_ID,
      topicKey: 'topic-a',
    })
    const third = service.openConversation({
      agentDefId: AGENT_ID,
      deviceId: DEVICE_ID,
      topicKey: 'topic-b',
    })

    expect(first.created).toBe(true)
    expect(second.created).toBe(false)
    expect(second.conversation.id).toBe(first.conversation.id)
    expect(third.created).toBe(true)
    expect(third.conversation.id).not.toBe(first.conversation.id)
    expect(first.conversation.sessionRefs).toEqual([])
    expect(first.conversation.activeSessionIndex).toBeUndefined()
    expect(first.conversation.topicKey).toBe('topic-a')
    expect(
      service.listConversations().find((item) => item.id === first.conversation.id)?.topicKey,
    ).toBe('topic-a')
    expect(service.getConversation(first.conversation.id)?.topicKey).toBe('topic-a')
  })

  it('leaves a new conversation untitled and renames it explicitly', () => {
    const { service, store } = makeService()
    const opened = service.openConversation({
      agentDefId: AGENT_ID,
      deviceId: DEVICE_ID,
      topicKey: 'topic-rename',
    })
    expect(opened.conversation.title).toBeUndefined()

    const renamed = service.rename(
      opened.conversation.id,
      '  项目复盘  ',
      { kind: 'web_user', userId: 'web' },
    )
    expect(renamed.title).toBe('项目复盘')
    expect(service.getConversation(opened.conversation.id)?.title).toBe('项目复盘')

    const audit = store.listAudit({ action: 'conversation.rename' })
    expect(audit[0]).toMatchObject({
      actor: 'control:agents',
      subject: `conversation:${opened.conversation.id}`,
    })
  })

  it('rejects renaming an unknown conversation or an invalid title', () => {
    const { service } = makeService()
    expectAgentsCode(
      () =>
        service.rename('cnv_missing', '标题', {
          kind: 'web_user',
          userId: 'web',
        }),
      'conversation_not_found',
    )

    const opened = service.openConversation({
      agentDefId: AGENT_ID,
      deviceId: DEVICE_ID,
      topicKey: 'topic-invalid-title',
    })
    expectAgentsCode(
      () =>
        service.rename(opened.conversation.id, '   ', {
          kind: 'web_user',
          userId: 'web',
        }),
      'invalid_request',
    )
    expectAgentsCode(
      () =>
        service.rename(opened.conversation.id, 'x'.repeat(61), {
          kind: 'web_user',
          userId: 'web',
        }),
      'invalid_request',
    )
  })

  it('appends session refs 1:N, reuses an identical ref, and moves the active index', () => {
    const { service } = makeService()
    const opened = service.openConversation({
      agentDefId: AGENT_ID,
      deviceId: DEVICE_ID,
      topicKey: 'topic-a',
    })

    const one = service.attachSession(opened.conversation.id, {
      nodeId: DEVICE_ID,
      nativeSessionId: 'native-1',
    })
    expect(one.sessionRefs).toHaveLength(1)
    expect(one.activeSessionIndex).toBe(0)

    const duplicate = service.attachSession(opened.conversation.id, {
      nodeId: DEVICE_ID,
      nativeSessionId: 'native-1',
    })
    expect(duplicate.sessionRefs).toHaveLength(1)
    expect(duplicate.activeSessionIndex).toBe(0)

    const two = service.attachSession(opened.conversation.id, {
      nodeId: OTHER_DEVICE_ID,
      nativeSessionId: 'native-2',
    })
    expect(two.sessionRefs).toHaveLength(2)
    expect(two.activeSessionIndex).toBe(1)
    expect(two.sessionRefs[1]).toMatchObject({
      nodeId: OTHER_DEVICE_ID,
      nativeSessionId: 'native-2',
    })

    expect(service.getConversation(opened.conversation.id)?.sessionRefs).toHaveLength(2)
    expect(service.listConversations({ activeOnly: true })).toHaveLength(1)
  })

  it('rejects attaching to an unknown conversation', () => {
    const { service } = makeService()
    expect(() =>
      service.attachSession('cnv_missing', {
        nodeId: DEVICE_ID,
        nativeSessionId: 'native-1',
      }),
    ).toThrow(AgentsError)
  })
})

describe('agents target resolver', () => {
  it('binds to an active native session when one exists', () => {
    const { service } = makeService()
    const opened = service.openConversation({
      agentDefId: AGENT_ID,
      deviceId: DEVICE_ID,
      topicKey: 'topic-a',
    })
    service.attachSession(opened.conversation.id, {
      nodeId: DEVICE_ID,
      nativeSessionId: 'native-1',
    })

    expect(service.resolveTarget(request())).toEqual({
      kind: 'native_session',
      deviceId: DEVICE_ID,
      nativeSessionId: 'native-1',
      sessionGeneration: 'gen-1',
      conversationId: opened.conversation.id,
    })
  })

  it('binds inside a caller-selected conversation (active or fresh session)', () => {
    const { service } = makeService()
    const opened = service.openConversation({
      agentDefId: AGENT_ID,
      deviceId: DEVICE_ID,
      topicKey: 'topic-explicit',
    })

    expect(service.resolveTarget(request({ conversationId: opened.conversation.id }))).toEqual({
      kind: 'new_session',
      deviceId: DEVICE_ID,
      sessionGeneration: 'gen-new',
      conversationId: opened.conversation.id,
    })

    service.attachSession(opened.conversation.id, {
      nodeId: DEVICE_ID,
      nativeSessionId: 'native-explicit',
    })
    expect(service.resolveTarget(request({ conversationId: opened.conversation.id }))).toEqual({
      kind: 'native_session',
      deviceId: DEVICE_ID,
      nativeSessionId: 'native-explicit',
      sessionGeneration: 'gen-1',
      conversationId: opened.conversation.id,
    })
  })

  it('rejects an unknown or foreign caller-selected conversation', () => {
    const { service } = makeService()
    expectAgentsCode(
      () => service.resolveTarget(request({ conversationId: 'cnv_missing' })),
      'conversation_not_found',
    )

    const foreign = service.openConversation({
      agentDefId: AGENT_ID,
      deviceId: OTHER_DEVICE_ID,
      topicKey: 'topic-foreign',
    })
    expectAgentsCode(
      () => service.resolveTarget(request({ conversationId: foreign.conversation.id })),
      'device_mismatch',
    )
  })

  it('opens a new session when no conversation has an active session', () => {
    const { service } = makeService()
    expect(service.resolveTarget(request())).toEqual({
      kind: 'new_session',
      deviceId: DEVICE_ID,
      sessionGeneration: 'gen-new',
    })
  })

  it('refuses message→tty instead of degrading to send-keys', () => {
    const { service } = makeService()
    expectAgentsCode(
      () => service.resolveTarget(request({ kind: 'message', runtime: 'tty' })),
      'unsupported_runtime',
    )
  })

  it('queues a known-offline device but still rejects an unregistered one', () => {
    const { service, devices } = makeService()
    devices.set(DEVICE_ID, false)

    expect(service.resolveTarget(request())).toEqual({
      kind: 'new_session',
      deviceId: DEVICE_ID,
      sessionGeneration: 'gen-new',
    })

    const unknown = 'dev_never_seen' as DeviceId
    expectAgentsCode(() => service.resolveTarget(request({ dispatchTarget: {
      agentDefId: AGENT_ID,
      version: 'v1',
      deviceId: unknown,
    } })), 'device_offline')
  })
})

describe('agents session linker wiring', () => {
  it('attaches the executed native session to the frozen conversation', () => {
    const { service, tasks } = makeService()
    service.start()

    const opened = service.openConversation({
      agentDefId: AGENT_ID,
      deviceId: DEVICE_ID,
      topicKey: 'topic-link',
    })
    tasks.linker?.({
      taskId: request().taskId,
      conversationId: opened.conversation.id,
      nativeSessionId: 'native-linked',
      deviceId: DEVICE_ID,
    })

    const linked = service.getConversation(opened.conversation.id)
    expect(linked?.sessionRefs).toEqual([
      { nodeId: DEVICE_ID, nativeSessionId: 'native-linked' },
    ])
    expect(linked?.activeSessionIndex).toBe(0)

    // Replaying the same started fact must not append a duplicate ref.
    tasks.linker?.({
      taskId: request().taskId,
      conversationId: opened.conversation.id,
      nativeSessionId: 'native-linked',
      deviceId: DEVICE_ID,
    })
    expect(service.getConversation(opened.conversation.id)?.sessionRefs).toHaveLength(1)

    service.stop()
    expect(tasks.linker).toBeUndefined()
  })
})

describe('agents policy wiring', () => {
  it('authenticates an agent through the real PolicyService provider path', () => {
    const store = openStore({ home: tempHome() })
    const realPolicy = new PolicyService({ store })
    const tasks = new FakeTasks()
    const devices = new FakeDevices()
    devices.set(DEVICE_ID, true)
    const service = new AgentsService({
      store,
      tasks,
      policy: realPolicy,
      devices,
      definitions: [seed()],
    })
    service.start()

    const principal = realPolicy.authenticate('agent', {
      kind: 'agent',
      channel: 'transport',
      agentId: AGENT_ID,
      deviceId: DEVICE_ID,
    })
    expect(principal).toEqual({ kind: 'agent', agentId: AGENT_ID })

    expect(() =>
      realPolicy.authenticate('agent', {
        kind: 'agent',
        channel: 'transport',
        agentId: AGENT_ID,
        deviceId: OTHER_DEVICE_ID,
      }),
    ).toThrow(/bound to the authenticated device/)
  })
})
