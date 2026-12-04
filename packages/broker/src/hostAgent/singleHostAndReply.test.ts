import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { writeChatMeta } from '../chat/log.js'
import { CronScheduler } from '../cron/scheduler.js'
import { HostEventBus } from './eventBus.js'
import { HostAgentManager } from './manager.js'
import { runSingleHostMigrationIfNeeded } from './migration.js'
import { ProposalStore } from './proposalStore.js'
import {
  DEVICE_HOST_ID,
  DEVICE_HOST_SCOPE,
  HostAgentStore,
  hostDirNameForId,
  hostIdForScope,
} from './store.js'
import type { LlmStreamRequest, LlmStreamResponse } from './types.js'

const MOCK_ROUTE: ResolvedHostLlmRoute = {
  providerId: 'magpie',
  providerName: 'Magpie',
  model: 'claude-sonnet',
  protocol: 'anthropic-messages',
  endpointUrl: 'http://127.0.0.1:9999',
  apiKey: 'test-key',
}

const tempRoots: string[] = []
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-single-host-'))
  tempRoots.push(dir)
  return dir
}

async function writeTaskMeta(
  root: string,
  chatId: string,
  projectPath: string,
  title: string,
  extra?: { archived?: boolean; closedAt?: string },
): Promise<void> {
  mkdirSync(join(root, 'state', 'chats', chatId), { recursive: true })
  await writeChatMeta(root, {
    chatId,
    kind: 'task',
    engine: 'claude',
    mode: 'default',
    cwd: projectPath,
    projectPath,
    title,
    worktree: { path: `${projectPath}-wt`, managed: true, branch: `fix/${chatId}`, baseBranch: 'main' },
    configRev: 1,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    createdAt: '2026-02-01T00:00:00.000Z',
    updatedAt: '2026-02-01T00:00:00.000Z',
    ...(extra?.archived !== undefined ? { archived: extra.archived } : {}),
    ...(extra?.closedAt !== undefined ? { closedAt: extra.closedAt } : {}),
  })
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

describe('Single-Host Agent: migration, layered memory, anti-storm, reply & confirmations', () => {
  it('migrates legacy project proposals, dismissed fingerprints, memories, and digests idempotently while keeping transcripts readable', async () => {
    const root = makeRoot()
    const projA = '/workspace/alpha'
    const projScope = { kind: 'project' as const, projectPath: projA }
    const legacyHostId = hostIdForScope(projScope)
    const legacyHostDir = join(root, 'state', 'host-agents', hostDirNameForId(legacyHostId))
    const legacyPropDir = join(root, 'state', 'proposals', hostDirNameForId(legacyHostId))
    mkdirSync(legacyHostDir, { recursive: true })
    mkdirSync(legacyPropDir, { recursive: true })

    writeFileSync(
      join(legacyHostDir, 'meta.json'),
      JSON.stringify({
        hostId: legacyHostId,
        scope: projScope,
        title: 'alpha · Host Agent',
        modelSelection: {},
        lastSeq: 1,
        compression: {
          estimatedTokens: 0,
          softBudgetTokens: 14000,
          hardBudgetTokens: 24000,
          compressedSpans: 0,
          prunedToolResults: 0,
          archiveDigestCount: 0,
          memoryBytes: 12,
        },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
    )
    writeFileSync(join(legacyHostDir, 'memory.md'), '# Alpha 规范\n严禁直接改 main 分支\n')
    writeFileSync(
      join(legacyHostDir, 'transcript.jsonl'),
      `${JSON.stringify({
        seq: 1,
        at: '2026-01-01T00:00:01.000Z',
        kind: 'user',
        text: '早期决定采用 Redis 分布式锁',
      })}\n`,
    )
    writeFileSync(
      join(legacyHostDir, 'archive-digest.jsonl'),
      `${JSON.stringify({
        at: '2026-01-02T00:00:00.000Z',
        kind: 'task',
        refId: 'task-old-1',
        line: '已合并认证模块重构',
      })}\n`,
    )
    writeFileSync(
      join(legacyPropDir, 'proposals.json'),
      JSON.stringify([
        {
          id: 'prop-legacy1',
          hostId: legacyHostId,
          scope: projScope,
          status: 'pending',
          title: '旧项目遗留提案',
          category: 'security',
          severity: 'high',
          fingerprint: 'sec:legacy-token',
          summary: '修复 token 校验',
          context: 'ctx',
          proposedPlan: 'plan',
          affectedFiles: ['src/auth.ts'],
          createdAt: '2026-01-03T00:00:00.000Z',
          updatedAt: '2026-01-03T00:00:00.000Z',
        },
      ]),
    )
    writeFileSync(
      join(legacyPropDir, 'dismissed.json'),
      JSON.stringify([
        {
          fingerprint: 'style:legacy-lint',
          title: '忽略样式建议',
          dismissedAt: '2026-01-03T00:00:00.000Z',
        },
      ]),
    )

    const store = new HostAgentStore(root)
    const proposals = new ProposalStore(root)
    const first = runSingleHostMigrationIfNeeded({
      store,
      proposals,
      nowIso: '2026-02-01T00:00:00.000Z',
    })
    expect(first.alreadyMigrated).toBe(false)
    expect(first.migratedProjectMemories).toBe(1)
    expect(first.migratedProposals).toBe(1)
    expect(first.migratedDismissed).toBe(1)
    expect(first.migratedArchiveDigests).toBe(1)

    // 幂等性验证：二次调用直接跳过
    const second = runSingleHostMigrationIfNeeded({
      store,
      proposals,
      nowIso: '2026-02-01T00:01:00.000Z',
    })
    expect(second.alreadyMigrated).toBe(true)

    expect(store.readProjectMemory(projA)).toContain('严禁直接改 main 分支')
    expect(proposals.list(DEVICE_HOST_ID)).toHaveLength(1)
    expect(proposals.list(DEVICE_HOST_ID)[0]?.id).toBe('prop-legacy1')
    expect(proposals.isDismissed(legacyHostId, 'style:legacy-lint')).toBe(true)
    expect(store.readArchiveDigests(DEVICE_HOST_ID)[0]?.line).toContain('[alpha]')
    expect(store.readLegacyProjectTranscripts(projA)[0]?.entries[0]?.kind).toBe('user')
  })

  it('supports layered memory, combined Cron Scout memory, and full device-wide cron management', async () => {
    const root = makeRoot()
    const projA = '/workspace/alpha'
    const projB = '/workspace/beta'
    let capturedScoutMemory = ''
    let managerRef: HostAgentManager | null = null

    const cron = new CronScheduler({
      brokerRoot: root,
      getChat: () => null,
      getHostAgent: () => managerRef,
      isManagedProject: p => p === projA || p === projB,
      gateImpl: async () => ({ pass: true, reason: 'ok' }),
      scoutImpl: async input => {
        capturedScoutMemory = input.memory
        return {
          scoutChatId: 'scout-1',
          summary: '巡检无异常',
          proposals: [],
          timedOut: false,
          aborted: false,
        }
      },
    })

    const manager = new HostAgentManager({
      brokerRoot: root,
      hostname: 'devbox',
      getChat: () => null,
      listManagedProjects: () => [projA, projB],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      getCronBridge: () => cron,
      streamImpl: async () => ({
        text: 'ok',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5 },
      }),
    })
    managerRef = manager

    await manager.configureAgent({
      scope: DEVICE_HOST_SCOPE,
      memory: '全局红线：所有回复使用中文',
    })
    await manager.configureAgent({
      scope: DEVICE_HOST_SCOPE,
      memoryTarget: { kind: 'project', projectPath: projA },
      memory: 'Alpha 红线：禁止引入循环依赖',
    })

    const got = await manager.getAgent(DEVICE_HOST_SCOPE)
    expect(got.memory).toContain('所有回复使用中文')
    expect(got.projectMemories?.[projA]).toContain('禁止引入循环依赖')

    // 设备级调用方可以直接创建并运行项目级 Cron
    const job = cron.upsert(
      {
        scope: { kind: 'project', projectPath: projA },
        name: 'Alpha 夜间架构巡检',
        enabled: true,
        trigger: { kind: 'schedule', expr: '0 3 * * *' },
        action: { mode: 'report_only', engine: 'claude', promptTemplate: '检查循环依赖' },
      },
      DEVICE_HOST_SCOPE,
    )
    expect(cron.list(DEVICE_HOST_SCOPE).jobs).toHaveLength(1)
    expect((await manager.listAgents()).agents[0]?.enabledCronsCount).toBe(1)

    await cron.runNow(job.id, DEVICE_HOST_SCOPE)
    expect(capturedScoutMemory).toContain('所有回复使用中文')
    expect(capturedScoutMemory).toContain('禁止引入循环依赖')

    manager.stop()
    await cron.stop()
  })

  it('implements 4-layer anti-storm coalescing: priority folding, in-flight batching, and circuit breaker', async () => {
    const flushed: Array<{ count: number; sources: string[]; circuitBrokenOnly?: boolean }> = []
    let busy = true
    let clock = 1_000_000

    const bus = new HostEventBus({
      coalesceWindowMs: 20,
      circuitBreakerWindowMs: 60_000,
      circuitBreakerThreshold: 3,
      circuitBreakerCooldownMs: 60_000,
      isBusy: () => busy,
      now: () => clock,
      onFlush: batch => {
        flushed.push({
          count: batch.events.length,
          sources: batch.events.map(e => e.source),
          ...(batch.circuitBrokenOnly ? { circuitBrokenOnly: true } : {}),
        })
      },
    })

    // Host 运行中时，同一任务连续产出 completed 与 decision_needed，应合批且保留最高优先级
    bus.publish({
      scope: DEVICE_HOST_SCOPE,
      projectPath: '/workspace/a',
      chatId: 't-1',
      source: 'task.completed',
      summary: 't-1 done',
      at: '2026-01-01T00:00:00.000Z',
    })
    bus.publish({
      scope: DEVICE_HOST_SCOPE,
      projectPath: '/workspace/a',
      chatId: 't-1',
      source: 'task.decision_needed',
      summary: 't-1 needs approval',
      at: '2026-01-01T00:00:01.000Z',
    })
    expect(flushed).toHaveLength(0)

    busy = false
    bus.notifyIdle(DEVICE_HOST_ID)
    expect(flushed).toHaveLength(1)
    expect(flushed[0]?.count).toBe(1)
    expect(flushed[0]?.sources).toEqual(['task.decision_needed'])

    // 同一任务短时间高频报错触发熔断冷却
    for (let i = 0; i < 4; i += 1) {
      clock += 1_000
      bus.publish({
        scope: DEVICE_HOST_SCOPE,
        projectPath: '/workspace/a',
        chatId: 't-loop',
        source: 'task.error',
        summary: `loop err ${i}`,
        dedupeKey: `err:${i}`,
        at: '2026-01-01T00:01:00.000Z',
      })
      bus.flushNow(DEVICE_HOST_ID)
    }
    expect(flushed.some(item => item.circuitBrokenOnly === true)).toBe(true)
    bus.stop()
  })

  it('uses opt-in confirmations on task.completed: no auto card, explicit registration binds reportSeq, then auto-resolves on reply or dismiss', async () => {
    const root = makeRoot()
    const projA = '/workspace/alpha'
    const chatId = 'task-auth-1'
    await writeTaskMeta(root, chatId, projA, '修复登录竞态')

    const capturedPayloads: string[] = []
    let registerOnNextEvent = false
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => [projA],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      eventCoalesceWindowMs: 15,
      streamImpl: async (_route, req: LlmStreamRequest): Promise<LlmStreamResponse> => {
        const last = req.messages[req.messages.length - 1]
        if (last?.role === 'user' && typeof last.content === 'string') {
          capturedPayloads.push(last.content)
          if (registerOnNextEvent && last.content.includes('【后台聚合事件通知】')) {
            registerOnNextEvent = false
            const input = {
              chatId,
              state: 'awaiting_confirmation',
              category: 'review_result',
              summary: '登录竞态最终修复完成，请验收后确认是否合并 PR',
            }
            return {
              text: '',
              toolCalls: [
                {
                  callId: 'conf-1',
                  name: 'set_task_confirmation_state',
                  input,
                  rawInputJson: JSON.stringify(input),
                },
              ],
              stopReason: 'tool_use',
              usage: { inputTokens: 50, outputTokens: 10 },
            }
          }
        }
        return {
          text: '登录竞态修复已完成，请确认是否发起 PR 合并。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 100, outputTokens: 20 },
        }
      },
    })

    // 1. 子任务阶段性完成：Host 未显式登记时，不再自动挂「待验收」卡片
    manager.onChatEvent({ chatId, seq: 5, event: { type: 'turn_state', state: 'idle' } })
    await vi.waitFor(
      async () => {
        expect(capturedPayloads.some(p => p.includes('显式登记制'))).toBe(true)
        const stage = await manager.getAgent(DEVICE_HOST_SCOPE)
        expect(stage.summary.turnState).toBe('idle')
        expect(stage.board.pendingTaskConfirmations ?? []).toHaveLength(0)
      },
      { timeout: 5000 },
    )

    // 2. Host 判断确需用户验收时显式登记：使用 Host 摘要而非原始事件文本，并绑定 reportSeq / relatedTasks
    registerOnNextEvent = true
    manager.onChatEvent({ chatId, seq: 9, event: { type: 'turn_state', state: 'idle' } })
    await vi.waitFor(
      async () => {
        const cur = await manager.getAgent(DEVICE_HOST_SCOPE)
        expect(cur.summary.turnState).toBe('idle')
        expect(cur.board.pendingTaskConfirmations).toHaveLength(1)
        expect(cur.board.pendingTaskConfirmations![0]!.reportSeq).toBeTypeOf('number')
      },
      { timeout: 5000 },
    )

    const afterEvt = await manager.getAgent(DEVICE_HOST_SCOPE)
    expect(afterEvt.board.pendingTaskConfirmations).toHaveLength(1)
    const conf = afterEvt.board.pendingTaskConfirmations![0]!
    expect(conf.taskRef.chatId).toBe(chatId)
    expect(conf.category).toBe('review_result')
    expect(conf.state).toBe('pending')
    expect(conf.summary).toBe('登录竞态最终修复完成，请验收后确认是否合并 PR')
    expect(conf.reportSeq).toBeTypeOf('number')

    const hist = await manager.getHistory(DEVICE_HOST_SCOPE)
    const reportEntry = hist.entries.find(e => e.seq === conf.reportSeq)
    expect(reportEntry?.kind).toBe('assistant')
    if (reportEntry?.kind === 'assistant') {
      expect(reportEntry.relatedTasks?.some(t => t.chatId === chatId)).toBe(true)
    }

    // 3. 用户引用该汇报并关联目标 Task 发起回复：注入原汇报全文 + Task 快照，且完成后自动消解 pending
    const replyRes = await manager.sendUserMessageAndWait(
      DEVICE_HOST_SCOPE,
      '可以，继续发起 PR',
      undefined,
      undefined,
      {
        replyToSeq: conf.reportSeq!,
        quotedExcerpt: '登录竞态修复已完成',
        quotedRole: 'assistant',
        taskRef: conf.taskRef,
        confirmationId: conf.id,
      },
    )
    expect(replyRes.ok).toBe(true)
    const replyPrompt = capturedPayloads[capturedPayloads.length - 1] ?? ''
    expect(replyPrompt).toContain('【用户引用回复上下文】')
    expect(replyPrompt).toContain('登录竞态修复已完成，请确认是否发起 PR 合并。')
    expect(replyPrompt).toContain(chatId)

    const afterReply = await manager.getAgent(DEVICE_HOST_SCOPE)
    expect(afterReply.board.pendingTaskConfirmations).toHaveLength(0)

    // 4. aroundSeq 定位历史分页与手动 dismissConfirmation RPC（前端「已阅」按钮）
    const around = await manager.getHistory(DEVICE_HOST_SCOPE, {
      aroundSeq: conf.reportSeq!,
      limit: 4,
    })
    expect(around.entries.some(e => e.seq === conf.reportSeq)).toBe(true)

    manager.confirmations.upsertPending(
      { taskRef: conf.taskRef, category: 'pr_merge', summary: 'PR 待确认合并' },
      '2026-02-01T00:05:00.000Z',
    )
    const dismissed = await manager.dismissConfirmation(chatId)
    expect(dismissed.dismissed).toBe(true)
    expect((await manager.getAgent(DEVICE_HOST_SCOPE)).board.pendingTaskConfirmations).toHaveLength(0)
    expect((await manager.dismissConfirmation(chatId)).dismissed).toBe(false)

    manager.stop()
  })

  it('keeps auto fallback registration for high-signal non-completion events', async () => {
    const root = makeRoot()
    const projA = '/workspace/alpha'
    const chatId = 'task-err-1'
    await writeTaskMeta(root, chatId, projA, '修复构建脚本')

    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => [projA],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      eventCoalesceWindowMs: 15,
      streamImpl: async () => ({
        text: '子任务报错，请关注。',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 5 },
      }),
    })

    manager.onChatEvent({ chatId, seq: 3, event: { type: 'error', kind: 'engine', message: 'build failed' } })
    await vi.waitFor(
      async () => {
        const board = (await manager.getAgent(DEVICE_HOST_SCOPE)).board
        expect(board.pendingTaskConfirmations).toHaveLength(1)
        expect(board.pendingTaskConfirmations![0]!.category).toBe('ci_or_error')
      },
      { timeout: 5000 },
    )

    manager.stop()
  })

  it('clears stale review_result when the task enters running again, without touching other categories', async () => {
    const root = makeRoot()
    const projA = '/workspace/alpha'
    const chatId = 'task-run-1'
    const otherChatId = 'task-run-2'
    await writeTaskMeta(root, chatId, projA, '重构缓存层')
    await writeTaskMeta(root, otherChatId, projA, '修复 CI')

    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => [projA],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
    })
    const ref = (id: string, title: string) => ({ chatId: id, title, projectPath: projA })
    manager.confirmations.upsertPending(
      { taskRef: ref(chatId, '重构缓存层'), category: 'review_result', summary: '请验收缓存层重构' },
      '2026-02-01T00:00:00.000Z',
    )
    manager.confirmations.upsertPending(
      { taskRef: ref(otherChatId, '修复 CI'), category: 'ci_or_error', summary: 'CI 失败待处理' },
      '2026-02-01T00:00:00.000Z',
    )

    manager.onChatEvent({ chatId, seq: 10, event: { type: 'turn_state', state: 'running' } })
    manager.onChatEvent({ chatId: otherChatId, seq: 11, event: { type: 'turn_state', state: 'running' } })
    await vi.waitFor(
      () => {
        expect(manager.confirmations.getByChatId(chatId)?.state).toBe('resolved')
        expect(manager.confirmations.getByChatId(otherChatId)?.state).toBe('pending')
      },
      { timeout: 5000 },
    )

    // 状态机层面：decision_needed 等非 review_result 类别不会被 running 清除
    manager.confirmations.upsertPending(
      { taskRef: ref(chatId, '重构缓存层'), category: 'decision_needed', summary: '待审批：Bash' },
      '2026-02-01T00:01:00.000Z',
    )
    expect(
      manager.confirmations.resolveIfCategory(chatId, ['review_result'], '2026-02-01T00:02:00.000Z'),
    ).toBe(false)
    expect(manager.confirmations.getByChatId(chatId)?.state).toBe('pending')

    manager.stop()
  })

  it('omits archived tasks from assistant relatedTasks while preserving active or archive-blocked tasks', async () => {
    const root = makeRoot()
    const projA = '/workspace/alpha'
    const archiveTarget = '9jeg9z3kjjvr'
    const activeSibling = 'task-active-2'
    const alreadyArchived = 'task-old-arch'
    await writeTaskMeta(root, archiveTarget, projA, '待归档任务')
    await writeTaskMeta(root, activeSibling, projA, '进行中兄弟任务')
    await writeTaskMeta(root, alreadyArchived, projA, '历史已归档任务', { archived: true })

    let archiveShouldFail = false
    let stepMode: 'archive_and_sibling' | 'archive_blocked' | 'inspect_old' = 'archive_and_sibling'
    let roundInTurn = 0
    const fakeChat = {
      dispatch: async (op: string, body: Record<string, unknown>) => {
        if (op === 'task.archive') {
          if (archiveShouldFail) {
            return { archived: false, blocked: { reason: 'PR 尚未合并' } }
          }
          await writeTaskMeta(root, String(body.chatId), projA, '待归档任务', { archived: true })
          return { archived: true }
        }
        return { ok: true }
      },
    }

    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => fakeChat as unknown as never,
      listManagedProjects: () => [projA],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      streamImpl: async (): Promise<LlmStreamResponse> => {
        roundInTurn += 1
        if (roundInTurn === 1) {
          if (stepMode === 'archive_and_sibling') {
            return {
              text: '',
              toolCalls: [
                {
                  callId: 'arch-ok',
                  name: 'archive_task',
                  input: { chatId: archiveTarget, force: false },
                  rawInputJson: JSON.stringify({ chatId: archiveTarget, force: false }),
                },
                {
                  callId: 'detail-sibling',
                  name: 'get_task_detail',
                  input: { chatId: activeSibling },
                  rawInputJson: JSON.stringify({ chatId: activeSibling }),
                },
              ],
              stopReason: 'tool_use',
              usage: { inputTokens: 20, outputTokens: 10 },
            }
          }
          if (stepMode === 'archive_blocked') {
            return {
              text: '',
              toolCalls: [
                {
                  callId: 'arch-blk',
                  name: 'archive_task',
                  input: { chatId: activeSibling, force: false },
                  rawInputJson: JSON.stringify({ chatId: activeSibling, force: false }),
                },
              ],
              stopReason: 'tool_use',
              usage: { inputTokens: 20, outputTokens: 10 },
            }
          }
          return {
            text: '',
            toolCalls: [
              {
                callId: 'detail-old',
                name: 'get_task_detail',
                input: { chatId: alreadyArchived },
                rawInputJson: JSON.stringify({ chatId: alreadyArchived }),
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 20, outputTokens: 10 },
          }
        }
        return {
          text: '操作完成。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 30, outputTokens: 10 },
        }
      },
    })

    // 1. 引用待归档任务发起归档，并顺带查看活跃兄弟任务：relatedTasks 应排除 archiveTarget，保留 activeSibling
    roundInTurn = 0
    stepMode = 'archive_and_sibling'
    await manager.sendUserMessageAndWait(DEVICE_HOST_SCOPE, '归档这个任务', undefined, undefined, {
      replyToSeq: 1,
      quotedExcerpt: 'PR 已合并',
      quotedRole: 'assistant',
      taskRef: { chatId: archiveTarget, title: '待归档任务', projectPath: projA },
    })
    let hist = await manager.getHistory(DEVICE_HOST_SCOPE)
    let lastAssistant = [...hist.entries].reverse().find(e => e.kind === 'assistant')
    expect(lastAssistant?.kind).toBe('assistant')
    if (lastAssistant?.kind === 'assistant') {
      expect(lastAssistant.relatedTasks?.map(t => t.chatId)).toEqual([activeSibling])
    }

    // 2. archive_task 被门禁拦截（失败）时，活跃任务仍保留在 relatedTasks 中
    roundInTurn = 0
    archiveShouldFail = true
    stepMode = 'archive_blocked'
    await manager.sendUserMessageAndWait(DEVICE_HOST_SCOPE, '尝试归档兄弟任务')
    hist = await manager.getHistory(DEVICE_HOST_SCOPE)
    lastAssistant = [...hist.entries].reverse().find(e => e.kind === 'assistant')
    if (lastAssistant?.kind === 'assistant') {
      expect(lastAssistant.relatedTasks?.map(t => t.chatId)).toEqual([activeSibling])
    }

    // 3. 查询早已归档的历史任务详情时，不会将该已归档任务写入 relatedTasks
    roundInTurn = 0
    stepMode = 'inspect_old'
    await manager.sendUserMessageAndWait(DEVICE_HOST_SCOPE, '查一下旧任务的详情')
    hist = await manager.getHistory(DEVICE_HOST_SCOPE)
    lastAssistant = [...hist.entries].reverse().find(e => e.kind === 'assistant')
    if (lastAssistant?.kind === 'assistant') {
      expect(lastAssistant.relatedTasks).toBeUndefined()
    }

    manager.stop()
  })
})
