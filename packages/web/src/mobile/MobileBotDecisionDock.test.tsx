import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  DEFAULT_BOT_ATTENTION_POLICY,
  type BotDefinition,
  type DeviceSummary,
  type HostAgentPendingDecision,
  type HostAgentSummary,
  type HostAgentTaskConfirmation,
} from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { UiConnection } from '../conn/UiConnection'
import { MobileBotDecisionDock } from './MobileBotDecisionDock'
import { MobileBotWorkspace } from './MobileBotWorkspace'
import { classifyHostAttentionBatchAction } from './mobileShellHelpers'

afterEach(() => {
  cleanup()
})

const DEV: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'mac-studio',
  status: 'online',
  os: 'darwin',
  arch: 'arm64',
  version: '0.170.0',
  home: '/Users/dev',
  lastSeenAt: '2026-12-28T00:00:00Z',
}

const LONG_NAME_BOT: BotDefinition = {
  id: 'bot-long',
  kind: 'scenario',
  name: '超长名称研发架构与自动化发布巡检助手',
  avatar: '🤖',
  description: '',
  personaPrompt: '',
  hostDeviceId: 'dev-1',
  attentionPolicy: DEFAULT_BOT_ATTENTION_POLICY,
  createdAt: 1,
  updatedAt: 1,
}

function makeSummary(turnState: 'idle' | 'running' = 'idle'): HostAgentSummary {
  return {
    hostId: 'bot-long',
    scope: { kind: 'device' },
    title: LONG_NAME_BOT.name,
    turnState,
    modelSelection: {},
    pendingDecisionsCount: 0,
    unconfirmedTasksCount: 0,
    activeTasksCount: 0,
    enabledCronsCount: 0,
    compression: {
      estimatedTokens: 0,
      softBudgetTokens: 100_000,
      hardBudgetTokens: 160_000,
      compressedSpans: 0,
      prunedToolResults: 0,
      archiveDigestCount: 0,
      memoryBytes: 0,
    },
    lastSeq: 1,
    updatedAt: '2026-12-28T00:00:00Z',
  }
}

const SAFE_CONFIRM: HostAgentTaskConfirmation = {
  id: 'conf-safe',
  taskRef: { chatId: 't-safe', deviceId: 'dev-1', projectPath: '/repo/app', title: '修复构建配置' },
  category: 'plan_approval',
  summary: '已生成最小改动方案，建议按推荐推进',
  recommendedAction: { label: '按推荐推进', prompt: '按推荐推进构建修复' },
  reportSeq: 12,
  state: 'pending',
  createdAt: '2026-12-28T00:00:00Z',
  updatedAt: '2026-12-28T00:00:00Z',
}

const PREFILL_CONFIRM: HostAgentTaskConfirmation = {
  id: 'conf-prefill',
  taskRef: { chatId: 't-prefill', deviceId: 'dev-1', projectPath: '/repo/app', title: '常规方案确认' },
  category: 'plan_approval',
  summary: '等待你补充细节后确认',
  state: 'pending',
  createdAt: '2026-12-28T00:00:00Z',
  updatedAt: '2026-12-28T00:00:00Z',
}

const TAINTED_CONFIRM: HostAgentTaskConfirmation = {
  id: 'conf-tainted',
  taskRef: { chatId: 't-tainted', deviceId: 'dev-1', projectPath: '/repo/app', title: '外部 PR 同步' },
  category: 'plan_approval',
  summary: '包含外部仓库输入，需人工复核',
  recommendedAction: { label: '危险直发', prompt: '执行外部脚本' },
  tainted: true,
  state: 'pending',
  createdAt: '2026-12-28T00:00:00Z',
  updatedAt: '2026-12-28T00:00:00Z',
}

const APPROVAL_DECISION: HostAgentPendingDecision = {
  chatId: 't-apr',
  taskTitle: '数据库迁移',
  projectPath: '/repo/app',
  kind: 'approval',
  requestId: 'req-apr-1',
  summary: '执行危险清理命令',
  approvalKind: 'command',
  command: 'rm -rf /tmp/cache',
  choices: ['once', 'session', 'reject'],
  deviceId: 'dev-1',
  createdAt: '2026-12-28T00:00:00Z',
}

const QUESTION_DECISION: HostAgentPendingDecision = {
  chatId: 't-q',
  taskTitle: '前端样式重构',
  projectPath: '/repo/app',
  kind: 'question',
  requestId: 'req-q-1',
  summary: '请选择目标策略',
  questions: [
    {
      key: 'merge_strategy',
      question: '请选择合入方式',
      multiSelect: false,
      allowOther: false,
      required: true,
      options: [
        { label: 'Squash 合入', value: 'squash', description: '保持主干线性历史' },
        { label: 'Rebase 合入', value: 'rebase' },
      ],
    },
  ],
  deviceId: 'dev-1',
  createdAt: '2026-12-28T00:00:00Z',
}

describe('MobileBotDecisionDock & MobileBotWorkspace 决策确认闭环 (AC-2 / AC-3)', () => {
  it('紧凑条展示总数与首条任务摘要，展开抽屉支持审批/提问/单条安全确认/高危阻断与 isRunning 禁用', async () => {
    const confirmations = [SAFE_CONFIRM, PREFILL_CONFIRM, TAINTED_CONFIRM]
    const confirmBatch = classifyHostAttentionBatchAction(confirmations)
    const onApproveDecision = vi.fn(async () => undefined)
    const onAnswerDecision = vi.fn(async () => undefined)
    const onConfirmSingle = vi.fn(async () => undefined)
    const onPrefillConfirm = vi.fn()
    const onReplyConfirm = vi.fn()
    const onOpenTask = vi.fn()

    const { rerender } = render(
      <MobileBotDecisionDock
        pendingDecisions={[APPROVAL_DECISION, QUESTION_DECISION]}
        confirmations={confirmations}
        confirmBatch={confirmBatch}
        pendingConfirmCount={3}
        canWrite
        online
        isRunning={false}
        confirmBusy={false}
        confirmingItemId={null}
        busyDecisionKey={null}
        onApproveDecision={onApproveDecision}
        onAnswerDecision={onAnswerDecision}
        onCancelDecision={vi.fn(async () => undefined)}
        onConfirmSingle={onConfirmSingle}
        onConfirmRecommendedAll={vi.fn()}
        onPrefillConfirm={onPrefillConfirm}
        onReplyConfirm={onReplyConfirm}
        onOpenTask={onOpenTask}
      />,
    )

    // 紧凑条必须包含总数与首条任务标题文案
    expect(screen.getByTestId('mobile-bot-decision-dock')).toHaveTextContent('待拍板 2 · 待确认 3')
    expect(screen.getByTestId('mobile-bot-decision-preview')).toHaveTextContent('数据库迁移')

    // 展开抽屉
    fireEvent.click(screen.getByTestId('mobile-bot-decision-expand-btn'))
    expect(screen.getByTestId('mobile-bot-decision-sheet')).toBeInTheDocument()

    // 审批卡展示高风险并可提交
    expect(screen.getByTestId('mobile-bot-decision-risk-req-apr-1')).toHaveTextContent('高风险')
    fireEvent.click(screen.getByTestId('mobile-bot-approve-once-req-apr-1'))
    expect(onApproveDecision).toHaveBeenCalledWith(APPROVAL_DECISION, 'once')

    // 提问卡按 question.key + option.value 提交
    fireEvent.click(screen.getByRole('button', { name: /Squash 合入/ }))
    fireEvent.click(screen.getByTestId('decision-submit-answer'))
    expect(onAnswerDecision).toHaveBeenCalledWith(QUESTION_DECISION, {
      merge_strategy: ['squash'],
    })

    // 待确认区：安全项支持单条直发 + 编辑；未绑定 reportSeq 提示「汇报生成中，请稍候」；污点项 Fail-Closed 禁止直发
    fireEvent.click(screen.getByTestId('mobile-bot-confirm-single-t-safe'))
    expect(onConfirmSingle).toHaveBeenCalledWith(SAFE_CONFIRM)

    expect(screen.getByTestId('mobile-bot-confirm-report-pending-t-prefill')).toHaveTextContent(
      '汇报生成中，请稍候',
    )
    expect(screen.getByTestId('mobile-bot-confirm-blocked-t-tainted')).toHaveTextContent('污点')
    expect(screen.queryByTestId('mobile-bot-confirm-single-t-tainted')).toBeNull()

    fireEvent.click(screen.getByTestId('mobile-bot-confirm-reply-t-tainted'))
    expect(onReplyConfirm).toHaveBeenCalled()

    // 重新渲染为 isRunning=true 且旧端 queueSupported=false 时禁用一键直发按钮
    rerender(
      <MobileBotDecisionDock
        pendingDecisions={[]}
        confirmations={[SAFE_CONFIRM]}
        confirmBatch={classifyHostAttentionBatchAction([SAFE_CONFIRM])}
        pendingConfirmCount={1}
        canWrite
        online
        isRunning
        queueSupported={false}
        confirmBusy={false}
        confirmingItemId={null}
        busyDecisionKey={null}
        onApproveDecision={onApproveDecision}
        onAnswerDecision={onAnswerDecision}
        onCancelDecision={vi.fn(async () => undefined)}
        onConfirmSingle={onConfirmSingle}
        onConfirmRecommendedAll={vi.fn()}
        onPrefillConfirm={onPrefillConfirm}
        onReplyConfirm={onReplyConfirm}
        onOpenTask={onOpenTask}
      />,
    )
    expect(screen.getByTestId('mobile-bot-confirm-all-btn')).toBeDisabled()

    // 支持队列（queueSupported=true）时，isRunning 仍可点击自动加入排队，且已排队后按钮切为「已排队」
    const onConfirmRecommendedAll = vi.fn()
    rerender(
      <MobileBotDecisionDock
        pendingDecisions={[]}
        confirmations={[SAFE_CONFIRM]}
        confirmBatch={classifyHostAttentionBatchAction([SAFE_CONFIRM])}
        pendingConfirmCount={1}
        canWrite
        online
        isRunning
        queueSupported
        confirmBusy={false}
        confirmingItemId={null}
        busyDecisionKey={null}
        onApproveDecision={onApproveDecision}
        onAnswerDecision={onAnswerDecision}
        onCancelDecision={vi.fn(async () => undefined)}
        onConfirmSingle={onConfirmSingle}
        onConfirmRecommendedAll={onConfirmRecommendedAll}
        onPrefillConfirm={onPrefillConfirm}
        onReplyConfirm={onReplyConfirm}
        onOpenTask={onOpenTask}
      />,
    )
    const allBtn = screen.getByTestId('mobile-bot-confirm-all-btn')
    expect(allBtn).not.toBeDisabled()
    fireEvent.click(allBtn)
    expect(onConfirmRecommendedAll).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('mobile-bot-decision-expand-btn'))
    expect(screen.getByTestId('mobile-bot-confirm-running-hint')).toHaveTextContent('自动加入排队')

    rerender(
      <MobileBotDecisionDock
        pendingDecisions={[]}
        confirmations={[SAFE_CONFIRM]}
        confirmBatch={classifyHostAttentionBatchAction([SAFE_CONFIRM])}
        pendingConfirmCount={1}
        canWrite
        online
        isRunning
        queueSupported
        queuedIds={new Set([SAFE_CONFIRM.id])}
        confirmBusy={false}
        confirmingItemId={null}
        busyDecisionKey={null}
        onApproveDecision={onApproveDecision}
        onAnswerDecision={onAnswerDecision}
        onCancelDecision={vi.fn(async () => undefined)}
        onConfirmSingle={onConfirmSingle}
        onConfirmRecommendedAll={onConfirmRecommendedAll}
        onPrefillConfirm={onPrefillConfirm}
        onReplyConfirm={onReplyConfirm}
        onOpenTask={onOpenTask}
      />,
    )
    expect(screen.getByTestId('mobile-bot-confirm-all-btn')).toHaveTextContent('已排队')
    expect(screen.getByTestId('mobile-bot-confirm-all-btn')).toBeDisabled()
    expect(screen.getByTestId('mobile-bot-confirm-single-t-safe')).toHaveTextContent('已排队')
    expect(screen.getByTestId('mobile-bot-confirm-single-t-safe')).toBeDisabled()
  })

  it('AC-2 & AC-3 集成：空 state_board 推送清除幽灵条，顶栏角标计入 pendingDecisions 并支持 Bot 内联决策', async () => {
    const approveChat = vi.fn(async () => undefined)
    const chatAnswer = vi.fn(async () => undefined)
    let boardState: {
      activeTasks: []
      pendingDecisions: HostAgentPendingDecision[]
      pendingTaskConfirmations: HostAgentTaskConfirmation[]
      enabledCronsCount: number
      generatedAt: string
      scope: { kind: 'device' }
    } = {
      generatedAt: '2026-12-28T00:00:00Z',
      scope: { kind: 'device' },
      activeTasks: [],
      pendingDecisions: [APPROVAL_DECISION],
      pendingTaskConfirmations: [],
      enabledCronsCount: 0,
    }
    let botListener: ((ev: unknown) => void) | null = null
    const conn = {
      state: 'open',
      subscribe: vi.fn((fn: (ev: unknown) => void) => {
        botListener = fn
        return () => {
          botListener = null
        }
      }),
      approveChat,
      chatAnswer,
      bot: {
        get: vi.fn(async () => ({
          summary: makeSummary('running'),
          board: boardState,
          models: [],
          memory: '',
          projectMemories: {},
        })),
        subscribe: vi.fn(async () => ({
          hostId: 'bot-long',
          summary: makeSummary('running'),
          board: boardState,
          entries: [],
          hasMore: false,
          queue: [],
          queueSupported: false,
        })),
        unsubscribe: vi.fn(async () => undefined),
        history: vi.fn(async () => ({ hostId: 'bot-long', entries: [], hasMore: false })),
        send: vi.fn(async () => ({ hostId: 'bot-long', seq: 2 })),
        listCrons: vi.fn(async () => ({ jobs: [], recentRuns: [] })),
        listTriggers: vi.fn(async () => ({ triggers: [], recentRuns: [] })),
        listFlows: vi.fn(async () => ({ flows: [], recentRuns: [] })),
      },
    } as unknown as UiConnection

    render(
      <MobileBotWorkspace
        bot={LONG_NAME_BOT}
        botId={LONG_NAME_BOT.id}
        allBots={[LONG_NAME_BOT]}
        botSummaries={{ [LONG_NAME_BOT.id]: makeSummary('running') }}
        offlineBotIds={new Set()}
        devices={[DEV]}
        projects={[]}
        connection={conn}
        connectionOpen
        canWrite
        fallbackConfirmations={[SAFE_CONFIRM]}
        onBack={vi.fn()}
        onSwitchBot={vi.fn()}
        onOpenTask={vi.fn()}
        onOpenQuickIdea={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    // 单行紧凑顶栏状态点与副标题展示「运行中」
    await waitFor(() => {
      const statusEl = screen.getByTestId('mobile-bot-status')
      expect(statusEl).toHaveClass('m-bot-dot', 'running')
      expect(screen.getByTestId('mobile-bot-subtitle')).toHaveTextContent('运行中')
    })

    // session.board 已就绪且 pendingTaskConfirmations=[] 时不回退 fallbackConfirmations；
    // 吸底决策 Dock 准确展示待拍板决策 (1)，切至展示区后顶栏「← 对话」胶囊角标为 1
    await waitFor(() => {
      expect(screen.getByTestId('mobile-bot-decision-dock')).toHaveTextContent('待拍板决策 (1)')
    })
    fireEvent.click(screen.getByTestId('mobile-bot-pane-toggle'))
    expect(screen.getByTestId('mobile-bot-pane-toggle-badge')).toHaveTextContent('1')
    fireEvent.click(screen.getByTestId('mobile-bot-pane-toggle'))

    // 在抽屉内直接提交审批，且抽屉经 Portal 挂载在 document.body 下，脱离 .m-swipe-track
    fireEvent.click(screen.getByTestId('mobile-bot-decision-expand-btn'))
    const dialog = screen.getByRole('dialog', { name: /待处理工作台/ })
    expect(dialog.parentElement).toBe(document.body)
    expect(screen.getByTestId('mobile-bot-swipe-track').contains(dialog)).toBe(false)
    boardState = { ...boardState, pendingDecisions: [] }
    fireEvent.click(screen.getByTestId('mobile-bot-approve-once-req-apr-1'))

    await waitFor(() => {
      expect(approveChat).toHaveBeenCalledWith('dev-1', 't-apr', 'req-apr-1', 'once')
    })

    // 审批清空后底部无幽灵条且角标消失
    await waitFor(() => {
      expect(screen.queryByTestId('mobile-bot-decision-dock')).toBeNull()
      expect(screen.queryByTestId('mobile-bot-pane-toggle-badge')).toBeNull()
    })
    expect(botListener).toBeDefined()
  })

  it('移动端浮层 z-index 层级严格递增：Rail/把手 < FAB < BottomSheet < PreviewLayer < Lightbox < Toast', () => {
    const mobileCss = readFileSync(resolve(__dirname, 'mobile.css'), 'utf8')
    const tokensCss = readFileSync(resolve(__dirname, '../styles/tokens.css'), 'utf8')

    const readRuleZ = (css: string, selector: string): number => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const block = new RegExp(`${escaped}\\s*\\{[^}]*z-index:\\s*([^;]+);`, 'm').exec(css)
      expect(block, `未找到 ${selector} 的 z-index 定义`).not.toBeNull()
      const raw = block![1]!.trim()
      const num = Number(raw)
      if (!Number.isNaN(num)) return num
      const fallback = /var\([^,]+,\s*(\d+)\)/.exec(raw)
      expect(fallback, `无法解析 ${selector} 的 z-index: ${raw}`).not.toBeNull()
      return Number(fallback![1])
    }
    const readTokenZ = (name: string): number => {
      const match = new RegExp(`${name}:\\s*(\\d+);`).exec(tokensCss)
      expect(match, `未找到 token ${name}`).not.toBeNull()
      return Number(match![1])
    }

    const edgeHandle = readRuleZ(mobileCss, '.m-iframe-edge-handle')
    const botRail = readRuleZ(mobileCss, '.m-bot-rail')
    const railPill = readRuleZ(mobileCss, '.m-rail-swipe-pill')
    const fab = readRuleZ(mobileCss, '.m-fab')
    const sheet = readRuleZ(mobileCss, '.m-sheet-backdrop')
    const preview = readRuleZ(mobileCss, '.m-preview-overlay')
    const previewExit = readRuleZ(mobileCss, '.m-preview-immersive-exit')
    const lightbox = readTokenZ('--z-lightbox')
    const toast = readTokenZ('--z-toast')

    expect(edgeHandle).toBeLessThan(botRail)
    expect(botRail).toBeLessThan(railPill)
    expect(railPill).toBeLessThan(fab)
    expect(fab).toBeLessThan(sheet)
    expect(sheet).toBeLessThan(preview)
    expect(preview).toBeLessThan(previewExit)
    expect(previewExit).toBeLessThan(lightbox)
    expect(lightbox).toBeLessThan(toast)
  })
})
