import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import {
  STARHIVE_BOT_ID,
  summarizeBotBoardCounts,
  type BotDefinition,
  type HostAgentStateBoard,
  type HostAgentSummary,
  type HostAgentTranscriptEntry,
  type Project,
} from '@starhive/protocol'

import type { ConnectionEvent } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { makeDevice } from '../../test/fixtures'
import { selectSidebarBotQueue } from '../sidebar/botQueue'
import { BotEditorModal } from './BotEditorModal'
import { BotWorkspace } from './BotWorkspace'
import {
  BotWorkspaceRightPane,
  filterBotDispatchedSubtasks,
} from './BotWorkspaceRightPane'

function makeScenarioBot(overrides: Partial<BotDefinition> = {}): BotDefinition {
  return {
    id: 'bot:scn_proxy',
    kind: 'scenario',
    name: 'Proxy Ops',
    avatar: '🧭',
    description: '跨境代理与证书巡检',
    personaPrompt: '',
    hostDeviceId: 'hk-gw',
    attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  }
}

describe('Scenario Bot UI 组件（BotEditorModal & BotWorkspaceRightPane）', () => {
  it('BotEditorModal 支持选择宿主并展示宿主迁移提示', async () => {
    const dRoot = makeDevice({ deviceId: 'root-node', hostname: 'root-box', status: 'online' })
    const dWsl = makeDevice({ deviceId: 'ivo-wsl', hostname: 'ivo-wsl', status: 'online' })
    const dNas = makeDevice({ deviceId: 'nas', hostname: 'nas-box', status: 'online' })
    const existingNas = makeScenarioBot({
      id: 'bot:scn_nas',
      name: 'NAS 管家',
      hostDeviceId: 'nas',
    })
    const editingProxy = makeScenarioBot({
      id: 'bot:scn_proxy',
      name: 'Proxy Ops',
      hostDeviceId: 'ivo-wsl',
    })
    const onSubmit = vi.fn(async () => undefined)
    const onClose = vi.fn()

    render(
      <BotEditorModal
        editing={editingProxy}
        allBots={[existingNas, editingProxy]}
        devices={[dRoot, dWsl, dNas]}
        projects={[]}
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    )

    expect(screen.queryByTestId('bot-editor-migration-hint')).toBeNull()
    fireEvent.change(screen.getByTestId('bot-editor-host-select'), {
      target: { value: 'root-node' },
    })
    expect(screen.getByTestId('bot-editor-migration-hint')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('bot-editor-submit-btn'))
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'bot:scn_proxy',
        hostDeviceId: 'root-node',
      }),
    )
  })

  it('filterBotDispatchedSubtasks 仅保留由当前 Bot 派发的子任务及对应待决策与待确认', () => {
    const board: HostAgentStateBoard = {
      generatedAt: '2026-12-09T09:00:00Z',
      scope: { kind: 'device' },
      activeTasks: [
        {
          chatId: 't-own',
          title: '本 Bot 派发任务',
          engine: 'codex',
          projectPath: '/srv/caddy',
          deviceId: 'hk-gw',
          turnState: 'running',
          updatedAt: '2026-12-09T09:00:00Z',
          orchestrator: {
            deviceId: 'hk-gw',
            hostId: 'bot:scn_proxy',
            botId: 'bot:scn_proxy',
            botName: 'Proxy Ops',
            boundAt: '2026-12-09T08:50:00Z',
          },
        },
        {
          chatId: 't-other-bot',
          title: '其他 Bot 任务',
          engine: 'codex',
          projectPath: '/srv/caddy',
          deviceId: 'hk-gw',
          turnState: 'running',
          updatedAt: '2026-12-09T09:00:00Z',
          orchestrator: {
            deviceId: 'hk-gw',
            hostId: 'bot:scn_nas',
            botId: 'bot:scn_nas',
            botName: 'NAS 管家',
            boundAt: '2026-12-09T08:50:00Z',
          },
        },
        {
          chatId: 't-manual',
          title: '手动创建任务',
          engine: 'agy',
          projectPath: '/srv/caddy',
          deviceId: 'hk-gw',
          turnState: 'idle',
          updatedAt: '2026-12-09T08:40:00Z',
        },
      ],
      pendingDecisions: [
        {
          kind: 'approval',
          chatId: 't-own',
          projectPath: '/srv/caddy',
          taskTitle: '本 Bot 派发任务',
          requestId: 'req-1',
          summary: '需要审批重启 Caddy',
          createdAt: '2026-12-09T09:00:00Z',
        },
        {
          kind: 'approval',
          chatId: 't-other-bot',
          projectPath: '/srv/caddy',
          taskTitle: '其他 Bot 任务',
          requestId: 'req-2',
          summary: '无关审批',
          createdAt: '2026-12-09T09:00:00Z',
        },
      ],
      pendingTaskConfirmations: [
        {
          id: 'conf-own',
          taskRef: { chatId: 't-own', title: '本 Bot 派发任务', projectPath: '/srv/caddy' },
          category: 'review_result',
          state: 'pending',
          summary: '请确认变更',
          createdAt: '2026-12-09T09:00:00Z',
          updatedAt: '2026-12-09T09:00:00Z',
        },
        {
          id: 'conf-manual',
          taskRef: { chatId: 't-manual', title: '手动创建任务', projectPath: '/srv/caddy' },
          category: 'review_result',
          state: 'pending',
          summary: '无关确认',
          createdAt: '2026-12-09T09:00:00Z',
          updatedAt: '2026-12-09T09:00:00Z',
        },
      ],
      enabledCronsCount: 0,
    }

    const filtered = filterBotDispatchedSubtasks(board, 'bot:scn_proxy')
    expect(filtered.tasks.map(t => t.chatId)).toEqual(['t-own'])
    expect(filtered.decisions.map(d => d.chatId)).toEqual(['t-own'])
    expect(filtered.confirmations.map(c => c.id)).toEqual(['conf-own'])
    expect(filterBotDispatchedSubtasks(null, 'bot:scn_proxy')).toEqual({
      tasks: [],
      decisions: [],
      confirmations: [],
    })

    // 共享同一项目/节点时，bot:starhive 排除活跃 Scenario Bot 任务并共用兜底归属，左右两侧计数与列表严格一致
    const starhiveBot = makeScenarioBot({
      id: STARHIVE_BOT_ID,
      kind: 'starhive',
      name: 'Starhive',
      hostDeviceId: 'hk-gw',
    })
    const proxyBot = makeScenarioBot({ id: 'bot:scn_proxy', name: 'Proxy Ops', hostDeviceId: 'hk-gw' })
    const archivedNasBot = makeScenarioBot({ id: 'bot:scn_nas', name: 'NAS 管家', hostDeviceId: 'hk-gw', archived: true })
    const allBots = [starhiveBot, proxyBot, archivedNasBot]

    const starhiveSubtasks = filterBotDispatchedSubtasks(board, starhiveBot, allBots)
    const proxySubtasks = filterBotDispatchedSubtasks(board, proxyBot, allBots)
    expect(starhiveSubtasks.tasks.map(t => t.chatId)).toEqual(['t-other-bot', 't-manual'])
    expect(proxySubtasks.tasks.map(t => t.chatId)).toEqual(['t-own'])

    // 冷启动 allBots 为空时，禁止将任何 Scenario Bot 任务瞬时归入 bot:starhive
    const coldStartStarhive = filterBotDispatchedSubtasks(board, starhiveBot, [])
    expect(coldStartStarhive.tasks.map(t => t.chatId)).toEqual(['t-manual'])

    // 跨 Bot 委托任务仅归属执行方 Scenario Bot，不再双份混入 bot:starhive
    const delegatedBoard: HostAgentStateBoard = {
      ...board,
      activeTasks: [
        ...board.activeTasks,
        {
          chatId: 't-delegated',
          title: '委托给 Proxy Ops 的任务',
          engine: 'codex',
          projectPath: '/srv/caddy',
          deviceId: 'hk-gw',
          turnState: 'running',
          updatedAt: '2026-12-09T09:05:00Z',
          orchestrator: {
            deviceId: 'hk-gw',
            hostId: 'bot:scn_proxy',
            botId: 'bot:scn_proxy',
            botName: 'Proxy Ops',
            delegatedFromBotId: STARHIVE_BOT_ID,
            delegatedFromBotName: 'Starhive',
            boundAt: '2026-12-09T09:00:00Z',
          },
        },
      ],
    }
    expect(filterBotDispatchedSubtasks(delegatedBoard, starhiveBot, allBots).tasks.map(t => t.chatId)).toEqual([
      't-other-bot',
      't-manual',
    ])
    expect(filterBotDispatchedSubtasks(delegatedBoard, proxyBot, allBots).tasks.map(t => t.chatId)).toEqual([
      't-own',
      't-delegated',
    ])

    const dev = makeDevice({ deviceId: 'hk-gw', hostname: 'hk-gw', status: 'online' })
    const baseSummary = (hostId: string, title: string, counts: ReturnType<typeof summarizeBotBoardCounts>): HostAgentSummary => ({
      hostId,
      scope: { kind: 'device' },
      title,
      turnState: 'idle',
      modelSelection: {},
      ...counts,
      enabledCronsCount: 0,
      compression: {
        estimatedTokens: 0, softBudgetTokens: 80000, hardBudgetTokens: 120000,
        compressedSpans: 0, prunedToolResults: 0, archiveDigestCount: 0, memoryBytes: 0,
      },
      lastSeq: 1,
      updatedAt: '2026-12-09T09:00:00Z',
    })
    const queue = selectSidebarBotQueue({
      bots: allBots,
      devices: [dev],
      summaries: {
        [STARHIVE_BOT_ID]: baseSummary(STARHIVE_BOT_ID, 'Starhive', summarizeBotBoardCounts(starhiveSubtasks)),
        [proxyBot.id]: baseSummary(proxyBot.id, proxyBot.name, summarizeBotBoardCounts(proxySubtasks)),
      },
      active: null,
    })
    expect(queue.pinnedStarhive?.managedTaskCount).toBe(starhiveSubtasks.tasks.length)
    expect(queue.pinnedStarhive?.runningTaskCount).toBe(1)
    expect(queue.scenarios[0]?.managedTaskCount).toBe(proxySubtasks.tasks.length)
    expect(queue.scenarios[0]?.runningTaskCount).toBe(1)
  })

  it('BotWorkspaceRightPane 接入共享 Top-Tab 展示壳与默认双栏概览：展示子任务状态、支持跳转/拍板/折叠对话区与自举页槽位', () => {
    const dGw = makeDevice({ deviceId: 'hk-gw', hostname: 'hk-gw', status: 'online' })
    const proxyBot = makeScenarioBot()
    const nasBot = makeScenarioBot({
      id: 'bot:scn_nas',
      name: 'NAS 管家',
      hostDeviceId: 'hk-gw',
    })
    const proj: Project = {
      deviceId: 'hk-gw',
      path: '/srv/caddy',
      addedAt: '2026-12-01T00:00:00Z',
    }
    const onEnterTask = vi.fn()
    const onFocusDecision = vi.fn()
    const onToggleChatCollapsed = vi.fn()
    const onRequestNewPage = vi.fn()
    const onShowSidebar = vi.fn()

    const { rerender } = render(
      <BotWorkspaceRightPane
        bot={proxyBot}
        allBots={[proxyBot, nasBot]}
        devices={[dGw]}
        projects={[proj]}
        hostOffline={false}
        chatCollapsed={false}
        onToggleChatCollapsed={onToggleChatCollapsed}
        sidebarVisible={false}
        onShowSidebar={onShowSidebar}
        onRequestNewPage={onRequestNewPage}
        pages={[
          { id: 'ops-board', title: '巡检看板', icon: '📡', entry: 'index.html', order: 1 },
        ]}
        renderCustomPage={page => <div data-testid={`custom-page-${page.id}`}>custom:{page.title}</div>}
        subtasks={{
          tasks: [
            {
              chatId: 't-cert',
              title: '检查 jp-gw TLS 证书',
              engine: 'codex',
              projectPath: '/srv/caddy',
              deviceId: 'hk-gw',
              turnState: 'running',
              prNumber: 42,
              prState: 'open',
              ciState: 'passed',
              updatedAt: '2026-12-09T09:00:00Z',
              orchestrator: {
                deviceId: 'hk-gw',
                hostId: 'bot:scn_proxy',
                botId: 'bot:scn_proxy',
                botName: 'Proxy Ops',
                boundAt: '2026-12-09T08:50:00Z',
              },
            },
          ],
          decisions: [
            {
              kind: 'approval',
              chatId: 't-cert',
              projectPath: '/srv/caddy',
              taskTitle: '检查 jp-gw TLS 证书',
              requestId: 'req-cert',
              summary: '确认续签证书',
              createdAt: '2026-12-09T09:00:00Z',
            },
          ],
          confirmations: [],
        }}
        onCompressNow={vi.fn(async () => undefined)}
        onFocusDecision={onFocusDecision}
        onEnterTask={onEnterTask}
        busyAction={false}
      />,
    )

    // 顶部共享 Tab 栏：固定 Tab 1「概览」含待确认计数 + 动态自举页 Tab + 末尾新建页面按钮
    const rightCanvas = screen.getByTestId('bot-right-canvas')
    expect(rightCanvas).toBeInTheDocument()
    expect(screen.getByTestId('bot-display-tab-overview')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('bot-display-overview-badge')).toHaveTextContent('1')
    expect(screen.getByTestId('bot-right-overview')).toHaveTextContent('Proxy Ops')

    // Hero 单一职责去重：无底部独立治理条与通栏 KPI，治理条已上移合并进顶部 Hero，KPI 归位左列「活跃任务」卡片内
    expect(screen.queryByTestId('overview-edit-bot-btn')).toBeNull()
    expect(screen.queryByTestId('overview-compress-btn')).toBeNull()
    expect(screen.queryByTestId('overview-new-page-btn')).toBeNull()
    expect(screen.queryByTestId('bot-overview-kpi-strip')).toBeNull()
    expect(screen.queryByTestId('bot-governance-bar')).toBeNull()
    expect(screen.getByTestId('host-task-filter-bar')).toHaveTextContent('待确认')

    // 左主列子任务展示 PR / CI，顶部治理抽屉默认折叠，点击展开后展示宿主/领地与同领地提示
    const taskCard = screen.getByTestId('host-control-task-t-cert')
    expect(taskCard).toHaveTextContent('检查 jp-gw TLS 证书')
    expect(taskCard).toHaveTextContent('#42')
    expect(screen.getByTestId('host-control-task-ci-t-cert')).toBeInTheDocument()
    expect(screen.queryByTestId('bot-overlap-hint')).toBeNull()
    expect(screen.getByTestId('bot-governance-toggle')).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(screen.getByTestId('bot-governance-toggle'))
    expect(screen.getByTestId('bot-governance-toggle')).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('bot-governance-drawer')).toBeInTheDocument()
    expect(screen.queryByTestId('bot-overlap-hint')).toBeNull()
    expect(screen.getByTestId('bot-compress-context-btn')).toBeInTheDocument()

    // 点击任务行跳转进入项目工作区
    fireEvent.click(taskCard)
    expect(onEnterTask).toHaveBeenCalledWith('t-cert', '/srv/caddy', 'hk-gw')

    // 默认未开启视觉降噪；当同屏 DecisionDeck 可见时，HostControlPanel 标记中性降噪态
    expect(screen.getByTestId('host-control-panel')).toHaveAttribute('data-alerts-deemphasized', 'false')

    // 点击去拍板联动焦点决策
    fireEvent.click(screen.getByRole('button', { name: '去拍板' }))
    expect(onFocusDecision).toHaveBeenCalledTimes(1)

    // 点击 [◧] 切换对话区折叠，点击 + 新建页面 预填对话
    fireEvent.click(screen.getByTestId('bot-display-toggle-chat'))
    expect(onToggleChatCollapsed).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('bot-display-new-page-btn'))
    expect(onRequestNewPage).toHaveBeenCalledTimes(1)

    // 切换到动态自举页槽位
    fireEvent.click(screen.getByTestId('bot-display-tab-ops-board'))
    expect(screen.getByTestId('custom-page-ops-board')).toHaveTextContent('custom:巡检看板')
    fireEvent.click(screen.getByTestId('bot-display-tab-overview'))
    expect(screen.getByTestId('bot-right-overview')).toBeInTheDocument()

    // 当对话区折叠且侧栏隐藏时，自动补位「展开侧栏」按钮防困死
    rerender(
      <BotWorkspaceRightPane
        bot={proxyBot}
        allBots={[proxyBot, nasBot]}
        devices={[dGw]}
        projects={[proj]}
        hostOffline={false}
        chatCollapsed
        onToggleChatCollapsed={onToggleChatCollapsed}
        sidebarVisible={false}
        onShowSidebar={onShowSidebar}
        subtasks={{ tasks: [], decisions: [], confirmations: [] }}
        onCompressNow={vi.fn(async () => undefined)}
        onFocusDecision={onFocusDecision}
        onEnterTask={onEnterTask}
        busyAction={false}
      />,
    )
    fireEvent.click(screen.getByTestId('bot-display-expand-sidebar'))
    expect(onShowSidebar).toHaveBeenCalledTimes(1)
  })

  it('在 Scenario Bot 的「Flow 与定时任务」视图中展示定时任务卡片、详情页与配置面板', () => {
    const dev = makeDevice({ deviceId: 'hk-gw', hostname: 'hk-gw', status: 'online' })
    const proj: Project = { deviceId: 'hk-gw', path: '/srv/caddy', addedAt: '2026-12-01T00:00:00Z' }
    const scenarioBot = makeScenarioBot({
      id: 'bot:scn_ops',
      name: '运维值守',
      hostDeviceId: 'hk-gw',
    })
    const onToggleFlow = vi.fn(async () => true)
    const onRunFlowNow = vi.fn(async () => true)
    const flow = {
      id: 'flow-bot-1',
      botId: scenarioBot.id,
      name: '每日回归巡检',
      description: '',
      enabled: true,
      sourceTrust: 'trusted' as const,
      trigger: { kind: 'schedule' as const, expr: '0 3 * * *', timezone: 'Asia/Shanghai' },
      steps: [
        {
          id: 'step-1',
          kind: 'dispatch_task' as const,
          target: { deviceId: 'hk-gw', projectPath: '/srv/caddy' },
          mode: 'readonly_scout' as const,
          engine: 'agy' as const,
          promptTemplate: '检查核心回归问题',
          awaitCompletion: true,
          autoRecycleWorktree: true,
        },
      ],
      attentionGate: {
        notifyWhen: 'on_anomaly_or_finding' as const,
        minSeverity: 'medium' as const,
        dedupeCooldownMinutes: 60,
        recordDigestOnSilent: true,
      },
      guardrails: { maxConcurrent: 1 as const, maxConsecutiveFailures: 2, timeoutMs: 900_000 },
      createdBy: 'user' as const,
      version: 1,
      updatedAt: 1,
      consecutiveFailures: 0,
      silentCount: 0,
    }

    render(
      <BotWorkspaceRightPane
        bot={scenarioBot}
        allBots={[scenarioBot]}
        devices={[dev]}
        projects={[proj]}
        hostOffline={false}
        subtasks={{ tasks: [], decisions: [], confirmations: [] }}
        flows={[flow]}
        flowRuns={[]}
        onCompressNow={vi.fn(async () => {})}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
        onUpsertFlow={vi.fn(async () => true)}
        onToggleFlow={onToggleFlow}
        onDeleteFlow={vi.fn(async () => true)}
        onRunFlowNow={onRunFlowNow}
        busyAction={false}
      />,
    )

    expect(screen.getByTestId('bot-flow-panel')).toHaveTextContent('自动化规则 (1/1)')

    // 开关与立即运行通过 Unified Flow 面板转发
    fireEvent.click(screen.getByRole('switch', { name: '切换 Flow 每日回归巡检' }))
    expect(onToggleFlow).toHaveBeenCalledWith('flow-bot-1', false)

    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    expect(onRunFlowNow).toHaveBeenCalledWith('flow-bot-1')

    // 点击详情展开内联步骤链信息
    fireEvent.click(screen.getByTestId('flow-detail-flow-bot-1'))
    expect(screen.getByTestId('flow-detail-body-flow-bot-1')).toHaveTextContent('readonly_scout')

    // 点击新建按钮打开 Unified Flow 表单
    fireEvent.click(screen.getByTestId('flow-new-btn'))
    expect(screen.getByTestId('flow-create-form')).toBeTruthy()
  })

  it('BotWorkspace 在底层 subscribe/summary_updated 返回 device:self 时仍能实时渲染新消息与流式回复', async () => {
    const rootDevice = makeDevice({ deviceId: 'root-node', hostname: 'root-box', status: 'online' })
    const starhiveBot = makeScenarioBot({
      id: STARHIVE_BOT_ID,
      kind: 'starhive',
      name: 'Starhive',
      avatar: '✦',
      hostDeviceId: 'root-node',
    })

    const listeners = new Set<(ev: ConnectionEvent) => void>()
    const emit = (ev: ConnectionEvent): void => {
      for (const fn of listeners) fn(ev)
    }

    const legacySummary = (turnState: HostAgentSummary['turnState'] = 'idle'): HostAgentSummary => ({
      hostId: 'device:self',
      scope: { kind: 'device' },
      title: 'root-box · Host Agent',
      turnState,
      modelSelection: {},
      activeTasksCount: 0,
      pendingDecisionsCount: 0,
      enabledCronsCount: 0,
      compression: {
        estimatedTokens: 200,
        softBudgetTokens: 14000,
        hardBudgetTokens: 24000,
        compressedSpans: 0,
        prunedToolResults: 0,
        archiveDigestCount: 0,
        memoryBytes: 0,
      },
      lastSeq: 1,
      updatedAt: '2026-12-10T05:00:00.000Z',
    })

    const initialEntries: HostAgentTranscriptEntry[] = [
      { seq: 1, at: '2026-12-10T05:00:00.000Z', kind: 'assistant', text: '上一条历史回复', origin: 'user' },
    ]

    const board = {
      generatedAt: '2026-12-10T05:00:00.000Z',
      scope: { kind: 'device' as const },
      activeTasks: [],
      pendingDecisions: [],
      pendingTaskConfirmations: [],
      enabledCronsCount: 0,
    }

    const botClient = {
      listSummaries: vi.fn(async () => ({ summaries: { [STARHIVE_BOT_ID]: legacySummary() }, offlineBotIds: [] })),
      get: vi.fn(async () => ({
        summary: legacySummary(),
        board,
        memory: '',
        projectMemories: {},
        models: [],
      })),
      configure: vi.fn(async () => ({ summary: legacySummary() })),
      subscribe: vi.fn(async () => ({
        hostId: 'device:self',
        summary: legacySummary(),
        board,
        entries: initialEntries,
        hasMore: false,
        queue: [],
      })),
      unsubscribe: vi.fn(async () => ({})),
      history: vi.fn(async () => ({ hostId: 'device:self', entries: [], hasMore: false })),
      send: vi.fn(async (_botId: string, text: string) => {
        emit({
          type: 'bot-event',
          botId: STARHIVE_BOT_ID,
          hostDeviceId: 'root-node',
          event: {
            type: 'entry_appended',
            entry: { seq: 2, at: '2026-12-10T05:01:00.000Z', kind: 'user', text },
          },
        })
        emit({
          type: 'bot-event',
          botId: STARHIVE_BOT_ID,
          hostDeviceId: 'root-node',
          event: { type: 'turn_start', origin: 'user' },
        })
        return { hostId: 'device:self', acceptedSeq: 2 }
      }),
      listProposals: vi.fn(async () => ({ proposals: [] })),
      listCrons: vi.fn(async () => ({ jobs: [], recentRuns: [] })),
      listFlows: vi.fn(async () => ({ flows: [], recentRuns: [] })),
    }

    const connection = {
      bot: botClient,
      subscribe: (listener: (ev: ConnectionEvent) => void) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    } as unknown as UiConnection

    render(
      <BotWorkspace
        bot={starhiveBot}
        allBots={[starhiveBot]}
        devices={[rootDevice]}
        projects={[]}
        connection={connection}
        connectionOpen
        canWrite
        sidebarVisible
        onShowSidebar={vi.fn()}
        onOpenUpdates={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    const messagesEl = await screen.findByTestId('host-agent-messages')
    await waitFor(() => expect(messagesEl).toHaveTextContent('上一条历史回复'))

    const input = screen.getByRole('textbox', { name: '向 Host Agent 发送消息' })
    fireEvent.change(input, { target: { value: '帮我检查一下当前集群状态' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    // 1. 新发送的用户消息应立即渲染，且进入运行态
    await waitFor(() => expect(messagesEl).toHaveTextContent('帮我检查一下当前集群状态'))
    expect(botClient.send).toHaveBeenCalledWith(STARHIVE_BOT_ID, '帮我检查一下当前集群状态', undefined, undefined, undefined)

    // 2. 即使中途收到携带 device:self 的 summary_updated，后续流式增量与最终回复仍正常渲染
    act(() => {
      emit({
        type: 'bot-event',
        botId: STARHIVE_BOT_ID,
        hostDeviceId: 'root-node',
        event: { type: 'summary_updated', summary: legacySummary('running') },
      })
      emit({
        type: 'bot-event',
        botId: STARHIVE_BOT_ID,
        hostDeviceId: 'root-node',
        event: { type: 'text_delta', delta: '正在汇总节点状态…' },
      })
    })
    await waitFor(() => expect(messagesEl).toHaveTextContent('正在汇总节点状态…'))

    act(() => {
      emit({
        type: 'bot-event',
        botId: STARHIVE_BOT_ID,
        hostDeviceId: 'root-node',
        event: {
          type: 'entry_appended',
          entry: {
            seq: 3,
            at: '2026-12-10T05:01:05.000Z',
            kind: 'assistant',
            text: '集群全部节点运行正常。',
            origin: 'user',
          },
        },
      })
      emit({
        type: 'bot-event',
        botId: STARHIVE_BOT_ID,
        hostDeviceId: 'root-node',
        event: { type: 'turn_end', aborted: false },
      })
    })
    await waitFor(() => expect(messagesEl).toHaveTextContent('集群全部节点运行正常。'))
  })

  it('BotWorkspace 点击子任务与文档入口均走居中模态弹窗，支持交互操作与叠层 Esc 分层关闭', async () => {
    const rootDevice = makeDevice({ deviceId: 'root-node', hostname: 'root-box', status: 'online' })
    const proxyBot = makeScenarioBot({
      id: 'bot:scn_proxy',
      name: 'Proxy Ops',
      hostDeviceId: 'root-node',
    })
    const proj: Project = { deviceId: 'root-node', path: '/srv/caddy', addedAt: '2026-12-09T00:00:00Z' }

    const summary: HostAgentSummary = {
      hostId: 'bot:scn_proxy',
      scope: { kind: 'device' },
      title: 'Proxy Ops',
      turnState: 'idle',
      modelSelection: {},
      activeTasksCount: 1,
      pendingDecisionsCount: 1,
      enabledCronsCount: 0,
      compression: {
        estimatedTokens: 200,
        softBudgetTokens: 14000,
        hardBudgetTokens: 24000,
        compressedSpans: 0,
        prunedToolResults: 0,
        archiveDigestCount: 0,
        memoryBytes: 0,
      },
      lastSeq: 1,
      updatedAt: '2026-12-10T05:00:00.000Z',
    }
    const board = {
      generatedAt: '2026-12-10T05:00:00.000Z',
      scope: { kind: 'device' as const },
      activeTasks: [
        {
          chatId: 't-cert',
          title: '检查 TLS 证书续签',
          engine: 'codex' as const,
          projectPath: '/srv/caddy',
          deviceId: 'root-node',
          turnState: 'running' as const,
          blockedKind: 'approval' as const,
          blockedSummary: 'bash: caddy reload',
          prNumber: 42,
          prState: 'open' as const,
          ciState: 'passed' as const,
          updatedAt: '2026-12-10T05:00:00.000Z',
          orchestrator: {
            deviceId: 'root-node',
            hostId: 'bot:scn_proxy',
            botId: 'bot:scn_proxy',
            botName: 'Proxy Ops',
            boundAt: '2026-12-10T04:50:00.000Z',
          },
        },
      ],
      pendingDecisions: [
        {
          kind: 'approval' as const,
          chatId: 't-cert',
          projectPath: '/srv/caddy',
          deviceId: 'root-node',
          taskTitle: '检查 TLS 证书续签',
          requestId: 'req-cert-1',
          summary: 'bash: caddy reload',
          tool: 'bash',
          command: 'caddy reload',
          choices: ['once', 'session', 'reject'] as const,
          createdAt: '2026-12-10T05:00:00.000Z',
        },
      ],
      pendingTaskConfirmations: [],
      enabledCronsCount: 0,
    }

    const sendChat = vi.fn(async () => undefined)
    const interruptChat = vi.fn(async () => undefined)
    const approveChat = vi.fn(async () => undefined)
    const onOpenProjectChat = vi.fn()
    const onOpenProject = vi.fn()

    const listeners = new Set<(ev: ConnectionEvent) => void>()
    const emit = (ev: ConnectionEvent): void => {
      for (const fn of [...listeners]) fn(ev)
    }

    const connection = {
      bot: {
        listSummaries: vi.fn(async () => ({ summaries: { 'bot:scn_proxy': summary }, offlineBotIds: [] })),
        get: vi.fn(async () => ({ summary, board, memory: '', projectMemories: {}, models: [] })),
        configure: vi.fn(async () => ({ summary })),
        subscribe: vi.fn(async () => ({
          hostId: 'bot:scn_proxy',
          summary,
          board,
          entries: [
            {
              seq: 1,
              at: '2026-12-10T05:00:00.000Z',
              kind: 'assistant' as const,
              origin: 'user' as const,
              text: '详见文档：[续签指南](/srv/caddy/README.md)',
            },
          ],
          hasMore: false,
          queue: [],
        })),
        unsubscribe: vi.fn(async () => ({})),
        history: vi.fn(async () => ({ hostId: 'bot:scn_proxy', entries: [], hasMore: false })),
        listProposals: vi.fn(async () => ({ proposals: [] })),
        listCrons: vi.fn(async () => ({ jobs: [], recentRuns: [] })),
        listFlows: vi.fn(async () => ({ flows: [], recentRuns: [] })),
      },
      subscribe: (fn: (ev: ConnectionEvent) => void) => {
        listeners.add(fn)
        return () => {
          listeners.delete(fn)
        }
      },
      subscribeChat: vi.fn(async (deviceId: string, chatId: string) => {
        queueMicrotask(() => {
          emit({
            type: 'chat-event',
            deviceId,
            chatId,
            seq: 1,
            event: {
              type: 'message',
              message: {
                role: 'assistant',
                id: 'a-cert-1',
                text: '准备续签，参考 [证书说明](/srv/caddy/README.md)',
                at: '2026-12-10T05:00:01.000Z',
              },
            },
          })
        })
        return {
          summary: {
            chatId: 't-cert',
            engine: 'codex',
            cwd: '/srv/caddy',
            projectPath: '/srv/caddy',
            mode: 'ask',
            title: '检查 TLS 证书续签',
            turnState: 'running',
            pendingApprovals: 1,
            createdAt: '2026-12-10T05:00:00.000Z',
            updatedAt: '2026-12-10T05:00:00.000Z',
            lastSeq: 1,
          },
          replayed: 1,
          hasMore: false,
        }
      }),
      unsubscribeChat: vi.fn(async () => undefined),
      sendChat,
      interruptChat,
      approveChat,
      statFile: vi.fn(async () => ({
        type: 'file',
        isBinary: false,
        size: 64,
        sha256: 'sha-readme',
      })),
      readFile: vi.fn(async () => ({
        content: '# 证书续签指南\n\n运行 caddy reload。',
        totalSize: 64,
      })),
    } as unknown as UiConnection

    const origWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })
    try {
      render(
        <BotWorkspace
          bot={proxyBot}
          allBots={[proxyBot]}
            devices={[rootDevice]}
          projects={[proj]}
          connection={connection}
          connectionOpen
          canWrite
          sidebarVisible
          onShowSidebar={vi.fn()}
          onOpenUpdates={vi.fn()}
          onOpenProjectChat={onOpenProjectChat}
          onOpenProject={onOpenProject}
          onToast={vi.fn()}
        />,
      )

    // 1. 点击右侧子任务卡片 -> 弹出限定在右侧主视窗的居中子 Task 弹窗，不整页跳转也不锁 body 滚动
    const taskCard = await screen.findByTestId('host-control-task-t-cert')
    fireEvent.click(taskCard)
    const overlayHost = screen.getByTestId('bot-preview-overlay-host')
    const taskModal = await screen.findByTestId('bot-subtask-modal')
    expect(overlayHost).toContainElement(taskModal)
    expect(taskModal).toHaveAttribute('role', 'dialog')
    expect(taskModal).toHaveAttribute('aria-modal', 'true')
    expect(taskModal).toHaveAttribute('data-scoped', 'true')
    expect(document.body.style.overflow).toBe('')
    expect(onOpenProjectChat).not.toHaveBeenCalled()
    expect(onOpenProject).not.toHaveBeenCalled()

    // 2. 弹窗内支持发送补充指令、原位审批与停止
    const composer = within(taskModal).getByRole('textbox', { name: '向子任务发送补充指令' })
    fireEvent.change(composer, { target: { value: '顺便校验 OCSP stapling' } })
    fireEvent.click(within(taskModal).getByTestId('bot-subtask-send-btn'))
    await waitFor(() =>
      expect(sendChat).toHaveBeenCalledWith('root-node', 't-cert', '顺便校验 OCSP stapling'),
    )

    fireEvent.click(within(taskModal).getByRole('button', { name: '允许本次' }))
    await waitFor(() =>
      expect(approveChat).toHaveBeenCalledWith('root-node', 't-cert', 'req-cert-1', 'once', {}),
    )

    fireEvent.click(within(taskModal).getByTestId('bot-subtask-stop-btn'))
    await waitFor(() => expect(interruptChat).toHaveBeenCalledWith('root-node', 't-cert'))

    // 3. 在子 Task 弹窗消息中点击文档链接 -> 叠开文档预览居中弹窗；IME isComposing 不误关；按一次 Esc 仅关闭顶层文档弹窗且不抢走左栏焦点
    const docLink = await waitFor(() => within(taskModal).getByRole('link', { name: '证书说明' }))
    fireEvent.click(docLink)
    const docModal = await screen.findByTestId('host-agent-file-preview-modal')
    expect(overlayHost).toContainElement(docModal)
    expect(docModal).toHaveAttribute('data-scoped', 'true')
    await waitFor(() =>
      expect(within(docModal).getByRole('heading', { name: '证书续签指南' })).toBeTruthy(),
    )

    // 聚焦左侧 ChatUI 输入框并输入，确认 IME 组合键 Esc 不误关，普通 Esc 关闭顶层弹窗且不抢左栏焦点
    const chatInput = screen.getByRole('textbox', { name: '向 Host Agent 发送消息' })
    chatInput.focus()
    expect(document.activeElement).toBe(chatInput)
    fireEvent.keyDown(window, { key: 'Escape', isComposing: true })
    expect(screen.getByTestId('host-agent-file-preview-modal')).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByTestId('host-agent-file-preview-modal')).toBeNull()
    expect(screen.getByTestId('bot-subtask-modal')).toBeTruthy()
    expect(document.activeElement).toBe(chatInput)
    expect(document.body.style.overflow).toBe('')

    // 4. 再按一次 Esc 关闭底层子 Task 弹窗
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByTestId('bot-subtask-modal')).toBeNull()
    expect(document.activeElement).toBe(chatInput)
    expect(document.body.style.overflow).toBe('')
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origWidth })
    }
  })

  it('支持 1A 折叠左侧对话区全屏展示、点击 + 新建页面 自动展开并预填对话输入框', async () => {
    const rootDevice = makeDevice({ deviceId: 'root-node', hostname: 'root-box', status: 'online' })
    const proxyBot = makeScenarioBot({
      id: 'bot:scn_proxy',
      name: 'Proxy Ops',
      hostDeviceId: 'root-node',
    })
    const origWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
    try {
      render(
        <BotWorkspace
          bot={proxyBot}
          allBots={[proxyBot]}
            devices={[rootDevice]}
          projects={[]}
          connection={null}
          connectionOpen={false}
          canWrite
          sidebarVisible={false}
          onShowSidebar={vi.fn()}
          onOpenUpdates={vi.fn()}
          onToast={vi.fn()}
        />,
      )
      expect(screen.getByTestId('bot-chat-pane')).toBeTruthy()
      fireEvent.click(screen.getByTestId('bot-display-toggle-chat'))
      expect(screen.queryByTestId('bot-chat-pane')).toBeNull()
      expect(screen.getByTestId('bot-display-expand-sidebar')).toBeTruthy()

      // 点击概览页或顶栏的「+ 新建页面」应自动展开对话区并预填提示语
      fireEvent.click(screen.getByTestId('bot-display-new-page-btn'))
      expect(screen.getByTestId('bot-chat-pane')).toBeTruthy()
      const input = screen.getByRole('textbox', { name: '向 Host Agent 发送消息' }) as HTMLTextAreaElement
      await waitFor(() => expect(input.value).toContain('自定义展示页面'))
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origWidth })
    }
  })
})
