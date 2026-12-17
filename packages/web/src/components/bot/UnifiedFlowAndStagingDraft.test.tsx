import {
  DEFAULT_FLOW_ATTENTION_GATE,
  DEFAULT_FLOW_GUARDRAILS,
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
      minAuthorTier: 'any_with_taint',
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
    trustTier: 'T2',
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
        trustTier: 'T2',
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
          inputGuard: { minAuthorTier: 'any_with_taint', allowAutoWriteOnUntrusted: false },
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
      'T2 外部贡献者 · 已降级人工审批',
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
  })
})
