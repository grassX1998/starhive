import { describe, expect, it } from 'vitest'

import { botRpcActionSchema } from './bot.js'
import type { CronJob } from './cron.js'
import {
  cronJobToScenarioFlow,
  flowApprovalPolicySchema,
  flowInputGuardSchema,
  flowTriggerSchema,
  githubIssueTriggerSourceSchema,
  githubRepoTriggerSourceSchema,
  scenarioFlowRunRecordSchema,
  scenarioFlowSchema,
  scenarioFlowUpsertInputSchema,
} from './flow.js'
import { hostAgentStreamEventSchema } from './hostAgentCore.js'

describe('Unified Flow protocol schemas', () => {
  it.each([
    {
      name: 'projectPath source',
      trigger: {
        kind: 'github_issue',
        source: { projectPath: '/srv/repo', deviceId: 'dev-1' },
        events: ['opened', 'labeled'],
        labelFilter: ['ai-triage'],
        requireMaintainerLabel: true,
        includeComments: true,
        pollIntervalSec: 120,
      },
    },
    {
      name: 'explicit accountId+owner+repo source',
      trigger: {
        kind: 'github_issue',
        source: { accountId: 'acc_1', owner: 'acme', repo: 'app' },
        events: ['commented'],
        pollIntervalSec: 60,
      },
    },
  ])('accepts valid github_issue trigger ($name)', ({ trigger }) => {
    expect(flowTriggerSchema.safeParse(trigger).success).toBe(true)
  })

  it('rejects github_issue trigger with pollIntervalSec < 60 or empty events', () => {
    expect(
      flowTriggerSchema.safeParse({
        kind: 'github_issue',
        source: { accountId: 'acc_1', owner: 'acme', repo: 'app' },
        events: ['opened'],
        pollIntervalSec: 30,
      }).success,
    ).toBe(false)
    expect(
      flowTriggerSchema.safeParse({
        kind: 'github_issue',
        source: { accountId: 'acc_1', owner: 'acme', repo: 'app' },
        events: [],
      }).success,
    ).toBe(false)
  })

  it('keeps githubIssueTriggerSourceSchema as alias of githubRepoTriggerSourceSchema', () => {
    expect(githubIssueTriggerSourceSchema).toBe(githubRepoTriggerSourceSchema)
  })

  it.each([
    {
      name: 'minimal projectPath source with defaults',
      input: {
        kind: 'github_workflow_run',
        source: { projectPath: '/srv/repo', deviceId: 'dev-1' },
      },
      expected: {
        branches: ['master', 'main'],
        conclusions: ['failure', 'timed_out'],
        events: ['push', 'workflow_dispatch', 'schedule'],
        pollIntervalSec: 180,
        includeFailedJobLogs: true,
        maxFailedJobs: 3,
      },
    },
    {
      name: 'explicit accountId+owner+repo with custom filters including cancelled and autoRerunTransient',
      input: {
        kind: 'github_workflow_run',
        source: { accountId: 'acc_1', owner: 'acme', repo: 'app' },
        branches: ['master', 'release/*'],
        workflows: ['CI', '.github/workflows/release.yml'],
        conclusions: ['failure', 'cancelled', 'startup_failure'],
        events: ['push', 'release'],
        pollIntervalSec: 120,
        includeFailedJobLogs: false,
        maxFailedJobs: 5,
        autoRerunTransient: { enabled: true },
      },
      expected: {
        branches: ['master', 'release/*'],
        conclusions: ['failure', 'cancelled', 'startup_failure'],
        events: ['push', 'release'],
        pollIntervalSec: 120,
        includeFailedJobLogs: false,
        maxFailedJobs: 5,
        autoRerunTransient: { enabled: true, maxRetriesPerRun: 1, cooldownSec: 300 },
      },
    },
  ])('parses valid github_workflow_run trigger ($name)', ({ input, expected }) => {
    const parsed = flowTriggerSchema.parse(input)
    expect(parsed.kind).toBe('github_workflow_run')
    if (parsed.kind === 'github_workflow_run') {
      expect(parsed.branches).toEqual(expected.branches)
      expect(parsed.conclusions).toEqual(expected.conclusions)
      expect(parsed.events).toEqual(expected.events)
      expect(parsed.pollIntervalSec).toBe(expected.pollIntervalSec)
      expect(parsed.includeFailedJobLogs).toBe(expected.includeFailedJobLogs)
      expect(parsed.maxFailedJobs).toBe(expected.maxFailedJobs)
      if (expected.autoRerunTransient !== undefined) {
        expect(parsed.autoRerunTransient).toEqual(expected.autoRerunTransient)
      }
    }
  })

  it.each([
    {
      name: 'pollIntervalSec below 60',
      input: { kind: 'github_workflow_run', source: { projectPath: '/srv/repo' }, pollIntervalSec: 30 },
    },
    {
      name: 'empty branches',
      input: { kind: 'github_workflow_run', source: { projectPath: '/srv/repo' }, branches: [] },
    },
    {
      name: 'maxFailedJobs > 5',
      input: { kind: 'github_workflow_run', source: { projectPath: '/srv/repo' }, maxFailedJobs: 6 },
    },
    {
      name: 'autoRerunTransient maxRetriesPerRun > 2',
      input: {
        kind: 'github_workflow_run',
        source: { projectPath: '/srv/repo' },
        autoRerunTransient: { enabled: true, maxRetriesPerRun: 3 },
      },
    },
    {
      name: 'invalid conclusion enum',
      input: {
        kind: 'github_workflow_run',
        source: { projectPath: '/srv/repo' },
        conclusions: ['success'],
      },
    },
  ])('rejects invalid github_workflow_run trigger ($name)', ({ input }) => {
    expect(flowTriggerSchema.safeParse(input).success).toBe(false)
  })

  it('accepts github_workflow_run as scenarioFlowRunRecordSchema.triggerSource', () => {
    const run = scenarioFlowRunRecordSchema.parse({
      runId: 'run_ci_1',
      flowId: 'flow_ci',
      botId: 'bot:scn_ci',
      triggerSource: 'github_workflow_run',
      status: 'completed',
      startedAt: '2026-01-01T00:00:00.000Z',
    })
    expect(run.triggerSource).toBe('github_workflow_run')
  })

  it('enforces FlowInputGuard allowAutoWriteOnUntrusted=false hard guardrail and rejects legacy author tier fields', () => {
    expect(
      flowInputGuardSchema.safeParse({
        maxInputChars: 8000,
        allowAutoWriteOnUntrusted: false,
      }).success,
    ).toBe(true)
    expect(
      flowInputGuardSchema.safeParse({
        allowAutoWriteOnUntrusted: true,
      }).success,
    ).toBe(false)
    expect(
      flowInputGuardSchema.safeParse({
        minAuthorTier: 'any_with_taint',
      }).success,
    ).toBe(false)
    expect(
      flowInputGuardSchema.safeParse({
        trustedAuthors: ['maintainer-a'],
      }).success,
    ).toBe(false)
  })

  it('validates FlowApprovalPolicy with deliveryOverride and publicWriteMode', () => {
    const parsed = flowApprovalPolicySchema.parse({
      mode: 'auto_if_trusted',
      maxAutoDispatchesPerDay: 5,
      deliveryOverride: { mode: 'autopilot', autoMerge: true, draft: false },
      publicWriteMode: 'draft_for_approval',
    })
    expect(parsed.mode).toBe('auto_if_trusted')
    expect(parsed.deliveryOverride?.autoMerge).toBe(true)
  })

  it('supports flows_changed stream event, flow.get RPC action, and audit run record fields', () => {
    expect(botRpcActionSchema.safeParse('flow.get').success).toBe(true)

    const flow = scenarioFlowSchema.parse({
      id: 'flow_1',
      botId: 'bot:scn_triage',
      name: 'Issue Triage',
      enabled: true,
      trigger: {
        kind: 'github_issue',
        source: { projectPath: '/srv/repo' },
        events: ['opened'],
      },
      inputGuard: { allowAutoWriteOnUntrusted: false },
      steps: [
        {
          id: 's1',
          kind: 'dispatch_task',
          target: { deviceId: 'dev-1', projectPath: '/srv/repo' },
          mode: 'readonly_scout',
          engine: 'claude',
          promptTemplate: 'triage',
          awaitCompletion: true,
          autoRecycleWorktree: true,
        },
      ],
      approvalPolicy: { mode: 'manual', publicWriteMode: 'draft_for_approval' },
      updatedAt: 1_000,
    })

    expect(flow.sourceTrust).toBe('trusted')
    expect(
      hostAgentStreamEventSchema.safeParse({ type: 'flows_changed', flows: [flow] }).success,
    ).toBe(true)

    const run = scenarioFlowRunRecordSchema.parse({
      runId: 'run_1',
      flowId: flow.id,
      botId: flow.botId,
      triggerSource: 'github_issue',
      status: 'notified',
      startedAt: '2026-01-01T00:00:00.000Z',
      sourceTrust: 'untrusted',
      taintSources: ['issue:#42:@external'],
      guardBlocks: ['append_memory'],
      downgradedReason: '外部不可信来源降级为人工审批',
      createdPlanTaskIds: ['task_plan_1'],
      autoDispatchedTaskIds: [],
    })
    expect(run.sourceTrust).toBe('untrusted')
    expect(run.taintSources).toEqual(['issue:#42:@external'])

    const upserted = scenarioFlowUpsertInputSchema.parse({
      name: 'Triage',
      sourceTrust: 'untrusted',
      trigger: flow.trigger,
      inputGuard: flow.inputGuard,
      steps: flow.steps,
      approvalPolicy: flow.approvalPolicy,
    })
    expect(upserted.sourceTrust).toBe('untrusted')
  })

  it.each([
    { legacy: 'T0', expected: 'trusted' },
    { legacy: 'T1', expected: 'untrusted' },
    { legacy: 'T2', expected: 'untrusted' },
  ])('migrates legacy run record trustTier=$legacy to sourceTrust=$expected within 3-day window', ({
    legacy,
    expected,
  }) => {
    const run = scenarioFlowRunRecordSchema.parse({
      runId: `run_${legacy}`,
      flowId: 'flow_1',
      botId: 'bot:scn_triage',
      triggerSource: 'github_issue',
      status: 'completed',
      startedAt: '2026-01-01T00:00:00.000Z',
      trustTier: legacy,
    })
    expect(run.sourceTrust).toBe(expected)
    expect('trustTier' in run).toBe(false)
  })

  it.each([
    { mode: 'plan' as const, expectedApproval: 'manual', expectedRecycle: true },
    { mode: 'report_only' as const, expectedApproval: 'report_only', expectedRecycle: true },
    { mode: 'task' as const, expectedApproval: 'auto_if_trusted', expectedRecycle: undefined },
  ])('maps legacy CronJob ($mode) to UnifiedFlow with approvalPolicy & awaitCompletion', ({
    mode,
    expectedApproval,
    expectedRecycle,
  }) => {
    const job: CronJob = {
      id: `job_${mode}`,
      scope: { kind: 'project', projectPath: '/srv/app' },
      name: `Job ${mode}`,
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 2 * * *' },
      gate: {
        requireGitChangesSinceLastRun: true,
        requireDirChangesSinceLastRun: true,
      },
      action: { mode, engine: 'claude', promptTemplate: 'inspect' },
      guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 3, timeoutMs: 600_000 },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      lastHeadSha: 'abc1234',
      consecutiveFailures: 0,
    }

    const mapped = cronJobToScenarioFlow(job, 'bot:host:dev-1', 'dev-1')
    expect(mapped.approvalPolicy?.mode).toBe(expectedApproval)
    expect(mapped.lastHeadSha).toBe('abc1234')
    expect(mapped.preflight?.requireDirChangesSinceLastRun).toBe(true)
    const step = mapped.steps[0]!
    expect(step.kind).toBe('dispatch_task')
    if (step.kind === 'dispatch_task') {
      expect(step.awaitCompletion).toBe(true)
      expect(step.autoRecycleWorktree).toBe(expectedRecycle)
    }
  })
})
