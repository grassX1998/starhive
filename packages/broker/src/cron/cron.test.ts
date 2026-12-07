import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import type { ChatManager } from '../chat/manager.js'
import { HostAgentManager } from '../hostAgent/manager.js'
import { computeNextRunAt, parseCronExpression } from './parser.js'
import { CronScheduler } from './scheduler.js'
import { buildScoutPrompt, extractProposalsFromText, runScoutSubtask } from './scoutRunner.js'

const tempDirs: string[] = []
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-cron-r4-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const MOCK_ROUTE: ResolvedHostLlmRoute = {
  providerId: 'magpie',
  providerName: 'magpie',
  model: 'group/main',
  protocol: 'anthropic-messages',
  endpointUrl: 'https://magpie.example/v1/messages',
  apiKey: 'sk-test-magpie',
}

describe('Cron parser, scoutRunner and CronScheduler (Round 4)', () => {
  it('parses standard 5-field cron expressions and computes next run accurately in timezone', () => {
    const parsed = parseCronExpression('0 3 * * 1-5')
    expect(parsed.minutes.has(0)).toBe(true)
    expect(parsed.hours.has(3)).toBe(true)
    expect(parsed.daysOfWeek.has(1)).toBe(true)
    expect(parsed.daysOfWeek.has(0)).toBe(false)

    // 2026-12-02 02:30 UTC+8 → 2026-12-01T18:30:00Z, next 03:00 Asia/Shanghai is 2026-12-01T19:00:00Z
    const next = computeNextRunAt('0 3 * * *', new Date('2026-12-01T18:30:00.000Z'), 'Asia/Shanghai')
    expect(next).toBe('2026-12-01T19:00:00.000Z')

    expect(() => parseCronExpression('invalid cron')).toThrow()
    expect(() => parseCronExpression('/5 * * * *')).toThrow()
    expect(() => parseCronExpression('-5 * * * *')).toThrow()
    expect(() => parseCronExpression('1e1 * * * *')).toThrow()
    expect(computeNextRunAt('0 0 29 2 *', new Date('2026-12-02T00:00:00.000Z'), 'UTC')).toBe(
      '2028-02-29T00:00:00.000Z',
    )
    expect(() => computeNextRunAt('0 3 * * *', new Date(), 'Invalid/Zone')).toThrow()
  })

  it('extracts structured proposals from scout fenced JSON and builds prompt with dismissed fingerprints', () => {
    const rawText = [
      '巡检完成，发现 1 个高危问题：',
      '```json-proposals',
      JSON.stringify([
        {
          title: '修复空指针崩溃',
          category: 'bug',
          severity: 'high',
          fingerprint: 'bug:npe:src/foo.ts',
          summary: 'foo.ts L12 未判空',
          context: '当 header 缺失时直接读 .trim()',
          proposedPlan: '增加空值守卫并补单测',
          affectedFiles: ['src/foo.ts'],
          verificationPlan: '运行 vitest',
          suggestedEngine: 'claude',
        },
      ]),
      '```',
    ].join('\n')

    const extracted = extractProposalsFromText(rawText)
    expect(extracted).toHaveLength(1)
    expect(extracted[0]?.fingerprint).toBe('bug:npe:src/foo.ts')

    const prompt = buildScoutPrompt({
      job: {
        id: 'cron-1',
        scope: { kind: 'project', projectPath: '/repo/demo' },
        name: '凌晨巡检',
        enabled: true,
        trigger: { kind: 'schedule', expr: '0 3 * * *' },
        action: { mode: 'proposal', engine: 'claude', promptTemplate: '检查并发竞态' },
        guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 600_000 },
        createdAt: '2026-12-02T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:00.000Z',
        consecutiveFailures: 0,
      },
      gate: { pass: true, reason: 'changed', recentChanges: 'abc123 fix auth' },
      memory: '严禁自动合并 PR',
      dismissed: [
        {
          fingerprint: 'refactor:old',
          title: '旧重构',
          reason: '暂不动',
          dismissedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    })
    expect(prompt).toContain('严禁修改任何代码')
    expect(prompt).toContain('refactor:old')
    expect(prompt).toContain('严禁自动合并 PR')
  })

  it('always archives temporary scout Worktree even when scout fails or aborts', async () => {
    const root = makeRoot()
    const ops: Array<{ op: string; body: unknown }> = []
    const fakeChat: ChatManager = {
      start: async () => undefined,
      stop: async () => undefined,
      onAgentConfigApplied: () => undefined,
      hasRunningChatInCheckout: async () => false,
      syncWorktreeBranch: async () => undefined,
      dispatch: async (op, body) => {
        ops.push({ op, body })
        if (op === 'task.create') return { chatId: 'scout-temp-1' }
        return { ok: true }
      },
    }
    const ctrl = new AbortController()
    ctrl.abort()

    const res = await runScoutSubtask({
      brokerRoot: root,
      job: {
        id: 'cron-abort',
        scope: { kind: 'project', projectPath: '/repo/demo' },
        name: '中止清理测试',
        enabled: true,
        trigger: { kind: 'schedule', expr: '0 3 * * *' },
        action: { mode: 'proposal', engine: 'claude', promptTemplate: '检查' },
        guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 60_000 },
        createdAt: '2026-12-02T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:00.000Z',
        consecutiveFailures: 0,
      },
      gate: { pass: true, reason: 'ok' },
      memory: '',
      dismissed: [],
      chat: fakeChat,
      pollIntervalMs: 10,
      signal: ctrl.signal,
    })

    expect(res.aborted).toBe(true)
    expect(res.timedOut).toBe(false)
    expect(
      ops.some(
        item =>
          item.op === 'task.archive' &&
          (item.body as { chatId?: string; force?: boolean }).chatId === 'scout-temp-1' &&
          (item.body as { force?: boolean }).force === true,
      ),
    ).toBe(true)
  })

  it('runs end-to-end Cron -> Gate skip -> Scout -> Proposal -> HostAgent -> circuit breaker on failures', async () => {
    const root = makeRoot()
    const projectScope = { kind: 'project' as const, projectPath: '/repo/alpha' }
    let schedulerRef: CronScheduler | null = null
    let hostWoken = 0

    const dispatchedTasks: string[] = []
    const fakeChat: ChatManager = {
      start: async () => undefined,
      stop: async () => undefined,
      onAgentConfigApplied: () => undefined,
      hasRunningChatInCheckout: async () => false,
      syncWorktreeBranch: async () => undefined,
      dispatch: async op => {
        if (op === 'task.create') {
          const id = `exec-task-${dispatchedTasks.length + 1}`
          dispatchedTasks.push(id)
          return { chatId: id, worktree: { path: '/tmp/wt', branch: 'task/fix', baseBranch: 'main' } }
        }
        return { ok: true }
      },
    }

    const hostAgent = new HostAgentManager({
      brokerRoot: root,
      getChat: () => fakeChat,
      listManagedProjects: () => ['/repo/alpha'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      getCronBridge: () => schedulerRef,
      eventCoalesceWindowMs: 20,
      streamImpl: async () => {
        hostWoken += 1
        return {
          text: '已收到新巡检提案，请审阅后确认执行。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 100, outputTokens: 20 },
        }
      },
    })

    let gateShouldPass = false
    let scoutShouldFail = false

    const scheduler = new CronScheduler({
      brokerRoot: root,
      getChat: () => fakeChat,
      getHostAgent: () => hostAgent,
      gateImpl: async () =>
        gateShouldPass
          ? { pass: true, reason: 'HEAD changed', headSha: 'sha-2' }
          : { pass: false, reason: '无代码变更，跳过（0 Token）', headSha: 'sha-1' },
      scoutImpl: async () => {
        if (scoutShouldFail) throw new Error('模拟上游引擎崩溃')
        return {
          scoutChatId: 'scout-1',
          summary: '发现 1 条架构问题',
          timedOut: false,
          aborted: false,
          proposals: [
            {
              title: '修复任务队列泄漏',
              category: 'architecture',
              severity: 'high',
              fingerprint: 'arch:queue-leak',
              summary: '异常分支未释放队列锁',
              context: 'queue.ts L55 缺少 finally',
              proposedPlan: '改为 try/finally 释放锁',
              affectedFiles: ['src/queue.ts'],
              verificationPlan: '运行队列单测',
              suggestedEngine: 'claude',
            },
          ],
        }
      },
    })
    schedulerRef = scheduler

    const job = scheduler.upsert({
      scope: projectScope,
      name: '每日凌晨巡检',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 3 * * *', timezone: 'Asia/Shanghai' },
      gate: { requireGitChangesSinceLastRun: true },
      action: { mode: 'proposal', engine: 'claude', promptTemplate: '检查架构与 Bug' },
      guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 60_000 },
    })

    // 1. 无变更时确定性跳过（0 Token，不产 Proposal）
    const skipRun = await scheduler.executeJob(job, 'schedule')
    expect(skipRun.status).toBe('skipped')
    expect(hostAgent.listProposals(projectScope).proposals).toHaveLength(0)

    // 2. 有变更时产出 Proposal → 唤醒 HostAgent → 用户确认后派发执行 Task
    gateShouldPass = true
    const scoutRun = await scheduler.executeJob(job, 'schedule')
    expect(scoutRun.status).toBe('scouted')
    expect(scoutRun.proposalIds).toHaveLength(1)

    await vi.waitFor(
      () => {
        expect(hostWoken).toBeGreaterThanOrEqual(1)
      },
      { timeout: 5_000, interval: 20 },
    )

    const proposals = hostAgent.listProposals(projectScope, 'pending').proposals
    expect(proposals).toHaveLength(1)
    const approved = await hostAgent.approveProposal({
      scope: projectScope,
      proposalId: proposals[0]!.id,
      userNote: '按方案做，顺便加压测',
    })
    expect(approved.taskChatId).toBe('exec-task-1')

    // 3. 连续失败达到 maxConsecutiveFailures(2) 时自动熔断暂停 Job
    scoutShouldFail = true
    const fail1 = await scheduler.executeJob(scheduler.get(job.id)!, 'schedule')
    expect(fail1.status).toBe('failed')
    expect(scheduler.get(job.id)?.enabled).toBe(true)

    const fail2 = await scheduler.executeJob(scheduler.get(job.id)!, 'schedule')
    expect(fail2.status).toBe('failed')
    expect(scheduler.get(job.id)?.enabled).toBe(false)
    expect(scheduler.get(job.id)?.pausedReason).toContain('连续失败 2 次')

    // 4. 跨作用域 delete 拒绝且不误杀
    expect(() =>
      scheduler.delete(job.id, { kind: 'project', projectPath: '/repo/other' }),
    ).toThrow(/权限拒绝/)
    expect(scheduler.get(job.id)).not.toBeNull()

    await scheduler.stop()
    hostAgent.stop()
  })
})
