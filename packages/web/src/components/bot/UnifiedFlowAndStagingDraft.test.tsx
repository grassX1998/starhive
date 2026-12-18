import {
  DEFAULT_FLOW_ATTENTION_GATE,
  DEFAULT_FLOW_GUARDRAILS,
  scenarioFlowUpsertInputSchema,
  type ChatSummary,
  type ScenarioFlow,
  type ScenarioFlowRunRecord,
} from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { UiConnection } from '../../conn/UiConnection'
import { TaskArchiveDialog } from '../chat/TaskArchiveDialog'
import { TaskPlanReviewPanel } from '../chat/TaskStagingDrafts'
import { FlowDraftCard } from './FlowDraftCard'
import { FlowPanel } from './FlowPanel'

function makeScheduleFlow(overrides: Partial<ScenarioFlow> = {}): ScenarioFlow {
  return {
    id: 'flow_sched_1',
    botId: 'bot:starhive',
    name: '每日代码巡检',
    description: '只读巡检代码质量',
    enabled: true,
    sourceTrust: 'trusted',
    trigger: { kind: 'schedule', expr: '0 3 * * *' },
    steps: [
      {
        id: 'step-1',
        kind: 'dispatch_task',
        target: { deviceId: 'dev-1', projectPath: '/srv/app' },
        mode: 'readonly_scout',
        engine: 'claude',
        promptTemplate: '巡检近期提交',
        awaitCompletion: true,
        autoRecycleWorktree: true,
      },
    ],
    approvalPolicy: { mode: 'manual' },
    attentionGate: { ...DEFAULT_FLOW_ATTENTION_GATE },
    guardrails: { ...DEFAULT_FLOW_GUARDRAILS },
    createdBy: 'user',
    version: 1,
    updatedAt: 1_700_000_000_000,
    consecutiveFailures: 0,
    silentCount: 2,
    ...overrides,
  }
}

function makeIssueFlow(overrides: Partial<ScenarioFlow> = {}): ScenarioFlow {
  return makeScheduleFlow({
    id: 'flow_issue_1',
    name: 'GitHub Issue 自动分诊',
    trigger: {
      kind: 'github_issue',
      source: { accountId: 'gh-main', owner: 'octocat', repo: 'starhive' },
      events: ['opened', 'labeled'],
      labelFilter: ['ai-triage'],
      requireMaintainerLabel: true,
      includeComments: true,
      pollIntervalSec: 120,
    },
    inputGuard: {
      allowAutoWriteOnUntrusted: false,
    },
    approvalPolicy: {
      mode: 'manual',
      publicWriteMode: 'draft_for_approval',
    },
    ...overrides,
  })
}

function makeWorkflowRunFlow(overrides: Partial<ScenarioFlow> = {}): ScenarioFlow {
  return makeScheduleFlow({
    id: 'flow_ci_1',
    name: '主分支 CI/CD 监控',
    trigger: {
      kind: 'github_workflow_run',
      source: { accountId: 'gh-main', owner: 'octocat', repo: 'starhive' },
      branches: ['master', 'main'],
      workflows: ['CI', 'Release'],
      conclusions: ['failure', 'cancelled', 'timed_out'],
      events: ['push', 'workflow_dispatch', 'schedule', 'release'],
      pollIntervalSec: 180,
      includeFailedJobLogs: true,
      maxFailedJobs: 3,
      autoRerunTransient: { enabled: true, maxRetriesPerRun: 2, cooldownSec: 300 },
    },
    approvalPolicy: { mode: 'manual' },
    ...overrides,
  })
}

function makeIssuePlanTask(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: 'plan_issue_42',
    engine: 'claude',
    cwd: '/srv/app',
    mode: 'default',
    kind: 'task',
    taskIntent: 'plan',
    title: 'Issue #42 分诊建议：修复空指针异常',
    turnState: 'idle',
    pendingApprovals: 0,
    lastSeq: 2,
    findingMeta: {
      fingerprint: 'bug:npe:config',
      category: 'bug',
      severity: 'high',
      occurrenceCount: 2,
      affectedFiles: ['packages/broker/src/config.ts'],
      evidenceRefs: ['github:octocat/starhive#42'],
    },
    sourceTrust: 'untrusted',
    taintSources: ['issue_body:@external-user', 'issue_comment:@stranger'],
    stagingDrafts: [
      {
        id: 'draft_comment_1',
        kind: 'comment',
        platform: 'github',
        targetRef: 'octocat/starhive#42',
        body: '感谢反馈！我们已定位到空配置初始化问题，正在准备修复 PR。',
        status: 'staged',
      },
      {
        id: 'draft_labels_1',
        kind: 'add_labels',
        platform: 'github',
        targetRef: 'octocat/starhive#42',
        labels: ['bug', 'ai-triaged'],
        status: 'staged',
      },
    ],
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    ...overrides,
  }
}

describe('PR 5: Unified Flow 统一面板与 Magpie Staging Draft 确认 UI', () => {
  it('FlowPanel 统一展示定时与 GitHub Issue Flow，支持筛选、启停、编辑与预设创建 GitHub Issue Flow', async () => {
    const onUpsertFlow = vi.fn().mockResolvedValue(true)
    const onToggleFlow = vi.fn().mockResolvedValue(true)
    const onRunFlowNow = vi.fn().mockResolvedValue(true)
    const onDeleteFlow = vi.fn().mockResolvedValue(true)
    const runs: ScenarioFlowRunRecord[] = [
      {
        runId: 'run-1',
        flowId: 'flow_issue_1',
        botId: 'bot:starhive',
        triggerSource: 'github_issue',
        status: 'notified',
        startedAt: '2026-12-15T00:00:00.000Z',
        stepResults: [],
        sourceTrust: 'untrusted',
        guardBlocks: ['blocked_auto_write'],
        downgradedReason: '外部不可信输入强制降级只读分诊',
        summary: '已生成 1 条待审提案',
      },
    ]

    render(
      <FlowPanel
        hostDeviceId="dev-1"
        managedProjects={['/srv/app']}
        flows={[makeScheduleFlow(), makeIssueFlow()]}
        recentRuns={runs}
        onUpsertFlow={onUpsertFlow}
        onToggleFlow={onToggleFlow}
        onDeleteFlow={onDeleteFlow}
        onRunFlowNow={onRunFlowNow}
      />,
    )

    expect(screen.getByTestId('bot-flow-panel')).toHaveTextContent('Unified Flows (2/2)')
    expect(screen.getByTestId('flow-security-badge-flow_issue_1')).toHaveTextContent('外部仅分诊')
    // 最近执行轨迹默认折叠，并在折叠态给出异常高亮提示
    expect(screen.getByTestId('flow-recent-runs-toggle')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId('flow-recent-runs-alert')).toHaveTextContent('1 异常')
    expect(screen.queryByTestId('flow-recent-runs-list')).toBeNull()
    fireEvent.click(screen.getByTestId('flow-recent-runs-toggle'))
    expect(screen.getByTestId('flow-recent-runs-toggle')).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('flow-recent-runs-list')).toHaveTextContent('安全拦截 1')
    expect(screen.getByTestId('flow-recent-runs-list')).toHaveTextContent('降级只读')
    // 展开轨迹列表后默认仍不裸吐 runId / 降级原因明细，点击单条就地展开
    expect(screen.queryByTestId('flow-run-detail-run-1')).toBeNull()
    fireEvent.click(screen.getByTestId('flow-run-toggle-run-1'))
    expect(screen.getByTestId('flow-run-detail-run-1')).toHaveTextContent('runId: run-1')
    expect(screen.getByTestId('flow-run-detail-run-1')).toHaveTextContent(
      '降级原因：外部不可信输入强制降级只读分诊',
    )

    // 按触发源筛选仅显示 GitHub Issue
    fireEvent.click(screen.getByTestId('flow-filter-github_issue'))
    expect(screen.queryByTestId('flow-item-flow_sched_1')).toBeNull()
    expect(screen.getByTestId('flow-item-flow_issue_1')).toBeTruthy()

    // 切换回全部并编辑已有 Flow
    fireEvent.click(screen.getByTestId('flow-filter-all'))
    fireEvent.click(screen.getByTestId('flow-edit-flow_sched_1'))
    fireEvent.change(screen.getByTestId('flow-name-input'), { target: { value: '每日巡检 v2' } })
    fireEvent.click(screen.getByTestId('flow-save-btn'))
    await waitFor(() => {
      expect(onUpsertFlow).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'flow_sched_1',
          name: '每日巡检 v2',
          trigger: { kind: 'schedule', expr: '0 3 * * *' },
        }),
      )
    })

    // 通过预设新建 GitHub Issue Flow（显式 owner/repo）
    fireEvent.click(screen.getByTestId('flow-new-btn'))
    fireEvent.click(screen.getByTestId('flow-preset-github-issue'))
    fireEvent.click(screen.getByTestId('flow-issue-source-explicit'))
    fireEvent.change(screen.getByTestId('flow-issue-account-input'), { target: { value: 'gh-prod' } })
    fireEvent.change(screen.getByTestId('flow-issue-owner-input'), { target: { value: 'acme' } })
    fireEvent.change(screen.getByTestId('flow-issue-repo-input'), { target: { value: 'core' } })
    fireEvent.change(screen.getByTestId('flow-issue-labels-input'), { target: { value: 'bug, ai-triage' } })
    fireEvent.click(screen.getByTestId('flow-issue-maintainer-label'))
    fireEvent.click(screen.getByTestId('flow-save-btn'))

    await waitFor(() => {
      expect(onUpsertFlow).toHaveBeenLastCalledWith(
        expect.objectContaining({
          name: 'GitHub Issue 自动分诊',
          trigger: expect.objectContaining({
            kind: 'github_issue',
            source: { accountId: 'gh-prod', owner: 'acme', repo: 'core' },
            events: ['opened', 'labeled'],
            labelFilter: ['bug', 'ai-triage'],
            requireMaintainerLabel: true,
          }),
          inputGuard: { allowAutoWriteOnUntrusted: false },
          approvalPolicy: { mode: 'manual', publicWriteMode: 'draft_for_approval' },
        }),
      )
    })
  })

  it('TaskPlanReviewPanel 展示 findingMeta、T2 信任徽标、反注入提示，并支持勾选/编辑 Staging Drafts 确定性外发', async () => {
    const planTask = makeIssuePlanTask()
    const executeTaskStagingDrafts = vi.fn().mockResolvedValue({
      chatId: planTask.chatId,
      sentCount: 2,
      stagingDrafts: planTask.stagingDrafts!.map(d => ({ ...d, status: 'approved_sent' as const })),
    })
    const onNotice = vi.fn()
    const conn = { executeTaskStagingDrafts } as unknown as UiConnection

    render(
      <TaskPlanReviewPanel
        connection={conn}
        connectionOpen
        deviceOnline
        deviceId="dev-1"
        chat={planTask}
        onNotice={onNotice}
      />,
    )

    expect(screen.getByTestId('task-finding-meta')).toHaveTextContent('巡检发现 · 高危')
    expect(screen.getByTestId('task-finding-meta')).toHaveTextContent('累计发现 ×2')
    expect(screen.getByTestId('task-trust-badge-plan_issue_42')).toHaveTextContent(
      '外部不可信 (untrusted) · 已降级人工审批',
    )
    expect(screen.getByTestId('task-issue-link-plan_issue_42')).toHaveAttribute(
      'href',
      'https://github.com/octocat/starhive/issues/42',
    )
    expect(screen.getByTestId('task-anti-injection-notice')).toHaveTextContent(
      '反 Prompt 注入安全提示',
    )

    // 勾选两条草稿并原地编辑评论与标签
    fireEvent.click(screen.getByTestId('staging-draft-check-draft_comment_1'))
    fireEvent.change(screen.getByTestId('staging-draft-body-draft_comment_1'), {
      target: { value: '人工核验后的回复内容：已在 #99 修复。' },
    })
    fireEvent.click(screen.getByTestId('staging-draft-check-draft_labels_1'))
    fireEvent.change(screen.getByTestId('staging-draft-labels-draft_labels_1'), {
      target: { value: 'bug, confirmed' },
    })

    fireEvent.click(screen.getByTestId('staging-drafts-send-plan_issue_42'))

    await waitFor(() => {
      expect(executeTaskStagingDrafts).toHaveBeenCalledWith('dev-1', {
        chatId: 'plan_issue_42',
        approvedDraftIds: ['draft_comment_1', 'draft_labels_1'],
        editedDrafts: [
          { id: 'draft_comment_1', body: '人工核验后的回复内容：已在 #99 修复。' },
          { id: 'draft_labels_1', labels: ['bug', 'confirmed'] },
        ],
        humanConfirmed: true,
      })
    })
    expect(onNotice).toHaveBeenCalledWith('已确定性外发 2 条公开写回草稿')
    expect(screen.getByTestId('staging-draft-status-draft_comment_1')).toHaveTextContent('已发送')
  })

  it('TaskArchiveDialog 对带 findingMeta 的 Plan Task 默认勾选永久忽略指纹并透传 dismissFindingPermanently', async () => {
    const planTask = makeIssuePlanTask()
    const archiveTask = vi.fn().mockResolvedValue({
      archived: true,
      reason: 'completed',
      cleanup: { worktreeRemoved: false, branchDeleted: false, terminalsKilled: 0, sharedByOthers: false },
    })
    const taskNonGitDiff = vi.fn().mockResolvedValue({ files: [], hasBackup: false })
    const onArchived = vi.fn()
    const conn = { archiveTask, taskNonGitDiff } as unknown as UiConnection

    render(
      <TaskArchiveDialog
        connection={conn}
        deviceId="dev-1"
        chat={planTask}
        terminalCount={0}
        sharedForkCount={0}
        onCancel={vi.fn()}
        onArchived={onArchived}
      />,
    )

    const checkbox = screen.getByTestId('archive-dismiss-finding-checkbox') as HTMLInputElement
    expect(checkbox.checked).toBe(true)
    fireEvent.change(screen.getByTestId('archive-dismiss-finding-reason'), {
      target: { value: '已在其他 PR 修复' },
    })
    fireEvent.click(screen.getByTestId('archive-confirm-btn'))

    await waitFor(() => {
      expect(archiveTask).toHaveBeenCalledWith('dev-1', 'plan_issue_42', false, {
        dismissFindingPermanently: true,
        dismissFindingReason: '已在其他 PR 修复',
      })
    })
    expect(onArchived).toHaveBeenCalledTimes(1)
  })

  it('FlowPanel 支持 github_workflow_run 展示、CI/CD 筛选、预设创建与编辑回填', async () => {
    const onUpsertFlow = vi.fn().mockResolvedValue(true)
    const ciAutoRerunFlow = makeWorkflowRunFlow()
    const ciManualFlow = makeWorkflowRunFlow({
      id: 'flow_ci_manual',
      name: 'Release 人工审批监控',
      trigger: {
        kind: 'github_workflow_run',
        source: { projectPath: '/srv/app', deviceId: 'dev-1' },
        branches: ['release'],
        conclusions: ['failure'],
        events: ['push'],
        pollIntervalSec: 300,
        includeFailedJobLogs: true,
        maxFailedJobs: 3,
      },
      approvalPolicy: { mode: 'report_only' },
    })

    render(
      <FlowPanel
        hostDeviceId="dev-1"
        managedProjects={['/srv/app']}
        flows={[makeScheduleFlow(), ciAutoRerunFlow, ciManualFlow]}
        recentRuns={[]}
        onUpsertFlow={onUpsertFlow}
        onToggleFlow={vi.fn().mockResolvedValue(true)}
        onDeleteFlow={vi.fn().mockResolvedValue(true)}
        onRunFlowNow={vi.fn().mockResolvedValue(true)}
      />,
    )

    // 面板展示 triggerLabel 与 securityBadge 区分自动重跑与仅分诊汇报
    expect(screen.getByTestId('flow-item-flow_ci_1')).toHaveTextContent(
      'CI/CD · octocat/starhive (master, main)',
    )
    expect(screen.getByTestId('flow-security-badge-flow_ci_1')).toHaveTextContent('自动重跑 ≤2次')
    expect(screen.getByTestId('flow-item-flow_ci_manual')).toHaveTextContent('CI/CD · app (release)')
    expect(screen.getByTestId('flow-security-badge-flow_ci_manual')).toHaveTextContent('仅分诊汇报')

    // CI/CD 筛选标签页
    fireEvent.click(screen.getByTestId('flow-filter-github_workflow_run'))
    expect(screen.queryByTestId('flow-item-flow_sched_1')).toBeNull()
    expect(screen.getByTestId('flow-item-flow_ci_1')).toBeTruthy()
    expect(screen.getByTestId('flow-item-flow_ci_manual')).toBeTruthy()

    // 展开详情查看分支/Workflow/自动重跑信息
    fireEvent.click(screen.getByTestId('flow-detail-flow_ci_1'))
    expect(screen.getByTestId('flow-detail-body-flow_ci_1')).toHaveTextContent('监听分支：master, main')
    expect(screen.getByTestId('flow-detail-body-flow_ci_1')).toHaveTextContent('Workflow 过滤：CI, Release')
    expect(screen.getByTestId('flow-detail-body-flow_ci_1')).toHaveTextContent('瞬态自动重跑：开启（最多 2 次）')

    // 编辑已有 github_workflow_run Flow 验证表单回填
    fireEvent.click(screen.getByTestId('flow-edit-flow_ci_1'))
    expect((screen.getByTestId('flow-trigger-kind-select') as HTMLSelectElement).value).toBe(
      'github_workflow_run',
    )
    expect((screen.getByTestId('flow-workflow-account-input') as HTMLInputElement).value).toBe('gh-main')
    expect((screen.getByTestId('flow-workflow-owner-input') as HTMLInputElement).value).toBe('octocat')
    expect((screen.getByTestId('flow-workflow-repo-input') as HTMLInputElement).value).toBe('starhive')
    expect((screen.getByTestId('flow-workflow-branches-input') as HTMLInputElement).value).toBe(
      'master, main',
    )
    expect((screen.getByTestId('flow-workflow-workflows-input') as HTMLInputElement).value).toBe(
      'CI, Release',
    )
    expect((screen.getByTestId('flow-workflow-auto-rerun-toggle') as HTMLInputElement).checked).toBe(true)
    expect((screen.getByTestId('flow-workflow-max-retries-input') as HTMLInputElement).value).toBe('2')

    fireEvent.change(screen.getByTestId('flow-workflow-poll-input'), { target: { value: '240' } })
    fireEvent.click(screen.getByTestId('flow-save-btn'))
    await waitFor(() => {
      expect(onUpsertFlow).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'flow_ci_1',
          trigger: expect.objectContaining({
            kind: 'github_workflow_run',
            pollIntervalSec: 240,
            autoRerunTransient: { enabled: true, maxRetriesPerRun: 2, cooldownSec: 300 },
          }),
        }),
      )
    })

    // 通过「主分支 CI/CD 监控」一键预设新建 Flow
    fireEvent.click(screen.getByTestId('flow-new-btn'))
    fireEvent.click(screen.getByTestId('flow-preset-github-workflow-run'))
    expect((screen.getByTestId('flow-name-input') as HTMLInputElement).value).toBe('主分支 CI/CD 监控')
    expect((screen.getByTestId('flow-workflow-branches-input') as HTMLInputElement).value).toBe(
      'master, main',
    )
    expect((screen.getByTestId('flow-workflow-workflows-input') as HTMLInputElement).value).toBe(
      'CI, Release',
    )
    expect(
      (screen.getByTestId('flow-workflow-conclusion-cancelled') as HTMLInputElement).checked,
    ).toBe(false)
    expect(
      (screen.getByTestId('flow-workflow-event-pull_request') as HTMLInputElement).checked,
    ).toBe(false)
    const promptVal = (screen.getByTestId('flow-prompt-input') as HTMLTextAreaElement).value
    expect(promptVal).toContain('{{trigger.workflowName}}')
    expect(promptVal).toContain('{{trigger.runId}}')
    expect(promptVal).toContain('{{trigger.failedJobs}}')
    expect(promptVal).toContain('{{trigger.fencedText}}')

    // 切换显式仓库并开启自动重跑后保存
    fireEvent.click(screen.getByTestId('flow-workflow-source-explicit'))
    fireEvent.change(screen.getByTestId('flow-workflow-account-input'), { target: { value: 'gh-ops' } })
    fireEvent.change(screen.getByTestId('flow-workflow-owner-input'), { target: { value: 'acme' } })
    fireEvent.change(screen.getByTestId('flow-workflow-repo-input'), { target: { value: 'infra' } })
    fireEvent.click(screen.getByTestId('flow-workflow-auto-rerun-toggle'))
    fireEvent.change(screen.getByTestId('flow-workflow-max-retries-input'), { target: { value: '2' } })
    fireEvent.click(screen.getByTestId('flow-save-btn'))

    await waitFor(() => {
      expect(onUpsertFlow).toHaveBeenLastCalledWith(
        expect.objectContaining({
          name: '主分支 CI/CD 监控',
          approvalPolicy: { mode: 'manual' },
          trigger: expect.objectContaining({
            kind: 'github_workflow_run',
            source: { accountId: 'gh-ops', owner: 'acme', repo: 'infra' },
            branches: ['master', 'main'],
            workflows: ['CI', 'Release'],
            conclusions: ['failure', 'timed_out'],
            events: ['push', 'workflow_dispatch', 'schedule', 'release'],
            pollIntervalSec: 180,
            autoRerunTransient: { enabled: true, maxRetriesPerRun: 2, cooldownSec: 300 },
          }),
        }),
      )
    })
  })

  it('FlowDraftCard 正确渲染 github_workflow_run 触发器摘要（仓库、分支、Workflow 与自动重跑）', () => {
    const ciFlow = makeWorkflowRunFlow()
    const { rerender } = render(
      <FlowDraftCard
        flow={{
          name: ciFlow.name,
          enabled: true,
          sourceTrust: 'trusted',
          trigger: ciFlow.trigger,
          steps: ciFlow.steps,
        }}
        onConfirmEnable={vi.fn().mockResolvedValue(true)}
      />,
    )

    expect(screen.getByTestId('flow-draft-card')).toHaveTextContent(
      'CI/CD · octocat/starhive (master, main) · Workflow: CI, Release · 自动重跑 ≤2次',
    )

    rerender(
      <FlowDraftCard
        flow={{
          name: '只读 CI 监控',
          enabled: true,
          sourceTrust: 'trusted',
          trigger: {
            kind: 'github_workflow_run',
            source: { projectPath: '/srv/app' },
            branches: ['master'],
            conclusions: ['failure'],
            events: ['push'],
            pollIntervalSec: 180,
            includeFailedJobLogs: true,
            maxFailedJobs: 3,
          },
          steps: ciFlow.steps,
        }}
        onConfirmEnable={vi.fn().mockResolvedValue(true)}
      />,
    )

    expect(screen.getByTestId('flow-draft-card')).toHaveTextContent(
      'CI/CD · /srv/app (master) · 不自动重跑',
    )

    rerender(
      <FlowDraftCard
        flow={{
          name: '主分支 CI 0 确认自迭代',
          enabled: true,
          sourceTrust: 'trusted',
          trigger: ciFlow.trigger,
          steps: ciFlow.steps,
          approvalPolicy: {
            mode: 'auto_if_trusted',
            maxAutoDispatchesPerDay: 5,
            deliveryOverride: { maxAutoMergeFiles: 0, maxAutoMergeDiffLines: 1500 },
            autoRepairGuardrails: { maxConsecutiveAutoRepairs: 3, signatureCooldownHours: 12 },
          },
        }}
        onConfirmEnable={vi.fn().mockResolvedValue(true)}
      />,
    )
    expect(screen.getByTestId('flow-draft-auto-repair-guardrails')).toHaveTextContent(
      '自动修复护栏：不限文件 / ≤1500 行 · 连续熔断 3 次 · 冷却 12h · 每日上限 5',
    )
    expect(screen.getByTestId('flow-draft-auto-repair-guardrails')).toHaveTextContent('Draft PR')
  })

  it('FlowEditorForm 支持 auto_if_trusted 自动修复护栏配置、0 不限制语义、编辑无损回显与协议 Schema 校验', async () => {
    const onUpsertFlow = vi.fn().mockResolvedValue(true)
    const existingAutoFlow = makeWorkflowRunFlow({
      id: 'flow_ci_auto',
      name: '主分支 CI 自动修复',
      trigger: {
        kind: 'github_workflow_run',
        source: { projectPath: '/srv/app', deviceId: 'dev-1' },
        branches: ['master'],
        conclusions: ['failure'],
        events: ['push'],
        pollIntervalSec: 180,
        includeFailedJobLogs: true,
        maxFailedJobs: 3,
      },
      approvalPolicy: {
        mode: 'auto_if_trusted',
        maxAutoDispatchesPerDay: 6,
        deliveryOverride: {
          autoMerge: true,
          maxAutoMergeFiles: 0,
          maxAutoMergeDiffLines: 500,
        },
        autoRepairGuardrails: {
          maxConsecutiveAutoRepairs: 3,
          signatureCooldownHours: 48,
          maxActivePerRepo: 2,
        },
      },
    })

    render(
      <FlowPanel
        hostDeviceId="dev-1"
        managedProjects={['/srv/app']}
        flows={[existingAutoFlow]}
        recentRuns={[]}
        onUpsertFlow={onUpsertFlow}
        onToggleFlow={vi.fn().mockResolvedValue(true)}
        onDeleteFlow={vi.fn().mockResolvedValue(true)}
        onRunFlowNow={vi.fn().mockResolvedValue(true)}
      />,
    )

    expect(screen.getByTestId('flow-security-badge-flow_ci_auto')).toHaveTextContent('可信自动修复')
    fireEvent.click(screen.getByTestId('flow-detail-flow_ci_auto'))
    expect(screen.getByTestId('flow-detail-guardrails-flow_ci_auto')).toHaveTextContent(
      '文件不限 / ≤500 行 · 连续熔断 3 次 · 冷却 48h · 每日上限 6',
    )

    // 编辑已有 Flow：验证 0 与隐藏字段无损回显和保存
    fireEvent.click(screen.getByTestId('flow-edit-flow_ci_auto'))
    expect((screen.getByTestId('flow-guardrail-max-files-input') as HTMLInputElement).value).toBe('0')
    expect((screen.getByTestId('flow-guardrail-max-diff-lines-input') as HTMLInputElement).value).toBe('500')
    expect((screen.getByTestId('flow-guardrail-max-consecutive-input') as HTMLInputElement).value).toBe('3')
    expect((screen.getByTestId('flow-guardrail-cooldown-hours-input') as HTMLInputElement).value).toBe('48')
    expect((screen.getByTestId('flow-guardrail-max-daily-input') as HTMLInputElement).value).toBe('6')
    expect(screen.getByTestId('flow-auto-repair-safety-notice')).toHaveTextContent('.github/workflows/**')

    fireEvent.click(screen.getByTestId('flow-save-btn'))
    await waitFor(() => expect(onUpsertFlow).toHaveBeenCalledTimes(1))
    const editedPayload = scenarioFlowUpsertInputSchema.parse(onUpsertFlow.mock.calls[0]?.[0])
    expect(editedPayload.approvalPolicy).toEqual({
      mode: 'auto_if_trusted',
      maxAutoDispatchesPerDay: 6,
      deliveryOverride: { autoMerge: true, maxAutoMergeFiles: 0, maxAutoMergeDiffLines: 500 },
      autoRepairGuardrails: {
        maxConsecutiveAutoRepairs: 3,
        signatureCooldownHours: 48,
        maxActivePerRepo: 2,
      },
    })

    // 新建 github_workflow_run + auto_if_trusted，验证默认值与 0 关闭限制
    fireEvent.click(screen.getByTestId('flow-new-btn'))
    fireEvent.click(screen.getByTestId('flow-preset-github-workflow-run'))
    expect(screen.queryByTestId('flow-auto-repair-guardrails-section')).toBeNull()
    fireEvent.change(screen.getByTestId('flow-approval-mode-select'), {
      target: { value: 'auto_if_trusted' },
    })
    expect((screen.getByTestId('flow-guardrail-max-files-input') as HTMLInputElement).value).toBe('20')
    expect((screen.getByTestId('flow-guardrail-max-diff-lines-input') as HTMLInputElement).value).toBe('1000')
    expect((screen.getByTestId('flow-guardrail-max-consecutive-input') as HTMLInputElement).value).toBe('2')
    expect((screen.getByTestId('flow-guardrail-cooldown-hours-input') as HTMLInputElement).value).toBe('24')
    expect((screen.getByTestId('flow-guardrail-max-daily-input') as HTMLInputElement).value).toBe('3')

    fireEvent.change(screen.getByTestId('flow-guardrail-max-files-input'), { target: { value: '0' } })
    fireEvent.change(screen.getByTestId('flow-guardrail-max-diff-lines-input'), { target: { value: '0' } })
    fireEvent.change(screen.getByTestId('flow-guardrail-max-consecutive-input'), { target: { value: '4' } })
    fireEvent.change(screen.getByTestId('flow-guardrail-cooldown-hours-input'), { target: { value: '12' } })
    fireEvent.change(screen.getByTestId('flow-guardrail-max-daily-input'), { target: { value: '5' } })
    fireEvent.click(screen.getByTestId('flow-save-btn'))

    await waitFor(() => expect(onUpsertFlow).toHaveBeenCalledTimes(2))
    const createdPayload = scenarioFlowUpsertInputSchema.parse(onUpsertFlow.mock.calls[1]?.[0])
    expect(createdPayload.approvalPolicy).toEqual({
      mode: 'auto_if_trusted',
      maxAutoDispatchesPerDay: 5,
      deliveryOverride: { maxAutoMergeFiles: 0, maxAutoMergeDiffLines: 0 },
      autoRepairGuardrails: { maxConsecutiveAutoRepairs: 4, signatureCooldownHours: 12 },
    })
  })

  it('FlowRecentRunsSection 渲染自动派发任务数、Draft 降级与自迭代熔断徽章及中文说明', () => {
    const runs: ScenarioFlowRunRecord[] = [
      {
        runId: 'run-cb',
        flowId: 'flow_ci_1',
        botId: 'bot:starhive',
        triggerSource: 'github_workflow_run',
        status: 'notified',
        startedAt: '2026-12-17T07:00:00.000Z',
        stepResults: [],
        sourceTrust: 'trusted',
        guardBlocks: ['circuit_breaker:consecutive_auto_repairs'],
        downgradedReason: '连续 2 次自动修复合入后主分支仍触发 CI 红灯',
        summary: '已触发自迭代熔断器',
      },
      {
        runId: 'run-hr',
        flowId: 'flow_ci_1',
        botId: 'bot:starhive',
        triggerSource: 'github_workflow_run',
        status: 'notified',
        startedAt: '2026-12-17T06:30:00.000Z',
        stepResults: [],
        sourceTrust: 'trusted',
        autoDispatchedTaskIds: ['task_fix_1', 'task_fix_2'],
        guardBlocks: ['downgraded:high_risk_path_draft_pr', 'downgraded:diff_budget_draft_pr'],
        summary: '自动派发 2 个修复任务并按红线降级 Draft',
      },
    ]

    render(
      <FlowPanel
        hostDeviceId="dev-1"
        managedProjects={['/srv/app']}
        flows={[makeWorkflowRunFlow()]}
        recentRuns={runs}
        onUpsertFlow={vi.fn().mockResolvedValue(true)}
        onToggleFlow={vi.fn().mockResolvedValue(true)}
        onDeleteFlow={vi.fn().mockResolvedValue(true)}
        onRunFlowNow={vi.fn().mockResolvedValue(true)}
      />,
    )

    expect(screen.getByTestId('flow-recent-runs-alert')).toHaveTextContent('2 异常')
    fireEvent.click(screen.getByTestId('flow-recent-runs-toggle'))

    expect(screen.getByTestId('flow-run-row-run-cb')).toHaveTextContent('已熔断')
    expect(screen.getByTestId('flow-run-circuit-breaker-run-cb')).toHaveTextContent('熔断拦截')
    fireEvent.click(screen.getByTestId('flow-run-toggle-run-cb'))
    expect(screen.getByTestId('flow-run-detail-run-cb')).toHaveTextContent('自迭代熔断')
    expect(screen.getByTestId('flow-run-detail-run-cb')).toHaveTextContent(
      '降级原因：连续 2 次自动修复合入后主分支仍触发 CI 红灯',
    )

    expect(screen.getByTestId('flow-run-row-run-hr')).toHaveTextContent('降级 Draft')
    expect(screen.getByTestId('flow-run-auto-dispatched-run-hr')).toHaveTextContent('自动派发 2')
    expect(screen.getByTestId('flow-run-downgrade-high-risk-run-hr')).toHaveTextContent('高危路径→Draft')
    expect(screen.getByTestId('flow-run-downgrade-diff-budget-run-hr')).toHaveTextContent('超体量→Draft')
    fireEvent.click(screen.getByTestId('flow-run-toggle-run-hr'))
    expect(screen.getByTestId('flow-run-detail-run-hr')).toHaveTextContent(
      '自动派发任务（2）：task_fix_1, task_fix_2',
    )
    expect(screen.getByTestId('flow-run-detail-run-hr')).toHaveTextContent('高危路径降级')
    expect(screen.getByTestId('flow-run-detail-run-hr')).toHaveTextContent('Blast Radius 超限降级')
  })
})
