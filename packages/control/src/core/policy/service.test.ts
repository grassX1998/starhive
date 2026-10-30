import { describe, expect, it } from 'vitest'
import {
  newAgentId,
  newConversationId,
  newDeviceId,
  newFlowRunId,
  newResourceId,
  newTaskId,
  type AgentId,
  type DeviceId,
  type PeerPolicy,
  type Principal,
} from '@starhive/contracts'
import { rawRows, useTempStores } from '../store/test-helpers.js'
import {
  PolicyError,
  PolicyService,
  createDelegation,
  type AgentDefinitionProvider,
  type RegisteredAgent,
  type StaticToken,
} from './index.js'
import * as plugin from './index.js'

const { tempHome, openStore } = useTempStores()

function auditActions(dbPath: string): string[] {
  return rawRows(dbPath, 'SELECT action FROM audit_log ORDER BY id').map((row) =>
    String(row.action),
  )
}

function expectPolicyError(fn: () => unknown, code: PolicyError['code']): void {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(PolicyError)
    expect((error as PolicyError).code).toBe(code)
    return
  }
  throw new Error(`expected PolicyError ${code}`)
}

interface MakeServiceOptions {
  tokens?: StaticToken[]
  provider?: AgentDefinitionProvider
  now?: () => number
  ttyDevices?: readonly string[]
}

function makeService(options: MakeServiceOptions = {}) {
  const store = openStore({ home: tempHome() })
  const service = new PolicyService({
    store,
    tokens: options.tokens,
    now: options.now,
    agentDefinitions: options.provider,
    ttyDevices: options.ttyDevices,
  })
  return { store, service }
}

const allowedConversation = newConversationId()
const allowedTargetAgent = newAgentId()
const allowedResource = newResourceId()

const peerPolicy: PeerPolicy = {
  deliverableConversations: [allowedConversation],
  wakeableTargets: [allowedTargetAgent],
  requestableActions: {
    actions: ['send_message'],
    resourceIds: [allowedResource],
  },
  replyableData: {
    classes: ['summary'],
    maxBytes: 4096,
  },
}

function makeProvider(
  agentId: AgentId,
  deviceId: DeviceId,
  policy: PeerPolicy = peerPolicy,
): AgentDefinitionProvider {
  const registered: RegisteredAgent = { agentId, deviceId, peerPolicy: policy }
  return {
    getRegisteredAgent: (id) => (id === agentId ? registered : undefined),
  }
}

describe('starhive-core-policy plugin surface', () => {
  it('exposes the loader contract and defaults the token map', () => {
    expect(plugin.name).toBe('starhive-core-policy')
    expect(plugin.inject).toEqual(['starhive.store'])
    expect(plugin.provide).toBe('starhive.policy')
    expect(typeof plugin.apply).toBe('function')
    expect(plugin.Config({}).tokens).toEqual([])
    expect(
      plugin.Config({ tokens: [{ token: 'tok', userId: 'user-1' }] }).tokens,
    ).toEqual([{ token: 'tok', userId: 'user-1' }])
  })

  it('registers its tables through core-store', () => {
    const { store } = makeService()
    expect(
      rawRows(
        store.dbPath,
        'SELECT name FROM sqlite_master WHERE type = ? ORDER BY name',
        'table',
      ).map((row) => String(row.name)),
    ).toEqual(expect.arrayContaining(['policy_grants', 'policy_principals']))
  })
})

describe('authentication', () => {
  it('authenticates a configured web token and registers the principal', () => {
    const { store, service } = makeService({
      tokens: [{ token: 'tok-web', userId: 'user-1' }],
    })

    expect(service.authenticate('web_user', { token: 'tok-web' })).toEqual({
      kind: 'web_user',
      userId: 'user-1',
    })
    expect(
      rawRows(store.dbPath, 'SELECT id, kind FROM policy_principals'),
    ).toEqual([{ id: 'web_user:user-1', kind: 'web_user' }])
    expect(auditActions(store.dbPath)).toContain('policy.authenticate')
  })

  it('rejects an unknown web token and audits the denial', () => {
    const { store, service } = makeService({
      tokens: [{ token: 'tok-web', userId: 'user-1' }],
    })

    expectPolicyError(
      () => service.authenticate('web_user', { token: 'not-configured' }),
      'POLICY_AUTH_FAILED',
    )
    expect(auditActions(store.dbPath)).toContain('policy.authenticate.deny')
    expect(rawRows(store.dbPath, 'SELECT COUNT(*) AS n FROM policy_principals')[0]?.n).toBe(0)
  })

  it('authenticates a mainagent session from a platform conversation or a native session id', () => {
    const { store, service } = makeService()
    const conversationId = newConversationId()
    const nativeSessionId = 'session-00000000-0000-4000-8000-000000000000'

    expect(
      service.authenticate('mainagent_session', { sessionId: conversationId }),
    ).toEqual({ kind: 'mainagent_session', conversationId })
    expect(
      service.authenticate('mainagent_session', { sessionId: nativeSessionId }),
    ).toEqual({ kind: 'mainagent_session', nativeSessionId })
    expect(
      service.authenticate('mainagent_session', { conversationId }),
    ).toEqual({ kind: 'mainagent_session', conversationId })
    expect(
      service.authenticate('mainagent_session', { nativeSessionId }),
    ).toEqual({ kind: 'mainagent_session', nativeSessionId })

    expect(
      rawRows(store.dbPath, 'SELECT id, kind FROM policy_principals ORDER BY id'),
    ).toEqual(
      expect.arrayContaining([
        { id: `mainagent_session:${conversationId}`, kind: 'mainagent_session' },
        { id: `mainagent:native:${nativeSessionId}`, kind: 'mainagent_session' },
      ]),
    )

    const audits = store.listAudit({ action: 'policy.authenticate', limit: 10 })
    expect(
      audits.find((row) => row.actor === `mainagent:native:${nativeSessionId}`)?.detail,
    ).toMatchObject({ kind: 'mainagent_session', sessionKind: 'native' })
    expect(
      audits.find((row) => row.actor === `mainagent_session:${conversationId}`)?.detail,
    ).toMatchObject({ kind: 'mainagent_session', sessionKind: 'conversation' })
  })

  it('rejects ambiguous or malformed mainagent session credentials', () => {
    const { store, service } = makeService()
    const conversationId = newConversationId()
    const nativeSessionId = 'session-native-1'

    for (const credentials of [
      { conversationId, nativeSessionId },
      { sessionId: conversationId, nativeSessionId },
      {},
      { sessionId: '' },
      { nativeSessionId: 'x'.repeat(257) },
      { conversationId: 'not-a-conversation' },
      { nativeSessionId: 42 },
    ]) {
      expectPolicyError(
        () => service.authenticate('mainagent_session', credentials),
        'POLICY_AUTH_FAILED',
      )
    }

    expect(auditActions(store.dbPath)).toContain('policy.authenticate.deny')
    expect(rawRows(store.dbPath, 'SELECT COUNT(*) AS n FROM policy_principals')[0]?.n).toBe(0)
  })

  it('accepts an agent only from an authenticated device bound to a registered definition', () => {
    const agentId = newAgentId()
    const deviceId = newDeviceId()
    const { service } = makeService({ provider: makeProvider(agentId, deviceId) })
    const credentials = { agentId, deviceId, channel: 'transport' }

    expect(service.authenticate('agent', credentials)).toEqual({
      kind: 'agent',
      agentId,
    })
    expectPolicyError(
      () => service.authenticate('agent', { ...credentials, channel: 'in-process' }),
      'POLICY_AUTH_FAILED',
    )
    expectPolicyError(
      () => service.authenticate('agent', { ...credentials, agentId: newAgentId() }),
      'POLICY_AUTH_FAILED',
    )
    expectPolicyError(
      () => service.authenticate('agent', { ...credentials, deviceId: newDeviceId() }),
      'POLICY_AUTH_FAILED',
    )
  })

  it('fails closed for an unconfigured agent provider', () => {
    const { service } = makeService()
    expectPolicyError(
      () =>
        service.authenticate('agent', {
          agentId: newAgentId(),
          deviceId: newDeviceId(),
          channel: 'transport',
        }),
      'POLICY_AUTH_FAILED',
    )
  })

  it('reserves flow_run authentication for M3', () => {
    const { store, service } = makeService()
    expectPolicyError(
      () => service.authenticate('flow_run', { flowRunId: newFlowRunId() }),
      'POLICY_UNSUPPORTED_PRINCIPAL',
    )
    expect(auditActions(store.dbPath)).toContain('policy.authenticate.deny')
  })

  it('rejects malformed credentials', () => {
    const { service } = makeService()
    expectPolicyError(() => service.authenticate('web_user', null), 'POLICY_AUTH_FAILED')
    expectPolicyError(
      () => service.authenticate('web_user', { token: 'tok', kind: 'agent' }),
      'POLICY_AUTH_FAILED',
    )
  })
})

describe('fail-closed authorization', () => {
  const webUser: Principal = { kind: 'web_user', userId: 'user-1' }
  const mainagent: Principal = {
    kind: 'mainagent_session',
    conversationId: newConversationId(),
  }
  const nativeMainagent: Principal = {
    kind: 'mainagent_session',
    nativeSessionId: 'session-main-1',
  }

  it('issues Grants under the native mainagent actor identity', () => {
    const { service } = makeService()
    const record = service.issue({
      principal: nativeMainagent,
      action: 'vault.use',
      attemptId: 'att_1',
      maxUses: 1,
      ttlMs: 1_000,
    })
    expect(record.subject).toBe('mainagent:native:session-main-1')
    expect(record.principal).toEqual(nativeMainagent)
  })

  it('denies an unknown action and writes a deny audit row', () => {
    const { store, service } = makeService()
    const decision = service.authorize(webUser, 'task.teleport', {})

    expect(decision.allowed).toBe(false)
    expect(decision.code).toBe('POLICY_UNKNOWN_ACTION')
    expect(auditActions(store.dbPath)).toEqual(['policy.deny'])
  })

  it('allows direct/relayed submissions for human-facing principals only', () => {
    const agentId = newAgentId()
    const deviceId = newDeviceId()
    const { service } = makeService({ provider: makeProvider(agentId, deviceId) })

    expect(service.authorize(webUser, 'task.submit', { entry: 'direct' }).allowed).toBe(true)
    expect(service.authorize(mainagent, 'task.submit', { entry: 'relay' }).allowed).toBe(true)
    expect(
      service.authorize(nativeMainagent, 'task.submit', { entry: 'relay' }).allowed,
    ).toBe(true)

    const agentDecision = service.authorize(
      { kind: 'agent', agentId },
      'task.submit',
      { entry: 'direct' },
    )
    expect(agentDecision.allowed).toBe(false)
    expect(agentDecision.code).toBe('POLICY_PRINCIPAL_NOT_PERMITTED')

    const flowDecision = service.authorize(
      { kind: 'flow_run', flowRunId: newFlowRunId() },
      'task.submit',
      { entry: 'direct' },
    )
    expect(flowDecision.allowed).toBe(false)
    expect(flowDecision.code).toBe('POLICY_PRINCIPAL_NOT_PERMITTED')
  })

  it('denies task.submit when the scope names no known entry', () => {
    const { service } = makeService()
    const decision = service.authorize(webUser, 'task.submit', {})
    expect(decision.allowed).toBe(false)
    expect(decision.code).toBe('POLICY_ENTRY_NOT_PERMITTED')
  })

  it('allows cancellation by a web user or the initiating principal', () => {
    const ownAgent = newAgentId()
    const otherAgent = newAgentId()
    const deviceId = newDeviceId()
    const { service } = makeService({ provider: makeProvider(ownAgent, deviceId) })

    const agent = { kind: 'agent', agentId: ownAgent } as const
    expect(
      service.authorize(webUser, 'task.cancel', { targetPrincipal: agent }).allowed,
    ).toBe(true)
    expect(
      service.authorize(agent, 'task.cancel', { targetPrincipal: agent }).allowed,
    ).toBe(true)

    const denied = service.authorize(agent, 'task.cancel', {
      targetPrincipal: { kind: 'agent', agentId: otherAgent },
    })
    expect(denied.allowed).toBe(false)
    expect(denied.code).toBe('POLICY_CANCEL_NOT_INITIATOR')

    // Native and conversation mainagent identities never compare equal.
    expect(
      service.authorize(nativeMainagent, 'task.cancel', {
        targetPrincipal: nativeMainagent,
      }).allowed,
    ).toBe(true)
    expect(
      service.authorize(nativeMainagent, 'task.cancel', {
        targetPrincipal: { kind: 'mainagent_session', nativeSessionId: 'session-other' },
      }).code,
    ).toBe('POLICY_CANCEL_NOT_INITIATOR')
    expect(
      service.authorize(nativeMainagent, 'task.cancel', {
        targetPrincipal: mainagent,
      }).code,
    ).toBe('POLICY_CANCEL_NOT_INITIATOR')
  })

  it('denies a malformed cancel scope', () => {
    const { service } = makeService()
    const decision = service.authorize(webUser, 'task.cancel', {})
    expect(decision.allowed).toBe(false)
    expect(decision.code).toBe('POLICY_MALFORMED_SCOPE')
  })

  it('allows vault.use for the web user and denies other principals', () => {
    const { service } = makeService()
    const decision = service.authorize(webUser, 'vault.use', {})
    expect(decision.allowed).toBe(true)
    expect(decision.code).toBeUndefined()

    const agent = { kind: 'agent', agentId: newAgentId() } as const
    const denied = service.authorize(agent, 'vault.use', {})
    expect(denied.allowed).toBe(false)
    expect(denied.code).toBe('POLICY_PRINCIPAL_NOT_PERMITTED')
  })

  it('allows tty view/input for the single web user with an explicit device', () => {
    const { service } = makeService()
    const deviceId = newDeviceId()
    for (const action of ['tty.view', 'tty.input'] as const) {
      const decision = service.authorize(webUser, action, { deviceId })
      expect(decision.allowed).toBe(true)
      expect(decision.code).toBeUndefined()
    }
    expect(service.authorize(webUser, 'tty.view', {}).code).toBe('POLICY_MALFORMED_SCOPE')
  })

  it('bounds every tty segment by the configured device allowlist', () => {
    const allowed = newDeviceId()
    const other = newDeviceId()
    const { service } = makeService({ ttyDevices: [allowed] })
    const scope = { deviceId: allowed, streamId: 'tty:$0:%0' }
    expect(service.authorize(webUser, 'tty.view', scope).allowed).toBe(true)
    expect(service.authorize(webUser, 'tty.input', scope).allowed).toBe(true)
    expect(service.authorize(webUser, 'tty.createShell', { deviceId: allowed }).allowed).toBe(true)
    expect(service.authorize(webUser, 'tty.terminate', scope).allowed).toBe(true)

    for (const action of ['tty.view', 'tty.input', 'tty.createShell', 'tty.terminate'] as const) {
      const decision = service.authorize(webUser, action, {
        deviceId: other,
        streamId: 'tty:$0:%0',
      })
      expect(decision.allowed).toBe(false)
      expect(decision.code).toBe('POLICY_TTY_DEVICE_NOT_ALLOWED')
    }
  })

  it('requires explicit target parameters for shell creation and termination', () => {
    const { service } = makeService()
    const deviceId = newDeviceId()
    expect(service.authorize(webUser, 'tty.createShell', {}).code).toBe('POLICY_MALFORMED_SCOPE')
    expect(
      service.authorize(webUser, 'tty.terminate', { deviceId }).code,
    ).toBe('POLICY_MALFORMED_SCOPE')
    expect(
      service.authorize(webUser, 'tty.terminate', { deviceId, streamId: 'tty:$0:%0' }).allowed,
    ).toBe(true)
  })

  it('refuses tty segments to agent principals and terminate to non-web users', () => {
    const agentId = newAgentId()
    const deviceId = newDeviceId()
    const { service } = makeService({ provider: makeProvider(agentId, deviceId) })
    const agent = { kind: 'agent', agentId } as const
    expect(service.authorize(agent, 'tty.view', { deviceId }).allowed).toBe(false)
    expect(service.authorize(agent, 'tty.input', { deviceId }).allowed).toBe(false)
    expect(service.authorize(agent, 'tty.terminate', { deviceId, streamId: 'tty:$0:%0' }).code).toBe(
      'POLICY_PRINCIPAL_NOT_PERMITTED',
    )
  })
})

describe('peerPolicy four segments', () => {
  const agentId = newAgentId()
  const deviceId = newDeviceId()
  const agentPrincipal: Principal = { kind: 'agent', agentId }

  function decide(scope: Record<string, unknown>, provider = makeProvider(agentId, deviceId)) {
    const { service } = makeService({ provider })
    return service.authorize(agentPrincipal, 'task.submit', {
      entry: 'agent_message',
      ...scope,
    })
  }

  it('allows an agent message with no requested dimensions', () => {
    expect(decide({}).allowed).toBe(true)
  })

  it('checks deliverableConversations', () => {
    expect(decide({ deliverableConversationId: allowedConversation }).allowed).toBe(true)
    const denied = decide({ deliverableConversationId: newConversationId() })
    expect(denied.allowed).toBe(false)
    expect(denied.code).toBe('POLICY_PEER_DELIVERABLE_CONVERSATION')
  })

  it('checks wakeableTargets', () => {
    expect(decide({ wakeableTarget: allowedTargetAgent }).allowed).toBe(true)
    const denied = decide({ wakeableTarget: newAgentId() })
    expect(denied.allowed).toBe(false)
    expect(denied.code).toBe('POLICY_PEER_WAKEABLE_TARGET')
  })

  it('checks requestableActions for actions and resources', () => {
    expect(
      decide({
        requestable: { actions: ['send_message'], resourceIds: [allowedResource] },
      }).allowed,
    ).toBe(true)

    const badAction = decide({
      requestable: { actions: ['delete_everything'], resourceIds: [allowedResource] },
    })
    expect(badAction.allowed).toBe(false)
    expect(badAction.code).toBe('POLICY_PEER_REQUESTABLE_ACTION')

    const badResource = decide({
      requestable: { actions: ['send_message'], resourceIds: [newResourceId()] },
    })
    expect(badResource.allowed).toBe(false)
    expect(badResource.code).toBe('POLICY_PEER_REQUESTABLE_ACTION')
  })

  it('checks replyableData for classes and byte limits', () => {
    expect(decide({ reply: { classes: ['summary'], bytes: 100 } }).allowed).toBe(true)

    const badClass = decide({ reply: { classes: ['artifact_refs'], bytes: 100 } })
    expect(badClass.allowed).toBe(false)
    expect(badClass.code).toBe('POLICY_PEER_REPLYABLE_DATA')

    const tooLarge = decide({ reply: { classes: ['summary'], bytes: 4097 } })
    expect(tooLarge.allowed).toBe(false)
    expect(tooLarge.code).toBe('POLICY_PEER_REPLYABLE_DATA')
  })

  it('denies a non-agent principal on the agent_message entry', () => {
    const { service } = makeService({ provider: makeProvider(agentId, deviceId) })
    const decision = service.authorize(
      { kind: 'web_user', userId: 'user-1' },
      'task.submit',
      { entry: 'agent_message' },
    )
    expect(decision.allowed).toBe(false)
    expect(decision.code).toBe('POLICY_PRINCIPAL_NOT_PERMITTED')
  })

  it('denies an agent without a registered peer policy', () => {
    const decision = decide({}, { getRegisteredAgent: () => undefined })
    expect(decision.allowed).toBe(false)
    expect(decision.code).toBe('POLICY_PRINCIPAL_NOT_PERMITTED')
  })

  it('denies malformed peer scopes', () => {
    const decision = decide({ requestable: { actions: 'send_message' } })
    expect(decision.allowed).toBe(false)
    expect(decision.code).toBe('POLICY_MALFORMED_SCOPE')
  })

  it('audits every allow and deny decision', () => {
    const { store, service } = makeService({ provider: makeProvider(agentId, deviceId) })
    service.authorize(agentPrincipal, 'task.submit', {
      entry: 'agent_message',
      deliverableConversationId: allowedConversation,
    })
    service.authorize(agentPrincipal, 'task.submit', {
      entry: 'agent_message',
      deliverableConversationId: newConversationId(),
    })

    expect(auditActions(store.dbPath)).toEqual(['policy.allow', 'policy.deny'])
  })
})

describe('delegation re-authorization', () => {
  const origin: Principal = { kind: 'agent', agentId: newAgentId() }

  it('snapshots the origin principal, scope and parent task', () => {
    const parentTaskId = newTaskId()
    const delegation = createDelegation(origin, peerPolicy, parentTaskId)

    expect(delegation.originPrincipal).toEqual(origin)
    expect(delegation.parentTaskId).toBe(parentTaskId)
    expect(delegation.scope).toEqual(peerPolicy)
    expect(delegation.scope).not.toBe(peerPolicy)
    expect(delegation.scope.requestableActions).not.toBe(peerPolicy.requestableActions)
  })

  it('authorizes only actions/resources/replies inside the delegated scope', () => {
    const { store, service } = makeService()
    const delegation = createDelegation(origin, peerPolicy, newTaskId())

    expect(
      service.authorizeDelegated(delegation, {
        action: 'send_message',
        resourceIds: [allowedResource],
        reply: { classes: ['summary'], bytes: 100 },
      }).allowed,
    ).toBe(true)

    const badAction = service.authorizeDelegated(delegation, { action: 'delete_all' })
    expect(badAction.allowed).toBe(false)
    expect(badAction.code).toBe('POLICY_PEER_REQUESTABLE_ACTION')

    const badResource = service.authorizeDelegated(delegation, {
      action: 'send_message',
      resourceIds: [newResourceId()],
    })
    expect(badResource.allowed).toBe(false)

    const badReply = service.authorizeDelegated(delegation, {
      action: 'send_message',
      reply: { classes: ['transcript_excerpt'] },
    })
    expect(badReply.allowed).toBe(false)
    expect(badReply.code).toBe('POLICY_PEER_REPLYABLE_DATA')

    expect(auditActions(store.dbPath)).toEqual([
      'policy.allow',
      'policy.deny',
      'policy.deny',
      'policy.deny',
    ])
    expect(
      rawRows(
        store.dbPath,
        "SELECT subject FROM audit_log WHERE action = 'policy.allow'",
      )[0]?.subject,
    ).toBe(`delegation:${delegation.parentTaskId}`)
  })

  it('denies a malformed delegation or request', () => {
    const { service } = makeService()
    const delegation = createDelegation(origin, peerPolicy, newTaskId())

    expect(
      service.authorizeDelegated(delegation, { action: '' }).code,
    ).toBe('POLICY_MALFORMED_SCOPE')
    expect(
      service.authorizeDelegated(
        { ...delegation, scope: null } as never,
        { action: 'send_message' },
      ).code,
    ).toBe('POLICY_MALFORMED_SCOPE')
  })
})
