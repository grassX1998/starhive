/**
 * Adapter tests: wire validation, principal forwarding and cursor pass-through.
 *
 * These use structural stubs (no Cordis, store or transport) because the
 * handler is deliberately a pure adapter over the domain services.
 *
 * @module @starhive/control/api/handlers.test
 */
import { describe, expect, it, vi } from 'vitest'
import {
  agentIdSchema,
  conversationIdSchema,
  deviceIdSchema,
  flowIdSchema,
  projectIdSchema,
  scenarioIdSchema,
  type Principal,
} from '@starhive/contracts'
import { createStarhiveApiHandler, type StarhiveApiDeps } from './handlers.js'

const PRINCIPAL: Principal = { kind: 'web_user', userId: 'web' }
const DEVICE = deviceIdSchema.parse('dev_m1node')
const AGENT = agentIdSchema.parse('agt_m1agent')
const CONVERSATION = conversationIdSchema.parse('cnv_m1conversation')
const SCENARIO = scenarioIdSchema.parse('scn_work')
const PROJECT = projectIdSchema.parse('prj_starhive')
const NATIVE_SESSION = 'session-00000000-0000-4000-8000-000000000001'

function deps(overrides: Partial<Record<keyof StarhiveApiDeps, unknown>> = {}): StarhiveApiDeps {
  const base = {
    devices: { list: () => [{ id: DEVICE, name: 'node', capabilities: {}, online: true }] },
    agents: {
      listDefinitions: () => [],
      listConversations: () => [],
      getConversation: () => undefined,
      getDefinition: () => ({
        id: AGENT,
        name: 'agent',
        version: 'v1',
        runtime: 'dsh',
        tools: [],
        peerPolicy: {
          deliverableConversations: [],
          wakeableTargets: [],
          requestableActions: { actions: [], resourceIds: [] },
          replyableData: { classes: [], maxBytes: 0 },
        },
        snapshot: 'a'.repeat(64),
        deviceId: DEVICE,
      }),
      openConversation: () => ({ conversation: { id: CONVERSATION }, created: true }),
      rename: () => undefined,
    },
    tasks: {
      submit: vi.fn(),
      get: () => undefined,
      list: () => [],
      requestCancel: () => ({ accepted: true, cancelRequested: true, status: 'queued' }),
      resolve: () => ({ task: { taskId: 'tsk_x' } }),
    },
    todo: {
      list: () => [],
      get: () => undefined,
      propose: () => ({ todo: { id: 'todo_x' }, created: true }),
      decide: vi.fn(),
      dispatchTodo: vi.fn(),
    },
    scenarios: {
      listScenarios: () => [],
      getScenario: () => undefined,
      upsertScenario: vi.fn(),
      deleteScenario: () => true,
      listProjects: () => [],
      upsertProject: vi.fn(),
      deleteProject: () => true,
      registerResource: vi.fn(),
      listResources: () => [],
    },
    store: { listAudit: () => [] },
    dshkit: { readTranscript: vi.fn() },
    sessionsMgmt: {
      listProjects: () => [],
      upsertProject: vi.fn(),
      deleteProject: () => true,
      setProject: vi.fn(),
      listManaged: async () => [],
      recordClockReset: vi.fn(),
    },
    tty: {
      sessions: () => ({ devices: [], sessions: [] }),
      attach: vi.fn(),
      detach: vi.fn(),
      input: vi.fn(),
      terminate: vi.fn(),
      stream: vi.fn(),
    },
    flow: {
      publishDefinition: vi.fn(),
      getDefinition: () => undefined,
      listDefinitions: () => [],
      listDefinitionVersions: () => [],
      deleteDefinition: () => true,
      start: vi.fn(),
      getRun: () => undefined,
      listRuns: () => [],
      listTriggers: () => [],
      fireTrigger: vi.fn(),
    },
  }
  return { ...base, ...overrides } as unknown as StarhiveApiDeps
}

function handler(overrides: Partial<Record<keyof StarhiveApiDeps, unknown>> = {}) {
  return createStarhiveApiHandler(deps(overrides), { principal: PRINCIPAL })
}

describe('createStarhiveApiHandler', () => {
  it('serves devices/list', async () => {
    const result = await handler()('devices/list', {}, new AbortController().signal, {})
    expect(result).toEqual({
      ok: true,
      value: [{ id: DEVICE, name: 'node', capabilities: {}, online: true }],
    })
  })

  it('derives a contracts requestKey and submits the direct entry', async () => {
    const submit = vi.fn((_input: unknown) => ({ created: true, task: { task: { taskId: 'tsk_x' } } }))
    const result = await handler({ tasks: { ...deps().tasks, submit } })(
      'tasks/submit',
      {
        agentDefId: AGENT,
        version: 'v1',
        deviceId: DEVICE,
        prompt: 'echo hello',
        draftId: 'draft-1',
        command: { command: 'echo', args: ['hello'] },
      },
      new AbortController().signal,
      {},
    )

    expect(result.ok).toBe(true)
    expect(submit).toHaveBeenCalledTimes(1)
    const input = submit.mock.calls[0]?.[0] as Record<string, unknown>
    expect(input.entry).toBe('direct')
    expect(input.principal).toEqual(PRINCIPAL)
    expect(input.runtime).toBe('dsh')
    const requestKey = input.requestKey as Record<string, unknown>
    expect(requestKey.key).toBe('draft-1')
    expect(requestKey.callerScope).toBe('web_user:web')
    expect(requestKey.requestHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('rejects malformed payloads before calling a domain', async () => {
    const submit = vi.fn()
    const result = await handler({ tasks: { ...deps().tasks, submit } })(
      'tasks/submit',
      { agentDefId: 'not-an-agent' },
      new AbortController().signal,
      {},
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('invalid_request')
    expect(submit).not.toHaveBeenCalled()
  })

  it('forwards a selected conversationId to tasks.submit', async () => {
    const submit = vi.fn((_input: unknown) => ({ created: true, task: { task: { taskId: 'tsk_x' } } }))
    const result = await handler({ tasks: { ...deps().tasks, submit } })(
      'tasks/submit',
      {
        agentDefId: AGENT,
        version: 'v1',
        deviceId: DEVICE,
        prompt: 'continue in this conversation',
        draftId: 'draft-conv',
        conversationId: CONVERSATION,
      },
      new AbortController().signal,
      {},
    )
    expect(result.ok).toBe(true)
    const input = submit.mock.calls[0]?.[0] as Record<string, unknown>
    expect(input.conversationId).toBe(CONVERSATION)
  })

  it('renames a conversation with the trimmed title and web principal', async () => {
    const rename = vi.fn(
      (_conversationId: string, _title: string, _principal: Principal) => ({
        id: CONVERSATION,
        title: '项目复盘',
      }),
    )
    const api = handler({ agents: { ...deps().agents, rename } })
    const result = await api(
      'conversations/rename',
      { conversationId: CONVERSATION, title: '  项目复盘  ' },
      new AbortController().signal,
      {},
    )

    expect(result).toEqual({ ok: true, value: { id: CONVERSATION, title: '项目复盘' } })
    expect(rename).toHaveBeenCalledWith(CONVERSATION, '项目复盘', PRINCIPAL)
  })

  it('rejects an empty rename title before calling the domain', async () => {
    const rename = vi.fn()
    const result = await handler({ agents: { ...deps().agents, rename } })(
      'conversations/rename',
      { conversationId: CONVERSATION, title: '   ' },
      new AbortController().signal,
      {},
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('invalid_request')
    expect(rename).not.toHaveBeenCalled()
  })

  it('rejects unknown endpoints', async () => {
    const result = await handler()('nope/nope', {}, new AbortController().signal, {})
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('unknown_endpoint')
  })

  it('passes the composite transcript cursor through unchanged', async () => {
    const readTranscript = vi.fn(async () => ({
      sessionId: 'ses_m1',
      fromSeq: 0,
      nextSeq: 2,
      hasMore: true,
      events: [],
    }))
    const getConversation = () => ({
      id: CONVERSATION,
      activeSessionIndex: 0,
      sessionRefs: [{ nodeId: DEVICE, nativeSessionId: 'ses_m1' }],
    })
    const api = handler({
      agents: { ...deps().agents, getConversation },
      dshkit: { readTranscript },
    })

    const first = await api(
      'transcript/read',
      { conversationId: CONVERSATION },
      new AbortController().signal,
      {},
    )
    expect(first.ok).toBe(true)
    const cursor = (first as { value: { nextCursor?: string } }).value.nextCursor
    expect(typeof cursor).toBe('string')

    await api(
      'transcript/read',
      { conversationId: CONVERSATION, cursor },
      new AbortController().signal,
      {},
    )
    expect(readTranscript).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: 'ses_m1', fromSeq: 2 }),
    )
  })
})

describe('scenario, project and todo endpoints', () => {
  it('forwards scenario upsert fields to the scenarios domain', async () => {
    const upsertScenario = vi.fn(() => ({ scenario: { id: SCENARIO }, created: true }))
    const api = handler({ scenarios: { ...deps().scenarios, upsertScenario } })

    const result = await api(
      'scenarios/upsert',
      {
        scenarioId: SCENARIO,
        name: '正职工作',
        description: 'daily work',
        resourceRefs: ['res_repo'],
        flowIds: ['flow_review'],
      },
      new AbortController().signal,
      {},
    )

    expect(result.ok).toBe(true)
    expect(upsertScenario).toHaveBeenCalledWith({
      id: SCENARIO,
      name: '正职工作',
      description: 'daily work',
      resourceRefs: ['res_repo'],
      flowIds: ['flow_review'],
    })
  })

  it('serves scenarios/get as null for an unknown scenario', async () => {
    const result = await handler()(
      'scenarios/get',
      { scenarioId: SCENARIO },
      new AbortController().signal,
      {},
    )
    expect(result).toEqual({ ok: true, value: null })
  })

  it('filters projects by scenario and forwards project upserts', async () => {
    const listProjects = vi.fn(() => [])
    const upsertProject = vi.fn(() => ({ project: { id: PROJECT }, created: true }))
    const api = handler({
      scenarios: { ...deps().scenarios, listProjects, upsertProject },
    })

    await api('projects/list', { scenarioId: SCENARIO }, new AbortController().signal, {})
    expect(listProjects).toHaveBeenCalledWith({ scenarioId: SCENARIO })

    const result = await api(
      'projects/upsert',
      {
        projectId: PROJECT,
        name: 'starhive',
        repoPath: '/repo/starhive',
        scenarioId: SCENARIO,
        lastReviewedAt: '2026-10-29T00:00:00.000Z',
      },
      new AbortController().signal,
      {},
    )
    expect(result.ok).toBe(true)
    expect(upsertProject).toHaveBeenCalledWith({
      id: PROJECT,
      name: 'starhive',
      repoPath: '/repo/starhive',
      scenarioId: SCENARIO,
      lastReviewedAt: '2026-10-29T00:00:00.000Z',
    })
  })

  it('filters todos by subject kind and status', async () => {
    const list = vi.fn(() => [])
    const api = handler({ todo: { ...deps().todo, list } })
    const result = await api(
      'todo/list',
      { subjectKind: 'roadmap', status: 'proposed' },
      new AbortController().signal,
      {},
    )
    expect(result.ok).toBe(true)
    expect(list).toHaveBeenCalledWith({ subjectKind: 'roadmap', status: 'proposed' })
  })

  it('passes the v3 roadmap filters through todo/list', async () => {
    const list = vi.fn(() => [])
    const api = handler({ todo: { ...deps().todo, list } })
    const result = await api(
      'todo/list',
      { subjectKind: 'roadmap', scenarioIds: [SCENARIO], flowState: 'unlinked' },
      new AbortController().signal,
      {},
    )
    expect(result.ok).toBe(true)
    expect(list).toHaveBeenCalledWith({
      subjectKind: 'roadmap',
      scenarioIds: [SCENARIO],
      flowState: 'unlinked',
    })
  })

  it('passes scenarioId/flowRef through todo/propose', async () => {
    const propose = vi.fn(() => ({ todo: { id: 'todo_x' }, created: true }))
    const api = handler({ todo: { ...deps().todo, propose } })
    const result = await api(
      'todo/propose',
      {
        subject: 'roadmap:starhive-dev',
        subjectKind: 'roadmap',
        scenarioId: SCENARIO,
        flowRef: 'flow_daily',
        title: 'Roadmap item',
        body: 'Body',
        dedupKey: 'v3-web:1',
      },
      new AbortController().signal,
      {},
    )
    expect(result.ok).toBe(true)
    expect(propose).toHaveBeenCalledWith({
      subject: 'roadmap:starhive-dev',
      subjectKind: 'roadmap',
      scenarioId: SCENARIO,
      flowRef: 'flow_daily',
      title: 'Roadmap item',
      body: 'Body',
      dedupKey: 'v3-web:1',
    })
  })

  it('forwards todo decisions with the resolved web principal', async () => {
    const decide = vi.fn(() => ({ id: 'todo_x', status: 'accepted' }))
    const api = handler({ todo: { ...deps().todo, decide } })
    const result = await api(
      'todo/decide',
      { todoId: 'todo_x', action: 'accept', promptSupplement: 'run it' },
      new AbortController().signal,
      {},
    )
    expect(result.ok).toBe(true)
    expect(decide).toHaveBeenCalledWith('todo_x', 'accept', PRINCIPAL, 'run it')
  })

  it('rejects unknown todo decision actions before calling the domain', async () => {
    const decide = vi.fn()
    const api = handler({ todo: { ...deps().todo, decide } })
    const result = await api(
      'todo/decide',
      { todoId: 'todo_x', action: 'propose' },
      new AbortController().signal,
      {},
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('invalid_request')
    expect(decide).not.toHaveBeenCalled()
  })

  it('resolves the AgentDefinition version/runtime before dispatching a todo', async () => {
    const dispatchTodo = vi.fn(() => ({ todo: {}, task: {}, taskCreated: true }))
    const getDefinition = () => ({
      ...deps().agents.getDefinition(AGENT),
      version: 'v7',
      runtime: 'tty',
      deviceId: DEVICE,
    })
    const api = handler({
      agents: { ...deps().agents, getDefinition },
      todo: { ...deps().todo, dispatchTodo },
    })

    const result = await api(
      'todo/dispatch',
      { todoId: 'todo_x', agentDefId: AGENT, deviceId: DEVICE, prompt: 'do it' },
      new AbortController().signal,
      {},
    )
    expect(result.ok).toBe(true)
    expect(dispatchTodo).toHaveBeenCalledWith(
      'todo_x',
      {
        agentDefId: AGENT,
        version: 'v7',
        deviceId: DEVICE,
        runtime: 'tty',
        prompt: 'do it',
      },
      PRINCIPAL,
    )
  })

  it('refuses to dispatch to a device the definition is not bound to', async () => {
    const dispatchTodo = vi.fn()
    const api = handler({ todo: { ...deps().todo, dispatchTodo } })
    const result = await api(
      'todo/dispatch',
      { todoId: 'todo_x', agentDefId: AGENT, deviceId: 'dev_other' },
      new AbortController().signal,
      {},
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('device_mismatch')
    expect(dispatchTodo).not.toHaveBeenCalled()
  })
})

describe('resource, delete and audit endpoints (M2 web surface)', () => {
  it('registers a thin resource with validated fields', async () => {
    const registerResource = vi.fn(() => ({
      resource: { id: 'res_repo', createdAt: '2026-10-29T00:00:00.000Z' },
      created: true,
    }))
    const api = handler({ scenarios: { ...deps().scenarios, registerResource } })
    const result = await api(
      'resources/register',
      { resourceId: 'res_repo', description: 'starhive repo', deviceId: DEVICE },
      new AbortController().signal,
      {},
    )
    expect(result.ok).toBe(true)
    expect(registerResource).toHaveBeenCalledWith({
      id: 'res_repo',
      description: 'starhive repo',
      deviceId: DEVICE,
    })
  })

  it('rejects a malformed resource id before calling the domain', async () => {
    const registerResource = vi.fn()
    const api = handler({ scenarios: { ...deps().scenarios, registerResource } })
    const result = await api(
      'resources/register',
      { resourceId: 'not-a-resource' },
      new AbortController().signal,
      {},
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('invalid_request')
    expect(registerResource).not.toHaveBeenCalled()
  })

  it('serves resources/list', async () => {
    const listResources = vi.fn(() => [{ id: 'res_repo', createdAt: '2026-10-29T00:00:00.000Z' }])
    const api = handler({ scenarios: { ...deps().scenarios, listResources } })
    const result = await api('resources/list', {}, new AbortController().signal, {})
    expect(result).toEqual({
      ok: true,
      value: [{ id: 'res_repo', createdAt: '2026-10-29T00:00:00.000Z' }],
    })
  })

  it('deletes projects and scenarios and forwards domain refusals', async () => {
    const deleteProject = vi.fn(() => true)
    const deleteScenario = vi.fn(() => {
      throw Object.assign(new Error('Scenario still has projects bound to it'), {
        code: 'scenario_has_projects',
        details: { scenarioId: SCENARIO, projectCount: 1 },
      })
    })
    const api = handler({
      scenarios: { ...deps().scenarios, deleteProject, deleteScenario },
    })

    const project = await api(
      'projects/delete',
      { projectId: PROJECT },
      new AbortController().signal,
      {},
    )
    expect(project).toEqual({ ok: true, value: { deleted: true } })
    expect(deleteProject).toHaveBeenCalledWith(PROJECT)

    const scenario = await api(
      'scenarios/delete',
      { scenarioId: SCENARIO },
      new AbortController().signal,
      {},
    )
    expect(scenario.ok).toBe(false)
    if (!scenario.ok) expect(scenario.error.code).toBe('scenario_has_projects')
  })

  it('serves read-only audit rows filtered by subject', async () => {
    const listAudit = vi.fn(() => [
      {
        id: 3,
        actor: 'control:todo',
        action: 'todo.dispatch',
        subject: 'todo:todo_x',
        detail: { taskId: 'tsk_x' },
        createdAt: '2026-10-29T00:00:00.000Z',
      },
    ])
    const api = handler({ store: { listAudit } })
    const result = await api(
      'audit/list',
      { subject: 'todo:todo_x', limit: 10 },
      new AbortController().signal,
      {},
    )
    expect(result.ok).toBe(true)
    expect(listAudit).toHaveBeenCalledWith({ subject: 'todo:todo_x', limit: 10 })
  })

  it('rejects an out-of-range audit limit', async () => {
    const listAudit = vi.fn()
    const api = handler({ store: { listAudit } })
    const result = await api(
      'audit/list',
      { limit: 0 },
      new AbortController().signal,
      {},
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('invalid_request')
    expect(listAudit).not.toHaveBeenCalled()
  })

  it('forwards flow definition publish and start payloads', async () => {
    const definitionId = flowIdSchema.parse('flow_api')
    const publishDefinition = vi.fn(() => ({ id: definitionId }))
    const start = vi.fn(() => ({ id: 'flr_api' }))
    const api = handler({ flow: { ...deps().flow, publishDefinition, start } })

    const published = await api(
      'flow/definitions/publish',
      {
        name: 'nightly',
        kind: 'automation',
        stepDefs: [
          {
            kind: 'human_approval',
            prompt: 'ok?',
          },
        ],
      },
      new AbortController().signal,
      {},
    )
    expect(published.ok).toBe(true)
    expect(publishDefinition).toHaveBeenCalledWith({
      name: 'nightly',
      kind: 'automation',
      stepDefs: [{ kind: 'human_approval', prompt: 'ok?' }],
    })

    const started = await api(
      'flow/start',
      { definitionId, inputs: { repo: 'starhive' } },
      new AbortController().signal,
      {},
    )
    expect(started.ok).toBe(true)
    expect(start).toHaveBeenCalledWith(definitionId, undefined, { repo: 'starhive' })
  })

  it('rejects malformed flow step definitions before calling the domain', async () => {
    const publishDefinition = vi.fn()
    const api = handler({ flow: { ...deps().flow, publishDefinition } })
    const result = await api(
      'flow/definitions/publish',
      { name: 'bad', kind: 'automation', stepDefs: [{ kind: 'http' }] },
      new AbortController().signal,
      {},
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('invalid_request')
    expect(publishDefinition).not.toHaveBeenCalled()
  })

  it('forwards the six tty endpoints with the resolved principal', async () => {
    const sessions = vi.fn(() => ({ devices: [], sessions: [] }))
    const attach = vi.fn(() => ({ attachId: 'att_1' }))
    const detach = vi.fn(() => ({ detached: true }))
    const input = vi.fn(() => ({ accepted: true }))
    const terminate = vi.fn(() => ({ terminated: true }))
    const stream = vi.fn(() => ({ attachId: 'att_1', frames: [], reset: false }))
    const api = handler({
      tty: { sessions, attach, detach, input, terminate, stream },
    })
    const signal = new AbortController().signal
    const streamId = 'tty:$0:%0'

    expect((await api('tty/sessions', { deviceId: DEVICE }, signal, {})).ok).toBe(true)
    expect(sessions).toHaveBeenCalledWith({ deviceId: DEVICE }, PRINCIPAL)

    expect(
      (await api('tty/attach', { deviceId: DEVICE, streamId, mode: 'ops_shell' }, signal, {})).ok,
    ).toBe(true)
    expect(attach).toHaveBeenCalledWith(
      { deviceId: DEVICE, streamId, mode: 'ops_shell' },
      PRINCIPAL,
    )

    expect((await api('tty/detach', { attachId: 'att_1' }, signal, {})).ok).toBe(true)
    expect(detach).toHaveBeenCalledWith({ attachId: 'att_1' }, PRINCIPAL)

    expect(
      (
        await api(
          'tty/input',
          { attachId: 'att_1', op: 'key', key: 'Enter' },
          signal,
          {},
        )
      ).ok,
    ).toBe(true)
    expect(input).toHaveBeenCalledWith({ attachId: 'att_1', op: 'key', key: 'Enter' }, PRINCIPAL)

    expect(
      (await api('tty/terminate', { deviceId: DEVICE, streamId }, signal, {})).ok,
    ).toBe(true)
    expect(terminate).toHaveBeenCalledWith({ deviceId: DEVICE, streamId }, PRINCIPAL)

    expect(
      (await api('tty/stream', { attachId: 'att_1', cursor: 'abc' }, signal, {})).ok,
    ).toBe(true)
    expect(stream).toHaveBeenCalledWith({ attachId: 'att_1', cursor: 'abc' }, PRINCIPAL)
  })

  it('accepts a v2 stream id in the legacy attach/terminate DTOs', async () => {
    const attach = vi.fn(() => ({ attachId: 'att_v2' }))
    const terminate = vi.fn(() => ({ terminated: true }))
    const api = handler({ tty: { ...deps().tty, attach, terminate } })
    const signal = new AbortController().signal
    const streamId = 'tty:managed:$0:%0'

    expect(
      (await api('tty/attach', { deviceId: DEVICE, streamId, mode: 'agent' }, signal, {})).ok,
    ).toBe(true)
    expect(attach).toHaveBeenCalledWith({ deviceId: DEVICE, streamId, mode: 'agent' }, PRINCIPAL)

    expect((await api('tty/terminate', { deviceId: DEVICE, streamId }, signal, {})).ok).toBe(true)
    expect(terminate).toHaveBeenCalledWith({ deviceId: DEVICE, streamId }, PRINCIPAL)
  })

  it('validates tty payloads before touching the tty surface', async () => {
    const attach = vi.fn()
    const api = handler({ tty: { ...deps().tty, attach } })
    const signal = new AbortController().signal
    for (const payload of [
      { deviceId: DEVICE, streamId: 'not-a-stream' },
      { deviceId: DEVICE },
      { streamId: 'tty:$0:%0' },
      { deviceId: DEVICE, streamId: 'tty:$0:%0', mode: 'root_shell' },
    ]) {
      const result = await api('tty/attach', payload, signal, {})
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('invalid_request')
    }
    expect(attach).not.toHaveBeenCalled()

    const keyResult = await api(
      'tty/input',
      { attachId: 'att_1', op: 'key', key: 'run-shell' },
      signal,
      {},
    )
    expect(keyResult.ok).toBe(false)
    if (!keyResult.ok) expect(keyResult.error.code).toBe('invalid_request')
  })

  it('reports a missing tty surface as not_configured', async () => {
    const api = handler({ tty: undefined })
    const result = await api('tty/sessions', {}, new AbortController().signal, {})
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('not_configured')
  })
})

describe('M4 review/memory endpoints', () => {
  it('forwards review/configure and validates the nested review config', async () => {
    const configure = vi.fn((_input: Record<string, unknown>) => ({
      definition: { id: 'flw_review', kind: 'review', version: 'v1' },
      config: { definitionId: 'flw_review', definitionVersion: 'v1' },
    }))
    const api = handler({
      review: { configure, list: () => [], listResults: () => [] },
    })
    const result = await api(
      'review/configure',
      {
        name: 'weekly',
        config: {
          targets: [{ kind: 'project', projectId: PROJECT }],
          expertAgentDefId: AGENT,
          expertDeviceId: DEVICE,
          evidenceSources: ['logs:/var/log/starhive'],
          schedule: { kind: 'interval', intervalMs: 60_000, catchUp: 'skip' },
        },
      },
      new AbortController().signal,
      {},
    )
    expect(result.ok).toBe(true)
    expect(configure).toHaveBeenCalledTimes(1)
    const input = configure.mock.calls[0]?.[0] as Record<string, unknown>
    expect(input.name).toBe('weekly')
    expect((input.config as Record<string, unknown>).expertAgentDefId).toBe(AGENT)
  })

  it('rejects an invalid review config before calling the domain', async () => {
    const configure = vi.fn()
    const api = handler({ review: { configure, list: () => [], listResults: () => [] } })
    const result = await api(
      'review/configure',
      { config: { targets: [], expertAgentDefId: AGENT, expertDeviceId: DEVICE, schedule: { kind: 'manual' } } },
      new AbortController().signal,
      {},
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('invalid_request')
    expect(configure).not.toHaveBeenCalled()
  })

  it('forwards memory/facts/list filters and memory/queue/list status', async () => {
    const listFacts = vi.fn(() => [])
    const listCandidates = vi.fn(() => [])
    const api = handler({
      memory: {
        listFacts,
        listCandidates,
        getFact: () => undefined,
        confirmCandidate: vi.fn(),
        rejectCandidate: vi.fn(),
        supersedeFact: vi.fn(),
        rebuildIndex: vi.fn(),
        extractFromArchive: vi.fn(),
        listWatermarks: () => [],
      },
    })
    const facts = await api(
      'memory/facts/list',
      { scope: 'project', status: 'confirmed' },
      new AbortController().signal,
      {},
    )
    expect(facts.ok).toBe(true)
    expect(listFacts).toHaveBeenCalledWith({ scope: 'project', status: 'confirmed' })

    const queue = await api(
      'memory/queue/list',
      { status: 'pending', limit: 10 },
      new AbortController().signal,
      {},
    )
    expect(queue.ok).toBe(true)
    expect(listCandidates).toHaveBeenCalledWith({ status: 'pending', limit: 10 })
  })

  it('reports missing review/memory surfaces as not_configured', async () => {
    const review = await handler({ review: undefined })(
      'review/list',
      {},
      new AbortController().signal,
      {},
    )
    expect(review.ok).toBe(false)
    if (!review.ok) expect(review.error.code).toBe('not_configured')

    const memory = await handler({ memory: undefined })(
      'memory/watermarks',
      {},
      new AbortController().signal,
      {},
    )
    expect(memory.ok).toBe(false)
    if (!memory.ok) expect(memory.error.code).toBe('not_configured')
  })

  it('serves session-management project CRUD under sm-projects/*', async () => {
    const project = { id: PROJECT, name: '会话项目', createdAt: '2026-10-30T00:00:00.000Z' }
    const listProjects = vi.fn(() => [project])
    const upsertProject = vi.fn(() => ({ project, created: true }))
    const deleteProject = vi.fn(() => true)
    const api = handler({
      sessionsMgmt: {
        listProjects,
        upsertProject,
        deleteProject,
        setProject: vi.fn(),
        listManaged: async () => [],
        recordClockReset: vi.fn(),
      },
    })

    expect(await api('sm-projects/list', {}, new AbortController().signal, {})).toEqual({
      ok: true,
      value: [project],
    })

    const upserted = await api(
      'sm-projects/upsert',
      { projectId: PROJECT, name: '会话项目 v2' },
      new AbortController().signal,
      {},
    )
    expect(upserted.ok).toBe(true)
    expect(upsertProject).toHaveBeenCalledWith({ id: PROJECT, name: '会话项目 v2' })

    const deleted = await api(
      'sm-projects/delete',
      { projectId: PROJECT },
      new AbortController().signal,
      {},
    )
    expect(deleted).toEqual({ ok: true, value: { deleted: true } })
    expect(deleteProject).toHaveBeenCalledWith(PROJECT)
  })

  it('forwards session-project/set, sessions-managed/list and clock-reset/record', async () => {
    const setProject = vi.fn(() => ({ nativeSessionId: NATIVE_SESSION, projectId: null, changed: true }))
    const listManaged = vi.fn(async () => [{ sessionId: NATIVE_SESSION }])
    const recordClockReset = vi.fn(() => ({
      nativeSessionId: NATIVE_SESSION,
      kind: 'unstar' as const,
      occurredAt: '2026-10-30T00:00:00.000Z',
    }))
    const api = handler({
      sessionsMgmt: {
        listProjects: () => [],
        upsertProject: vi.fn(),
        deleteProject: () => true,
        setProject,
        listManaged,
        recordClockReset,
      },
    })

    const bound = await api(
      'session-project/set',
      { nativeSessionId: NATIVE_SESSION, projectId: null },
      new AbortController().signal,
      {},
    )
    expect(bound.ok).toBe(true)
    expect(setProject).toHaveBeenCalledWith(NATIVE_SESSION, null)

    const managed = await api(
      'sessions-managed/list',
      {},
      new AbortController().signal,
      {},
    )
    expect(managed).toEqual({ ok: true, value: { sessions: [{ sessionId: NATIVE_SESSION }] } })
    expect(listManaged).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) })

    const reset = await api(
      'clock-reset/record',
      { nativeSessionId: NATIVE_SESSION, kind: 'unstar' },
      new AbortController().signal,
      {},
    )
    expect(reset.ok).toBe(true)
    expect(recordClockReset).toHaveBeenCalledWith(NATIVE_SESSION, 'unstar')
  })

  it('rejects malformed clock-reset payloads before the domain and reports not_configured', async () => {
    const recordClockReset = vi.fn()
    const api = handler({
      sessionsMgmt: {
        listProjects: () => [],
        upsertProject: vi.fn(),
        deleteProject: () => true,
        setProject: vi.fn(),
        listManaged: async () => [],
        recordClockReset,
      },
    })
    const invalid = await api(
      'clock-reset/record',
      { nativeSessionId: NATIVE_SESSION, kind: 'archive' },
      new AbortController().signal,
      {},
    )
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) expect(invalid.error.code).toBe('invalid_request')
    expect(recordClockReset).not.toHaveBeenCalled()

    const missing = await handler({ sessionsMgmt: undefined })(
      'sm-projects/list',
      {},
      new AbortController().signal,
      {},
    )
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error.code).toBe('not_configured')
  })
})
