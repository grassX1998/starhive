import type { HostAgentPendingDecision, HostProposal } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DecisionCardItem } from './DecisionCardItem'
import { DecisionDeck } from './DecisionDeck'
import { ProposalPanel } from './ProposalPanel'

const MULTI_QUESTION_DECISION: HostAgentPendingDecision = {
  chatId: 'nipoxl8gc5ok',
  taskTitle: 'Subtask Error Analysis',
  projectPath: '/workspace/starhive',
  branch: 'task/subtask-err',
  kind: 'question',
  requestId: 'q-multi-1',
  summary: '是否提交当前改动并创建 PR/MR？',
  multiQuestion: true,
  questions: [
    {
      key: 'commit_pr',
      header: '提交与 PR',
      question: '是否提交当前改动并创建 PR/MR？',
      multiSelect: false,
      allowOther: true,
      required: true,
      options: [
        {
          value: 'yes_pr',
          label: '(Recommended) 提交并创建 PR',
          description: '推送分支并创建指向 master 的 PR',
        },
        { value: 'keep', label: '暂不提交' },
      ],
    },
    {
      key: 'auto_merge',
      header: '自动合并',
      question: '是否开启自动合并与自动修复？',
      multiSelect: false,
      allowOther: true,
      required: true,
      options: [
        { value: 'auto', label: '开启自动合并' },
        { value: 'manual', label: '仅建 PR，手动跟进' },
      ],
    },
  ],
  createdAt: '2026-12-03T07:30:00.000Z',
}

const APPROVAL_DECISION: HostAgentPendingDecision = {
  chatId: 'k9m2p4v8x1q0',
  taskTitle: 'Mesh Relayer TLS 轮换',
  projectPath: '/workspace/starhive',
  branch: 'task/tls-rotate',
  kind: 'approval',
  approvalKind: 'command',
  tool: 'Bash',
  requestId: 'ap-1',
  summary: '执行证书指纹校验演练',
  command: 'node scripts/install-net.mjs verify --dry-run',
  choices: ['once', 'session', 'reject'],
  createdAt: '2026-12-03T07:31:00.000Z',
}

const SAMPLE_PROPOSAL: HostProposal = {
  id: 'prop-1',
  hostId: 'project:abc',
  scope: { kind: 'project', projectPath: '/workspace/starhive' },
  status: 'pending',
  title: '消除断线重连重复订阅',
  category: 'reliability',
  severity: 'high',
  fingerprint: 'fp-1',
  summary: '重连前清理旧监听句柄',
  context: '诊断上下文',
  proposedPlan: '增加代际校验',
  affectedFiles: ['packages/web/src/components/hostAgent/useHostAgentSession.ts'],
  suggestedEngine: 'claude',
  createdAt: '2026-12-03T07:00:00.000Z',
  updatedAt: '2026-12-03T07:00:00.000Z',
}

afterEach(() => cleanup())

describe('DecisionDeck', () => {
  it('原地完整作答多题交互提问并一次性转发全部答案，单条时隐藏翻页控件', async () => {
    const onAnswerQuestion = vi.fn(async () => true)
    const onAskHostAdvice = vi.fn()
    const onOpenTask = vi.fn()

    render(
      <DecisionDeck
        decisions={[MULTI_QUESTION_DECISION]}
        proposals={[]}
        disabled={false}
        onAnswerApproval={vi.fn(async () => true)}
        onAnswerQuestion={onAnswerQuestion}
        onCancelQuestion={vi.fn(async () => true)}
        onApproveProposal={vi.fn(async () => undefined)}
        onRejectProposal={vi.fn(async () => undefined)}
        onOpenTask={onOpenTask}
        onAskHostAdvice={onAskHostAdvice}
      />,
    )

    // 单条决策隐藏翻页控件
    expect(screen.queryByRole('button', { name: '上一条' })).toBeNull()
    expect(screen.queryByRole('button', { name: '下一条' })).toBeNull()

    // 自动提取推荐标签
    expect(screen.getByText('推荐')).toBeTruthy()
    expect(screen.getByText('已答 0/2')).toBeTruthy()

    // 未答完前提交按钮禁用
    const submitBtn = screen.getByRole('button', { name: '提交 2 项回答' }) as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)

    // 第 1 题选推荐项并切到第 2 题选「其他」自定义输入
    fireEvent.click(screen.getByRole('button', { name: /提交并创建 PR/ }))
    fireEvent.click(screen.getByRole('button', { name: /自动合并/ }))
    fireEvent.click(screen.getByRole('button', { name: /其他（自定义说明）/ }))
    fireEvent.change(screen.getByLabelText(/自定义回复/), {
      target: { value: 'CI 绿了后再手动合并' },
    })

    // 测试问建议与跳转会话
    fireEvent.click(screen.getByRole('button', { name: '问建议' }))
    expect(onAskHostAdvice).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: /会话 ↗/ }))
    expect(onOpenTask).toHaveBeenCalledWith('nipoxl8gc5ok', '/workspace/starhive')

    expect(submitBtn.disabled).toBe(false)
    fireEvent.click(submitBtn)

    await waitFor(() =>
      expect(onAnswerQuestion).toHaveBeenCalledWith('nipoxl8gc5ok', 'q-multi-1', {
        commit_pr: ['yes_pr'],
        auto_merge: ['CI 绿了后再手动合并'],
      }),
    )
    expect(screen.getByText(/已将 2 项回答直接转发/)).toBeTruthy()
  })

  it('支持独立交互卡片平铺、审批拒绝附言、逐条切换与子任务外部处理自动感知', async () => {
    const onAnswerApproval = vi.fn(async () => true)

    const { rerender } = render(
      <DecisionDeck
        decisions={[MULTI_QUESTION_DECISION, APPROVAL_DECISION]}
        proposals={[SAMPLE_PROPOSAL]}
        disabled={false}
        onAnswerApproval={onAnswerApproval}
        onAnswerQuestion={vi.fn(async () => true)}
        onCancelQuestion={vi.fn(async () => true)}
        onApproveProposal={vi.fn(async () => undefined)}
        onRejectProposal={vi.fn(async () => undefined)}
      />,
    )

    // 默认单卡模式（single），仅展示第 1 条并提供翻页与切换全部卡片入口
    expect(screen.getByTestId('decision-card-nipoxl8gc5ok:q-multi-1')).toBeTruthy()
    expect(screen.queryByTestId('decision-card-k9m2p4v8x1q0:ap-1')).toBeNull()

    // 切换为全部卡片平铺展示 2 条决策 + 1 条提案
    fireEvent.click(screen.getByRole('button', { name: '全部卡片' }))
    expect(screen.getByTestId('decision-card-k9m2p4v8x1q0:ap-1')).toBeTruthy()
    expect(screen.getByTestId('proposal-card-prop-1')).toBeTruthy()
    expect(screen.getByText('node scripts/install-net.mjs verify --dry-run')).toBeTruthy()

    // 切回逐条模式并支持翻页
    fireEvent.click(screen.getByRole('button', { name: '逐条' }))
    fireEvent.click(screen.getByRole('button', { name: '下一条' }))
    expect(screen.getByText('node scripts/install-net.mjs verify --dry-run')).toBeTruthy()

    // 第一次点击拒绝展开说明输入框，第二次确认携带 message 提交
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }))
    fireEvent.change(screen.getByLabelText(/拒绝说明/), { target: { value: '请改用测试环境' } })
    fireEvent.click(screen.getByRole('button', { name: '确认拒绝' }))
    await waitFor(() =>
      expect(onAnswerApproval).toHaveBeenCalledWith(
        'k9m2p4v8x1q0',
        'ap-1',
        'reject',
        '请改用测试环境',
      ),
    )

    // 模拟用户在子任务会话里直接处理了 MULTI_QUESTION_DECISION（清空所有待确认后自动收起）
    rerender(
      <DecisionDeck
        decisions={[]}
        proposals={[]}
        disabled={false}
        onAnswerApproval={onAnswerApproval}
        onAnswerQuestion={vi.fn(async () => true)}
        onCancelQuestion={vi.fn(async () => true)}
        onApproveProposal={vi.fn(async () => undefined)}
        onRejectProposal={vi.fn(async () => undefined)}
      />,
    )

    // 清空待处理后自动收起为精简提醒条；点击展开可查看「已处理」卡片列表
    await waitFor(() => {
      expect(screen.getByText(/已在子任务处理/)).toBeTruthy()
      expect(screen.queryByTestId('host-resolved-card-stack')).toBeNull()
    })
    fireEvent.click(screen.getByRole('button', { name: '展开工作台' }))
    expect(screen.getByTestId('resolved-card-dec:nipoxl8gc5ok:q-multi-1').textContent).toContain(
      '子任务已处理',
    )
    expect(screen.getByTestId('resolved-card-dec:k9m2p4v8x1q0:ap-1').textContent).toContain(
      'Host 已批复',
    )
  })

  it('单题待决策选择卡与无选项提问均提供明确的「提交回答」按钮并展示提交中状态', async () => {
    let resolveSubmit!: (ok: boolean) => void
    const onAnswerQuestion = vi.fn(
      () =>
        new Promise<boolean>(resolve => {
          resolveSubmit = resolve
        }),
    )
    const singleQuestionDecision: HostAgentPendingDecision = {
      chatId: 'chat-single-1',
      taskTitle: '重构配置校验',
      projectPath: '/workspace/demo',
      kind: 'question',
      requestId: 'q-single-1',
      summary: '是否兼容旧版 YAML 格式？',
      questionKey: 'compat',
      options: ['保留兼容', '仅支持新版'],
      allowOther: true,
      createdAt: '2026-12-03T08:00:00.000Z',
    }

    render(
      <DecisionDeck
        decisions={[singleQuestionDecision]}
        proposals={[]}
        disabled={false}
        onAnswerApproval={vi.fn(async () => true)}
        onAnswerQuestion={onAnswerQuestion}
        onCancelQuestion={vi.fn(async () => true)}
        onApproveProposal={vi.fn(async () => undefined)}
        onRejectProposal={vi.fn(async () => undefined)}
      />,
    )

    const submitBtn = screen.getByRole('button', { name: '提交回答' }) as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: /保留兼容/ }))
    expect(submitBtn.disabled).toBe(false)
    fireEvent.click(submitBtn)

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '提交中…' })).toBeTruthy()
    })
    resolveSubmit(true)
    await waitFor(() => {
      expect(onAnswerQuestion).toHaveBeenCalledWith('chat-single-1', 'q-single-1', {
        compat: ['保留兼容'],
      })
    })
  })

  it('Deck 内省略重复静态「待确认」角标，独立卡片保留状态角标，且单页签顶栏扁平呈现', () => {
    const { unmount } = render(
      <DecisionDeck
        decisions={[MULTI_QUESTION_DECISION]}
        proposals={[]}
        disabled={false}
        onAnswerApproval={vi.fn(async () => true)}
        onAnswerQuestion={vi.fn(async () => true)}
        onCancelQuestion={vi.fn(async () => true)}
        onApproveProposal={vi.fn(async () => undefined)}
        onRejectProposal={vi.fn(async () => undefined)}
      />,
    )

    // Deck 顶栏已展示「待我确认」，单卡内不再重复渲染静态「待确认」角标
    expect(screen.queryByText('待确认')).toBeNull()
    const pendingTabBtn = screen.getByRole('button', { name: /待我确认/ })
    expect(pendingTabBtn.className).toContain('tabStatic')
    unmount()

    // 独立渲染（如右侧任务预览区）保留「待确认」状态角标
    render(
      <DecisionCardItem
        item={MULTI_QUESTION_DECISION}
        busy={false}
        disabled={false}
        onAnswerApproval={vi.fn(async () => undefined)}
        onAnswerQuestion={vi.fn(async () => undefined)}
        onCancelQuestion={vi.fn(async () => undefined)}
      />,
    )
    expect(screen.getByText('待确认')).toBeTruthy()
  })

  it('选项区出现纵向滚动条时自动收缩右侧 padding 抵消滚动条宽度以保持右边缘对齐', () => {
    const origOffset = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')
    const origClient = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get() {
        return this.getAttribute?.('data-testid') === 'decision-question-body' ? 400 : 0
      },
    })
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get() {
        return this.getAttribute?.('data-testid') === 'decision-question-body' ? 394 : 0
      },
    })

    try {
      render(
        <DecisionDeck
          decisions={[MULTI_QUESTION_DECISION]}
          proposals={[]}
          disabled={false}
          onAnswerApproval={vi.fn(async () => true)}
          onAnswerQuestion={vi.fn(async () => true)}
          onCancelQuestion={vi.fn(async () => true)}
          onApproveProposal={vi.fn(async () => undefined)}
          onRejectProposal={vi.fn(async () => undefined)}
        />,
      )
      const body = screen.getByTestId('decision-question-body')
      expect(body.style.paddingRight).toBe('6px')
    } finally {
      if (origOffset) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', origOffset)
      if (origClient) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClient)
    }
  })

  it('支持键盘 [/] 翻卡与 Y/S 快捷审批，且在输入框聚焦时自动让位', async () => {
    const onAnswerApproval = vi.fn(async () => true)
    const onApproveProposal = vi.fn(async () => true)

    render(
      <div>
        <input aria-label="外部输入框" />
        <DecisionDeck
          decisions={[MULTI_QUESTION_DECISION, APPROVAL_DECISION]}
          proposals={[SAMPLE_PROPOSAL]}
          disabled={false}
          onAnswerApproval={onAnswerApproval}
          onAnswerQuestion={vi.fn(async () => true)}
          onCancelQuestion={vi.fn(async () => true)}
          onApproveProposal={onApproveProposal}
          onRejectProposal={vi.fn(async () => undefined)}
        />
      </div>,
    )

    // 按 ] 翻到第 2 张审批卡
    fireEvent.keyDown(window, { key: ']' })
    expect(screen.getByTestId('decision-card-k9m2p4v8x1q0:ap-1')).toBeTruthy()
    expect(screen.getByTestId('decision-deck-kbd-hint').textContent).toContain('Y/S/N')

    // 输入框聚焦时按 y 不触发审批
    const input = screen.getByLabelText('外部输入框')
    input.focus()
    fireEvent.keyDown(input, { key: 'y' })
    expect(onAnswerApproval).not.toHaveBeenCalled()

    // 失焦后按 s 触发本会话信任
    input.blur()
    fireEvent.keyDown(window, { key: 's' })
    await waitFor(() =>
      expect(onAnswerApproval).toHaveBeenCalledWith('k9m2p4v8x1q0', 'ap-1', 'session', undefined),
    )

    // 按 ] 翻到第 3 张提案卡并按 y 批准提案
    fireEvent.keyDown(window, { key: ']' })
    expect(screen.getByTestId('proposal-card-prop-1')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'y' })
    await waitFor(() =>
      expect(onApproveProposal).toHaveBeenCalledWith('prop-1', { engine: 'claude' }),
    )
  })

  it('审批卡片展示风险分级徽标，中低风险支持 Y/A/N 与 ←/→ 快捷键，高风险锁定 Y/A 防盲批', async () => {
    const onAnswerApproval = vi.fn(async () => true)
    const mediumApproval: HostAgentPendingDecision = {
      chatId: 'chat-med',
      taskTitle: '运行单测',
      projectPath: '/workspace/demo',
      kind: 'approval',
      approvalKind: 'command',
      command: 'pnpm test',
      requestId: 'req-med',
      summary: '执行项目单元测试',
      choices: ['once', 'session', 'reject'],
      createdAt: '2026-12-03T08:00:00.000Z',
    }
    const highApproval: HostAgentPendingDecision = {
      chatId: 'chat-high',
      taskTitle: '清理目录',
      projectPath: '/workspace/demo',
      kind: 'approval',
      approvalKind: 'command',
      command: 'rm -rf /tmp/build',
      requestId: 'req-high',
      summary: '强制删除构建目录',
      choices: ['once', 'session', 'reject'],
      createdAt: '2026-12-03T08:01:00.000Z',
    }

    render(
      <DecisionDeck
        decisions={[mediumApproval, highApproval]}
        proposals={[]}
        disabled={false}
        onAnswerApproval={onAnswerApproval}
        onAnswerQuestion={vi.fn(async () => true)}
        onCancelQuestion={vi.fn(async () => true)}
        onApproveProposal={vi.fn(async () => undefined)}
        onRejectProposal={vi.fn(async () => undefined)}
      />,
    )

    // 首张为中风险：展示中风险徽标，按 → 切到高风险
    expect(screen.getByTestId('decision-risk-chat-med:req-med')).toHaveTextContent('中风险')
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(screen.getByTestId('decision-risk-chat-high:req-high')).toHaveTextContent('高风险')
    expect(screen.getByTestId('decision-kbd-hint-chat-high:req-high').textContent).toContain(
      '高风险已禁用 Y/A 快捷放行',
    )

    // 高风险按 Y / A 均不放行
    fireEvent.keyDown(window, { code: 'KeyY', key: 'y' })
    fireEvent.keyDown(window, { code: 'KeyA', key: 'a' })
    expect(onAnswerApproval).not.toHaveBeenCalled()

    // 切回中风险按 Y 直接放行 once
    fireEvent.keyDown(window, { key: 'ArrowLeft' })
    fireEvent.keyDown(window, { code: 'KeyY', key: 'y' })
    await waitFor(() => {
      expect(onAnswerApproval).toHaveBeenCalledWith('chat-med', 'req-med', 'once', undefined)
    })
  })

  it('支持 J/K/Y/N/Esc 键盘速审、KIND_LABEL 引擎展示与提案驳回原因/临时忽略', async () => {
    const onAnswerApproval = vi.fn(async () => true)
    const onRejectProposal = vi.fn(async () => undefined)
    render(
      <DecisionDeck
        decisions={[APPROVAL_DECISION]}
        proposals={[SAMPLE_PROPOSAL]}
        disabled={false}
        onAnswerApproval={onAnswerApproval}
        onAnswerQuestion={vi.fn(async () => true)}
        onCancelQuestion={vi.fn(async () => true)}
        onApproveProposal={vi.fn(async () => undefined)}
        onRejectProposal={onRejectProposal}
      />,
    )

    // 第 1 条为审批，按 J 切到第 2 条提案
    expect(screen.getByTestId('decision-card-k9m2p4v8x1q0:ap-1')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'j' })
    expect(screen.getByTestId('proposal-card-prop-1')).toBeTruthy()

    // 提案引擎下拉展示 KIND_LABEL（Antigravity / Claude）而非原始 ID（agy / claude）
    const engineSelect = screen.getByLabelText('选择提案执行引擎') as HTMLSelectElement
    expect(Array.from(engineSelect.options).map(o => o.textContent)).toContain('Claude')
    expect(Array.from(engineSelect.options).map(o => o.textContent)).not.toContain('claude')

    // 按 N 展开提案驳回说明，默认勾选永久忽略（dismissPermanently: true），填写原因后按 Enter 提交
    fireEvent.keyDown(window, { key: 'n' })
    const reasonInput = screen.getByLabelText(/驳回说明/)
    const permanentCheck = screen.getByRole('checkbox') as HTMLInputElement
    expect(permanentCheck.checked).toBe(true)
    fireEvent.change(reasonInput, { target: { value: '下个迭代再做' } })
    fireEvent.keyDown(reasonInput, { key: 'Enter' })
    await waitFor(() => {
      expect(onRejectProposal).toHaveBeenCalledWith('prop-1', {
        reason: '下个迭代再做',
        dismissPermanently: true,
      })
      expect(screen.queryByLabelText(/驳回说明/)).toBeNull()
      expect(screen.queryByText('处理中…')).toBeNull()
    })

    // 按 K 切回第 1 条审批并按 Y 快捷允许本次
    fireEvent.keyDown(window, { key: 'k' })
    expect(screen.getByTestId('decision-card-k9m2p4v8x1q0:ap-1')).toBeTruthy()
    fireEvent.keyDown(window, { key: 'y' })
    await waitFor(() => {
      expect(onAnswerApproval).toHaveBeenCalledWith('k9m2p4v8x1q0', 'ap-1', 'once', undefined)
      expect(screen.queryByText('提交中…')).toBeNull()
    })

    // 按 Esc 收起工作台
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByTestId('host-decision-card-stack')).toBeNull()
  })

  it('append_memory 提案隐藏引擎下拉框并展示确认写入记忆按钮', async () => {
    const onApproveProposal = vi.fn(async () => true)
    const memoryProposal: HostProposal = {
      ...SAMPLE_PROPOSAL,
      id: 'prop-mem-1',
      scope: { kind: 'device' },
      applyAction: 'append_memory',
      title: '沉淀全局排障经验',
    }
    render(
      <DecisionDeck
        decisions={[]}
        proposals={[memoryProposal]}
        disabled={false}
        onAnswerApproval={vi.fn(async () => true)}
        onAnswerQuestion={vi.fn(async () => true)}
        onCancelQuestion={vi.fn(async () => true)}
        onApproveProposal={onApproveProposal}
        onRejectProposal={vi.fn(async () => undefined)}
      />,
    )

    expect(screen.getByTestId('proposal-card-prop-mem-1')).toBeTruthy()
    expect(screen.queryByLabelText('选择提案执行引擎')).toBeNull()
    const approveBtn = screen.getByRole('button', { name: '确认写入记忆' })
    fireEvent.click(approveBtn)
    await waitFor(() => expect(onApproveProposal).toHaveBeenCalledWith('prop-mem-1', {}))
    expect(screen.getByText(/已采纳提案「沉淀全局排障经验」并写入记忆/)).toBeTruthy()
  })

  it('分级注意力路由：仅 high / critical 提案进入顶部待我确认，low / medium 提案留在提案面板异步审阅', () => {
    const lowProposal: HostProposal = {
      ...SAMPLE_PROPOSAL,
      id: 'prop-low',
      severity: 'low',
      title: '低优：清理冗余日志',
    }
    const mediumProposal: HostProposal = {
      ...SAMPLE_PROPOSAL,
      id: 'prop-med',
      severity: 'medium',
      title: '中优：优化 Prompt Cache 命中',
    }
    const highProposal: HostProposal = {
      ...SAMPLE_PROPOSAL,
      id: 'prop-high',
      severity: 'high',
      title: '高危：修复重复重试风暴',
    }
    const criticalProposal: HostProposal = {
      ...SAMPLE_PROPOSAL,
      id: 'prop-crit',
      severity: 'critical',
      title: '严重：阻断数据损坏风险',
    }
    const allProposals = [lowProposal, mediumProposal, highProposal, criticalProposal]

    const { rerender } = render(
      <div>
        <DecisionDeck
          decisions={[]}
          proposals={allProposals}
          disabled={false}
          onAnswerApproval={vi.fn(async () => true)}
          onAnswerQuestion={vi.fn(async () => true)}
          onCancelQuestion={vi.fn(async () => true)}
          onApproveProposal={vi.fn(async () => undefined)}
          onRejectProposal={vi.fn(async () => undefined)}
        />
        <ProposalPanel
          proposals={allProposals}
          disabled={false}
          onApprove={vi.fn(async () => undefined)}
          onReject={vi.fn(async () => undefined)}
        />
      </div>,
    )

    // 顶部「待我确认」仅包含 high + critical（2 项）
    const deck = screen.getByTestId('host-agent-decision-bar')
    expect(deck.textContent).toContain('待我确认')
    expect(deck.textContent).toContain('2')
    fireEvent.click(within(deck).getByRole('button', { name: '全部卡片' }))
    expect(within(deck).getByTestId('proposal-card-prop-high')).toBeTruthy()
    expect(within(deck).getByTestId('proposal-card-prop-crit')).toBeTruthy()
    expect(within(deck).queryByTestId('proposal-card-prop-low')).toBeNull()
    expect(within(deck).queryByTestId('proposal-card-prop-med')).toBeNull()

    // 提案面板完整保留 low / medium / high / critical 供异步审阅
    expect(screen.getByTestId('proposal-card-prop-low')).toBeTruthy()
    expect(screen.getByTestId('proposal-card-prop-med')).toBeTruthy()
    expect(screen.getByText('低优：清理冗余日志')).toBeTruthy()
    expect(screen.getByText('中优：优化 Prompt Cache 命中')).toBeTruthy()

    // 仅存在 low / medium 且无待拍板决策时，DecisionDeck 静默不渲染
    rerender(
      <DecisionDeck
        decisions={[]}
        proposals={[lowProposal, mediumProposal]}
        disabled={false}
        onAnswerApproval={vi.fn(async () => true)}
        onAnswerQuestion={vi.fn(async () => true)}
        onCancelQuestion={vi.fn(async () => true)}
        onApproveProposal={vi.fn(async () => undefined)}
        onRejectProposal={vi.fn(async () => undefined)}
      />,
    )
    expect(screen.queryByTestId('host-agent-decision-bar')).toBeNull()
  })
})
