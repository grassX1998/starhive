import { describe, expect, it, vi } from 'vitest'

import type {
  BrokerEvtBody,
  HostAgentStateBoard,
  TaskDeliveryState,
  TaskRemoteStatus,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { appendChatEvents, ensureChatDir, readChatMeta, writeChatMeta, type ChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { writeTaskDeliveryState } from '../scm/deliveryStore.js'
import { writeTaskRemoteStatus } from '../scm/remoteStatusStore.js'
import {
  areTriggerEventsStale,
  evaluateEventBatchAttentionGate,
  InFlightDecisionEventGuard,
  isCiFailureHandledByAutopilot,
  isTaskAutoHandledByDeliveryOrCi,
  shouldSuppressEventByAttentionGate,
} from './attentionGate.js'
import { HostAgentManager } from './manager.js'
import { buildLayer0SystemPrefix, MAX_PROJECT_MEMORY_SUMMARY_CHARS } from './stateProjection.js'
import { buildScopedControlTools } from './toolsScoped.js'
import type { HostToolsBackend } from './toolsShared.js'
import type { LlmStreamRequest } from './types.js'
import { useTempRoots } from './testFixtures.js'

const makeRoot = useTempRoots('starhive-host-gate-')

const MOCK_ROUTE = {
  providerId: 'mock',
  providerName: 'Mock',
  model: 'mock-1',
  protocol: 'anthropic-messages' as const,
  endpointUrl: 'http://127.0.0.1:1/v1/messages',
  apiKey: 'sk-test',
}

async function markTaskArchivedOnDisk(root: string, chatId: string): Promise<void> {
  const existing = await readChatMeta(root, chatId)
  if (existing !== null) {
    await writeChatMeta(root, { ...existing, archived: true })
  }
}

async function seedWorktreeTask(
  root: string,
  chatId: string,
  projectPath: string,
  title: string,
  extra: Partial<ChatMeta> = {},
): Promise<void> {
  await ensureChatDir(root, chatId)
  await writeChatMeta(root, {
    chatId,
    engine: 'agy',
    cwd: projectPath,
    mode: 'bypassPermissions',
    kind: 'task',
    projectPath,
    title,
    worktree: { path: `${projectPath}/.wt/${chatId}`, branch: `task/${chatId}`, baseBranch: 'master', managed: true },
    createdAt: '2026-12-10T01:00:00.000Z',
    updatedAt: '2026-12-10T01:00:00.000Z',
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...extra,
  })
}

function makeDelivery(phase: TaskDeliveryState['phase'], autoFixCi = true): TaskDeliveryState {
  return {
    phase,
    policy: {
      autoMerge: true,
      mergeMethod: 'squash',
      autoFixCi,
      autoResolveConflict: true,
      conflictStrategy: 'merge',
      maxCiFixRounds: 3,
      maxConflictRounds: 2,
    },
    ciFixRounds: 0,
    conflictRounds: 0,
    updatedAt: '2026-12-10T01:01:00.000Z',
  }
}

function makeRemote(overrides: Partial<TaskRemoteStatus> = {}): TaskRemoteStatus {
  return {
    provider: 'github',
    host: 'github.com',
    ownerRepo: 'org/starhive',
    branch: 'task/t-1',
    baseBranch: 'master',
    headSha: 'abc123',
    pr: {
      number: 188,
      title: 'feat: gate',
      url: 'https://github.com/org/starhive/pull/188',
      state: 'open',
      draft: false,
      autoMergeEnabled: false,
    },
    ci: { state: 'running', total: 2, passed: 1, failed: 0, pending: 1, checks: [] },
    mergedIntoBase: false,
    syncedAt: '2026-12-10T01:01:00.000Z',
    ...overrides,
  }
}

describe('HostAgent 0-Token AttentionGate, deterministic auto-archive & Layer 0 project memory', () => {
  it.each([
    ['CI running on open PR', makeRemote({ ci: { state: 'running', total: 1, passed: 0, failed: 0, pending: 1, checks: [] } }), null, true],
    ['autoMerge enabled on open PR', makeRemote({ pr: { ...makeRemote().pr!, autoMergeEnabled: true }, ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] } }), null, true],
    ['DeliveryAutopilot fixing_ci', null, makeDelivery('fixing_ci'), true],
    ['DeliveryAutopilot paused (needs human)', makeRemote({ ci: { state: 'failed', total: 1, passed: 0, failed: 1, pending: 0, checks: [] } }), makeDelivery('paused'), false],
    ['Draft PR without autopilot', makeRemote({ pr: { ...makeRemote().pr!, draft: true } }), null, false],
  ])('classifies auto-handled state (%s)', (_label, remote, delivery, expected) => {
    expect(isTaskAutoHandledByDeliveryOrCi(remote, delivery)).toBe(expected)
  })

  it('suppresses task.completed during CI/autopilot, skips resolved decision_needed, and wakes once after auto-archiving a normal merged task', async () => {
    const root = makeRoot()
    const projectPath = '/workspace/starhive'
    await seedWorktreeTask(root, 't-ci', projectPath, 'CI 运行中任务')
    await seedWorktreeTask(root, 't-dec', projectPath, '用户已快速答复任务')
    await seedWorktreeTask(root, 't-merged', projectPath, 'PR 已合并任务')

    const archivedCalls: Array<{ chatId: string; force: boolean }> = []
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
        if (op === 'task.archive') {
          const cid = String(body.chatId)
          archivedCalls.push({ chatId: cid, force: Boolean(body.force) })
          await markTaskArchivedOnDisk(root, cid)
          return { archived: true }
        }
        return {}
      }),
    } as unknown as ChatManager

    const wakePrompts: string[] = []
    const streamImpl = vi.fn(async (_route: ResolvedHostLlmRoute, req: LlmStreamRequest) => {
      const last = req.messages[req.messages.length - 1]
      wakePrompts.push(last !== undefined && last.role === 'user' ? last.content : '')
      return {
        text: '已向用户汇报 PR#199 合并结果。',
        toolCalls: [],
        stopReason: 'end_turn' as const,
        usage: { inputTokens: 80, outputTokens: 20 },
      }
    })
    const events: BrokerEvtBody<'hostAgent.event'>[] = []
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => fakeChat,
      listManagedProjects: () => [projectPath],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: body => {
        events.push(body)
        return true
      },
      eventCoalesceWindowMs: 25,
      streamImpl,
    })

    // 1. CI 运行中 + DeliveryAutopilot 处理中：task.completed 与自动修复中的 ci_failed 均 0 次唤醒 LLM
    await writeTaskRemoteStatus(root, 't-ci', makeRemote())
    await writeTaskDeliveryState(root, 't-ci', makeDelivery('watching', true))
    expect(isCiFailureHandledByAutopilot(makeDelivery('watching', true))).toBe(true)
    manager.onChatEvent({ chatId: 't-ci', seq: 1, event: { type: 'turn_state', state: 'idle' } })
    manager.onTaskRemoteStatus(
      't-ci',
      makeRemote({
        ci: { state: 'failed', total: 1, passed: 0, failed: 1, pending: 0, checks: [] },
        delivery: makeDelivery('fixing_ci', true),
      }),
    )

    // 2. decision_needed 在防抖窗口内被用户快速解决：复核 requestId 已不在 pendingDecisions 中，0 次唤醒 LLM
    await appendChatEvents(root, 't-dec', [
      {
        seq: 1,
        event: {
          type: 'question_req',
          requestId: 'req-fast-1',
          ownerRef: 'main',
          questions: [{ key: 'k', question: '确认提交？', multiSelect: false, allowOther: true, required: true, options: [] }],
        },
      },
    ])
    manager.onChatEvent({
      chatId: 't-dec',
      seq: 1,
      event: {
        type: 'question_req',
        requestId: 'req-fast-1',
        ownerRef: 'main',
        questions: [{ key: 'k', question: '确认提交？', multiSelect: false, allowOther: true, required: true, options: [] }],
      },
    })
    await appendChatEvents(root, 't-dec', [
      { seq: 2, event: { type: 'question_res', requestId: 'req-fast-1', status: 'answered', by: 'user', summary: '提交' } },
    ])
    manager.onChatEvent({
      chatId: 't-dec',
      seq: 2,
      event: { type: 'question_res', requestId: 'req-fast-1', status: 'answered', by: 'user', summary: '提交' },
    })

    // 3. 普通单任务 PR 已合并：先由确定性逻辑 task.archive(force=false) 归档并记里程碑，随后唤醒 1 次汇报且明确提示无需再调 archive_task
    manager.onTaskRemoteStatus(
      't-merged',
      makeRemote({
        pr: { ...makeRemote().pr!, number: 199, state: 'merged' },
        ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
        mergedIntoBase: true,
      }),
    )

    await vi.waitFor(
      () => {
        expect(archivedCalls).toEqual([{ chatId: 't-merged', force: false }])
        expect(streamImpl).toHaveBeenCalledTimes(1)
      },
      { timeout: 1_500, interval: 15 },
    )
    await new Promise(resolve => setTimeout(resolve, 60))

    expect(streamImpl).toHaveBeenCalledTimes(1)
    const eventNotice = wakePrompts[0]?.split('\n---\n')[0] ?? ''
    expect(eventNotice).toContain('t-merged')
    expect(eventNotice).toContain('无需再次调用 archive_task')
    expect(eventNotice).not.toContain('t-ci')
    expect(events.some(e => e.event.type === 'state_board')).toBe(true)
    const digests = manager.store.readArchiveDigests('device:self')
    expect(digests.some(d => d.refId === 't-merged')).toBe(true)
    await vi.waitFor(
      () => {
        const transcript = manager.store.readTranscriptSinceSeq('device:self', 0)
        expect(
          transcript.some(
            e => e.kind === 'assistant' && e.text.includes('已向用户汇报 PR#199 合并结果'),
          ),
        ).toBe(true)
      },
      { timeout: 1_500, interval: 15 },
    )

    // 4. executeHostTurn 前复核函数直接校验：requestId 已不在 pendingDecisions 则判定 stale
    const emptyBoard: HostAgentStateBoard = {
      generatedAt: '2026-12-10T01:02:00.000Z',
      scope: { kind: 'device' },
      activeTasks: [],
      pendingDecisions: [],
      enabledCronsCount: 0,
    }
    expect(
      areTriggerEventsStale(
        [
          {
            scope: { kind: 'device' },
            source: 'task.decision_needed',
            chatId: 't-dec',
            requestId: 'req-fast-1',
            summary: '等待确认',
            at: '2026-12-10T01:01:00.000Z',
          },
        ],
        emptyBoard,
      ),
    ).toBe(true)

    manager.stop()
  })

  it('projects compact project memory.md rule summaries (<=300 chars each) into Device Host Agent Layer 0', () => {
    const longRule = '规则项：'.concat('禁止越界修改宿主目录与凭据文件，').repeat(30)
    const prefix = buildLayer0SystemPrefix({
      scope: { kind: 'device' },
      memory: '设备全局规范',
      projectMemories: {
        '/workspace/starhive': [
          '# starhive 项目记忆',
          '---',
          '- 默认开发引擎必须使用 agy，禁止误派 claude',
          '- 提交前运行 pnpm verify',
        ].join('\n'),
        '/workspace/long-proj': `# 长记忆项目\n${longRule}`,
      },
    })

    // 必须透出第 2+ 行关键规则（如 agy），而不仅仅是第 1 行标题
    expect(prefix).toContain('默认开发引擎必须使用 agy，禁止误派 claude')
    expect(prefix).toContain('提交前运行 pnpm verify')

    // 每项目摘要严格 <= 300 字符
    const longLine = prefix.split('\n').find(line => line.startsWith('- project:/workspace/long-proj '))
    expect(longLine).toBeDefined()
    const summaryPart = longLine!.slice(longLine!.indexOf('): ') + 3)
    expect(summaryPart.length).toBeLessThanOrEqual(MAX_PROJECT_MEMORY_SUMMARY_CHARS)
    expect(summaryPart.endsWith('…')).toBe(true)
  })

  it('aborts in-flight decision-only event turn on task.decision_resolved and suppresses stale reminder before persistence', async () => {
    const guard = new InFlightDecisionEventGuard()
    const ctrl1 = new AbortController()
    guard.begin(
      [
        {
          scope: { kind: 'device' },
          source: 'task.decision_needed',
          chatId: 't-race',
          requestId: 'req-1',
          summary: '待确认',
          at: '2026-12-10T01:00:00.000Z',
        },
        {
          scope: { kind: 'device' },
          source: 'task.ci_failed',
          chatId: 't-other',
          summary: 'CI 失败',
          at: '2026-12-10T01:00:01.000Z',
        },
      ],
      ctrl1,
    )
    // 混合非 decision 事件时不得误杀在途轮次
    expect(guard.onDecisionResolved({ chatId: 't-race', requestId: 'req-1' })).toBe(false)
    expect(ctrl1.signal.aborted).toBe(false)
    guard.end(ctrl1)

    // 端到端：在途 decision_needed 推理期间用户提交 question_res -> 立即中止并不落盘过时催办
    const root = makeRoot()
    const projectPath = '/workspace/starhive'
    await seedWorktreeTask(root, 't-race', projectPath, '竞态测试任务')
    await appendChatEvents(root, 't-race', [
      {
        seq: 1,
        event: {
          type: 'question_req',
          requestId: 'race1234-1',
          ownerRef: 'main',
          questions: [{ key: 'k', question: '确认发布？', multiSelect: false, allowOther: true, required: true, options: [] }],
        },
      },
    ])

    let llmStartedResolve: (() => void) | null = null
    const llmStarted = new Promise<void>(resolve => {
      llmStartedResolve = resolve
    })
    let llmAborted = false
    const streamImpl = vi.fn(async (_route: ResolvedHostLlmRoute, req: { signal?: AbortSignal }) => {
      llmStartedResolve?.()
      await new Promise<void>((resolve, reject) => {
        if (req.signal?.aborted) {
          llmAborted = true
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          return
        }
        req.signal?.addEventListener(
          'abort',
          () => {
            llmAborted = true
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          },
          { once: true },
        )
        setTimeout(resolve, 2_000)
      })
      return {
        text: '过时催办：请尽快拍板确认发布。',
        toolCalls: [],
        stopReason: 'end_turn' as const,
        usage: { inputTokens: 100, outputTokens: 20 },
      }
    })

    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => [projectPath],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      eventCoalesceWindowMs: 10,
      streamImpl,
    })

    try {
      manager.onChatEvent({
        chatId: 't-race',
        seq: 1,
        event: {
          type: 'question_req',
          requestId: 'race1234-1',
          ownerRef: 'main',
          questions: [{ key: 'k', question: '确认发布？', multiSelect: false, allowOther: true, required: true, options: [] }],
        },
      })
      await llmStarted

      // 用户在 LLM 推理期间提交作答
      await appendChatEvents(root, 't-race', [
        { seq: 2, event: { type: 'question_res', requestId: 'race1234-1', status: 'answered', by: 'user', summary: '同意发布' } },
      ])
      manager.onChatEvent({
        chatId: 't-race',
        seq: 2,
        event: { type: 'question_res', requestId: 'race1234-1', status: 'answered', by: 'user', summary: '同意发布' },
      })

      await vi.waitFor(
        () => {
          expect(llmAborted).toBe(true)
          expect(manager.activeTurnCount()).toBe(0)
        },
        { timeout: 1_500, interval: 15 },
      )

      const transcript = manager.store.readAllTranscript('device:self')
      expect(transcript.filter(e => e.kind === 'assistant')).toHaveLength(0)
      expect(transcript.filter(e => e.kind === 'error')).toHaveLength(0)
      expect(transcript.some(e => e.kind === 'system_event' && e.source === 'task.decision_resolved')).toBe(true)
    } finally {
      manager.stop()
    }
  })

  it('suppresses orphan local task.error for rolled-back/deleted tasks while keeping active and remote task.error', () => {
    const board: HostAgentStateBoard = {
      scope: { kind: 'device' },
      generatedAt: '2026-12-14T02:00:00.000Z',
      activeTasks: [
        {
          chatId: 't-alive',
          title: '活跃任务',
          engine: 'agy',
          projectPath: '/workspace/starhive',
          turnState: 'idle',
          updatedAt: '2026-12-14T02:00:00.000Z',
        },
      ],
      pendingDecisions: [],
      enabledCronsCount: 0,
    }
    // 建任务失败已回滚的本地孤儿 task.error -> 静默拦截
    expect(
      shouldSuppressEventByAttentionGate(
        {
          scope: { kind: 'device' },
          source: 'task.error',
          chatId: 't-rolled-back',
          summary: '任务初始化失败并已回滚',
          at: '2026-12-14T02:00:00.000Z',
        },
        board,
      ),
    ).toBe(true)

    // 在册活跃任务的 task.error -> 放行唤醒
    expect(
      shouldSuppressEventByAttentionGate(
        {
          scope: { kind: 'device' },
          source: 'task.error',
          chatId: 't-alive',
          summary: '执行失败',
          at: '2026-12-14T02:00:00.000Z',
        },
        board,
      ),
    ).toBe(false)

    // 远端节点的 task.error 不以本地快照误杀 -> 放行唤醒
    expect(
      shouldSuppressEventByAttentionGate(
        {
          scope: { kind: 'device' },
          source: 'task.error',
          chatId: 't-remote-new',
          deviceId: 'dev-peer-1',
          summary: '远端任务异常',
          at: '2026-12-14T02:00:00.000Z',
        },
        board,
      ),
    ).toBe(false)
  })

  it.each([
    ['archived local task.completed', 'task.completed', 't-archived', true],
    ['archived local task.pr_merged', 'task.pr_merged', 't-archived', true],
    ['archived local task.ci_failed', 'task.ci_failed', 't-archived', true],
    ['archived local task.delivery_paused', 'task.delivery_paused', 't-archived', true],
    ['task.completed with running subagents', 'task.completed', 't-bg-running', true],
    ['stale task.delivery_paused after recovery to watching', 'task.delivery_paused', 't-recovered', true],
    ['still-paused task.delivery_paused wakes LLM', 'task.delivery_paused', 't-still-paused', false],
  ] as const)('filters non-actionable intermediate and archived local events (%s)', (_label, source, chatId, expected) => {
    const board: HostAgentStateBoard = {
      scope: { kind: 'device' },
      generatedAt: '2026-12-14T03:00:00.000Z',
      activeTasks: [
        {
          chatId: 't-bg-running',
          title: '子任务运行中',
          engine: 'agy',
          projectPath: '/workspace/starhive',
          turnState: 'idle',
          runningSubagents: 1,
          updatedAt: '2026-12-14T03:00:00.000Z',
        },
        {
          chatId: 't-recovered',
          title: '已恢复自动交付',
          engine: 'agy',
          projectPath: '/workspace/starhive',
          turnState: 'idle',
          deliveryPhase: 'watching',
          updatedAt: '2026-12-14T03:00:00.000Z',
        },
        {
          chatId: 't-still-paused',
          title: '仍处于暂停',
          engine: 'agy',
          projectPath: '/workspace/starhive',
          turnState: 'idle',
          deliveryPhase: 'paused',
          updatedAt: '2026-12-14T03:00:00.000Z',
        },
      ],
      pendingDecisions: [],
      enabledCronsCount: 0,
    }
    expect(
      shouldSuppressEventByAttentionGate(
        {
          scope: { kind: 'device' },
          source,
          chatId,
          summary: '状态事件',
          at: '2026-12-14T03:00:00.000Z',
        },
        board,
      ),
    ).toBe(expected)
  })

  it('drops delayed task.error for cleaned/closed orphan tasks without waking LLM', async () => {
    const root = makeRoot()
    const proj = '/workspace/app-orphan'
    const nowIso = '2026-12-15T01:00:00.000Z'

    // 1. 即使状态板快照滞后仍包含该 chatId，isLocalTaskActive 返回 false 时仍静默拦截
    const staleBoard: HostAgentStateBoard = {
      scope: { kind: 'device' },
      generatedAt: nowIso,
      activeTasks: [
        {
          chatId: '5t5cruyvevf0',
          title: '已清理孤儿任务',
          engine: 'agy',
          projectPath: proj,
          turnState: 'idle',
          updatedAt: nowIso,
        },
      ],
      pendingDecisions: [],
      enabledCronsCount: 0,
    }
    const suppressedReasons: string[] = []
    const gateRes = await evaluateEventBatchAttentionGate(
      [
        {
          scope: { kind: 'device' },
          source: 'task.error',
          chatId: '5t5cruyvevf0',
          projectPath: proj,
          summary: '任务发生延迟错误',
          at: nowIso,
        },
      ],
      staleBoard,
      undefined,
      {
        isLocalTaskActive: async () => false,
        onSuppressed: (_ev, reason) => suppressedReasons.push(reason),
      },
    )
    expect(gateRes.wakeEvents).toHaveLength(0)
    expect(gateRes.suppressedCount).toBe(1)
    expect(suppressedReasons).toEqual(['orphan_local_task_error'])

    // 2. 端到端验证：已关闭（closedAt）及已删除（无 meta）的本地孤儿任务 task.error 均不唤醒 LLM
    await ensureChatDir(root, 't-closed-orphan')
    await writeChatMeta(root, {
      chatId: 't-closed-orphan',
      engine: 'claude',
      cwd: proj,
      projectPath: proj,
      mode: 'bypassPermissions',
      kind: 'task',
      title: '已关闭任务',
      baseSeq: 0,
      configRev: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
      closedAt: nowIso,
      createdAt: nowIso,
      updatedAt: nowIso,
    })

    let llmCalls = 0
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => [proj],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      eventCoalesceWindowMs: 15,
      streamImpl: async () => {
        llmCalls += 1
        return {
          text: 'should-not-wake',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 0, outputTokens: 0 },
        }
      },
    })
    try {
      // 2a. chat.event 入口遇到 closedAt 任务直接丢弃
      manager.onChatEvent({
        chatId: 't-closed-orphan',
        seq: 1,
        event: { type: 'error', kind: 'engine', message: 'delayed error after close' },
      })
      // 2b. 直接入队已清理/不存在的孤儿任务 task.error 也不触发 LLM 唤醒
      manager.publishControlEvent({
        scope: { kind: 'device' },
        projectPath: proj,
        chatId: '5t5cruyvevf0',
        source: 'task.error',
        summary: '任务「孤儿」(5t5cruyvevf0) 发生错误：process exited',
        dedupeKey: 'err:5t5cruyvevf0:1',
        at: nowIso,
      })
      await new Promise(resolve => setTimeout(resolve, 120))
      expect(llmCalls).toBe(0)
      expect(manager.store.readAllTranscript('device:self')).toHaveLength(0)
    } finally {
      manager.stop()
    }
  })

  it.each([
    { label: 'notifyOn=silent 任务', chatId: 't-silent', extra: { notifyOn: 'silent' as const }, isMissionStage: false },
    { label: 'Cron 巡检任务', chatId: 't-cron', extra: { cronScout: true, cronActionMode: 'plan' as const }, isMissionStage: false },
    { label: 'Mission 阶段任务', chatId: 't-mission', extra: {}, isMissionStage: true },
  ])('keeps 0 LLM wakeups after pr_merged auto-archive for $label', async tc => {
    const root = makeRoot()
    const projectPath = '/workspace/starhive'
    await seedWorktreeTask(root, tc.chatId, projectPath, tc.label, tc.extra)
    const archivedCalls: string[] = []
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
        if (op === 'task.archive') {
          const cid = String(body.chatId)
          archivedCalls.push(cid)
          await markTaskArchivedOnDisk(root, cid)
          return { archived: true }
        }
        return {}
      }),
    } as unknown as ChatManager
    const streamImpl = vi.fn()
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => fakeChat,
      getMissionService: () => ({ isStageTask: (cid: string) => tc.isMissionStage && cid === tc.chatId }) as never,
      listManagedProjects: () => [projectPath],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      eventCoalesceWindowMs: 15,
      streamImpl,
    })
    try {
      manager.onTaskRemoteStatus(
        tc.chatId,
        makeRemote({
          pr: { ...makeRemote().pr!, number: 201, state: 'merged' },
          ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
          mergedIntoBase: true,
        }),
      )
      await vi.waitFor(() => expect(archivedCalls).toEqual([tc.chatId]), { timeout: 1_500, interval: 15 })
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(streamImpl).not.toHaveBeenCalled()
    } finally {
      manager.stop()
    }
  })

  it('wakes Bot on task.completed during CI/AutoMerge when notifyOn=every_turn and persists notifyOn via create_task / send_to_task', async () => {
    const root = makeRoot()
    const projectPath = '/workspace/starhive'
    await seedWorktreeTask(root, 't-every', projectPath, 'Dry-Run 阶段任务', { notifyOn: 'every_turn' })
    await writeTaskRemoteStatus(root, 't-every', makeRemote({ pr: { ...makeRemote().pr!, autoMergeEnabled: true } }))
    await writeTaskDeliveryState(root, 't-every', makeDelivery('watching', true))

    const streamImpl = vi.fn(async () => ({
      text: '已读取 Dry-Run 中间产出。',
      toolCalls: [],
      stopReason: 'end_turn' as const,
      usage: { inputTokens: 60, outputTokens: 15 },
    }))
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
        if (op === 'task.create') {
          await seedWorktreeTask(root, 't-created', projectPath, '新任务')
          return { chatId: 't-created', worktree: { branch: 'task/t-created' }, workspace: { mode: 'worktree' } }
        }
        return { ok: true, body }
      }),
    } as unknown as ChatManager
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => fakeChat,
      listManagedProjects: () => [projectPath],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      eventCoalesceWindowMs: 15,
      streamImpl,
    })
    try {
      // 1. every_turn 即使处于 CI/AutoMerge 也正常于 task.completed 唤醒 Bot
      manager.onChatEvent({ chatId: 't-every', seq: 1, event: { type: 'turn_state', state: 'idle' } })
      await vi.waitFor(() => expect(streamImpl).toHaveBeenCalledTimes(1), { timeout: 1_500, interval: 15 })

      // 2. create_task / send_to_task 工具暴露并持久化 notifyOn
      const backend = (manager as unknown as { buildToolsBackend(): HostToolsBackend }).buildToolsBackend()
      const tools = new Map(buildScopedControlTools({ kind: 'device' }, backend).map(t => [t.name, t]))
      const toolCtx = { hostId: 'device:self', scope: { kind: 'device' as const }, origin: 'user' as const, signal: new AbortController().signal }
      await tools.get('create_task')!.execute(
        { projectPath, title: '新任务', prompt: '干活', notifyOn: 'every_turn' },
        toolCtx,
      )
      expect((await readChatMeta(root, 't-created'))?.notifyOn).toBe('every_turn')
      await tools.get('send_to_task')!.execute(
        { chatId: 't-created', text: '改成静默', notifyOn: 'silent' },
        toolCtx,
      )
      expect((await readChatMeta(root, 't-created'))?.notifyOn).toBe('silent')
    } finally {
      manager.stop()
    }
  })

  it('emits a lightweight summary notification after auto-archiving a merged auto-repair task even if silentAutoArchive is set', async () => {
    const board: HostAgentStateBoard = {
      generatedAt: '2026-12-10T01:02:00.000Z',
      scope: { kind: 'device' },
      activeTasks: [
        {
          chatId: 't-repair',
          title: '自动修复 CI 失败',
          projectPath: '/workspace/starhive',
          engine: 'agy',
          turnState: 'idle',
          prState: 'merged',
          updatedAt: '2026-12-10T01:02:00.000Z',
        },
      ],
      pendingDecisions: [],
      enabledCronsCount: 0,
    }
    const gateRes = await evaluateEventBatchAttentionGate(
      [
        {
          scope: { kind: 'device' },
          source: 'task.pr_merged',
          chatId: 't-repair',
          taskTitle: '自动修复 CI 失败',
          prNumber: 205,
          autoRepairFlowId: 'flow_ci_guard',
          silentAutoArchive: true,
          summary: 'PR#205 已合并',
          at: '2026-12-10T01:02:00.000Z',
        },
      ],
      board,
      async () => ({ archived: true, silent: true }),
    )
    expect(gateRes.suppressedCount).toBe(0)
    expect(gateRes.wakeEvents).toHaveLength(1)
    expect(gateRes.wakeEvents[0]?.autoArchived).toBe(true)
    expect(gateRes.wakeEvents[0]?.summary).toContain('[自愈完成]')
    expect(gateRes.wakeEvents[0]?.summary).toContain('PR#205')
    expect(gateRes.wakeEvents[0]?.summary).toContain('flow_ci_guard')

    // 端到端 HostAgentManager：带 findingMeta.sourceFlowId 的 execute 任务在 PR 合并后自动归档并发送轻量摘要
    const root = makeRoot()
    const projectPath = '/workspace/starhive'
    await seedWorktreeTask(root, 't-repair-e2e', projectPath, '自愈修复类型错误', {
      taskIntent: 'execute',
      notifyOn: 'terminal',
      findingMeta: {
        fingerprint: 'bug:ts2339:src/a.ts',
        category: 'bug',
        severity: 'high',
        occurrenceCount: 1,
        sourceFlowId: 'flow_ci_guard',
      },
    })
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
        if (op === 'task.archive') {
          await markTaskArchivedOnDisk(root, String(body.chatId))
          return { archived: true }
        }
        return {}
      }),
    } as unknown as ChatManager
    const wakePrompts: string[] = []
    const streamImpl = vi.fn(async (_route: ResolvedHostLlmRoute, req: LlmStreamRequest) => {
      const last = req.messages[req.messages.length - 1]
      wakePrompts.push(last !== undefined && last.role === 'user' ? last.content : '')
      return {
        text: '已自动修复并合并 PR#205。',
        toolCalls: [],
        stopReason: 'end_turn' as const,
        usage: { inputTokens: 60, outputTokens: 15 },
      }
    })
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => fakeChat,
      listManagedProjects: () => [projectPath],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      eventCoalesceWindowMs: 15,
      streamImpl,
    })
    try {
      manager.onTaskRemoteStatus(
        't-repair-e2e',
        makeRemote({
          pr: { ...makeRemote().pr!, number: 205, state: 'merged' },
          ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
          mergedIntoBase: true,
        }),
      )
      await vi.waitFor(() => expect(streamImpl).toHaveBeenCalledTimes(1), { timeout: 1_500, interval: 15 })
      expect(wakePrompts[0]).toContain('[自愈完成]')
      expect(wakePrompts[0]).toContain('PR#205')
      expect(wakePrompts[0]).toContain('flow_ci_guard')
      await vi.waitFor(
        () => {
          const repairTranscript = manager.store.readTranscriptSinceSeq('device:self', 0)
          expect(
            repairTranscript.some(
              e => e.kind === 'assistant' && e.text.includes('已自动修复并合并 PR#205'),
            ),
          ).toBe(true)
        },
        { timeout: 1_500, interval: 15 },
      )
    } finally {
      manager.stop()
    }
  })

  it('exempts autoArchived task.pr_merged from orphan suppression while keeping orphan/silent suppression intact', () => {
    const emptyBoard: HostAgentStateBoard = {
      generatedAt: '2026-12-10T01:02:00.000Z',
      scope: { kind: 'device' },
      activeTasks: [],
      pendingDecisions: [],
      enabledCronsCount: 0,
    }
    const autoArchivedWake = {
      scope: { kind: 'device' as const },
      source: 'task.pr_merged' as const,
      chatId: 't-auto-archived',
      autoArchived: true,
      summary: '已自动安全归档合并任务',
      at: '2026-12-10T01:02:00.000Z',
    }
    const orphanMerged = {
      scope: { kind: 'device' as const },
      source: 'task.pr_merged' as const,
      chatId: 't-orphan',
      summary: '延迟到达的孤儿合并事件',
      at: '2026-12-10T01:02:00.000Z',
    }
    const silentAutoArchived = {
      ...autoArchivedWake,
      notifyOn: 'silent' as const,
    }
    expect(shouldSuppressEventByAttentionGate(autoArchivedWake, emptyBoard)).toBe(false)
    expect(areTriggerEventsStale([autoArchivedWake], emptyBoard)).toBe(false)
    expect(shouldSuppressEventByAttentionGate(orphanMerged, emptyBoard)).toBe(true)
    expect(areTriggerEventsStale([orphanMerged], emptyBoard)).toBe(true)
    expect(shouldSuppressEventByAttentionGate(silentAutoArchived, emptyBoard)).toBe(true)
  })
})
