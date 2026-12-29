import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ChatApprovalState, ChatQuestionState } from '../state/chat/types'
import { MobileInteractionDock } from './MobileInteractionDock'

afterEach(() => {
  cleanup()
})

describe('MobileInteractionDock (AC-1)', () => {
  it('审批卡接入 classifyApprovalRisk 展示高/中/低风险徽标与命令摘要并保持 ≥44px 热区', () => {
    const onApprove = vi.fn()
    const approvals: ChatApprovalState[] = [
      {
        status: 'pending',
        request: {
          type: 'approval_req',
          requestId: 'apr-high',
          kind: 'command',
          tool: 'bash',
          summary: '清理目录',
          command: 'rm -rf /tmp/demo',
          choices: ['once', 'session', 'reject'],
        },
      },
      {
        status: 'pending',
        request: {
          type: 'approval_req',
          requestId: 'apr-low',
          kind: 'other',
          tool: 'mcp',
          summary: '读取状态',
          target: '/workspace/status.json',
          choices: ['once', 'reject'],
        },
      },
    ]

    render(
      <MobileInteractionDock
        approvals={approvals}
        busy={false}
        onApprove={onApprove}
        onAnswer={vi.fn()}
      />,
    )

    expect(screen.getByTestId('mobile-approval-risk-apr-high')).toHaveTextContent('高风险')
    expect(screen.getByTestId('mobile-approval-command-apr-high')).toHaveTextContent('rm -rf /tmp/demo')
    expect(screen.getByTestId('mobile-approval-risk-apr-low')).toHaveTextContent('低风险')
    expect(screen.getByTestId('mobile-approval-target-apr-low')).toHaveTextContent('/workspace/status.json')

    const onceBtn = screen.getAllByRole('button', { name: '允许本次' })[0]!
    expect(onceBtn.style.minHeight).toBe('44px')
    fireEvent.click(onceBtn)
    expect(onApprove).toHaveBeenCalledWith('apr-high', 'once')
  })

  it('严格按 question.key + option.value 提交，单题防误触不直发，且 allowOther:false 不渲染自由输入', () => {
    const onAnswer = vi.fn()
    const questions: ChatQuestionState[] = [
      {
        status: 'pending',
        request: {
          type: 'question_req',
          requestId: 'q-single',
          ownerRef: 'tool-1',
          questions: [
            {
              key: 'deploy_env',
              question: '请选择发布环境',
              multiSelect: false,
              allowOther: false,
              required: true,
              options: [
                { label: '预发环境 (推荐)', value: 'staging', description: '先在预发回归验证' },
                { label: '生产环境', value: 'prod', description: '直接面向线上流量' },
              ],
            },
          ],
        },
      },
    ]

    render(
      <MobileInteractionDock
        approvals={[]}
        questions={questions}
        busy={false}
        onApprove={vi.fn()}
        onAnswer={onAnswer}
      />,
    )

    expect(screen.getByText('先在预发回归验证')).toBeInTheDocument()
    expect(screen.queryByTestId('mobile-question-other-deploy_env')).toBeNull()

    const submitBtn = screen.getByTestId('mobile-question-submit-q-single')
    expect(submitBtn).toBeDisabled()

    // 单题点击选项不直接提交（防误触）
    fireEvent.click(screen.getByTestId('mobile-question-opt-deploy_env-staging'))
    expect(onAnswer).not.toHaveBeenCalled()
    expect(submitBtn).not.toBeDisabled()

    fireEvent.click(submitBtn)
    expect(onAnswer).toHaveBeenCalledWith('q-single', {
      answers: { deploy_env: ['staging'] },
    })
  })

  it('支持 multiSelect 多选、required:false 选答跳过、allowOther 受控输入与多题导航', () => {
    const onAnswer = vi.fn()
    const questions: ChatQuestionState[] = [
      {
        status: 'pending',
        request: {
          type: 'question_req',
          requestId: 'q-multi',
          ownerRef: 'tool-2',
          questions: [
            {
              key: 'checks',
              header: '检查项',
              question: '需要启用哪些检查？',
              multiSelect: true,
              allowOther: true,
              required: true,
              options: [
                { label: '单元测试', value: 'unit' },
                { label: '端到端测试', value: 'e2e' },
              ],
            },
            {
              key: 'notes',
              header: '备注',
              question: '附加说明（选填）',
              multiSelect: false,
              allowOther: true,
              required: false,
              options: [],
            },
          ],
        },
      },
    ]

    render(
      <MobileInteractionDock
        approvals={[]}
        questions={questions}
        busy={false}
        onApprove={vi.fn()}
        onAnswer={onAnswer}
      />,
    )

    fireEvent.click(screen.getByTestId('mobile-question-opt-checks-unit'))
    fireEvent.click(screen.getByTestId('mobile-question-opt-checks-e2e'))
    fireEvent.change(screen.getByTestId('mobile-question-other-checks'), {
      target: { value: 'lint' },
    })

    // 切换到第二题再返回，确认导航正常且第二题选答留空仍可提交
    fireEvent.click(screen.getByRole('button', { name: '下一题' }))
    expect(screen.getByText(/附加说明（选填）/)).toBeInTheDocument()

    const submitBtn = screen.getByTestId('mobile-question-submit-q-multi')
    expect(submitBtn).not.toBeDisabled()
    fireEvent.click(submitBtn)

    expect(onAnswer).toHaveBeenCalledWith('q-multi', {
      answers: { checks: ['unit', 'e2e', 'lint'] },
    })
  })

  it('单卡态采用 is-single 三段式结构（内容区独立滚动 + 底部操作栏吸底）', () => {
    const questions: ChatQuestionState[] = [
      {
        status: 'pending',
        request: {
          type: 'question_req',
          requestId: 'q-many',
          ownerRef: 'tool-3',
          questions: [
            {
              key: 'choice',
              question: '请从 10 个选项中选择',
              multiSelect: false,
              allowOther: false,
              required: true,
              options: Array.from({ length: 10 }, (_, idx) => ({
                label: `选项 ${idx + 1}`,
                value: `opt_${idx + 1}`,
                description: `详细说明 ${idx + 1}`,
              })),
            },
          ],
        },
      },
    ]

    render(
      <MobileInteractionDock
        approvals={[]}
        questions={questions}
        busy={false}
        onApprove={vi.fn()}
        onAnswer={vi.fn()}
      />,
    )

    const dock = screen.getByTestId('mobile-interaction-dock')
    expect(dock.className).toContain('is-single')
    expect(screen.getByTestId('mobile-question-body-q-many').className).toContain('m-interaction-card-body')
    const submitBtn = screen.getByTestId('mobile-question-submit-q-many')
    expect(submitBtn.closest('.m-interaction-card-foot')).not.toBeNull()
  })
})
