import { describe, expect, it, vi } from 'vitest'

import type { CronJob, HostAgentScope, TaskLocalMergeStrategy } from '@starhive/protocol'

import { writeChatMeta, type ChatMeta } from '../chat/log.js'
import type { GitManager } from '../git/runner.js'
import { silentLogger } from '../log.js'
import { deviceWorkspacePathFor } from './deviceWorkspace.js'
import { HostAgentManager } from './manager.js'
import { ProposalStore } from './proposalStore.js'
import { HostRemoteCluster } from './remoteCluster.js'
import { DEVICE_HOST_ID, HostAgentStore } from './store.js'
import { HostTaskBridge, normalizeApprovalDecision } from './taskBridge.js'
import { evaluateEventTurnLocalMergeGate } from './taskBridgeHelpers.js'
import { MOCK_HOST_ROUTE as MOCK_ROUTE, makeFakeHostChat as makeFakeChat, useTempRoots } from './testFixtures.js'
import { buildHostControlTools, type HostToolsBackend } from './tools.js'
import type { LlmStreamResponse } from './types.js'
import { createBrokerHostAgentAndCron } from './wireBroker.js'

const makeRoot = useTempRoots('starhive-host-sec-')

describe('HostAgent security, concurrency, and tool validation regressions', () => {
  it('enforces fail-closed approval & question validation in tools and taskBridge', async () => {
    expect(normalizeApprovalDecision('once')).toBe('once')
    expect(normalizeApprovalDecision('session')).toBe('session')
    expect(normalizeApprovalDecision('reject')).toBe('reject')
    expect(() => normalizeApprovalDecision(undefined)).toThrow()
    expect(() => normalizeApprovalDecision('')).toThrow()
    expect(() => normalizeApprovalDecision('deny')).toThrow()
    expect(() => normalizeApprovalDecision('allow')).toThrow()

    const root = makeRoot()
    const store = new HostAgentStore(root)
    const answerDecision = vi.fn().mockResolvedValue({ ok: true })
    const scope: HostAgentScope = { kind: 'project', projectPath: '/workspace/demo' }

    const backend = {
      answerDecision,
      getStateBoard: vi.fn(),
      getTaskDetail: vi.fn(),
      createTask: vi.fn(),
      sendToTask: vi.fn(),
      stopTask: vi.fn(),
      archiveTask: vi.fn(),
      listProposals: vi.fn(() => []),
      getProposal: vi.fn(() => null),
      approveProposal: vi.fn(),
      rejectProposal: vi.fn(),
      listCrons: vi.fn(() => ({ jobs: [], recentRuns: [] })),
      updateMemory: vi.fn(),
      compressHistory: vi.fn(() => ({ spans: 1 })),
    } as unknown as HostToolsBackend

    const tools = buildHostControlTools(scope, store, backend, { includeCronTools: true })
    const answerTool = tools.find(t => t.name === 'answer_task_decision')!
    const ctx = {
      hostId: 'project:demo',
      scope,
      origin: 'user' as const,
      signal: new AbortController().signal,
    }

    // Approval missing decision -> error, never calls backend
    const rMissing = await answerTool.execute(
      { chatId: 'c1', kind: 'approval', requestId: 'req-1' },
      ctx,
    )
    expect(rMissing.isError).toBe(true)
    expect(answerDecision).not.toHaveBeenCalled()

    // Approval unknown decision -> error
    const rInvalid = await answerTool.execute(
      { chatId: 'c1', kind: 'approval', requestId: 'req-1', decision: 'approve' },
      ctx,
    )
    expect(rInvalid.isError).toBe(true)
    expect(answerDecision).not.toHaveBeenCalled()

    // Question empty/missing answers -> error
    const rEmptyQ = await answerTool.execute(
      { chatId: 'c1', kind: 'question', requestId: 'req-2', answers: {} },
      ctx,
    )
    expect(rEmptyQ.isError).toBe(true)
    const rNullQ = await answerTool.execute(
      { chatId: 'c1', kind: 'question', requestId: 'req-2' },
      ctx,
    )
    expect(rNullQ.isError).toBe(true)
    expect(answerDecision).not.toHaveBeenCalled()

    // Valid approval & question pass
    const rOkAp = await answerTool.execute(
      { chatId: 'c1', kind: 'approval', requestId: 'req-1', decision: 'reject' },
      ctx,
    )
    expect(rOkAp.isError).toBeUndefined()
    const rOkQ = await answerTool.execute(
      { chatId: 'c1', kind: 'question', requestId: 'req-2', answers: { k: 'v' } },
      ctx,
    )
    expect(rOkQ.isError).toBeUndefined()
    expect(answerDecision).toHaveBeenCalledTimes(2)
  })

  it('enforces strict managed project whitelist (never allows empty list or unmanaged project scopes)', async () => {
    const root = makeRoot()
    const ops: Array<{ op: string; body: unknown }> = []
    const fakeChat = makeFakeChat(ops)

    // wireBroker with empty localProjects must NOT allow arbitrary project paths
    const wired = createBrokerHostAgentAndCron({
      root,
      getChat: () => fakeChat,
      git: {} as GitManager,
      agentConfig: null,
      localProjects: null,
      getNegotiated: () => [],
      sendEvent: () => true,
      logger: silentLogger,
    })

    const rogueScope: HostAgentScope = { kind: 'project', projectPath: '/etc' }
    await expect(wired.hostAgent.getAgent(rogueScope)).rejects.toThrow(/托管项目/)
    await expect(wired.hostAgent.sendUserMessage(rogueScope, 'hi')).rejects.toThrow(/托管项目/)
    await expect(wired.hostAgent.configureAgent({ scope: rogueScope, memory: 'x' })).rejects.toThrow(
      /托管项目/,
    )
    await expect(wired.hostAgent.subscribeAgent(rogueScope)).rejects.toThrow(/托管项目/)
    await expect(wired.hostAgent.getHistory(rogueScope)).rejects.toThrow(/托管项目/)
    expect(() => wired.hostAgent.abortTurn(rogueScope)).toThrow(/托管项目/)
    expect(() => wired.hostAgent.listProposals(rogueScope)).toThrow(/托管项目/)
    expect(() =>
      wired.cron.upsert({
        scope: rogueScope,
        name: 'rogue',
        enabled: true,
        trigger: { kind: 'schedule', expr: '0 3 * * *' },
        action: { mode: 'proposal', engine: 'claude', promptTemplate: 'x' },
      }),
    ).toThrow(/白名单/)

    await wired.cron.stop()
    wired.hostAgent.stop()
  })

  it('preserves first assistant reply for concurrent queued user messages without dropping higher-seq reply', async () => {
    const root = makeRoot()
    const seenMessagesPerTurn: string[][] = []
    let releaseFirstTurn!: () => void
    const firstTurnGate = new Promise<void>(resolve => {
      releaseFirstTurn = resolve
    })
    let turnCall = 0

    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => ['/workspace/app-a'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      streamImpl: async (_route, req): Promise<LlmStreamResponse> => {
        turnCall += 1
        seenMessagesPerTurn.push(
          req.messages.map(m =>
            m.role === 'user' ? `U:${m.content}` : m.role === 'assistant' ? `A:${m.text}` : 'T',
          ),
        )
        if (turnCall === 1) {
          await firstTurnGate
          return {
            text: 'FIRST_TURN_ASSISTANT_ANSWER',
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { inputTokens: 100, outputTokens: 20 },
          }
        }
        return {
          text: 'SECOND_TURN_ASSISTANT_ANSWER',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 120, outputTokens: 20 },
        }
      },
    })

    const scope: HostAgentScope = { kind: 'project', projectPath: '/workspace/app-a' }
    const p1 = manager.sendUserMessageAndWait(scope, 'FIRST_QUESTION')
    // Ensure turn 1 started before queueing turn 2
    await new Promise(resolve => setTimeout(resolve, 20))
    const p2 = manager.sendUserMessageAndWait(scope, 'SECOND_QUESTION')
    await new Promise(resolve => setTimeout(resolve, 20))
    releaseFirstTurn()

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.text).toBe('FIRST_TURN_ASSISTANT_ANSWER')
    expect(r2.text).toBe('SECOND_TURN_ASSISTANT_ANSWER')

    // Turn 1 must NOT see SECOND_QUESTION
    expect(seenMessagesPerTurn[0]!.join('\n')).not.toContain('SECOND_QUESTION')
    // Turn 2 MUST see Turn 1's assistant reply AND must not duplicate SECOND_QUESTION
    const turn2Joined = seenMessagesPerTurn[1]!.join('\n')
    expect(turn2Joined).toContain('FIRST_QUESTION')
    expect(turn2Joined).toContain('FIRST_TURN_ASSISTANT_ANSWER')
    expect(turn2Joined.split('SECOND_QUESTION').length - 1).toBe(1)

    manager.stop()
  })

  it('calls task.create without initialInput, then chat.setModel, then chat.send when model is specified', async () => {
    const root = makeRoot()
    const ops: Array<{ op: string; body: unknown }> = []
    const bridge = new HostTaskBridge({
      brokerRoot: root,
      getChat: () => makeFakeChat(ops),
      listManagedProjects: () => ['/workspace/app-a'],
      proposals: new ProposalStore(root),
      countEnabledCrons: () => 0,
    })

    await bridge.createTask({
      projectPath: '/workspace/app-a',
      title: 'Fix bug',
      prompt: 'Details here',
      engine: 'claude',
      model: 'claude-sonnet-4',
    })

    expect(ops.map(o => o.op)).toEqual(['task.create', 'chat.setModel', 'chat.send'])
    expect((ops[0]?.body as { initialInput?: unknown }).initialInput).toBeUndefined()
    expect((ops[1]?.body as { model?: string }).model).toBe('claude-sonnet-4')
    expect((ops[2]?.body as { input?: { text?: string } }).input?.text).toContain('Fix bug')

    // 省略 engine 时默认使用系统默认引擎 agy（createTask & dispatchApprovedProposal）
    ops.length = 0
    await bridge.createTask({
      projectPath: '/workspace/app-a',
      title: 'Default engine task',
      prompt: 'Use system default engine',
    })
    expect((ops[0]?.body as { engine?: string }).engine).toBe('agy')

    ops.length = 0
    const propStore = new ProposalStore(root)
    const prop = propStore.create(
      {
        scope: { kind: 'project', projectPath: '/workspace/app-a' },
        title: '无建议引擎的提案',
        category: 'bug',
        severity: 'medium',
        fingerprint: 'bug:default-engine',
        summary: '验证默认派发引擎',
        context: 'context',
        proposedPlan: 'plan',
        affectedFiles: [],
      },
      '2026-12-07T00:00:00.000Z',
    )
    await bridge.dispatchApprovedProposal(prop!)
    expect((ops[0]?.body as { engine?: string }).engine).toBe('agy')

    // 设备级存量提案：evidenceRefs 全部指向同一托管项目时推导派发到该项目
    const makeEvidenceMeta = (chatId: string, projectPath: string): ChatMeta => ({
      chatId,
      engine: 'claude',
      cwd: projectPath,
      projectPath,
      mode: 'default',
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })
    await writeChatMeta(root, makeEvidenceMeta('ev-chat-1', '/workspace/app-a'))
    await writeChatMeta(root, makeEvidenceMeta('ev-chat-2', '/workspace/app-a'))
    const devPropSingleProject = propStore.create(
      {
        scope: { kind: 'device' },
        title: '单项目证据的存量设备提案',
        category: 'engine_adapter',
        severity: 'high',
        fingerprint: 'engine:single-proj',
        summary: '证据会话全部属于 app-a',
        context: 'context',
        proposedPlan: 'plan',
        affectedFiles: ['src/adapter.ts'],
        evidenceRefs: ['chat:ev-chat-1', 'chat:ev-chat-2'],
        applyAction: 'dispatch_task',
      },
      '2026-12-07T00:02:00.000Z',
    )
    ops.length = 0
    const singleRes = await bridge.dispatchApprovedProposal(devPropSingleProject!)
    expect(singleRes.projectPath).toBe('/workspace/app-a')
    expect((ops[0]?.body as { projectPath?: string }).projectPath).toBe('/workspace/app-a')

    // 设备级存量提案：跨项目或无匹配证据时自动初始化并派发至 device-workspace
    await writeChatMeta(root, makeEvidenceMeta('ev-chat-other', '/workspace/app-b'))
    const devPropMultiProject = propStore.create(
      {
        scope: { kind: 'device' },
        title: '跨项目证据的设备提案',
        category: 'engine_adapter',
        severity: 'medium',
        fingerprint: 'engine:multi-proj',
        summary: '跨多个项目，回退到设备工作区',
        context: 'context',
        proposedPlan: 'plan',
        affectedFiles: [],
        evidenceRefs: ['chat:ev-chat-1', 'chat:ev-chat-other'],
        applyAction: 'dispatch_task',
      },
      '2026-12-07T00:04:00.000Z',
    )
    ops.length = 0
    const multiRes = await bridge.dispatchApprovedProposal(devPropMultiProject!)
    expect(multiRes.projectPath).toBe(deviceWorkspacePathFor(root))
    expect((ops[0]?.body as { projectPath?: string }).projectPath).toBe(deviceWorkspacePathFor(root))
  })

  it('recomputes memoryBytes and compressedSpans after turn tools mutate them, and validates compress_history & preserves gate.command on upsert_cron', async () => {
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const scope: HostAgentScope = { kind: 'project', projectPath: '/workspace/app-a' }

    // 1. compress_history rejects invalid ranges; upsert_cron preserves existing gate.command
    const existingJob: CronJob = {
      id: 'cron-existing',
      scope,
      name: 'old',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 3 * * *' },
      gate: {
        requireGitChangesSinceLastRun: true,
        command: 'pnpm test',
        commandTriggerOn: 'non_zero',
        timeoutMs: 30_000,
      },
      action: { mode: 'proposal', engine: 'claude', promptTemplate: 'old prompt' },
      guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 600_000 },
      createdAt: '2026-12-02T00:00:00.000Z',
      updatedAt: '2026-12-02T00:00:00.000Z',
      consecutiveFailures: 0,
    }
    let upsertedInput: unknown
    const backend = {
      listCrons: () => ({ jobs: [existingJob], recentRuns: [] }),
      upsertCron: (input: unknown) => {
        upsertedInput = input
        return existingJob
      },
      compressHistory: vi.fn(() => ({ spans: 1 })),
    } as unknown as HostToolsBackend

    const tools = buildHostControlTools(scope, store, backend, { includeCronTools: true })
    const ctx = {
      hostId: 'project:app',
      scope,
      origin: 'user' as const,
      signal: new AbortController().signal,
    }
    const compressTool = tools.find(t => t.name === 'compress_history')!
    expect((await compressTool.execute({ startSeq: 0, endSeq: 5, summary: 'x' }, ctx)).isError).toBe(
      true,
    )
    expect((await compressTool.execute({ startSeq: 5, endSeq: 3, summary: 'x' }, ctx)).isError).toBe(
      true,
    )

    const upsertTool = tools.find(t => t.name === 'upsert_cron')!
    const upsertRes = await upsertTool.execute(
      {
        id: 'cron-existing',
        name: 'new name',
        trigger: { kind: 'schedule', expr: '0 4 * * *' },
        engine: 'claude',
        promptTemplate: 'new prompt',
      },
      ctx,
    )
    expect(upsertRes.isError).toBeUndefined()
    expect((upsertedInput as { gate?: { command?: string } }).gate?.command).toBe('pnpm test')

    // 新建 Cron 省略 engine 时默认使用 agy
    const defaultCronRes = await upsertTool.execute(
      {
        name: 'default engine cron',
        trigger: { kind: 'schedule', expr: '0 5 * * *' },
        promptTemplate: 'inspect default',
      },
      ctx,
    )
    expect(defaultCronRes.isError).toBeUndefined()
    expect((upsertedInput as { action?: { engine?: string } }).action?.engine).toBe('agy')

    // 2. turnRunner recalculates memoryBytes & compressedSpans after update_memory & compress_history
    let step = 0
    const toolErrors: string[] = []
    let turnIndex = 0
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => ['/workspace/app-a'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: body => {
        if (body.event.type === 'tool_end' && body.event.isError) {
          toolErrors.push(body.event.outputText)
        }
        return true
      },
      streamImpl: async () => {
        if (turnIndex === 0) {
          turnIndex = 1
          return {
            text: '首轮完成。',
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { inputTokens: 50, outputTokens: 10 },
          }
        }
        step += 1
        if (step === 1) {
          return {
            text: '',
            toolCalls: [
              {
                callId: 'c-mem',
                name: 'update_memory',
                input: { content: '永远保留单元测试' },
                rawInputJson: '{"content":"永远保留单元测试"}',
              },
              {
                callId: 'c-cmp-future',
                name: 'compress_history',
                input: { startSeq: 1, endSeq: 999, summary: '非法未来区间' },
                rawInputJson: '{"startSeq":1,"endSeq":999,"summary":"非法未来区间"}',
              },
              {
                callId: 'c-cmp-self',
                name: 'compress_history',
                input: { startSeq: 1, endSeq: 3, summary: '非法包含当前轮' },
                rawInputJson: '{"startSeq":1,"endSeq":3,"summary":"非法包含当前轮"}',
              },
              {
                callId: 'c-cmp',
                name: 'compress_history',
                input: { startSeq: 1, endSeq: 2, summary: '阶段一完成：已完成首轮排查并确认所有前置条件就绪。' },
                rawInputJson: '{"startSeq":1,"endSeq":2,"summary":"阶段一完成：已完成首轮排查并确认所有前置条件就绪。"}',
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 100, outputTokens: 20 },
          }
        }
        return {
          text: '已更新记忆并压缩历史。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 100, outputTokens: 20 },
        }
      },
    })

    await manager.sendUserMessageAndWait(scope, '第一轮历史消息')
    await manager.sendUserMessageAndWait(scope, '记住规则并压缩')
    const agent = await manager.getAgent(scope)
    expect(agent.summary.compression.memoryBytes).toBe(Buffer.byteLength('永远保留单元测试', 'utf8'))
    expect(agent.summary.compression.compressedSpans).toBe(1)
    expect(toolErrors.filter(e => e.includes('严格小于当前轮序号')).length).toBe(2)
    manager.stop()
  })

  it('ProposalStore 阻止已进入 approved/dispatched 态的提案被驳回并污染 dismissed，阻止非 approved 态 markDispatched', () => {
    const store = new ProposalStore(makeRoot())
    const created = store.create(
      {
        scope: { kind: 'device' },
        title: '清理死代码',
        summary: '摘要',
        context: '上下文',
        proposedPlan: '计划',
        affectedFiles: [],
        severity: 'medium',
        category: 'refactor',
        fingerprint: 'fp-race-1',
      },
      '2026-01-01T00:00:00.000Z',
    )
    expect(created).not.toBeNull()
    const propId = created!.id

    store.reserveForDispatch(DEVICE_HOST_ID, propId, '2026-01-01T00:00:01.000Z')
    expect(() =>
      store.markRejected(DEVICE_HOST_ID, propId, '2026-01-01T00:00:02.000Z', {
        reason: '并发驳回',
        dismissPermanently: true,
      }),
    ).toThrow(/无法驳回/)
    expect(store.isDismissed(DEVICE_HOST_ID, 'fp-race-1')).toBe(false)

    const dispatched = store.markDispatched(DEVICE_HOST_ID, propId, 'chat-100', '2026-01-01T00:00:03.000Z')
    expect(dispatched?.status).toBe('dispatched')
    expect(store.markDispatched(DEVICE_HOST_ID, propId, 'chat-200', '2026-01-01T00:00:04.000Z')).toBeNull()
    expect(() => store.markRejected(DEVICE_HOST_ID, propId, '2026-01-01T00:00:05.000Z')).toThrow(/无法驳回/)
  })

  it('HostRemoteCluster.delegateToRemoteHost 在 pool.request 挂起时响应 AbortSignal 立即中止', async () => {
    const cluster = new HostRemoteCluster({
      selfDeviceId: 'dev-a',
      getSelfHostname: () => 'box-a',
      getSelfRole: () => 'trusted',
      listLocalManagedProjects: () => [],
      getLocalDeviceBoard: async () => ({
        scope: { kind: 'device' },
        activeTasks: [],
        pendingDecisions: [],
        generatedAt: '2026-01-01T00:00:00.000Z',
        pendingProposalsCount: 0,
        enabledCronsCount: 0,
      }),
      getPeerPool: () =>
        ({
          isOnline: () => true,
          hasFeature: () => true,
          getSummary: () => ({
            deviceId: 'dev-b',
            hostname: 'box-b',
            status: 'online',
            os: 'linux',
            arch: 'x64',
            version: '0.45.0',
            features: ['hostAgent.remote.v1'],
            capabilities: { chat: true, fs: true, git: true, term: true },
          }),
          request: () => new Promise(() => undefined),
        }) as never,
    })

    const ctrl = new AbortController()
    const p = cluster.delegateToRemoteHost('dev-b', { instruction: 'do work' }, ctrl.signal)
    ctrl.abort()
    await expect(p).rejects.toMatchObject({ name: 'AbortError' })
  })

  it.each<{
    name: string
    origin: 'user' | 'event'
    workspace: ChatMeta['workspace']
    requestedStrategy?: TaskLocalMergeStrategy
    ownerCheck?: { allowed: boolean; reason?: string }
    expectedAllowed: boolean
    expectedStrategy?: TaskLocalMergeStrategy
  }>([
    {
      name: 'user Turn 放行未开启 autoMergeLocal 的本地任务',
      origin: 'user',
      workspace: { mode: 'worktree', rootPath: '/wt/1', vcsKind: 'git-local' },
      requestedStrategy: 'merge',
      expectedAllowed: true,
      expectedStrategy: 'merge',
    },
    {
      name: 'event Turn 拒绝未开启 autoMergeLocal 的任务',
      origin: 'event',
      workspace: { mode: 'worktree', rootPath: '/wt/1', vcsKind: 'git-local' },
      expectedAllowed: false,
    },
    {
      name: 'event Turn 拒绝 git-remote 任务',
      origin: 'event',
      workspace: { mode: 'worktree', rootPath: '/wt/1', vcsKind: 'git-remote', autoMergeLocal: true },
      expectedAllowed: false,
    },
    {
      name: 'event Turn 拒绝非 Owner 节点',
      origin: 'event',
      workspace: { mode: 'worktree', rootPath: '/wt/1', vcsKind: 'git-local', autoMergeLocal: true },
      ownerCheck: { allowed: false, reason: 'OWNED_BY_REMOTE_HOST' },
      expectedAllowed: false,
    },
    {
      name: 'event Turn 拒绝策略覆写',
      origin: 'event',
      workspace: {
        mode: 'worktree',
        rootPath: '/wt/1',
        vcsKind: 'git-local',
        autoMergeLocal: true,
        autoMergeLocalStrategy: 'ff-only',
      },
      requestedStrategy: 'squash',
      expectedAllowed: false,
    },
    {
      name: 'event Turn 放行显式开启的纯本地任务并收敛策略',
      origin: 'event',
      workspace: {
        mode: 'worktree',
        rootPath: '/wt/1',
        vcsKind: 'git-local',
        autoMergeLocal: true,
        autoMergeLocalStrategy: 'squash',
      },
      expectedAllowed: true,
      expectedStrategy: 'squash',
    },
  ])('evaluateEventTurnLocalMergeGate: $name', tc => {
    const meta: ChatMeta = {
      chatId: 'local-1',
      kind: 'task',
      engine: 'claude',
      mode: 'default',
      cwd: '/wt/1',
      projectPath: '/workspace/local',
      worktree: { path: '/wt/1', branch: 'task/local-1', baseBranch: 'main', managed: true },
      ...(tc.workspace !== undefined ? { workspace: tc.workspace } : {}),
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const res = evaluateEventTurnLocalMergeGate({
      meta,
      origin: tc.origin,
      ...(tc.requestedStrategy !== undefined ? { requestedStrategy: tc.requestedStrategy } : {}),
      ...(tc.ownerCheck !== undefined ? { ownerCheck: tc.ownerCheck } : {}),
    })
    expect(res.allowed).toBe(tc.expectedAllowed)
    if (res.allowed && tc.expectedStrategy !== undefined) expect(res.strategy).toBe(tc.expectedStrategy)
  })

  it('allows merge_task_local in event Turn only for tasks with autoMergeLocal=true and blocks opt-out tasks', async () => {
    const root = makeRoot()
    const proj = '/workspace/local-only'
    const nowIso = '2026-12-08T01:00:00.000Z'
    const makeLocalMeta = (
      chatId: string,
      title: string,
      extra?: { autoMergeLocal: true; autoMergeLocalStrategy: TaskLocalMergeStrategy },
    ): ChatMeta => ({
      chatId,
      kind: 'task',
      title,
      engine: 'claude',
      mode: 'default',
      cwd: `${root}/${chatId}`,
      projectPath: proj,
      worktree: { path: `${root}/${chatId}`, branch: `task/${chatId}`, baseBranch: 'main', managed: true },
      workspace: { mode: 'worktree', rootPath: `${root}/${chatId}`, vcsKind: 'git-local', ...extra },
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    await writeChatMeta(root, makeLocalMeta('t-auto-ok', '自动本地合并', { autoMergeLocal: true, autoMergeLocalStrategy: 'merge' }))
    await writeChatMeta(root, makeLocalMeta('t-no-auto', '未开启自动合并'))

    const dispatched: Array<{ op: string; body: Record<string, unknown> }> = []
    const fakeChat = {
      dispatch: async (op: string, body: Record<string, unknown>) => {
        dispatched.push({ op, body })
        return { merged: true, archived: true, mergeCommitSha: 'abc1234' }
      },
    }

    let step = 0
    const toolErrors: string[] = []
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => fakeChat as never,
      listManagedProjects: () => [proj],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: body => {
        if (body.event.type === 'tool_end' && body.event.isError && body.event.outputText) {
          toolErrors.push(body.event.outputText)
        }
        return true
      },
      eventCoalesceWindowMs: 20,
      streamImpl: async (_route, req) => {
        step += 1
        if (step === 1) {
          expect(req.tools.map(t => t.name)).toContain('merge_task_local')
          return {
            text: '',
            toolCalls: [
              {
                callId: 'c1',
                name: 'merge_task_local',
                input: { chatId: 't-auto-ok', autoArchive: true },
                rawInputJson: JSON.stringify({ chatId: 't-auto-ok', autoArchive: true }),
              },
              {
                callId: 'c2',
                name: 'merge_task_local',
                input: { chatId: 't-no-auto', autoArchive: true },
                rawInputJson: JSON.stringify({ chatId: 't-no-auto', autoArchive: true }),
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 120, outputTokens: 20 },
          }
        }
        return { text: '验证完成。', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 20 } }
      },
    })

    manager.publishControlEvent({
      scope: { kind: 'project', projectPath: proj },
      source: 'task.completed',
      chatId: 't-auto-ok',
      projectPath: proj,
      summary: '纯本地任务已完成',
      dedupeKey: 'done:t-auto-ok',
      at: nowIso,
    })

    await new Promise(resolve => setTimeout(resolve, 120))
    expect(dispatched).toEqual([{ op: 'task.mergeLocal', body: { chatId: 't-auto-ok', strategy: 'merge', autoArchive: true } }])
    expect(toolErrors.some(err => err.includes('policy_denied') && err.includes('autoMergeLocal'))).toBe(true)
    manager.stop()
  })
})
