import type { HostProposal } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ProposalCardItem } from './DecisionCardItem'
import { DecisionDeck } from './DecisionDeck'
import { HostProposalDetailView } from './HostProposalDetailView'
import { ProposalPanel } from './ProposalPanel'
import {
  buildProposalHostAdvicePrompt,
  proposalActionMode,
  type ProposalActionMode,
} from './proposalActionMode'

function makeProposal(overrides: Partial<HostProposal> = {}): HostProposal {
  return {
    id: 'prop-base',
    hostId: 'device:host',
    scope: { kind: 'project', projectPath: '/workspace/starhive' },
    status: 'pending',
    title: '优化重连机制',
    category: 'reliability',
    severity: 'medium',
    fingerprint: 'fp:base',
    summary: '统一清理旧连接句柄',
    context: '诊断上下文',
    proposedPlan: '调整订阅清理逻辑',
    affectedFiles: ['packages/web/src/conn/UiConnection.ts'],
    suggestedEngine: 'claude',
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    ...overrides,
  }
}

const MEMORY_PROPOSAL = makeProposal({
  id: 'prop-mem',
  scope: { kind: 'device' },
  applyAction: 'append_memory',
  category: 'dcp_memory',
  title: '沉淀端口冲突排障规则',
  affectedFiles: [],
})

const DEVICE_PROPOSAL = makeProposal({
  id: 'prop-dev',
  scope: { kind: 'device' },
  applyAction: 'dispatch_task',
  category: 'dcp_memory',
  title: '清理设备级失效记忆索引',
  summary: '移除过期索引并校验设备工作区配置',
})

const PROJECT_PROPOSAL = makeProposal({
  id: 'prop-proj',
  scope: { kind: 'project', projectPath: '/workspace/starhive' },
  title: '修复项目构建缓存失效',
})

afterEach(() => cleanup())

describe('proposalActionMode', () => {
  it.each<[string, HostProposal, ProposalActionMode]>([
    ['append_memory 优先于 device scope', MEMORY_PROPOSAL, 'append_memory'],
    [
      'append_memory 优先于 project scope',
      makeProposal({ applyAction: 'append_memory' }),
      'append_memory',
    ],
    ['device scope 非 append_memory 归为 device_task', DEVICE_PROPOSAL, 'device_task'],
    ['project scope 非 append_memory 归为 project_task', PROJECT_PROPOSAL, 'project_task'],
  ])('%s', (_label, prop, expected) => {
    expect(proposalActionMode(prop)).toBe(expected)
  })

  it('buildProposalHostAdvicePrompt 包含提案标题、摘要与涉及文件', () => {
    const prompt = buildProposalHostAdvicePrompt(DEVICE_PROPOSAL)
    expect(prompt).toContain(DEVICE_PROPOSAL.title)
    expect(prompt).toContain(DEVICE_PROPOSAL.id)
    expect(prompt).toContain(DEVICE_PROPOSAL.summary)
    expect(prompt).toContain(DEVICE_PROPOSAL.affectedFiles[0]!)
  })
})

describe('ProposalCardItem / DecisionDeck 三种模式分流与默认永久忽略', () => {
  it.each([
    {
      label: 'append_memory',
      proposal: MEMORY_PROPOSAL,
      expectedBtn: '确认写入记忆',
      expectEngineSelect: false,
      expectDeviceBadge: false,
      expectHostAdvice: false,
      expectedApproveArg: undefined,
    },
    {
      label: 'device_task',
      proposal: DEVICE_PROPOSAL,
      expectedBtn: '派发设备运维任务',
      expectEngineSelect: true,
      expectDeviceBadge: true,
      expectHostAdvice: true,
      expectedApproveArg: 'claude',
    },
    {
      label: 'project_task',
      proposal: PROJECT_PROPOSAL,
      expectedBtn: '确认派发执行',
      expectEngineSelect: true,
      expectDeviceBadge: false,
      expectHostAdvice: false,
      expectedApproveArg: 'claude',
    },
  ])(
    'ProposalCardItem 渲染与点击行为：$label',
    async ({
      proposal,
      expectedBtn,
      expectEngineSelect,
      expectDeviceBadge,
      expectHostAdvice,
      expectedApproveArg,
    }) => {
      const onApprove = vi.fn(async () => undefined)
      const onReject = vi.fn(async () => undefined)
      const onAskHostAdvice = vi.fn()

      render(
        <ProposalCardItem
          proposal={proposal}
          busy={false}
          disabled={false}
          onApprove={onApprove}
          onReject={onReject}
          onAskHostAdvice={onAskHostAdvice}
        />,
      )

      expect(Boolean(screen.queryByLabelText('选择提案执行引擎'))).toBe(expectEngineSelect)
      expect(Boolean(screen.queryByTestId(`proposal-scope-badge-${proposal.id}`))).toBe(
        expectDeviceBadge,
      )
      expect(Boolean(screen.queryByRole('button', { name: '转交 Host 诊断' }))).toBe(
        expectHostAdvice,
      )

      if (expectHostAdvice) {
        fireEvent.click(screen.getByRole('button', { name: '转交 Host 诊断' }))
        expect(onAskHostAdvice).toHaveBeenCalledWith(expect.stringContaining(proposal.title))
      }

      fireEvent.click(screen.getByRole('button', { name: expectedBtn }))
      await waitFor(() => expect(onApprove).toHaveBeenCalledWith(expectedApproveArg))
    },
  )

  it('ProposalCardItem 驳回默认勾选永久忽略（true），取消勾选后按临时忽略（false）提交', async () => {
    const onReject = vi.fn(async () => undefined)
    render(
      <ProposalCardItem
        proposal={DEVICE_PROPOSAL}
        busy={false}
        disabled={false}
        onApprove={vi.fn(async () => undefined)}
        onReject={onReject}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '驳回' }))
    const checkbox = screen.getByRole('checkbox') as HTMLInputElement
    expect(checkbox.checked).toBe(true)

    fireEvent.click(checkbox)
    expect(checkbox.checked).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '确认驳回' }))
    await waitFor(() =>
      expect(onReject).toHaveBeenCalledWith({ dismissPermanently: false }),
    )
  })

  it('DecisionDeck 快捷键 Y 对 append_memory 不传 engine，对 device_task 传建议引擎并提示设备运维任务', async () => {
    const onApproveProposal = vi.fn(async () => true)
    render(
      <DecisionDeck
        decisions={[]}
        proposals={[
          { ...MEMORY_PROPOSAL, severity: 'high' },
          { ...DEVICE_PROPOSAL, severity: 'high' },
        ]}
        disabled={false}
        onAnswerApproval={vi.fn(async () => true)}
        onAnswerQuestion={vi.fn(async () => true)}
        onCancelQuestion={vi.fn(async () => true)}
        onApproveProposal={onApproveProposal}
        onRejectProposal={vi.fn(async () => undefined)}
      />,
    )

    fireEvent.keyDown(window, { key: 'y' })
    await waitFor(() => expect(onApproveProposal).toHaveBeenCalledWith('prop-mem', {}))

    fireEvent.keyDown(window, { key: 'j' })
    fireEvent.keyDown(window, { key: 'y' })
    await waitFor(() =>
      expect(onApproveProposal).toHaveBeenCalledWith('prop-dev', { engine: 'claude' }),
    )
    expect(screen.getByText(/已派发设备运维任务/)).toBeTruthy()
  })
})

describe('ProposalPanel 与 HostProposalDetailView 三种模式分流', () => {
  it('ProposalPanel 渲染三种模式文案、设备级徽标、转交 Host 诊断与默认永久忽略驳回', async () => {
    const onApprove = vi.fn(async () => true)
    const onReject = vi.fn(async () => undefined)
    const onAskHostAdvice = vi.fn()

    render(
      <ProposalPanel
        proposals={[MEMORY_PROPOSAL, DEVICE_PROPOSAL, PROJECT_PROPOSAL]}
        disabled={false}
        onApprove={onApprove}
        onReject={onReject}
        onAskHostAdvice={onAskHostAdvice}
      />,
    )

    expect(screen.getByTestId('proposal-scope-badge-prop-dev')).toHaveTextContent('设备级')
    expect(screen.queryByTestId('proposal-scope-badge-prop-mem')).toBeNull()
    expect(screen.queryByTestId('proposal-scope-badge-prop-proj')).toBeNull()

    // 仅 device_task 和 project_task 展示引擎下拉（共 2 个）
    expect(screen.getAllByLabelText('选择执行引擎')).toHaveLength(2)

    fireEvent.click(screen.getByRole('button', { name: '确认写入记忆' }))
    await waitFor(() => expect(onApprove).toHaveBeenCalledWith('prop-mem', {}))

    fireEvent.click(screen.getByRole('button', { name: '派发设备运维任务' }))
    await waitFor(() =>
      expect(onApprove).toHaveBeenCalledWith('prop-dev', { engine: 'claude' }),
    )

    fireEvent.click(screen.getByRole('button', { name: '转交 Host 诊断' }))
    expect(onAskHostAdvice).toHaveBeenCalledWith(expect.stringContaining(DEVICE_PROPOSAL.title))

    fireEvent.click(screen.getByRole('button', { name: '确认派发执行' }))
    await waitFor(() =>
      expect(onApprove).toHaveBeenCalledWith('prop-proj', { engine: 'claude' }),
    )

    const rejectButtons = screen.getAllByRole('button', { name: '驳回并永久忽略' })
    fireEvent.click(rejectButtons[1]!)
    await waitFor(() =>
      expect(onReject).toHaveBeenCalledWith('prop-dev', { dismissPermanently: true }),
    )
  })

  it.each([
    {
      label: 'append_memory',
      proposal: MEMORY_PROPOSAL,
      expectedHeading: '确认采纳并写入记忆',
      expectedBtn: '确认写入记忆',
      expectEngineSelect: false,
      expectHostAdvice: false,
      expectedPayload: {},
    },
    {
      label: 'device_task',
      proposal: DEVICE_PROPOSAL,
      expectedHeading: '拍板派发设备运维任务',
      expectedBtn: '派发设备运维任务',
      expectEngineSelect: true,
      expectHostAdvice: true,
      expectedPayload: { engine: 'claude' },
    },
    {
      label: 'project_task',
      proposal: PROJECT_PROPOSAL,
      expectedHeading: '拍板派发隔离 Worktree 任务',
      expectedBtn: '确认派发执行',
      expectEngineSelect: true,
      expectHostAdvice: false,
      expectedPayload: { engine: 'claude' },
    },
  ])(
    'HostProposalDetailView 渲染与回调：$label',
    async ({
      proposal,
      expectedHeading,
      expectedBtn,
      expectEngineSelect,
      expectHostAdvice,
      expectedPayload,
    }) => {
      const onApproveProposal = vi.fn(async () => true)
      const onRejectProposal = vi.fn(async () => true)
      const onAskHostAdvice = vi.fn()

      render(
        <HostProposalDetailView
          deviceId="dev-1"
          proposal={proposal}
          disabled={false}
          onApproveProposal={onApproveProposal}
          onRejectProposal={onRejectProposal}
          onAskHostAdvice={onAskHostAdvice}
        />,
      )

      expect(screen.getByText(expectedHeading)).toBeTruthy()
      if (proposal.id === 'prop-dev') {
        expect(screen.queryByText(/拍板派发.*Worktree/)).toBeNull()
        expect(screen.getByTestId('proposal-scope-badge-prop-dev')).toHaveTextContent('设备级')
      }
      expect(Boolean(screen.queryByLabelText('选择执行引擎'))).toBe(expectEngineSelect)
      expect(Boolean(screen.queryByRole('button', { name: '转交 Host 诊断' }))).toBe(
        expectHostAdvice,
      )

      if (expectHostAdvice) {
        fireEvent.click(screen.getByRole('button', { name: '转交 Host 诊断' }))
        expect(onAskHostAdvice).toHaveBeenCalledWith(expect.stringContaining(proposal.title))
      }

      fireEvent.click(screen.getByRole('button', { name: expectedBtn }))
      await waitFor(() =>
        expect(onApproveProposal).toHaveBeenCalledWith(proposal.id, expectedPayload),
      )

      fireEvent.click(screen.getByRole('button', { name: '驳回并永久忽略' }))
      await waitFor(() =>
        expect(onRejectProposal).toHaveBeenCalledWith(proposal.id, { dismissPermanently: true }),
      )
    },
  )
})
