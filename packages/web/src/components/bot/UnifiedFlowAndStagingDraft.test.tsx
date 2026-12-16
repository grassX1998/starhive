import {
  DEFAULT_FLOW_ATTENTION_GATE,
  DEFAULT_FLOW_GUARDRAILS,
  type ScenarioFlow,
  type ScenarioFlowRunRecord,
} from '@starhive/protocol'
import type { HostProposal } from '../../conn/legacyProposalTypes'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { HostProposalDetailView } from '../hostAgent/HostProposalDetailView'
import { ProposalPanel } from '../hostAgent/ProposalPanel'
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

function makeIssueProposal(overrides: Partial<HostProposal> = {}): HostProposal {
  return {
    id: 'prop_issue_42',
    hostId: 'device:self',
    scope: { kind: 'device' },
    status: 'pending',
    title: 'Issue #42 分诊建议：修复空指针异常',
    category: 'bug',
    severity: 'high',
    fingerprint: 'fp_issue_42',
    summary: '外部用户报告在空配置下触发 TypeError。',
    context: '来自 GitHub Issue `octocat/starhive#42` 的只读分诊结果。',
    proposedPlan: '在初始化配置解析时补齐默认空对象回退并补充单测。',
    affectedFiles: ['packages/broker/src/config.ts'],
    trustTier: 'T2',
    taintSources: ['issue_body:@external-user', 'issue_comment:@stranger'],
    triggerOrigin: 'external',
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
    expect(screen.getByTestId('flow-recent-runs')).toHaveTextContent('安全拦截 1')
    expect(screen.getByTestId('flow-recent-runs')).toHaveTextContent('降级原因：外部不可信输入强制降级只读分诊')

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

  it('HostProposalDetailView 展示 T2 信任徽标、反注入提示、编辑并勾选 Staging Draft 后透传 approvedDraftIds 与 editedDrafts', async () => {
    const onApproveProposal = vi.fn().mockResolvedValue(true)
    const proposal = makeIssueProposal()

    render(
      <HostProposalDetailView
        deviceId="dev-1"
        proposal={proposal}
        disabled={false}
        onApproveProposal={onApproveProposal}
        onRejectProposal={vi.fn().mockResolvedValue(true)}
      />,
    )

    expect(screen.getByTestId('proposal-trust-badge-prop_issue_42')).toHaveTextContent(
      'T2 外部贡献者 · 已降级人工审批',
    )
    expect(screen.getByTestId('proposal-issue-link-prop_issue_42')).toHaveAttribute(
      'href',
      'https://github.com/octocat/starhive/issues/42',
    )
    expect(screen.getByTestId('proposal-anti-injection-notice')).toHaveTextContent(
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

    fireEvent.click(screen.getByRole('button', { name: /确认写回（2 条草稿）/ }))

    await waitFor(() => {
      expect(onApproveProposal).toHaveBeenCalledWith(
        'prop_issue_42',
        expect.objectContaining({
          approvedDraftIds: ['draft_comment_1', 'draft_labels_1'],
          editedDrafts: [
            { id: 'draft_comment_1', body: '人工核验后的回复内容：已在 #99 修复。' },
            { id: 'draft_labels_1', labels: ['bug', 'confirmed'] },
          ],
        }),
      )
    })
  })

  it('ProposalPanel 展开后同样支持 T0/T2 徽标展示与 Staging Draft 勾选确认', async () => {
    const onApprove = vi.fn().mockResolvedValue(true)
    const proposal = makeIssueProposal({ id: 'prop_panel_1', trustTier: 'T0', taintSources: [] })

    render(
      <ProposalPanel
        proposals={[proposal]}
        disabled={false}
        onApprove={onApprove}
        onReject={vi.fn().mockResolvedValue(undefined)}
      />,
    )

    expect(screen.getByTestId('proposal-trust-badge-prop_panel_1')).toHaveTextContent('T0 维护者')
    expect(screen.queryByTestId('proposal-anti-injection-notice')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '查看方案与上下文' }))
    fireEvent.click(screen.getByTestId('staging-draft-check-draft_comment_1'))
    fireEvent.click(screen.getByRole('button', { name: /确认派发并写回（1）/ }))

    await waitFor(() => {
      expect(onApprove).toHaveBeenCalledWith(
        'prop_panel_1',
        expect.objectContaining({
          approvedDraftIds: ['draft_comment_1'],
        }),
      )
    })
  })
})
