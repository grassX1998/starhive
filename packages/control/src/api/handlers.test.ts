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
  type Principal,
} from '@starhive/contracts'
import { createStarhiveApiHandler, type StarhiveApiDeps } from './handlers.js'

const PRINCIPAL: Principal = { kind: 'web_user', userId: 'web' }
const DEVICE = deviceIdSchema.parse('dev_m1node')
const AGENT = agentIdSchema.parse('agt_m1agent')
const CONVERSATION = conversationIdSchema.parse('cnv_m1conversation')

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
    },
    tasks: {
      submit: vi.fn(),
      get: () => undefined,
      list: () => [],
      requestCancel: () => ({ accepted: true, cancelRequested: true, status: 'queued' }),
      resolve: () => ({ task: { taskId: 'tsk_x' } }),
    },
    todo: { list: () => [], propose: () => ({ todo: { id: 'todo_x' }, created: true }) },
    dshkit: { readTranscript: vi.fn() },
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
