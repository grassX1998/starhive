import { describe, expect, it } from 'vitest'

import { botRpcActionSchema } from './bot.js'
import type { CronJob } from './cron.js'
import {
  cronJobToScenarioFlow,
  flowApprovalPolicySchema,
  flowInputGuardSchema,
  flowTriggerSchema,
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

  it('enforces FlowInputGuard allowAutoWriteOnUntrusted=false hard guardrail', () => {
    expect(
      flowInputGuardSchema.safeParse({
        minAuthorTier: 'any_with_taint',
        trustedAuthors: ['maintainer-a'],
        maxInputChars: 8000,
        allowAutoWriteOnUntrusted: false,
      }).success,
    ).toBe(true)
    expect(
      flowInputGuardSchema.safeParse({
        minAuthorTier: 'any_with_taint',
        allowAutoWriteOnUntrusted: true,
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
      inputGuard: { minAuthorTier: 'any_with_taint', allowAutoWriteOnUntrusted: false },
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
      trustTier: 'T2',
      taintSources: ['issue:#42:@external'],
      guardBlocks: ['append_memory'],
      downgradedReason: '外部不可信来源降级为人工审批',
      proposalIds: ['prop_1'],
      autoDispatchedProposalIds: [],
    })
    expect(run.trustTier).toBe('T2')
    expect(run.taintSources).toEqual(['issue:#42:@external'])

    expect(
      scenarioFlowUpsertInputSchema.safeParse({
        name: 'Triage',
        trigger: flow.trigger,
        inputGuard: flow.inputGuard,
        steps: flow.steps,
        approvalPolicy: flow.approvalPolicy,
      }).success,
    ).toBe(true)
  })

  it.each([
    { mode: 'proposal' as const, expectedApproval: 'manual', expectedRecycle: true },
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
        sessionReview: true,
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
    expect(mapped.preflight?.sessionReview).toBe(true)
    const step = mapped.steps[0]!
    expect(step.kind).toBe('dispatch_task')
    if (step.kind === 'dispatch_task') {
      expect(step.awaitCompletion).toBe(true)
      expect(step.autoRecycleWorktree).toBe(expectedRecycle)
    }
  })
})
