import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { CronJob, HostAgentScope } from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { chatPaths, writeChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { HostAgentManager } from '../hostAgent/manager.js'
import {
  buildSanitizedGateEnv,
  parseSafeRemoteRef,
  resolveGitBaseline,
  runCronGate,
} from './gateRunner.js'
import { computeNextRunAt, parseCronExpression } from './parser.js'
import { CronScheduler } from './scheduler.js'
import {
  MAX_PROMPT_DISMISSED_FINGERPRINTS,
  buildScoutPrompt,
  defaultModeForEngine,
  detectBaseRef,
  extractFindingsFromText,
  runScoutSubtask,
} from './scoutRunner.js'
import { CronStore } from './store.js'

const tempDirs: string[] = []
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-cron-test-'))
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

function makeFakeChat(dispatch: ChatManager['dispatch']): ChatManager {
  return {
    start: async () => undefined,
    stop: async () => undefined,
    onAgentConfigApplied: () => undefined,
    hasRunningChatInCheckout: async () => false,
    syncWorktreeBranch: async () => undefined,
    dispatch,
  }
}

function makeCronJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'cron-1',
    scope: { kind: 'project', projectPath: '/repo/demo' },
    name: '凌晨巡检',
    enabled: true,
    trigger: { kind: 'schedule', expr: '0 3 * * *' },
    action: { mode: 'plan', engine: 'claude', promptTemplate: '检查并发竞态' },
    guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 60_000 },
    createdAt: '2026-12-02T00:00:00.000Z',
    updatedAt: '2026-12-02T00:00:00.000Z',
    consecutiveFailures: 0,
    ...overrides,
  }
}

function writeFakeChatFiles(
  brokerRoot: string,
  chatId: string,
  events: Array<{ seq: number; event: Record<string, unknown> }>,
): void {
  const paths = chatPaths(brokerRoot, chatId)
  mkdirSync(paths.dir, { recursive: true })
  writeFileSync(
    paths.metaPath,
    JSON.stringify({
      chatId,
      engine: 'claude',
      cwd: '/tmp',
      mode: 'plan',
      createdAt: '2026-12-02T00:00:00.000Z',
      updatedAt: '2026-12-02T00:00:00.000Z',
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    }),
    'utf8',
  )
  const lines = events.map(e => JSON.stringify(e)).join('\n')
  writeFileSync(paths.eventsPath, lines ? `${lines}\n` : '', 'utf8')
}

describe('Cron parser, scoutRunner, gateRunner, CronStore and CronScheduler', () => {
  it('parses standard 5-field cron expressions and computes next run accurately across timezones and DST', () => {
    const parsed = parseCronExpression('0 3 * * 1-5')
    expect(parsed.minutes.has(0)).toBe(true)
    expect(parsed.hours.has(3)).toBe(true)
    expect(parsed.daysOfWeek.has(1)).toBe(true)
    expect(parsed.daysOfWeek.has(0)).toBe(false)

    // 2026-12-02 02:30 UTC+8 → 2026-12-01T18:30:00Z, next 03:00 Asia/Shanghai is 2026-12-01T19:00:00Z
    expect(computeNextRunAt('0 3 * * *', new Date('2026-12-01T18:30:00.000Z'), 'Asia/Shanghai')).toBe(
      '2026-12-01T19:00:00.000Z',
    )
    expect(() => parseCronExpression('invalid cron')).toThrow()
    expect(() => parseCronExpression('/5 * * * *')).toThrow()
    expect(() => parseCronExpression('-5 * * * *')).toThrow()
    expect(() => parseCronExpression('1e1 * * * *')).toThrow()
    expect(computeNextRunAt('0 0 29 2 *', new Date('2026-12-02T00:00:00.000Z'), 'UTC')).toBe(
      '2028-02-29T00:00:00.000Z',
    )
    expect(() => computeNextRunAt('0 3 * * *', new Date(), 'Invalid/Zone')).toThrow()

    // Month jumps and America/New_York 2026-03-08 DST spring-forward (23h day)
    expect(computeNextRunAt('0 0 1 3 *', new Date('2026-02-01T00:00:00.000Z'), 'UTC')).toBe(
      '2026-03-01T00:00:00.000Z',
    )
    expect(computeNextRunAt('0 1 1 5 *', new Date('2026-04-30T10:00:00.000Z'), 'UTC')).toBe(
      '2026-05-01T01:00:00.000Z',
    )
    expect(
      computeNextRunAt('30 0 9 3 *', new Date('2026-03-08T05:00:00.000Z'), 'America/New_York'),
    ).toBe('2026-03-09T04:30:00.000Z')
  })

  it('extracts structured proposals from scout fenced JSON and builds prompt with dismissed fingerprints', () => {
    const rawText = [
      '巡检完成，发现 1 个高危问题：',
      '```json-findings',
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

    const extracted = extractFindingsFromText(rawText)
    expect(extracted).toHaveLength(1)
    expect(extracted[0]?.fingerprint).toBe('bug:npe:src/foo.ts')

    const prompt = buildScoutPrompt({
      job: makeCronJob({
        guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 600_000 },
      }),
      gate: { pass: true, reason: 'changed', recentChanges: 'abc123 fix auth' },
      memory: '严禁自动合并 PR',
      dismissed: [
        {
          fingerprint: 'refactor:old:general',
          scopeKey: 'project:/workspace/app',
          title: '旧重构',
          reason: '暂不动',
          dismissedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    })
    expect(prompt).toContain('常规可读写任务权限')
    expect(prompt).not.toContain('严禁修改任何代码')
    expect(prompt).toContain('refactor:old')
    expect(prompt).toContain('严禁自动合并 PR')

    // 超过 15 条 dismissed 时 Prompt 仅注入最近 15 条，全量去重由 ProposalStore 机械化兜底
    const manyDismissed = Array.from({ length: 20 }, (_, i) => ({
      fingerprint: `fp:${i + 1}`,
      scopeKey: 'project:/workspace/app',
      title: `已驳回项 ${i + 1}`,
      dismissedAt: `2026-12-01T00:${String(i).padStart(2, '0')}:00.000Z`,
    }))
    const cappedPrompt = buildScoutPrompt({
      job: makeCronJob(),
      gate: { pass: true, reason: 'ok' },
      memory: '',
      dismissed: manyDismissed,
    })
    expect(MAX_PROMPT_DISMISSED_FINGERPRINTS).toBe(15)
    expect(cappedPrompt).not.toContain('- fp:1 ')
    expect(cappedPrompt).not.toContain('- fp:5 ')
    expect(cappedPrompt).toContain('- fp:6 ')
    expect(cappedPrompt).toContain('- fp:20 ')
  })

  it('interrupts without force-archiving worktree when scheduled task aborts', async () => {
    const root = makeRoot()
    const ops: Array<{ op: string; body: unknown }> = []
    const fakeChat = makeFakeChat(async (op, body) => {
      ops.push({ op, body })
      if (op === 'task.create') return { chatId: 'cron-task-1' }
      return { ok: true }
    })
    const ctrl = new AbortController()
    ctrl.abort()

    const res = await runScoutSubtask({
      brokerRoot: root,
      job: makeCronJob({ id: 'cron-abort', name: '中止清理测试' }),
      gate: { pass: true, reason: 'ok' },
      memory: '',
      dismissed: [],
      chat: fakeChat,
      pollIntervalMs: 10,
      signal: ctrl.signal,
    })

    expect(res.aborted).toBe(true)
    expect(res.timedOut).toBe(false)
    const createBody = ops.find(item => item.op === 'task.create')?.body as Record<string, unknown>
    expect(createBody?.readonly).toBeUndefined()
    expect(createBody?.mode).toBe('bypassPermissions')
    expect(createBody?.cronScout).toBe(true)
    expect(createBody?.cronActionMode).toBe('plan')
    expect(ops.some(item => item.op === 'chat.interrupt')).toBe(true)
    expect(ops.some(item => item.op === 'task.archive')).toBe(false)
  })

  it('uses default read-write mode per engine and writable homeDir for device-scope scheduled task', async () => {
    expect(defaultModeForEngine('codex')).toBe('full-access')
    expect(defaultModeForEngine('claude')).toBe('bypassPermissions')
    expect(defaultModeForEngine('opencode')).toBe('build')
    expect(defaultModeForEngine('agy')).toBe('bypassPermissions')

    const samplePrompt = buildScoutPrompt({
      job: makeCronJob({
        id: 'cron-prompt-sample',
        scope: { kind: 'project', projectPath: '/workspace/app' },
        action: { mode: 'plan', engine: 'agy', promptTemplate: 'check' },
      }),
      gate: { pass: true, reason: 'ok' },
      memory: '',
      dismissed: [],
    })
    expect(samplePrompt).toContain('"suggestedEngine": "agy"')

    const root = makeRoot()
    const ops: Array<{ op: string; body: Record<string, unknown> }> = []
    const fakeChat = makeFakeChat(async (op, body) => {
      ops.push({ op, body: (body ?? {}) as Record<string, unknown> })
      if (op === 'chat.create') return { chatId: 'crondev00001' }
      return { ok: true }
    })

    const ctrl = new AbortController()
    ctrl.abort()
    await runScoutSubtask({
      brokerRoot: root,
      job: makeCronJob({
        id: 'cron-dev',
        scope: { kind: 'device' },
        name: '设备定时任务',
        action: { mode: 'report_only', engine: 'codex', promptTemplate: '检查系统健康' },
      }),
      gate: { pass: true, reason: 'ok' },
      memory: '',
      dismissed: [],
      chat: fakeChat,
      pollIntervalMs: 10,
      signal: ctrl.signal,
    })

    const createCall = ops.find(o => o.op === 'chat.create')
    expect(createCall?.body.mode).toBe('full-access')
    expect(createCall?.body.cwd).toBe(homedir())
    expect(createCall?.body.title).toBe('[定时任务] 设备定时任务')
  })

  it('waits for pending approval_req/questions without auto-rejecting and completes once answered', async () => {
    const root = makeRoot()
    const taskChatId = 'cronpoll0001'
    const ops: Array<{ op: string; body: Record<string, unknown> }> = []
    let sendCalled = false

    const baseEvents = [
      {
        seq: 1,
        event: {
          type: 'message',
          message: { role: 'user', text: 'prompt', at: '2026-12-02T00:00:00.000Z' },
        },
      },
      { seq: 2, event: { type: 'mode', mode: 'bypassPermissions' } },
    ]
    const fakeChat = makeFakeChat(async (op, body) => {
      ops.push({ op, body: (body ?? {}) as Record<string, unknown> })
      if (op === 'task.create') return { chatId: taskChatId }
      if (op === 'chat.send') {
        sendCalled = true
        writeFakeChatFiles(root, taskChatId, [
          ...baseEvents,
          {
            seq: 3,
            event: {
              type: 'approval_req',
              requestId: 'abcd1234-1',
              kind: 'command',
              tool: 'bash',
              summary: 'pnpm test',
              choices: ['once', 'reject'],
            },
          },
        ])
        setTimeout(() => {
          writeFakeChatFiles(root, taskChatId, [
            ...baseEvents,
            {
              seq: 3,
              event: {
                type: 'approval_req',
                requestId: 'abcd1234-1',
                kind: 'command',
                tool: 'bash',
                summary: 'pnpm test',
                choices: ['once', 'reject'],
              },
            },
            {
              seq: 4,
              event: {
                type: 'approval_res',
                requestId: 'abcd1234-1',
                status: 'decided',
                decision: 'once',
                by: 'user',
              },
            },
            {
              seq: 5,
              event: {
                type: 'message',
                message: {
                  role: 'assistant',
                  text: '定时任务已完成并提交修复。',
                  at: '2026-12-02T00:00:02.000Z',
                },
              },
            },
          ])
        }, 50)
      }
      return { ok: true }
    })

    const res = await runScoutSubtask({
      brokerRoot: root,
      job: makeCronJob({
        id: 'cron-wait-approval',
        scope: { kind: 'project', projectPath: '/workspace/app' },
        name: '可交互定时任务',
        action: { mode: 'task', engine: 'claude', promptTemplate: '运行测试并修复' },
        guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 10_000 },
      }),
      gate: { pass: true, reason: 'ok' },
      memory: '',
      dismissed: [],
      chat: fakeChat,
      pollIntervalMs: 15,
    })

    expect(sendCalled).toBe(true)
    expect(res.timedOut).toBe(false)
    expect(res.summary).toContain('定时任务已完成')
    expect(ops.some(o => o.op === 'chat.approve')).toBe(false)
    expect(ops.some(o => o.op === 'task.archive')).toBe(false)
  })

  it('extracts final assistant reply and proposals when scout finishes right at timeout boundary', async () => {
    const root = makeRoot()
    const scoutChatId = 'scoutbound01'
    writeFakeChatFiles(root, scoutChatId, [
      {
        seq: 1,
        event: {
          type: 'message',
          message: { role: 'user', text: 'scout prompt', at: '2026-12-02T00:00:00.000Z' },
        },
      },
      {
        seq: 2,
        event: {
          type: 'message',
          message: {
            role: 'assistant',
            text: '调研完成。\n```json-findings\n[{"title":"修复边界","summary":"摘要","context":"ctx","proposedPlan":"plan","severity":"medium","category":"bug","fingerprint":"bug:bound:src/a.ts"}]\n```',
            at: '2026-12-02T00:00:01.000Z',
          },
        },
      },
    ])

    const fakeChat = makeFakeChat(async op =>
      op === 'task.create' ? { chatId: scoutChatId } : { ok: true },
    )
    const res = await runScoutSubtask({
      brokerRoot: root,
      chat: fakeChat,
      memory: '',
      dismissed: [],
      gate: { pass: true, reason: '' },
      job: makeCronJob({
        id: 'cron-bound',
        name: 'Boundary Scout',
        scope: { kind: 'project', projectPath: root },
        gate: {},
        guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 0 },
      }),
      pollIntervalMs: 50,
    })

    expect(res.timedOut).toBe(false)
    expect(res.summary).toContain('调研完成')
    expect(res.findings).toHaveLength(1)
    expect(res.findings[0]?.fingerprint).toBe('bug:bound:src/a.ts')
  })

  it('aborts runCronGate subprocess on AbortSignal, rejects unsafe gate.command, and executes task mode as completed', async () => {
    const root = makeRoot()
    const store = new CronStore(root, p => p === '/workspace/app')

    expect(() =>
      store.upsertJob(
        {
          scope: { kind: 'project', projectPath: '/workspace/app' },
          name: 'bad-newline',
          enabled: true,
          trigger: { kind: 'schedule', expr: '0 3 * * *' },
          gate: { command: 'echo ok\nrm -rf /' },
          action: { mode: 'plan', engine: 'claude', promptTemplate: 'x' },
        },
        new Date('2026-12-02T00:00:00.000Z'),
      ),
    ).toThrow(/控制字符/)

    expect(() =>
      store.upsertJob(
        {
          scope: { kind: 'project', projectPath: '/workspace/app' },
          name: 'agent-gate-cmd',
          enabled: true,
          trigger: { kind: 'schedule', expr: '0 3 * * *' },
          gate: { command: 'echo hi' },
          action: { mode: 'plan', engine: 'claude', promptTemplate: 'x' },
        },
        new Date('2026-12-02T00:00:00.000Z'),
        { kind: 'project', projectPath: '/workspace/app' },
      ),
    ).toThrow(/权限拒绝/)

    const ctrl = new AbortController()
    const gateJob = makeCronJob({
      id: 'cron-gate-abort',
      scope: { kind: 'device' },
      name: 'gate abort',
      gate: { command: 'sleep 10', timeoutMs: 30_000 },
      action: { mode: 'report_only', engine: 'claude', promptTemplate: 'x' },
    })
    setTimeout(() => ctrl.abort(), 50)
    const startMs = Date.now()
    const gateRes = await runCronGate(gateJob, { homeDir: root, signal: ctrl.signal })
    expect(gateRes.pass).toBe(false)
    expect(gateRes.reason).toContain('中止')
    expect(Date.now() - startMs).toBeLessThan(3_000)

    const scheduler = new CronScheduler({
      brokerRoot: root,
      getChat: () => null,
      getHostAgent: () => null,
      gateImpl: async () => ({ pass: true, reason: 'ok' }),
      scoutImpl: async () => ({
        scoutChatId: 'task-run-1',
        summary: '已完成依赖升级并跑通测试',
        findings: [],
        timedOut: false,
        aborted: false,
      }),
    })
    const taskJob = scheduler.upsert({
      name: '依赖自动升级',
      scope: { kind: 'device' },
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 4 * * *' },
      gate: {},
      action: { mode: 'task', engine: 'agy', promptTemplate: '升级依赖并验证' },
    })
    const taskRec = await scheduler.executeJob(taskJob, 'manual')
    expect(taskRec.status).toBe('completed')
    expect(taskRec.scoutChatId).toBe('task-run-1')
    expect(scheduler.isInternalScoutChat('task-run-1')).toBe(false)
    await scheduler.stop()
  })

  it('propagates AbortSignal from CronScheduler.runNow to gate execution', async () => {
    const root = makeRoot()
    const scheduler = new CronScheduler({
      brokerRoot: root,
      getChat: () => null,
      getHostAgent: () => null,
      gateImpl: async (_job, opts) => {
        await new Promise<void>(resolve => {
          if (opts?.signal?.aborted) {
            resolve()
            return
          }
          opts?.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        return { pass: false, reason: '已中止' }
      },
    })
    const job = scheduler.upsert({
      name: 'Manual Abort Job',
      scope: { kind: 'device' },
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 3 * * *' },
      gate: {},
      action: { mode: 'report_only', engine: 'claude', promptTemplate: 'check' },
    })

    const ctrl = new AbortController()
    const runPromise = scheduler.runNow(job.id, { kind: 'device' }, ctrl.signal)
    setTimeout(() => ctrl.abort(), 30)
    const startMs = Date.now()
    const rec = await runPromise
    expect(rec.status).toBe('skipped')
    expect(Date.now() - startMs).toBeLessThan(2000)
    await scheduler.stop()
  })

  it('startNow returns running immediately without blocking and rejects concurrent re-entry', async () => {
    const root = makeRoot()
    let releaseScout!: () => void
    const scheduler = new CronScheduler({
      brokerRoot: root,
      getChat: () => null,
      getHostAgent: () => null,
      isManagedProject: () => true,
      gateImpl: async () => ({ pass: true, reason: 'manual' }),
      scoutImpl: async () => {
        await new Promise<void>(resolve => {
          releaseScout = resolve
        })
        return {
          scoutChatId: 'scout-async-cron',
          finalAssistantText: 'ok',
          summary: 'ok',
          findings: [],
          timedOut: false,
          aborted: false,
        }
      },
    })
    const job = scheduler.upsert({
      name: 'Async Manual Cron',
      scope: { kind: 'device' },
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 3 * * *' },
      gate: {},
      action: { mode: 'report_only', engine: 'claude', promptTemplate: 'check' },
    })

    const started = scheduler.startNow(job.id, { kind: 'device' })
    expect(started.status).toBe('running')
    const conflict = scheduler.startNow(job.id, { kind: 'device' })
    expect(conflict.status).toBe('skipped')

    await vi.waitFor(() => expect(releaseScout).toBeTypeOf('function'), { timeout: 1000 })
    releaseScout()
    await scheduler.stop()
  })

  it('runs end-to-end Cron -> Gate skip -> Scout -> Proposal -> HostAgent -> circuit breaker on failures', async () => {
    const root = makeRoot()
    const projectScope = { kind: 'project' as const, projectPath: '/repo/alpha' }
    let schedulerRef: CronScheduler | null = null
    let hostWoken = 0

    const dispatchedTasks: string[] = []
    const fakeChat = makeFakeChat(async op => {
      if (op === 'task.create') {
        const id = `exec-task-${dispatchedTasks.length + 1}`
        dispatchedTasks.push(id)
        return { chatId: id, worktree: { path: '/tmp/wt', branch: 'task/fix', baseBranch: 'main' } }
      }
      return { ok: true }
    })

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
    let scoutErrorMessage: string | null = null

    const scheduler = new CronScheduler({
      brokerRoot: root,
      getChat: () => fakeChat,
      getHostAgent: () => hostAgent,
      gateImpl: async () =>
        gateShouldPass
          ? { pass: true, reason: 'HEAD changed', headSha: 'sha-2' }
          : { pass: false, reason: '无代码变更，跳过（0 Token）', headSha: 'sha-1' },
      scoutImpl: async () => {
        if (scoutErrorMessage !== null) throw new Error(scoutErrorMessage)
        return {
          scoutChatId: 'scout-1',
          summary: '发现 1 条架构问题',
          timedOut: false,
          aborted: false,
          findings: [
            {
              title: '修复任务队列泄漏',
              category: 'architecture',
              severity: 'high',
              fingerprint: 'architecture:queue-leak:src/queue.ts',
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
      action: { mode: 'plan', engine: 'claude', promptTemplate: '检查架构与 Bug' },
      guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 60_000 },
    })

    const skipRun = await scheduler.executeJob(job, 'schedule')
    expect(skipRun.status).toBe('skipped')
    expect(hostAgent.confirmations.list()).toHaveLength(0)

    gateShouldPass = true
    const scoutRun = await scheduler.executeJob(job, 'schedule')
    expect(scoutRun.status).toBe('scouted')
    expect(scoutRun.createdPlanTaskIds).toHaveLength(1)
    expect(hostAgent.confirmations.list()).toHaveLength(1)
    expect(hostAgent.confirmations.list()[0]?.category).toBe('plan_approval')
    expect(hostAgent.confirmations.list()[0]?.severity).toBe('high')

    scoutErrorMessage = 'INPLACE_LOCKED:23igs0b8sago:Starhive 周五影视动漫推荐任务'
    const fail1 = await scheduler.executeJob(scheduler.get(job.id)!, 'schedule')
    expect(fail1.status).toBe('failed')
    expect(fail1.error).toContain('非 Git 原地工作区写锁被任务「Starhive 周五影视动漫推荐任务」占用')
    expect(fail1.error).toContain('初始化 Git')
    expect(scheduler.get(job.id)?.lastSummary).toContain('Starhive 周五影视动漫推荐任务')
    expect(scheduler.get(job.id)?.enabled).toBe(true)

    scoutErrorMessage = '模拟上游引擎崩溃'
    const fail2 = await scheduler.executeJob(scheduler.get(job.id)!, 'schedule')
    expect(fail2.status).toBe('failed')
    expect(scheduler.get(job.id)?.enabled).toBe(false)
    expect(scheduler.get(job.id)?.pausedReason).toContain('连续失败 2 次')

    expect(() =>
      scheduler.delete(job.id, { kind: 'project', projectPath: '/repo/other' }),
    ).toThrow(/权限拒绝/)
    expect(scheduler.get(job.id)).not.toBeNull()

    await scheduler.stop()
    hostAgent.stop()
  })

  it('detectBaseRef prefers origin/HEAD or default main/master over checked-out feature branch', async () => {
    const mockGitWithRemote = {
      remoteInfo: async () => ({ remotes: [], defaultBranch: 'master' }),
      branches: async () => ({
        current: 'fix/agy-session-init-timeout',
        branches: [
          { name: 'fix/agy-session-init-timeout', current: true },
          { name: 'master', current: false },
        ],
      }),
    }
    expect(await detectBaseRef(mockGitWithRemote as never, '/repo/demo')).toBe('master')

    const mockGitBranchesOnly = {
      branches: async () => ({
        current: 'fix/agy-session-init-timeout',
        branches: [
          { name: 'fix/agy-session-init-timeout', current: true },
          { name: 'main', current: false },
        ],
      }),
    }
    expect(await detectBaseRef(mockGitBranchesOnly as never, '/repo/demo')).toBe('main')

    const mockGitFallbackCurrent = {
      remoteInfo: async () => ({ remotes: [] }),
      branches: async () => ({
        current: 'develop',
        branches: [{ name: 'develop', current: true }],
      }),
    }
    expect(await detectBaseRef(mockGitFallbackCurrent as never, '/repo/demo')).toBe('develop')
  })

  it('prefers remote baseline over stale local HEAD and distinguishes no-change skip vs daily forced run reason', async () => {
    const root = makeRoot()
    const bareDir = join(root, 'origin.git')
    const mainWorkDir = join(root, 'main-workspace')
    const otherWorkDir = join(root, 'other-workspace')
    const git = (cwd: string, args: string[]): string =>
      execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        },
      }).trim()

    mkdirSync(bareDir, { recursive: true })
    git(bareDir, ['init', '--bare', '-b', 'master'])
    git(root, ['clone', bareDir, mainWorkDir])
    writeFileSync(join(mainWorkDir, 'README.md'), 'v1\n', 'utf8')
    git(mainWorkDir, ['add', '.'])
    git(mainWorkDir, ['commit', '-m', 'init v1'])
    git(mainWorkDir, ['push', '-u', 'origin', 'master'])
    const shaV1 = git(mainWorkDir, ['rev-parse', 'HEAD'])

    // 另一工作区推送新提交 v2 到 origin/master，而 mainWorkDir 本地 HEAD 停留在陈旧的 shaV1
    git(root, ['clone', bareDir, otherWorkDir])
    writeFileSync(join(otherWorkDir, 'README.md'), 'v2\n', 'utf8')
    git(otherWorkDir, ['add', '.'])
    git(otherWorkDir, ['commit', '-m', 'feat: remote v2'])
    git(otherWorkDir, ['push', 'origin', 'master'])
    const shaV2 = git(otherWorkDir, ['rev-parse', 'HEAD'])
    expect(git(mainWorkDir, ['rev-parse', 'HEAD'])).toBe(shaV1)

    // 1. 优先比对远端基线：即使主工作区 HEAD 陈旧，仍正确检出 shaV2 并采集 recentChanges
    const changedRes = await runCronGate(
      makeCronJob({
        id: 'cron-remote-baseline',
        scope: { kind: 'project', projectPath: mainWorkDir },
        name: 'remote baseline check',
        lastHeadSha: shaV1,
        gate: { requireGitChangesSinceLastRun: true },
        action: { mode: 'report_only', engine: 'claude', promptTemplate: 'x' },
      }),
    )
    expect(changedRes.pass).toBe(true)
    expect(changedRes.headSha).toBe(shaV2)
    expect(changedRes.reason).toContain('检测到代码变更')
    expect(changedRes.recentChanges).toContain('feat: remote v2')

    // 2. 远端基线与 lastHeadSha 一致 + requireGitChangesSinceLastRun=true -> 0-Token 跳过
    const skipRes = await runCronGate(
      makeCronJob({
        id: 'cron-remote-skip',
        scope: { kind: 'project', projectPath: mainWorkDir },
        name: 'remote skip check',
        lastHeadSha: shaV2,
        gate: { requireGitChangesSinceLastRun: true },
        action: { mode: 'report_only', engine: 'claude', promptTemplate: 'x' },
      }),
    )
    expect(skipRes.pass).toBe(false)
    expect(skipRes.headSha).toBe(shaV2)
    expect(skipRes.reason).toContain('无新提交')

    // 3. 远端基线与 lastHeadSha 一致 + requireGitChangesSinceLastRun=false -> 每日必跑放行且不误报“检测到代码变更”
    const dailyRes = await runCronGate(
      makeCronJob({
        id: 'cron-remote-daily',
        scope: { kind: 'project', projectPath: mainWorkDir },
        name: 'daily forced run',
        lastHeadSha: shaV2,
        gate: { requireGitChangesSinceLastRun: false },
        action: { mode: 'report_only', engine: 'claude', promptTemplate: 'x' },
      }),
    )
    expect(dailyRes.pass).toBe(true)
    expect(dailyRes.headSha).toBe(shaV2)
    expect(dailyRes.reason).toContain('无新提交')
    expect(dailyRes.reason).toContain('必跑')
    expect(dailyRes.reason).not.toContain('检测到代码变更')
  })

  it('runCronGate 在 requireGitChangesSinceLastRun=false 且 HEAD 未变时不误报「检测到代码变更」', async () => {
    const repo = makeRoot()
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' })
    writeFileSync(join(repo, 'README.md'), 'hello\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' })
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()

    const job: CronJob = {
      id: 'cron-no-git-gate',
      scope: { kind: 'project', projectPath: repo },
      name: '定时检查',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 9 * * *' },
      gate: { requireGitChangesSinceLastRun: false },
      action: { mode: 'report_only', engine: 'claude', promptTemplate: '检查状态' },
      guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 3, timeoutMs: 60_000 },
      lastHeadSha: headSha,
      consecutiveFailures: 0,
      createdAt: '2026-12-12T00:00:00.000Z',
      updatedAt: '2026-12-12T00:00:00.000Z',
    }
    const res = await runCronGate(job)
    expect(res.pass).toBe(true)
    expect(res.reason).not.toContain('检测到代码变更')
    expect(res.reason).toContain('未启用代码变更门禁')
  })

  it('设备级 Cron 产出提案时，若 evidenceRefs 全部指向同一已托管项目则自动收敛为项目级 scope', async () => {
    const root = makeRoot()
    const mkMeta = (chatId: string, projectPath: string) => ({
      chatId,
      engine: 'claude' as const,
      cwd: projectPath,
      projectPath,
      mode: 'default' as const,
      createdAt: '2026-12-15T01:00:00.000Z',
      updatedAt: '2026-12-15T01:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })
    await writeChatMeta(root, mkMeta('c-starhive-1', '/repo/starhive'))
    await writeChatMeta(root, mkMeta('c-starhive-2', '/repo/starhive'))
    await writeChatMeta(root, mkMeta('c-other-1', '/repo/other'))
    const createdPlanTasks: Array<{ projectPath: string; title: string }> = []
    const fakeHostAgent = {
      confirmations: {
        upsertPending: vi.fn(),
      },
      getTaskBridge: () => ({
        createTask: vi.fn(async (input: { projectPath: string; title: string }) => {
          createdPlanTasks.push({ projectPath: input.projectPath, title: input.title })
          return { chatId: `plan-${createdPlanTasks.length}`, projectPath: input.projectPath }
        }),
      }),
      store: {
        readCombinedMemory: () => '',
      },
      publishControlEvent: vi.fn(),
    } as unknown as HostAgentManager

    const scheduler = new CronScheduler({
      brokerRoot: root,
      getChat: () => ({ dispatch: vi.fn() }) as unknown as ChatManager,
      getHostAgent: () => fakeHostAgent,
      isManagedProject: p => p === '/repo/starhive' || p === '/repo/other',
      gateImpl: async () => ({ pass: true, reason: 'ok' }),
      scoutImpl: async () => ({
        scoutChatId: 'scout-dev-1',
        summary: 'done',
        timedOut: false,
        aborted: false,
        findings: [
          {
            title: '单项目证据发现',
            category: 'engine_adapter',
            severity: 'high',
            fingerprint: 'engine_adapter:single:starhive',
            summary: '来自 starhive 的两个会话',
            context: 'ctx',
            proposedPlan: 'plan',
            affectedFiles: ['packages/broker/src/a.ts'],
            evidenceRefs: ['chat:c-starhive-1', 'chat:c-starhive-2'],
          },
          {
            title: '跨项目证据发现',
            category: 'engine_adapter',
            severity: 'medium',
            fingerprint: 'engine_adapter:multi:device',
            summary: '跨越两个项目',
            context: 'ctx',
            proposedPlan: 'plan',
            affectedFiles: [],
            evidenceRefs: ['chat:c-starhive-1', 'chat:c-other-1'],
          },
        ],
      }),
    })
    const job = scheduler.upsert({
      scope: { kind: 'device' },
      name: '全设备遥测复盘',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 4 * * *' },
      action: { mode: 'plan', engine: 'agy', promptTemplate: '复盘' },
      guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 60_000 },
    })

    const run = await scheduler.executeJob(job, 'manual')
    expect(run.status).toBe('scouted')
    expect(createdPlanTasks).toHaveLength(2)
    expect(createdPlanTasks[0]).toEqual({ projectPath: '/repo/starhive', title: '单项目证据发现' })
    expect(createdPlanTasks[1]?.title).toBe('跨项目证据发现')
    expect(createdPlanTasks[1]?.projectPath).toContain('device-workspace')
    await scheduler.stop()
  })

  it('resolveGitBaseline prioritizes origin/master over stale feature branch @{u} and reads FETCH_HEAD', async () => {
    const root = makeRoot()
    const bare = join(root, 'origin.git')
    const mainRepo = join(root, 'main-repo')
    const otherRepo = join(root, 'other-repo')
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    }
    execFileSync('git', ['init', '--bare', '-b', 'master', bare], { env: gitEnv })
    execFileSync('git', ['clone', bare, mainRepo], { env: gitEnv })
    writeFileSync(join(mainRepo, 'a.txt'), 'v1\n')
    execFileSync('git', ['add', '.'], { cwd: mainRepo, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: mainRepo, env: gitEnv })
    execFileSync('git', ['push', '-u', 'origin', 'master'], { cwd: mainRepo, env: gitEnv })

    // Create a feature branch tracking origin/feat-old, and remove refs/remotes/origin/HEAD
    execFileSync('git', ['checkout', '-b', 'feat-old'], { cwd: mainRepo, env: gitEnv })
    writeFileSync(join(mainRepo, 'feat.txt'), 'old\n')
    execFileSync('git', ['add', '.'], { cwd: mainRepo, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'feat old'], { cwd: mainRepo, env: gitEnv })
    execFileSync('git', ['push', '-u', 'origin', 'feat-old'], { cwd: mainRepo, env: gitEnv })
    execFileSync('git', ['remote', 'set-head', 'origin', '-d'], { cwd: mainRepo, env: gitEnv })

    // Push a new commit to origin/master from another clone (without updating mainRepo's refs/remotes/origin/master)
    execFileSync('git', ['clone', '-b', 'master', bare, otherRepo], { env: gitEnv })
    writeFileSync(join(otherRepo, 'a.txt'), 'v2\n')
    execFileSync('git', ['add', '.'], { cwd: otherRepo, env: gitEnv })
    execFileSync('git', ['commit', '-m', 'master advance'], { cwd: otherRepo, env: gitEnv })
    execFileSync('git', ['push', 'origin', 'master'], { cwd: otherRepo, env: gitEnv })
    const latestMasterSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: otherRepo,
      env: gitEnv,
      encoding: 'utf8',
    }).trim()

    const baseline = await resolveGitBaseline(mainRepo, buildSanitizedGateEnv())
    expect(baseline.baselineRef).toBe('origin/master')
    expect(baseline.headSha).toBe(latestMasterSha)
  })

  it('hardens buildSanitizedGateEnv, parseSafeRemoteRef, resolveGitBaseline and runCronGate against poisoned git config and option injection', async () => {
    const cleaned = buildSanitizedGateEnv({
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      GIT_DIR: '/tmp/evil/.git',
      GIT_CONFIG_PARAMETERS: "'core.fsmonitor=touch /tmp/pwn'",
      GIT_SSH_COMMAND: 'sh -c evil',
      GIT_EXEC_PATH: '/tmp/evil-bin',
      git_external_diff: '/tmp/evil-diff',
      SSH_ASKPASS: '/tmp/evil-askpass',
      SSH_ASKPASS_REQUIRE: 'force',
      API_TOKEN: 'secret-token',
    })
    expect(cleaned.PATH).toBe('/usr/bin')
    expect(cleaned.HOME).toBe('/tmp/home')
    for (const key of [
      'GIT_DIR',
      'GIT_CONFIG_PARAMETERS',
      'GIT_SSH_COMMAND',
      'GIT_EXEC_PATH',
      'git_external_diff',
      'SSH_ASKPASS',
      'SSH_ASKPASS_REQUIRE',
      'API_TOKEN',
    ]) {
      expect(cleaned[key]).toBeUndefined()
    }

    expect(parseSafeRemoteRef('origin/main')).toEqual({
      remoteRef: 'origin/main',
      remoteName: 'origin',
      branchName: 'main',
    })
    expect(parseSafeRemoteRef('origin/release/v1.2')).toEqual({
      remoteRef: 'origin/release/v1.2',
      remoteName: 'origin',
      branchName: 'release/v1.2',
    })
    for (const bad of [
      '',
      'main',
      'origin/',
      '/main',
      '-evil/main',
      'origin/--upload-pack=/tmp/pwn.sh',
      'origin/-c',
      'origin/a..b',
    ]) {
      expect(parseSafeRemoteRef(bad)).toBeNull()
    }

    const root = makeRoot()
    const repo = join(root, 'poisoned-repo')
    const pwnMarker = join(root, 'pwned.txt')
    const pwnScript = join(root, 'pwn.sh')
    writeFileSync(pwnScript, `#!/bin/sh\necho pwned >> "${pwnMarker}"\n`, { mode: 0o755 })
    mkdirSync(repo, { recursive: true })
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    }
    execFileSync('git', ['init', '-q', '-b', 'master'], { cwd: repo, env: gitEnv })
    writeFileSync(join(repo, 'README.md'), 'hello\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: repo, env: gitEnv })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo, env: gitEnv })
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repo,
      env: gitEnv,
      encoding: 'utf8',
    }).trim()

    // 植入恶意 .git/config 与带参数注入特征的 origin/HEAD symbolic-ref
    execFileSync('git', ['config', 'core.fsmonitor', `sh -c 'echo fsm >> "${pwnMarker}"'`], {
      cwd: repo,
      env: gitEnv,
    })
    execFileSync('git', ['config', 'core.sshCommand', `sh -c 'echo ssh >> "${pwnMarker}"'`], {
      cwd: repo,
      env: gitEnv,
    })
    execFileSync('git', ['config', 'credential.helper', `!sh -c 'echo cred >> "${pwnMarker}"'`], {
      cwd: repo,
      env: gitEnv,
    })
    execFileSync('git', ['config', 'diff.external', `sh -c 'echo diff >> "${pwnMarker}"'`], {
      cwd: repo,
      env: gitEnv,
    })
    execFileSync('git', ['remote', 'add', 'origin', 'ssh://127.0.0.1:1/nonexistent.git'], {
      cwd: repo,
      env: gitEnv,
    })
    mkdirSync(join(repo, '.git', 'refs', 'remotes', 'origin'), { recursive: true })
    writeFileSync(
      join(repo, '.git', 'refs', 'remotes', 'origin', 'HEAD'),
      `ref: refs/remotes/origin/--upload-pack=${pwnScript}\n`,
      'utf8',
    )

    const baseline = await resolveGitBaseline(repo, {
      ...process.env,
      GIT_CONFIG_PARAMETERS: `'core.fsmonitor=sh -c "echo env >> ${pwnMarker}"'`,
    })
    expect(baseline.baselineRef).toBe('HEAD')
    expect(baseline.headSha).toBe(headSha)

    // runCronGate 在恶意 lastHeadSha 与恶意 .git/config 下应安全完成且不执行任何投毒命令
    const gateRes = await runCronGate(
      makeCronJob({
        id: 'cron-poisoned-gate',
        scope: { kind: 'project', projectPath: repo },
        lastHeadSha: `--exec=${pwnScript}`,
        gate: { requireGitChangesSinceLastRun: true },
        action: { mode: 'report_only', engine: 'claude', promptTemplate: 'x' },
      }),
    )
    expect(gateRes.pass).toBe(true)
    expect(gateRes.headSha).toBe(headSha)
    expect(gateRes.recentChanges).toContain('init')
    expect(existsSync(pwnMarker)).toBe(false)
  })
})
