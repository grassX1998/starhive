import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import {
  STARHIVE_BOT_ID,
  summarizeBotBoardCounts,
  type BotDefinition,
  type BotTagsRecord,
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
    scope: { mode: 'scoped', deviceIds: ['hk-gw'], tags: ['domain:proxy'] },
    hostDeviceId: 'hk-gw',
    attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  }
}

describe('Scenario Bot UI 组件（BotEditorModal & BotWorkspaceRightPane）', () => {
  const emptyTags: BotTagsRecord = { version: 1, deviceTags: {}, projectTags: {} }

  it('BotEditorModal 支持选择宿主、检测领地重叠并展示宿主迁移提示', async () => {
    const dRoot = makeDevice({ deviceId: 'root-node', hostname: 'root-box', status: 'online' })
    const dWsl = makeDevice({ deviceId: 'ivo-wsl', hostname: 'ivo-wsl', status: 'online' })
    const dNas = makeDevice({ deviceId: 'nas', hostname: 'nas-box', status: 'online' })
    const existingNas = makeScenarioBot({
      id: 'bot:scn_nas',
      name: 'NAS 管家',
      hostDeviceId: 'nas',
      scope: { mode: 'scoped', deviceIds: ['nas'] },
    })
    const editingProxy = makeScenarioBot({
      id: 'bot:scn_proxy',
      name: 'Proxy Ops',
      hostDeviceId: 'ivo-wsl',
      scope: { mode: 'scoped', deviceIds: ['ivo-wsl'] },
    })
    const onSubmit = vi.fn(async () => undefined)
    const onClose = vi.fn()

    render(
      <BotEditorModal
        editing={editingProxy}
        allBots={[existingNas, editingProxy]}
        tags={emptyTags}
        devices={[dRoot, dWsl, dNas]}
        projects={[]}
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    )

    expect(screen.queryByTestId('bot-editor-overlap-warning')).toBeNull()
    fireEvent.click(screen.getByTestId('bot-editor-device-nas'))
    expect(screen.getByTestId('bot-editor-overlap-warning')).toHaveTextContent('NAS 管家')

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
        scope: expect.objectContaining({ deviceIds: ['ivo-wsl', 'nas'] }),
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
          engine: 'claude',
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
      pendingProposalsCount: 0,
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
      scope: { mode: 'cluster' },
      hostDeviceId: 'hk-gw',
    })
    const proxyBot = makeScenarioBot({ id: 'bot:scn_proxy', name: 'Proxy Ops', hostDeviceId: 'hk-gw' })
    const archivedNasBot = makeScenarioBot({ id: 'bot:scn_nas', name: 'NAS 管家', hostDeviceId: 'hk-gw', archived: true })
    const allBots = [starhiveBot, proxyBot, archivedNasBot]

    const starhiveSubtasks = filterBotDispatchedSubtasks(board, starhiveBot, allBots)
    const proxySubtasks = filterBotDispatchedSubtasks(board, proxyBot, allBots)
    expect(starhiveSubtasks.tasks.map(t => t.chatId)).toEqual(['t-other-bot', 't-manual'])
    expect(proxySubtasks.tasks.map(t => t.chatId)).toEqual(['t-own'])

    const dev = makeDevice({ deviceId: 'hk-gw', hostname: 'hk-gw', status: 'online' })
    const baseSummary = (hostId: string, title: string, counts: ReturnType<typeof summarizeBotBoardCounts>): HostAgentSummary => ({
      hostId,
      scope: { kind: 'device' },
      title,
      turnState: 'idle',
      modelSelection: {},
      ...counts,
      pendingProposalsCount: 0,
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

  it('BotWorkspaceRightPane 对齐三栏结构：展示子任务状态、支持跳转/拍板/折叠与留空主展示区', () => {
    const dGw = makeDevice({ deviceId: 'hk-gw', hostname: 'hk-gw', status: 'online' })
    const proxyBot = makeScenarioBot()
    const nasBot = makeScenarioBot({
      id: 'bot:scn_nas',
      name: 'NAS 管家',
      hostDeviceId: 'hk-gw',
      scope: { mode: 'scoped', deviceIds: ['hk-gw'] },
    })
    const proj: Project = {
      deviceId: 'hk-gw',
      path: '/srv/caddy',
      addedAt: '2026-12-01T00:00:00Z',
    }
    const onEnterTask = vi.fn()
    const onFocusDecision = vi.fn()
    const onSideTabChange = vi.fn()
    const onToggleTree = vi.fn()

    render(
      <BotWorkspaceRightPane
        bot={proxyBot}
        allBots={[proxyBot, nasBot]}
        tags={emptyTags}
        devices={[dGw]}
        projects={[proj]}
        hostOffline={false}
        sideTab="tasks"
        treeCollapsed={false}
        treeWidth={280}
        onSideTabChange={onSideTabChange}
        onTreeWidth={vi.fn()}
        onToggleTree={onToggleTree}
        onShowTree={vi.fn()}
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
        crons={[]}
        recentRuns={[]}
        memoryDraft=""
        onMemoryDraftChange={vi.fn()}
        onSaveMemory={vi.fn(async () => true)}
        onCompressNow={vi.fn(async () => undefined)}
        onFocusDecision={onFocusDecision}
        onEnterTask={onEnterTask}
        onUpsertCron={vi.fn(async () => true)}
        onToggleCron={vi.fn(async () => true)}
        onDeleteCron={vi.fn(async () => true)}
        onRunCronNow={vi.fn(async () => true)}
        busyAction={false}
      />,
    )

    // 右侧主展示区默认渲染精简场景就绪概览，不再空白
    const rightCanvas = screen.getByTestId('bot-right-canvas')
    expect(rightCanvas).toBeInTheDocument()
    expect(screen.getByTestId('bot-right-overview')).toHaveTextContent('Proxy Ops')

    // 中栏子任务展示 PR / CI / 同领地提示
    const taskCard = screen.getByTestId('host-control-task-t-cert')
    expect(taskCard).toHaveTextContent('检查 jp-gw TLS 证书')
    expect(taskCard).toHaveTextContent('#42')
    expect(screen.getByTestId('host-control-task-ci-t-cert')).toBeInTheDocument()
    expect(screen.getByTestId('bot-overlap-hint')).toHaveTextContent('NAS 管家')

    // 点击任务行跳转进入项目工作区
    fireEvent.click(taskCard)
    expect(onEnterTask).toHaveBeenCalledWith('t-cert', '/srv/caddy', 'hk-gw')

    // 点击去拍板联动焦点决策
    fireEvent.click(screen.getByRole('button', { name: '去拍板' }))
    expect(onFocusDecision).toHaveBeenCalledTimes(1)

    // 再次点击当前激活的 tasks tab 折叠中栏
    fireEvent.click(screen.getByTestId('bot-side-tab-tasks'))
    expect(onToggleTree).toHaveBeenCalledTimes(1)

    // 点击 scope tab 切换侧栏
    fireEvent.click(screen.getByTestId('bot-side-tab-scope'))
    expect(onSideTabChange).toHaveBeenCalledWith('scope')
  })

  it('在 Scenario Bot 的「Flow 与定时任务」视图中展示定时任务卡片、详情页与配置面板', () => {
    const dev = makeDevice({ deviceId: 'hk-gw', hostname: 'hk-gw', status: 'online' })
    const proj: Project = { deviceId: 'hk-gw', path: '/srv/caddy', addedAt: '2026-12-01T00:00:00Z' }
    const scenarioBot = makeScenarioBot({
      id: 'bot:scn_ops',
      name: '运维值守',
      hostDeviceId: 'hk-gw',
      scope: { mode: 'scoped', projects: [{ deviceId: 'hk-gw', projectPath: '/srv/caddy' }] },
    })
    const onToggleCron = vi.fn(async () => true)
    const onRunCronNow = vi.fn(async () => true)
    const cronJob = {
      id: 'cron-bot-1',
      botId: scenarioBot.id,
      scope: { kind: 'project' as const, projectPath: '/srv/caddy' },
      name: '每日回归巡检',
      enabled: true,
      trigger: { kind: 'schedule' as const, expr: '0 3 * * *', timezone: 'Asia/Shanghai' },
      action: { mode: 'proposal' as const, engine: 'claude' as const, promptTemplate: '检查核心回归问题' },
      guardrails: { maxConcurrent: 1 as const, maxConsecutiveFailures: 2, timeoutMs: 900_000 },
      createdAt: '2026-04-14T00:00:00.000Z',
      updatedAt: '2026-04-14T00:00:00.000Z',
      consecutiveFailures: 0,
    }

    render(
      <BotWorkspaceRightPane
        bot={scenarioBot}
        allBots={[scenarioBot]}
        tags={emptyTags}
        devices={[dev]}
        projects={[proj]}
        hostOffline={false}
        sideTab="flow"
        treeCollapsed={false}
        treeWidth={280}
        onSideTabChange={vi.fn()}
        onTreeWidth={vi.fn()}
        onToggleTree={vi.fn()}
        onShowTree={vi.fn()}
        subtasks={{ tasks: [], decisions: [], confirmations: [] }}
        crons={[cronJob]}
        recentRuns={[]}
        memoryDraft=""
        onMemoryDraftChange={vi.fn()}
        onSaveMemory={vi.fn(async () => true)}
        onCompressNow={vi.fn(async () => {})}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
        onUpsertCron={vi.fn(async () => true)}
        onToggleCron={onToggleCron}
        onDeleteCron={vi.fn(async () => true)}
        onRunCronNow={onRunCronNow}
        busyAction={false}
      />,
    )

    expect(screen.getByTestId('bot-cron-list-card')).toHaveTextContent('定时任务（1/1）')

    // 开关与立即运行隔离冒泡
    fireEvent.click(screen.getByRole('switch', { name: '切换定时任务 每日回归巡检' }))
    expect(onToggleCron).toHaveBeenCalledWith('cron-bot-1', false)
    expect(screen.queryByTestId('host-canvas-cron-detail')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    expect(onRunCronNow).toHaveBeenCalledWith('cron-bot-1')
    expect(screen.queryByTestId('host-canvas-cron-detail')).toBeNull()

    // 点击卡片打开右侧详情视图
    fireEvent.click(screen.getByTestId('bot-cron-card-cron-bot-1'))
    expect(screen.getByTestId('host-canvas-cron-detail')).toBeTruthy()
    expect(screen.getByTestId('cron-detail-prompt')).toHaveTextContent('检查核心回归问题')

    // 点击管理按钮打开配置表单面板
    fireEvent.click(screen.getByTestId('bot-cron-manage-btn'))
    expect(screen.getByTestId('bot-canvas-crons')).toBeTruthy()
  })

  it('BotWorkspace 在底层 subscribe/summary_updated 返回 device:self 时仍能实时渲染新消息与流式回复', async () => {
    const rootDevice = makeDevice({ deviceId: 'root-node', hostname: 'root-box', status: 'online' })
    const starhiveBot = makeScenarioBot({
      id: STARHIVE_BOT_ID,
      kind: 'starhive',
      name: 'Starhive',
      avatar: '✦',
      hostDeviceId: 'root-node',
      scope: { mode: 'cluster' },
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
      pendingProposalsCount: 0,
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
      pendingProposalsCount: 0,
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
        tags={emptyTags}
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

    const input = screen.getByRole('textbox')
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
      scope: { mode: 'scoped', deviceIds: ['root-node'] },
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
      pendingProposalsCount: 0,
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
      pendingProposalsCount: 0,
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
          tags={emptyTags}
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

    // 1. 点击右侧子任务卡片 -> 弹出居中子 Task 弹窗，不整页跳转
    const taskCard = await screen.findByTestId('host-control-task-t-cert')
    fireEvent.click(taskCard)
    const taskModal = await screen.findByTestId('bot-subtask-modal')
    expect(taskModal).toHaveAttribute('role', 'dialog')
    expect(taskModal).toHaveAttribute('aria-modal', 'true')
    expect(document.body.style.overflow).toBe('hidden')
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

    // 3. 在子 Task 弹窗消息中点击文档链接 -> 叠开文档预览居中弹窗；按一次 Esc 仅关闭顶层文档弹窗
    const docLink = await waitFor(() => within(taskModal).getByRole('link', { name: '证书说明' }))
    fireEvent.click(docLink)
    const docModal = await screen.findByTestId('host-agent-file-preview-modal')
    await waitFor(() =>
      expect(within(docModal).getByRole('heading', { name: '证书续签指南' })).toBeTruthy(),
    )

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByTestId('host-agent-file-preview-modal')).toBeNull()
    expect(screen.getByTestId('bot-subtask-modal')).toBeTruthy()
    expect(document.body.style.overflow).toBe('hidden')

    // 4. 再按一次 Esc 关闭底层子 Task 弹窗，body 滚动锁释放
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByTestId('bot-subtask-modal')).toBeNull()
    expect(document.body.style.overflow).toBe('')
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origWidth })
    }
  })

  it('点击右侧「待审提案」卡片弹出居中审阅弹窗，支持文件预览、确认派发与驳回', async () => {
    const rootDevice = makeDevice({ deviceId: 'root-node', hostname: 'root-box', status: 'online' })
    const proxyBot = makeScenarioBot({
      id: 'bot:scn_proxy',
      name: 'Proxy Ops',
      hostDeviceId: 'root-node',
      scope: { mode: 'scoped', deviceIds: ['root-node'] },
    })
    const proj: Project = { deviceId: 'root-node', path: '/srv/caddy', addedAt: '2026-12-09T00:00:00Z' }
    const summary: HostAgentSummary = {
      hostId: 'bot:scn_proxy',
      scope: { kind: 'device' },
      title: 'Proxy Ops',
      turnState: 'idle',
      modelSelection: {},
      activeTasksCount: 0,
      pendingDecisionsCount: 0,
      pendingProposalsCount: 2,
      enabledCronsCount: 1,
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
    const board: HostAgentStateBoard = {
      generatedAt: '2026-12-10T05:00:00.000Z',
      scope: { kind: 'device' },
      activeTasks: [],
      pendingDecisions: [],
      pendingTaskConfirmations: [],
      pendingProposalsCount: 2,
      enabledCronsCount: 1,
    }
    const proposals = [
      {
        id: 'prop-tls-1',
        hostId: 'bot:scn_proxy',
        scope: { kind: 'project' as const, projectPath: '/srv/caddy' },
        status: 'pending' as const,
        severity: 'high' as const,
        category: 'security',
        title: '修复 Caddy TLS 1.2 弱套件配置',
        summary: '巡检发现 Caddyfile 仍启用旧密码套件。',
        context: '扫描 443 端口时检测到 TLS_RSA_WITH_AES_128_CBC_SHA。',
        proposedPlan: '在 Caddyfile 中限制为 TLS 1.3 并重载服务。',
        affectedFiles: ['Caddyfile'],
        verificationPlan: '运行 caddy validate && openssl s_client 校验。',
        suggestedEngine: 'codex' as const,
        createdAt: '2026-12-10T05:00:00.000Z',
        updatedAt: '2026-12-10T05:00:00.000Z',
      },
      {
        id: 'prop-log-2',
        hostId: 'bot:scn_proxy',
        scope: { kind: 'project' as const, projectPath: '/srv/caddy' },
        status: 'pending' as const,
        severity: 'low' as const,
        category: 'ops',
        title: '收敛访问日志轮转保留天数',
        summary: '日志保留 90 天占用过多磁盘。',
        context: '磁盘使用率达到 78%。',
        proposedPlan: '将 log roll_keep 调整为 14 天。',
        affectedFiles: [],
        createdAt: '2026-12-10T05:01:00.000Z',
        updatedAt: '2026-12-10T05:01:00.000Z',
      },
    ]

    const approveProposal = vi.fn(async () => ({ taskChatId: 'task-tls-fix' }))
    const rejectProposal = vi.fn(async () => ({}))
    const connection = {
      bot: {
        listSummaries: vi.fn(async () => ({ summaries: { 'bot:scn_proxy': summary }, offlineBotIds: [] })),
        get: vi.fn(async () => ({ summary, board, memory: '', projectMemories: {}, models: [] })),
        configure: vi.fn(async () => ({ summary })),
        subscribe: vi.fn(async () => ({
          hostId: 'bot:scn_proxy',
          summary,
          board,
          entries: [],
          hasMore: false,
          queue: [],
        })),
        unsubscribe: vi.fn(async () => ({})),
        history: vi.fn(async () => ({ hostId: 'bot:scn_proxy', entries: [], hasMore: false })),
        listProposals: vi.fn(async () => ({ proposals })),
        approveProposal,
        rejectProposal,
        listCrons: vi.fn(async () => ({ jobs: [], recentRuns: [] })),
        listFlows: vi.fn(async () => ({ flows: [], recentRuns: [] })),
      },
      subscribe: () => () => undefined,
      statFile: vi.fn(async () => ({
        type: 'file',
        isBinary: false,
        size: 32,
        sha256: 'sha-caddy',
      })),
      readFile: vi.fn(async () => ({
        content: ':443 {\n  tls internal\n}\n',
        totalSize: 32,
      })),
    } as unknown as UiConnection

    const origWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 })
    try {
      render(
        <BotWorkspace
          bot={proxyBot}
          allBots={[proxyBot]}
          tags={emptyTags}
          devices={[rootDevice]}
          projects={[proj]}
          connection={connection}
          connectionOpen
          canWrite
          sidebarVisible
          onShowSidebar={vi.fn()}
          onOpenUpdates={vi.fn()}
          onToast={vi.fn()}
        />,
      )

    // 1. 点击右侧「待审提案」卡片 -> 弹出居中模态审阅弹窗
    const propCard = await screen.findByTestId('host-proposal-card-prop-tls-1')
    fireEvent.click(propCard)
    const modal = await screen.findByTestId('bot-proposal-modal')
    expect(modal).toHaveAttribute('role', 'dialog')
    expect(modal).toHaveAttribute('aria-modal', 'true')
    expect(within(modal).getByText('修复 Caddy TLS 1.2 弱套件配置')).toBeTruthy()
    expect(within(modal).getByText(/在 Caddyfile 中限制为 TLS 1.3/)).toBeTruthy()

    // 2. 点击预计涉及文件 -> 叠开文档预览弹窗，按一次 Esc 仅关闭文档预览
    fireEvent.click(within(modal).getByRole('button', { name: 'Caddyfile' }))
    const docModal = await screen.findByTestId('host-agent-file-preview-modal')
    expect(docModal).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByTestId('host-agent-file-preview-modal')).toBeNull()
    expect(screen.getByTestId('bot-proposal-modal')).toBeTruthy()

    // 3. 填写补充约束并点击「确认派发执行」 -> 调用 bot.approveProposal 并自动关闭弹窗
    fireEvent.change(within(modal).getByLabelText('补充约束或驳回原因'), {
      target: { value: '保留向后兼容日志' },
    })
    fireEvent.click(within(modal).getByRole('button', { name: '确认派发执行' }))
    await waitFor(() =>
      expect(approveProposal).toHaveBeenCalledWith('bot:scn_proxy', {
        proposalId: 'prop-tls-1',
        engine: 'codex',
        userNote: '保留向后兼容日志',
      }),
    )
    await waitFor(() => expect(screen.queryByTestId('bot-proposal-modal')).toBeNull())

    // 4. 点击第二条提案并点击「驳回并忽略」 -> 调用 bot.rejectProposal 并关闭弹窗
    fireEvent.click(screen.getByTestId('host-proposal-card-prop-log-2'))
    const modal2 = await screen.findByTestId('bot-proposal-modal')
    fireEvent.change(within(modal2).getByLabelText('补充约束或驳回原因'), {
      target: { value: '审计合规要求保留 90 天' },
    })
    fireEvent.click(within(modal2).getByRole('button', { name: '驳回并忽略' }))
    await waitFor(() =>
      expect(rejectProposal).toHaveBeenCalledWith('bot:scn_proxy', {
        proposalId: 'prop-log-2',
        dismissPermanently: true,
        reason: '审计合规要求保留 90 天',
      }),
    )
    await waitFor(() => expect(screen.queryByTestId('bot-proposal-modal')).toBeNull())
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origWidth })
    }
  })

  it('在 <1440px 视口默认折叠中间任务树，避免 4 列挤压右侧画布', () => {
    const rootDevice = makeDevice({ deviceId: 'root-node', hostname: 'root-box', status: 'online' })
    const proxyBot = makeScenarioBot({
      id: 'bot:scn_proxy',
      name: 'Proxy Ops',
      hostDeviceId: 'root-node',
      scope: { mode: 'scoped', deviceIds: ['root-node'] },
    })
    const origWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
    try {
      render(
        <BotWorkspace
          bot={proxyBot}
          allBots={[proxyBot]}
          tags={emptyTags}
          devices={[rootDevice]}
          projects={[]}
          connection={null}
          connectionOpen={false}
          canWrite
          sidebarVisible
          onShowSidebar={vi.fn()}
          onOpenUpdates={vi.fn()}
          onToast={vi.fn()}
        />,
      )
      expect(screen.queryByTestId('bot-right-tree')).toBeNull()
      expect(screen.getByTestId('bot-workspace')).toBeTruthy()
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origWidth })
    }
  })
})
