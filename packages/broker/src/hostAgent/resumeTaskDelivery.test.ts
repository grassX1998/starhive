import { describe, expect, it, vi } from 'vitest'

import {
  BOT_LATERAL_ALLOWED_OPS,
  isHostAgentRemoteWriteOp,
  type HostAgentScope,
  type TaskDeliveryState,
} from '@starhive/protocol'

import { writeChatMeta, type ChatMeta } from '../chat/log.js'
import { silentLogger } from '../log.js'
import type { DeliveryAutopilot } from '../scm/deliveryAutopilot.js'
import { HierarchicalMemoryStore } from '../memory/index.js'
import { TaskConfirmationStore } from './confirmationStore.js'
import { HostAgentManager } from './manager.js'
import { HostOwnerGuard } from './ownerGuard.js'
import { ProposalStore } from './proposalStore.js'
import type { HostRemoteCoordinator } from './remoteCoordinator.js'
import { HostRemoteRpcHandler } from './remoteRpcHandler.js'
import { DEVICE_HOST_ID, HostAgentStore } from './store.js'
import { HostTaskBridge } from './taskBridge.js'
import { MOCK_HOST_ROUTE, makeFakeHostChat, useTempRoots } from './testFixtures.js'
import { buildHostControlTools } from './tools.js'
import { createHostToolsBackend } from './toolsBackend.js'

const makeRoot = useTempRoots('starhive-resume-delivery-')

function makeDelivery(phase: TaskDeliveryState['phase']): TaskDeliveryState {
  const now = '2026-12-14T10:00:00.000Z'
  return {
    phase,
    policy: {
      autoMerge: true,
      mergeMethod: 'squash',
      autoFixCi: true,
      autoResolveConflict: true,
      conflictStrategy: 'rebase',
      maxCiFixRounds: 3,
      maxConflictRounds: 2,
    },
    ciFixRounds: phase === 'paused' ? 1 : 0,
    conflictRounds: 0,
    ...(phase === 'paused' ? { pausedReason: '基线 CI 失败' } : {}),
    startedAt: now,
    updatedAt: now,
  }
}

async function seedChat(
  root: string,
  chatId: string,
  projectPath: string,
  kind: 'task' | 'session' = 'task',
): Promise<void> {
  const now = '2026-12-14T10:00:00.000Z'
  const meta: ChatMeta = {
    chatId,
    engine: 'claude',
    mode: 'default',
    cwd: projectPath,
    projectPath,
    kind,
    title: `Task ${chatId}`,
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    createdAt: now,
    updatedAt: now,
    ...(kind === 'task'
      ? { worktree: { path: `${projectPath}/.wt/${chatId}`, branch: `task/${chatId}`, baseBranch: 'master', managed: true } }
      : {}),
  }
  await writeChatMeta(root, meta)
}

function createHarness(options: {
  root: string
  managedProjects?: string[]
  autopilot?: DeliveryAutopilot | null
  onTriggerTaskMonitorChat?: (chatId: string) => void
  botContext?: Parameters<typeof createHostToolsBackend>[0]['botContext']
  remote?: HostRemoteCoordinator
}) {
  const managed = options.managedProjects ?? ['/workspace/demo']
  const store = new HostAgentStore(options.root)
  const proposals = new ProposalStore(options.root)
  const confirmations = new TaskConfirmationStore(options.root)
  const taskBridge = new HostTaskBridge({
    brokerRoot: options.root,
    getChat: () => makeFakeHostChat(),
    ...(options.autopilot !== undefined ? { getDeliveryAutopilot: () => options.autopilot! } : {}),
    ...(options.onTriggerTaskMonitorChat !== undefined
      ? { onTriggerTaskMonitorChat: options.onTriggerTaskMonitorChat }
      : {}),
    listManagedProjects: () => managed,
    proposals,
    confirmations,
    countEnabledCrons: () => 0,
    logger: silentLogger,
  })
  const backend = createHostToolsBackend({
    brokerRoot: options.root,
    store,
    memoryStore: new HierarchicalMemoryStore(options.root),
    proposals,
    confirmations,
    taskBridge,
    ...(options.remote !== undefined ? { remote: options.remote } : {}),
    now: () => new Date('2026-12-14T10:30:00.000Z'),
    listManagedProjects: () => managed,
    getCronBridge: () => null,
    emit: () => {},
    approveProposal: vi.fn(),
    rejectProposal: vi.fn(),
    ...(options.botContext !== undefined ? { botContext: options.botContext } : {}),
  })
  const scope: HostAgentScope = { kind: 'device' }
  const tools = buildHostControlTools(scope, store, backend)
  const tool = tools.find(t => t.name === 'resume_task_delivery')!
  const ctx = {
    hostId: DEVICE_HOST_ID,
    scope,
    origin: 'user' as const,
    signal: new AbortController().signal,
  }
  return { store, confirmations, taskBridge, backend, tools, tool, ctx }
}

describe('resume_task_delivery MCP tool', () => {
  it('resumes a paused task via DeliveryAutopilot, triggers taskMonitor, clears confirmation, and records audit digest', async () => {
    const root = makeRoot()
    const chatId = 'taskpaused01'
    await seedChat(root, chatId, '/workspace/demo')

    const handleUpdate = vi.fn().mockResolvedValue({ delivery: makeDelivery('watching') })
    const autopilot = {
      getState: vi.fn().mockResolvedValue(makeDelivery('paused')),
      handleUpdate,
    } as unknown as DeliveryAutopilot
    const triggerMonitor = vi.fn()

    const { tool, ctx, confirmations, store } = createHarness({
      root,
      autopilot,
      onTriggerTaskMonitorChat: triggerMonitor,
    })
    confirmations.upsertPending(
      {
        taskRef: { chatId, title: `Task ${chatId}`, projectPath: '/workspace/demo' },
        category: 'ci_or_error',
        summary: 'CI 失败已暂停',
      },
      '2026-12-14T10:10:00.000Z',
    )

    const res = await tool.execute({ chatId, reason: '用户确认基线已修复' }, ctx)
    expect(res.isError).toBeUndefined()
    const payload = JSON.parse(res.text) as Record<string, unknown>
    expect(payload).toMatchObject({
      ok: true,
      resumed: true,
      chatId,
      previousPhase: 'paused',
      phase: 'watching',
    })
    expect(handleUpdate).toHaveBeenCalledWith({
      chatId,
      action: 'resume',
      reason: '用户确认基线已修复',
    })
    expect(triggerMonitor).toHaveBeenCalledWith(chatId)
    expect(confirmations.list().find(c => c.taskRef.chatId === chatId)).toBeUndefined()
    expect(store.readArchiveDigests(DEVICE_HOST_ID).some(d => d.refId === chatId && d.line.includes('用户确认基线已修复'))).toBe(true)
  })

  it.each([
    { label: 'missing task', chatId: 'missing00001', seed: null, state: null, expectedCode: 'not_found' },
    { label: 'non-task chat', chatId: 'chatonly0001', seed: 'session' as const, state: null, expectedCode: 'not_task' },
    { label: 'no PR delivery bound', chatId: 'tasknopr0001', seed: 'task' as const, state: null, expectedCode: 'no_delivery' },
    { label: 'already watching', chatId: 'taskwatch001', seed: 'task' as const, state: makeDelivery('watching'), expectedCode: 'not_paused' },
    { label: 'already merged', chatId: 'taskmerged01', seed: 'task' as const, state: makeDelivery('merged'), expectedCode: 'not_paused' },
    { label: 'delivery off', chatId: 'taskoff00001', seed: 'task' as const, state: makeDelivery('off'), expectedCode: 'not_paused' },
  ])('returns structured error without mutating autopilot when $label', async ({ chatId, seed, state, expectedCode }) => {
    const root = makeRoot()
    if (seed !== null) await seedChat(root, chatId, '/workspace/demo', seed)

    const handleUpdate = vi.fn()
    const autopilot = {
      getState: vi.fn().mockResolvedValue(state),
      handleUpdate,
    } as unknown as DeliveryAutopilot

    const { tool, ctx } = createHarness({ root, autopilot })
    const res = await tool.execute({ chatId }, ctx)
    expect(res.isError).toBe(true)
    const payload = JSON.parse(res.text) as Record<string, unknown>
    expect(payload).toMatchObject({ ok: false, resumed: false, chatId, code: expectedCode })
    expect(handleUpdate).not.toHaveBeenCalled()
  })

  it('blocks resume_task_delivery in event turns and remote-delegated anti-loop context', async () => {
    const root = makeRoot()
    const { tool, store, backend, ctx } = createHarness({ root, autopilot: null })
    expect(tool.resultKind).toBe('mutation')
    expect(tool.allowInEventTurn).toBe(false)

    // Delegated anti-loop guard blocks remote write with deviceId
    const delegatedTools = buildHostControlTools({ kind: 'device' }, store, backend, {
      isRemoteDelegatedTurn: true,
    })
    const delegatedTool = delegatedTools.find(t => t.name === 'resume_task_delivery')!
    const denied = await delegatedTool.execute({ chatId: 't1', deviceId: 'dev-b' }, ctx)
    expect(denied.isError).toBe(true)
    expect(denied.text).toContain('防环保护')

    // HostAgentManager event turn keeps tool schemas stable for Prompt Cache, while runtime gate rejects resume_task_delivery
    const eventTurnTools: string[][] = []
    let step = 0
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => makeFakeHostChat(),
      listManagedProjects: () => ['/workspace/demo'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_HOST_ROUTE }),
      publishEvent: () => true,
      eventCoalesceWindowMs: 10,
      streamImpl: async (_route, req) => {
        eventTurnTools.push(req.tools.map(t => t.name))
        step += 1
        if (step === 1) {
          return {
            text: '',
            toolCalls: [{ callId: 'ev-resume', name: 'resume_task_delivery', input: { chatId: 't1' }, rawInputJson: '{"chatId":"t1"}' }],
            stopReason: 'tool_use',
            usage: { inputTokens: 0, outputTokens: 0 },
          }
        }
        return { text: '收到', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0 } }
      },
      logger: silentLogger,
    })
    manager.start()
    manager.publishControlEvent({
      scope: { kind: 'device' },
      projectPath: '/workspace/demo',
      source: 'task.completed',
      summary: '任务完成',
      at: new Date().toISOString(),
    })
    await vi.waitFor(() => expect(eventTurnTools.length).toBeGreaterThanOrEqual(2), { timeout: 3000 })
    expect(eventTurnTools[0]).toContain('resume_task_delivery')
    const hist = manager.store.readAllTranscript('device:self')
    const assistantEntry = hist.find(e => e.kind === 'assistant')
    expect(assistantEntry?.kind === 'assistant' && assistantEntry.toolCalls?.[0]?.isError).toBe(true)
    expect(assistantEntry?.kind === 'assistant' && assistantEntry.toolCalls?.[0]?.outputText).toContain('权限拒绝')
    await manager.drainAndStop({ timeoutMs: 2000, reason: 'broker_restarting' })
  })

  it('enforces Bot Scope (enforceScope=true) for local and remote targets', async () => {
    const root = makeRoot()
    await seedChat(root, 'taskin000001', '/workspace/allowed')
    await seedChat(root, 'taskout00001', '/workspace/forbidden')

    const handleUpdate = vi.fn().mockResolvedValue({ delivery: makeDelivery('watching') })
    const autopilot = {
      getState: vi.fn().mockResolvedValue(makeDelivery('paused')),
      handleUpdate,
    } as unknown as DeliveryAutopilot

    const resumeRemoteTaskDelivery = vi.fn().mockResolvedValue({
      ok: true,
      resumed: true,
      chatId: 'remote000001',
      previousPhase: 'paused',
      phase: 'watching',
    })
    const getRemoteTaskDetail = vi.fn().mockResolvedValue({ projectPath: '/workspace/remote-forbidden' })
    const fakeRemote = {
      selfDeviceId: 'dev-self',
      resolveTrackedTaskRef: () => null,
      cluster: {
        resumeRemoteTaskDelivery,
        getRemoteTaskDetail,
        resolveHostname: () => 'remote-host',
      },
    } as unknown as HostRemoteCoordinator

    const { tool, ctx } = createHarness({
      root,
      managedProjects: ['/workspace/allowed', '/workspace/forbidden'],
      autopilot,
      remote: fakeRemote,
      botContext: {
        id: 'bot:scoped',
        kind: 'scenario',
        name: 'Scoped Bot',
        hostDeviceId: 'dev-self',
        scope: {
          mode: 'scoped',
          enforceScope: true,
          projects: [
            { deviceId: 'dev-self', projectPath: '/workspace/allowed' },
            { deviceId: 'dev-remote', projectPath: '/workspace/remote-allowed' },
          ],
        },
      },
    })

    // Allowed local project succeeds
    const okRes = await tool.execute({ chatId: 'taskin000001' }, ctx)
    expect(okRes.isError).toBeUndefined()
    expect(handleUpdate).toHaveBeenCalledTimes(1)

    // Forbidden local project rejected
    await expect(tool.execute({ chatId: 'taskout00001' }, ctx)).rejects.toThrow('权限拒绝')
    expect(handleUpdate).toHaveBeenCalledTimes(1)

    // Forbidden remote project rejected after inspecting remote task detail
    await expect(tool.execute({ chatId: 'remote000001', deviceId: 'dev-remote' }, ctx)).rejects.toThrow('权限拒绝')
    expect(getRemoteTaskDetail).toHaveBeenCalledWith('dev-remote', 'remote000001')
    expect(resumeRemoteTaskDelivery).not.toHaveBeenCalled()
  })

  it('routes cross-device resume via hostAgent.remote.taskResumeDelivery and enforces peerAuthz boundaries', async () => {
    expect(isHostAgentRemoteWriteOp('hostAgent.remote.taskResumeDelivery')).toBe(true)
    expect(BOT_LATERAL_ALLOWED_OPS.has('hostAgent.remote.taskResumeDelivery')).toBe(true)

    const root = makeRoot()
    await seedChat(root, 'taskremote01', '/workspace/demo')

    const handleUpdate = vi.fn().mockResolvedValue({ delivery: makeDelivery('watching') })
    const autopilot = {
      getState: vi.fn().mockResolvedValue(makeDelivery('paused')),
      handleUpdate,
    } as unknown as DeliveryAutopilot
    const onBoardMutated = vi.fn()

    const { taskBridge, confirmations } = createHarness({ root, autopilot })
    const handler = new HostRemoteRpcHandler({
      brokerRoot: root,
      selfDeviceId: 'dev-target',
      hostname: 'target-host',
      taskBridge,
      confirmations,
      ownerGuard: new HostOwnerGuard({ selfDeviceId: 'dev-target', hasActivePeer: () => true }),
      listManagedProjects: () => ['/workspace/demo'],
      delegateLocalHost: vi.fn(),
      onBoardMutated,
    })

    // Untrusted peer without authorized bot is rejected
    await expect(
      handler.dispatch(
        'hostAgent.remote.taskResumeDelivery',
        { chatId: 'taskremote01', reason: 'test' },
        { peer: { deviceId: 'dev-untrusted', role: 'untrusted' } },
      ),
    ).rejects.toThrow(/FORBIDDEN_UNTRUSTED_PEER|权限拒绝/)
    expect(handleUpdate).not.toHaveBeenCalled()

    // Trusted peer succeeds
    const remoteRes = await handler.dispatch(
      'hostAgent.remote.taskResumeDelivery',
      { chatId: 'taskremote01', reason: '远端人工确认恢复' },
      { peer: { deviceId: 'dev-trusted', role: 'trusted' } },
    )
    expect(remoteRes).toMatchObject({
      ok: true,
      resumed: true,
      chatId: 'taskremote01',
      previousPhase: 'paused',
      phase: 'watching',
    })
    expect(handleUpdate).toHaveBeenCalledWith({
      chatId: 'taskremote01',
      action: 'resume',
      reason: '远端人工确认恢复',
    })
    expect(onBoardMutated).toHaveBeenCalledWith('/workspace/demo')
  })

  it('passes deliveryOverride through create_task and approve_proposal and omits PR confirmation hint in cardGuidance', async () => {
    const root = makeRoot()
    const dispatched: Array<{ op: string; body: Record<string, unknown> }> = []
    const chat = makeFakeHostChat()
    const origDispatch = chat.dispatch.bind(chat)
    chat.dispatch = vi.fn(async (op: string, body: Record<string, unknown>) => {
      dispatched.push({ op, body })
      return origDispatch(op as never, body as never)
    }) as typeof chat.dispatch

    const store = new HostAgentStore(root)
    const proposals = new ProposalStore(root)
    const confirmations = new TaskConfirmationStore(root)
    const taskBridge = new HostTaskBridge({
      brokerRoot: root,
      getChat: () => chat,
      listManagedProjects: () => ['/workspace/demo'],
      proposals,
      confirmations,
      countEnabledCrons: () => 0,
      logger: silentLogger,
    })
    const approveProposalSpy = vi.fn(async () => ({
      proposal: { id: 'prop-1' } as never,
      taskChatId: 'chat-approved',
    }))
    const backend = createHostToolsBackend({
      brokerRoot: root,
      store,
      memoryStore: new HierarchicalMemoryStore(root),
      proposals,
      confirmations,
      taskBridge,
      now: () => new Date('2026-12-14T10:30:00.000Z'),
      listManagedProjects: () => ['/workspace/demo'],
      getCronBridge: () => null,
      emit: () => {},
      approveProposal: approveProposalSpy,
      rejectProposal: vi.fn(),
    })
    const scope: HostAgentScope = { kind: 'device' }
    const tools = buildHostControlTools(scope, store, backend)
    const createTool = tools.find(t => t.name === 'create_task')!
    const approveTool = tools.find(t => t.name === 'approve_proposal')!
    const ctx = {
      hostId: DEVICE_HOST_ID,
      scope,
      origin: 'user' as const,
      signal: new AbortController().signal,
    }

    const createRes = await createTool.execute(
      {
        projectPath: '/workspace/demo',
        title: 'Test delivery override',
        prompt: 'Implement feature X',
        deliveryOverride: { mode: 'prompt', autoMerge: false, draft: true },
      },
      ctx,
    )
    expect(createRes.isError).toBeUndefined()
    const taskCreateCall = dispatched.find(d => d.op === 'task.create')
    expect(taskCreateCall?.body.deliveryOverride).toEqual({
      mode: 'prompt',
      autoMerge: false,
      draft: true,
    })
    const initialInput = taskCreateCall?.body.initialInput as { text?: string } | undefined
    expect(initialInput?.text).toContain('方案分支、需求范围或破坏性变更')
    expect(initialInput?.text).not.toContain('提交/PR/合并策略')

    const approveRes = await approveTool.execute(
      {
        proposalId: 'prop-1',
        deliveryOverride: { mode: 'autopilot', autoMerge: true },
      },
      ctx,
    )
    expect(approveRes.isError).toBeUndefined()
    expect(approveProposalSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        proposalId: 'prop-1',
        deliveryOverride: { mode: 'autopilot', autoMerge: true },
      }),
    )
  })
})
