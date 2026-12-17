import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { BotDefinition, ScenarioFlow } from '@starhive/protocol'

import { ensureChatDir, patchChatMeta, writeChatMeta, type ChatMeta } from '../chat/log.js'
import { writeTaskRemoteStatus } from '../scm/remoteStatusStore.js'
import { ScenarioFlowEngine } from './engine.js'
import { GitHubWorkflowRunPoller } from './githubWorkflowRunPoller.js'
import { ScenarioFlowStore } from './store.js'

interface MockRunState {
  etag: string
  runs: Array<Record<string, unknown>>
  jobsByRunId: Record<number, Array<Record<string, unknown>>>
  logsByJobId: Record<number, string>
}

async function startMockServer(state: MockRunState): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1')
      const pathname = urlObj.pathname
      const sendJson = (status: number, data: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
        res.end(JSON.stringify(data))
      }
      if (pathname === '/repos/acme/app/actions/runs') {
        if (req.headers['if-none-match'] === state.etag) {
          res.writeHead(304, { ETag: state.etag })
          res.end()
          return
        }
        sendJson(200, { total_count: state.runs.length, workflow_runs: state.runs }, { ETag: state.etag })
        return
      }
      const jobsMatch = /^\/repos\/acme\/app\/actions\/runs\/(\d+)\/jobs$/.exec(pathname)
      if (jobsMatch !== null) {
        const jobs = state.jobsByRunId[Number(jobsMatch[1])] ?? []
        sendJson(200, { total_count: jobs.length, jobs })
        return
      }
      const logMatch = /^\/repos\/acme\/app\/actions\/jobs\/(\d+)\/logs$/.exec(pathname)
      if (logMatch !== null) {
        const log = state.logsByJobId[Number(logMatch[1])]
        if (log === undefined) {
          sendJson(404, { message: 'not found' })
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(log)
        return
      }
      sendJson(404, { message: 'not found' })
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${String(addr.port)}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

function makeBot(): BotDefinition {
  return {
    id: 'bot:ci-guard',
    name: 'CI Guard',
    description: 'CI auto-repair guard test bot',
    kind: 'scenario',
    hostDeviceId: 'dev-1',
    scope: { mode: 'scoped', deviceIds: ['dev-1'] },
    attentionPolicy: { notifyMinSeverity: 'medium', autoHandleRoutine: true },
    personaPrompt: '',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  }
}

function makeFailedRun(id: number, sha: string, updatedAt: string, commitMessage: string): Record<string, unknown> {
  return {
    id,
    run_number: id,
    run_attempt: 1,
    name: 'CI',
    path: '.github/workflows/ci.yml',
    head_branch: 'master',
    head_sha: sha,
    event: 'push',
    status: 'completed',
    conclusion: 'failure',
    actor: { login: 'dev' },
    head_commit: { message: commitMessage },
    created_at: updatedAt,
    updated_at: updatedAt,
  }
}

function makeSuccessRun(id: number, sha: string, updatedAt: string): Record<string, unknown> {
  return {
    id,
    run_number: id,
    run_attempt: 1,
    name: 'CI',
    path: '.github/workflows/ci.yml',
    head_branch: 'master',
    head_sha: sha,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    actor: { login: 'dev' },
    head_commit: { message: 'fix: green build' },
    created_at: updatedAt,
    updated_at: updatedAt,
  }
}

function makeScoutFindingJson(sig: string, fp: string): string {
  return [
    '```json-findings',
    JSON.stringify([
      {
        title: `Fix ${sig}`,
        category: 'bug',
        severity: 'high',
        fingerprint: fp,
        failureSignature: sig,
        summary: `CI failure ${sig}`,
        context: 'Typecheck error in src/app.ts',
        proposedPlan: 'Fix type annotation',
        affectedFiles: ['src/app.ts'],
      },
    ]),
    '```',
  ].join('\n')
}

describe('Auto-repair circuit breaker, signature cooldown & single-repo concurrency lock', () => {
  let root: string
  let mock: { baseUrl: string; close: () => Promise<void> }
  let state: MockRunState
  let nowMs: number
  let store: ScenarioFlowStore
  let autoDispatched: string[]
  let planTasks: string[]
  let nextFindingJson: string
  let engine: ScenarioFlowEngine
  let poller: GitHubWorkflowRunPoller
  let flow: ScenarioFlow

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'starhive-autorepair-guard-'))
    nowMs = Date.parse('2026-12-17T08:00:00.000Z')
    state = { etag: '"e1"', runs: [], jobsByRunId: {}, logsByJobId: {} }
    mock = await startMockServer(state)
    autoDispatched = []
    planTasks = []
    nextFindingJson = makeScoutFindingJson('ts2322:src/app.ts', 'bug:ts2322:src/app.ts')

    const bot = makeBot()
    store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: botId => join(root, 'bots', botId.replace(/[^a-z0-9_-]/gi, '_')),
      now: () => nowMs,
    })

    flow = await store.upsertFlow(bot.id, {
      id: 'flow_ci_autorepair',
      name: 'CI Auto-Repair',
      enabled: true,
      trigger: {
        kind: 'github_workflow_run',
        source: { accountId: 'acc1', owner: 'acme', repo: 'app' },
        branches: ['master'],
        conclusions: ['failure'],
        events: ['push'],
        pollIntervalSec: 60,
        includeFailedJobLogs: true,
        maxFailedJobs: 2,
      },
      steps: [
        {
          id: 'scout',
          kind: 'dispatch_task',
          target: { deviceId: 'dev-1', projectPath: '/repo/app' },
          mode: 'readonly_scout',
          engine: 'agy',
          promptTemplate: 'Diagnose {{trigger.fencedText}}',
          awaitCompletion: true,
        },
      ],
      approvalPolicy: {
        mode: 'auto_if_trusted',
        maxAutoDispatchesPerDay: 5,
        autoRepairGuardrails: {
          maxConsecutiveAutoRepairs: 2,
          signatureCooldownHours: 24,
          maxActivePerRepo: 1,
        },
      },
    })

    engine = new ScenarioFlowEngine({
      selfDeviceId: 'dev-1',
      store,
      listHostedBots: () => [bot],
      getBot: id => (id === bot.id ? bot : undefined),
      getTags: () => ({ version: 1, deviceTags: {}, projectTags: {}, updatedAt: nowMs }),
      listKnownDeviceIds: () => ['dev-1'],
      dispatchTask: async () => ({ chatId: `scout_${String(Math.random()).slice(2, 8)}` }),
      waitForTaskCompletion: async () => ({
        finalAssistantText: nextFindingJson,
        timedOut: false,
        aborted: false,
      }),
      onAutoDispatchFinding: async ({ finding }) => {
        const id = `exec_${String(autoDispatched.length + 1)}`
        autoDispatched.push(`${id}:${finding.failureSignature ?? finding.fingerprint}`)
        return { taskChatId: id }
      },
      onFindingToPlanTask: async ({ finding }) => {
        const id = `plan_${String(planTasks.length + 1)}`
        planTasks.push(`${id}:${finding.failureSignature ?? finding.fingerprint}`)
        return { chatId: id, reused: false }
      },
      now: () => nowMs,
    })

    poller = new GitHubWorkflowRunPoller({
      store,
      engine,
      listHostedBots: () => [bot],
      getBotStateDir: botId => store.getBotStateDir(botId),
      resolveTarget: async () => ({
        apiBaseUrl: mock.baseUrl,
        token: 'ghp_test',
        owner: 'acme',
        repo: 'app',
        ownerRepo: 'acme/app',
      }),
      now: () => nowMs,
    })
  })

  afterEach(async () => {
    await mock.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('trips circuit breaker after 2 consecutive Starhive-Auto-Repair red runs and resets on green run', async () => {
    // 1st auto-repair commit fails CI -> count becomes 1 (not tripped yet), auto-dispatches
    state.etag = '"e-1"'
    state.runs = [
      makeFailedRun(101, 'sha-r1', '2026-12-17T07:55:00.000Z', 'fix: repair 1\n\nStarhive-Auto-Repair: flow_ci_autorepair'),
    ]
    nextFindingJson = makeScoutFindingJson('sig-1', 'bug:sig-1:src/app.ts')
    const r1 = await poller.pollFlow('bot:ci-guard', flow.id, { force: true })
    expect(r1.triggeredRuns).toHaveLength(1)
    expect(autoDispatched).toHaveLength(1)
    expect(planTasks).toHaveLength(0)
    expect(poller.readCursors('bot:ci-guard')[flow.id]?.autoRepairCircuit?.consecutiveAutoRepairs).toBe(1)

    // 2nd consecutive auto-repair commit fails CI -> count reaches 2 -> trips circuit breaker & downgrades to Plan Task
    nowMs += 120_000
    state.etag = '"e-2"'
    state.runs = [
      makeFailedRun(102, 'sha-r2', '2026-12-17T08:01:00.000Z', 'fix: repair 2\n\nStarhive-Auto-Repair: flow_ci_autorepair'),
    ]
    nextFindingJson = makeScoutFindingJson('sig-2', 'bug:sig-2:src/app.ts')
    const r2 = await poller.pollFlow('bot:ci-guard', flow.id, { force: true })
    expect(r2.triggeredRuns).toHaveLength(1)
    expect(r2.triggeredRuns[0]?.guardBlocks).toContain('circuit_breaker:consecutive_auto_repairs')
    expect(r2.triggeredRuns[0]?.downgradedReason).toContain('自迭代熔断器已触发')
    expect(autoDispatched).toHaveLength(1)
    expect(planTasks).toHaveLength(1)
    expect(poller.readCursors('bot:ci-guard')[flow.id]?.autoRepairCircuit?.trippedAt).toBeDefined()

    // Green run on master resets circuit breaker to 0
    nowMs += 120_000
    state.etag = '"e-3"'
    state.runs = [makeSuccessRun(103, 'sha-green', '2026-12-17T08:03:00.000Z')]
    await poller.pollFlow('bot:ci-guard', flow.id, { force: true })
    const afterGreen = poller.readCursors('bot:ci-guard')[flow.id]?.autoRepairCircuit
    expect(afterGreen?.consecutiveAutoRepairs).toBe(0)
    expect(afterGreen?.trippedAt).toBeUndefined()

    // Subsequent failure after green run can auto-dispatch again
    nowMs += 120_000
    state.etag = '"e-4"'
    state.runs = [makeFailedRun(104, 'sha-new', '2026-12-17T08:05:00.000Z', 'feat: normal commit')]
    nextFindingJson = makeScoutFindingJson('sig-3', 'bug:sig-3:src/app.ts')
    const r4 = await poller.pollFlow('bot:ci-guard', flow.id, { force: true })
    expect(r4.triggeredRuns).toHaveLength(1)
    expect(autoDispatched).toHaveLength(2)
  })

  it('enforces 24h signature cooldown and allows auto-dispatch again after cooldown expires', async () => {
    state.etag = '"c-1"'
    state.runs = [makeFailedRun(201, 'sha-c1', '2026-12-17T07:56:00.000Z', 'feat: break test')]
    nextFindingJson = makeScoutFindingJson('err:vitest:foo', 'bug:foo:src/app.ts')
    await poller.pollFlow('bot:ci-guard', flow.id, { force: true })
    expect(autoDispatched).toHaveLength(1)
    expect(planTasks).toHaveLength(0)
    expect(poller.readCursors('bot:ci-guard')[flow.id]?.repairedSignatures?.['err:vitest:foo']).toBeDefined()

    // Same signature 2 hours later -> blocked by 24h cooldown and downgraded to Plan Task
    nowMs += 2 * 3_600_000
    state.etag = '"c-2"'
    state.runs = [makeFailedRun(202, 'sha-c2', '2026-12-17T09:56:00.000Z', 'feat: still broken')]
    const r2 = await poller.pollFlow('bot:ci-guard', flow.id, { force: true })
    expect(r2.triggeredRuns[0]?.guardBlocks).toContain('cooldown:failure_signature_active')
    expect(autoDispatched).toHaveLength(1)
    expect(planTasks).toHaveLength(1)

    // Same signature 25 hours after first dispatch -> cooldown expired, auto-dispatch allowed
    nowMs += 23 * 3_600_000 + 60_000
    state.etag = '"c-3"'
    state.runs = [makeFailedRun(203, 'sha-c3', '2026-12-18T09:00:00.000Z', 'feat: regression')]
    const r3 = await poller.pollFlow('bot:ci-guard', flow.id, { force: true })
    expect(r3.triggeredRuns[0]?.guardBlocks ?? []).not.toContain('cooldown:failure_signature_active')
    expect(autoDispatched).toHaveLength(2)
  })

  it('blocks duplicate auto-dispatch when an active unarchived/unmerged auto-repair task exists for the repo', async () => {
    const activeChatId = 'taskactive01'
    await ensureChatDir(root, activeChatId)
    const meta: ChatMeta = {
      chatId: activeChatId,
      engine: 'agy',
      cwd: '/repo/app',
      mode: 'agent',
      kind: 'task',
      taskIntent: 'execute',
      projectPath: '/repo/app',
      worktree: { path: '/tmp/wt-1', branch: 'task/repair-1', baseBranch: 'master', managed: true },
      findingMeta: {
        fingerprint: 'bug:prev:src/app.ts',
        category: 'bug',
        severity: 'high',
        occurrenceCount: 1,
        sourceFlowId: flow.id,
      },
      createdAt: '2026-12-17T07:00:00.000Z',
      updatedAt: '2026-12-17T07:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    }
    await writeChatMeta(root, meta)
    await writeTaskRemoteStatus(root, activeChatId, {
      provider: 'github',
      host: 'github.com',
      ownerRepo: 'acme/app',
      branch: 'task/repair-1',
      baseBranch: 'master',
      ci: { state: 'running', total: 1, passed: 0, failed: 0, pending: 1, checks: [] },
      mergedIntoBase: false,
      syncedAt: '2026-12-17T07:50:00.000Z',
    })

    // Active unmerged execute task exists -> blocked by single-repo concurrency lock
    state.etag = '"l-1"'
    state.runs = [makeFailedRun(301, 'sha-l1', '2026-12-17T07:58:00.000Z', 'feat: another failure')]
    nextFindingJson = makeScoutFindingJson('sig-lock-1', 'bug:lock1:src/app.ts')
    const r1 = await poller.pollFlow('bot:ci-guard', flow.id, { force: true })
    expect(r1.triggeredRuns[0]?.guardBlocks).toContain('concurrency_lock:active_auto_repair_task')
    expect(autoDispatched).toHaveLength(0)
    expect(planTasks).toHaveLength(1)

    // Once the active task is archived, lock is released and auto-dispatch succeeds
    await patchChatMeta(root, activeChatId, { archived: true })
    nowMs += 120_000
    state.etag = '"l-2"'
    state.runs = [makeFailedRun(302, 'sha-l2', '2026-12-17T08:01:00.000Z', 'feat: failure after archive')]
    nextFindingJson = makeScoutFindingJson('sig-lock-2', 'bug:lock2:src/app.ts')
    const r2 = await poller.pollFlow('bot:ci-guard', flow.id, { force: true })
    expect(r2.triggeredRuns[0]?.guardBlocks ?? []).not.toContain('concurrency_lock:active_auto_repair_task')
    expect(autoDispatched).toHaveLength(1)
  })
})
