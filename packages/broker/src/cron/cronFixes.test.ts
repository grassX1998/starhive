import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { CronJob } from '@starhive/protocol'

import { chatPaths } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { runCronGate } from './gateRunner.js'
import { computeNextRunAt } from './parser.js'
import { CronScheduler } from './scheduler.js'
import { buildScoutPrompt, readOnlyModeForEngine, runScoutSubtask } from './scoutRunner.js'
import { CronStore } from './store.js'

const tempDirs: string[] = []
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-cron-fixes-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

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

describe('Cron parser, scoutRunner, gateRunner, and CronStore regressions', () => {
  it('computes month jumps and DST spring-forward day jumps accurately', () => {
    expect(computeNextRunAt('0 0 1 3 *', new Date('2026-02-01T00:00:00.000Z'), 'UTC')).toBe(
      '2026-03-01T00:00:00.000Z',
    )
    expect(computeNextRunAt('0 1 1 5 *', new Date('2026-04-30T10:00:00.000Z'), 'UTC')).toBe(
      '2026-05-01T01:00:00.000Z',
    )
    // America/New_York 2026-03-08 is DST spring-forward (23h day); 2026-03-09 00:30 EDT = 04:30Z
    expect(
      computeNextRunAt('30 0 9 3 *', new Date('2026-03-08T05:00:00.000Z'), 'America/New_York'),
    ).toBe('2026-03-09T04:30:00.000Z')
  })

  it('enforces codex read-only mode and isolates device-scope scout away from $HOME', async () => {
    expect(readOnlyModeForEngine('codex')).toBe('read-only')
    expect(readOnlyModeForEngine('claude')).toBe('plan')
    expect(readOnlyModeForEngine('opencode')).toBe('plan')
    expect(readOnlyModeForEngine('agy')).toBe('plan')
    const samplePrompt = buildScoutPrompt({
      job: {
        id: 'cron-prompt-sample',
        scope: { kind: 'project', projectPath: '/workspace/app' },
        name: 'sample',
        enabled: true,
        trigger: { kind: 'schedule', expr: '0 3 * * *' },
        action: { mode: 'proposal', engine: 'agy', promptTemplate: 'check' },
        guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 600_000 },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        consecutiveFailures: 0,
      },
      gate: { pass: true, reason: 'ok' },
      memory: '',
      dismissed: [],
    })
    expect(samplePrompt).toContain('"suggestedEngine": "agy"')

    const root = makeRoot()
    const ops: Array<{ op: string; body: Record<string, unknown> }> = []
    const fakeChat: ChatManager = {
      start: async () => undefined,
      stop: async () => undefined,
      onAgentConfigApplied: () => undefined,
      hasRunningChatInCheckout: async () => false,
      syncWorktreeBranch: async () => undefined,
      dispatch: async (op, body) => {
        ops.push({ op, body: (body ?? {}) as Record<string, unknown> })
        if (op === 'chat.create') return { chatId: 'scoutdev0001' }
        return { ok: true }
      },
    }

    const ctrl = new AbortController()
    ctrl.abort()
    const job: CronJob = {
      id: 'cron-dev',
      scope: { kind: 'device' },
      name: '设备巡检',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 3 * * *' },
      action: { mode: 'report_only', engine: 'codex', promptTemplate: '检查系统健康' },
      guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 60_000 },
      createdAt: '2026-12-02T00:00:00.000Z',
      updatedAt: '2026-12-02T00:00:00.000Z',
      consecutiveFailures: 0,
    }

    await runScoutSubtask({
      brokerRoot: root,
      job,
      gate: { pass: true, reason: 'ok' },
      memory: '',
      dismissed: [],
      chat: fakeChat,
      pollIntervalMs: 10,
      signal: ctrl.signal,
    })

    const createCall = ops.find(o => o.op === 'chat.create')
    expect(createCall?.body.mode).toBe('read-only')
    expect(createCall?.body.cwd).not.toBe(homedir())
    // Temp sandbox dir must be cleaned up after scout exits
    expect(existsSync(String(createCall?.body.cwd))).toBe(false)
  })

  it('does not exit early on lastSeq>1 without assistant reply, and immediately rejects & aborts on approval_req', async () => {
    const root = makeRoot()
    const scoutChatId = 'scoutpoll001'
    const ops: Array<{ op: string; body: Record<string, unknown> }> = []
    let sendCalled = false

    const fakeChat: ChatManager = {
      start: async () => undefined,
      stop: async () => undefined,
      onAgentConfigApplied: () => undefined,
      hasRunningChatInCheckout: async () => false,
      syncWorktreeBranch: async () => undefined,
      dispatch: async (op, body) => {
        ops.push({ op, body: (body ?? {}) as Record<string, unknown> })
        if (op === 'task.create') return { chatId: scoutChatId }
        if (op === 'chat.send') {
          sendCalled = true
          // First write 2 non-assistant events (e.g. user message + mode change) with idle state
          writeFakeChatFiles(root, scoutChatId, [
            {
              seq: 1,
              event: {
                type: 'message',
                message: { role: 'user', text: 'prompt', at: '2026-12-02T00:00:00.000Z' },
              },
            },
            { seq: 2, event: { type: 'mode', mode: 'plan' } },
          ])
          // After 40ms, emit an approval_req (simulating blocked scout)
          setTimeout(() => {
            writeFakeChatFiles(root, scoutChatId, [
              {
                seq: 1,
                event: {
                  type: 'message',
                  message: { role: 'user', text: 'prompt', at: '2026-12-02T00:00:00.000Z' },
                },
              },
              { seq: 2, event: { type: 'mode', mode: 'plan' } },
              {
                seq: 3,
                event: {
                  type: 'approval_req',
                  requestId: 'abcd1234-1',
                  kind: 'command',
                  tool: 'bash',
                  summary: 'rm -rf /',
                  choices: ['once', 'reject'],
                },
              },
            ])
          }, 40)
        }
        return { ok: true }
      },
    }

    const job: CronJob = {
      id: 'cron-block',
      scope: { kind: 'project', projectPath: '/workspace/app' },
      name: '审批阻塞测试',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 3 * * *' },
      action: { mode: 'proposal', engine: 'claude', promptTemplate: 'inspect' },
      guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 10_000 },
      createdAt: '2026-12-02T00:00:00.000Z',
      updatedAt: '2026-12-02T00:00:00.000Z',
      consecutiveFailures: 0,
    }

    await expect(
      runScoutSubtask({
        brokerRoot: root,
        job,
        gate: { pass: true, reason: 'ok' },
        memory: '',
        dismissed: [],
        chat: fakeChat,
        pollIntervalMs: 15,
      }),
    ).rejects.toThrow(/审批阻塞/)

    expect(sendCalled).toBe(true)
    const approveReject = ops.find(o => o.op === 'chat.approve')
    expect(approveReject?.body.decision).toBe('reject')
    expect(ops.some(o => o.op === 'task.archive')).toBe(true)
  })

  it('aborts runCronGate subprocess on AbortSignal, rejects unsafe gate.command, and retains failed orphan scout cleanup records', async () => {
    const root = makeRoot()

    // 1. CronStore gate.command validation
    const store = new CronStore(root, p => p === '/workspace/app')
    expect(() =>
      store.upsertJob(
        {
          scope: { kind: 'project', projectPath: '/workspace/app' },
          name: 'bad-newline',
          enabled: true,
          trigger: { kind: 'schedule', expr: '0 3 * * *' },
          gate: { command: 'echo ok\nrm -rf /' },
          action: { mode: 'proposal', engine: 'claude', promptTemplate: 'x' },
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
          action: { mode: 'proposal', engine: 'claude', promptTemplate: 'x' },
        },
        new Date('2026-12-02T00:00:00.000Z'),
        { kind: 'project', projectPath: '/workspace/app' },
      ),
    ).toThrow(/权限拒绝/)

    // 2. runCronGate aborts promptly when AbortSignal fires
    const ctrl = new AbortController()
    const gateJob: CronJob = {
      id: 'cron-gate-abort',
      scope: { kind: 'device' },
      name: 'gate abort',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 3 * * *' },
      gate: { command: 'sleep 10', timeoutMs: 30_000 },
      action: { mode: 'report_only', engine: 'claude', promptTemplate: 'x' },
      guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 60_000 },
      createdAt: '2026-12-02T00:00:00.000Z',
      updatedAt: '2026-12-02T00:00:00.000Z',
      consecutiveFailures: 0,
    }
    setTimeout(() => ctrl.abort(), 50)
    const startMs = Date.now()
    const gateRes = await runCronGate(gateJob, { homeDir: root, signal: ctrl.signal })
    expect(gateRes.pass).toBe(false)
    expect(gateRes.reason).toContain('中止')
    expect(Date.now() - startMs).toBeLessThan(3_000)

    // 3. Startup anti-entropy retains activeScout when task.archive fails
    store.addActiveScout({
      chatId: 'orphan123456',
      jobId: 'cron-1',
      scope: { kind: 'project', projectPath: '/workspace/app' },
      startedAt: '2026-12-02T00:00:00.000Z',
    })
    let shouldFailArchive = true
    const fakeChat: ChatManager = {
      start: async () => undefined,
      stop: async () => undefined,
      onAgentConfigApplied: () => undefined,
      hasRunningChatInCheckout: async () => false,
      syncWorktreeBranch: async () => undefined,
      dispatch: async op => {
        if (op === 'task.archive' && shouldFailArchive) {
          throw new Error('git worktree busy')
        }
        return { ok: true }
      },
    }
    const scheduler = new CronScheduler({
      brokerRoot: root,
      getChat: () => fakeChat,
      getHostAgent: () => null,
    })
    scheduler.start()
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(scheduler.store.listActiveScouts().map(s => s.chatId)).toEqual(['orphan123456'])
    await scheduler.stop()

    // Retry succeeds -> record removed
    shouldFailArchive = false
    scheduler.start()
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(scheduler.store.listActiveScouts()).toEqual([])
    await scheduler.stop()
  })

  it('Batch 5 P1-15: CronScheduler.runNow 透传 AbortSignal 到执行链路并及时中止', async () => {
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

  it('Batch 5 P2-8: scoutRunner 在 timeout 边界恰好完成时能提取最终 assistant 文本与提案', async () => {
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
            text: '调研完成。\n```json-proposals\n[{"title":"修复边界","summary":"摘要","context":"ctx","proposedPlan":"plan","severity":"medium","category":"bug","fingerprint":"fp-bound-1"}]\n```',
            at: '2026-12-02T00:00:01.000Z',
          },
        },
      },
    ])

    const fakeChat: ChatManager = {
      start: async () => undefined,
      stop: async () => undefined,
      onAgentConfigApplied: () => undefined,
      hasRunningChatInCheckout: async () => false,
      syncWorktreeBranch: async () => undefined,
      dispatch: async op => {
        if (op === 'task.create') return { chatId: scoutChatId }
        return { ok: true }
      },
    }

    const res = await runScoutSubtask({
      brokerRoot: root,
      chat: fakeChat,
      memory: '',
      dismissed: [],
      gate: { pass: true, reason: '' },
      job: {
        id: 'cron-bound',
        name: 'Boundary Scout',
        scope: { kind: 'project', projectPath: root },
        enabled: true,
        trigger: { kind: 'schedule', expr: '0 3 * * *' },
        gate: {},
        action: { mode: 'proposal', engine: 'claude', promptTemplate: 'inspect' },
        guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 0 },
        createdAt: '2026-12-02T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:00.000Z',
        consecutiveFailures: 0,
      },
      pollIntervalMs: 50,
    })

    expect(res.timedOut).toBe(false)
    expect(res.summary).toContain('调研完成')
    expect(res.proposals.length).toBe(1)
    expect(res.proposals[0]?.fingerprint).toBe('fp-bound-1')
  })
})
