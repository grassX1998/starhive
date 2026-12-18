import {
  DEFAULT_BOT_ATTENTION_POLICY,
  type BotDefinition,
  type BotIdeaItem,
  type DeviceSummary,
  type HostAgentSummary,
  type HostAgentTaskConfirmation,
  type Project,
} from '@starhive/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ApiClient } from '../api/client'
import type { UiConnection } from '../conn/UiConnection'
import { botDraftKey, writeChatDraft } from '../state/persistence'
import { MobileShell } from './MobileShell'

const DEV: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'mac-studio',
  status: 'online',
  os: 'darwin',
  arch: 'arm64',
  version: '0.150.0',
  home: '/Users/dev',
  lastSeenAt: '2026-12-18T00:00:00Z',
}

const PROJ: Project = {
  deviceId: 'dev-1',
  path: '/Users/dev/starhive',
  addedAt: '2026-12-18T00:00:00Z',
}

const BOT_A: BotDefinition = {
  id: 'bot-alpha',
  kind: 'starhive',
  name: 'Alpha 助手',
  avatar: '✦',
  description: '',
  personaPrompt: '',
  hostDeviceId: 'dev-1',
  scope: { mode: 'cluster' },
  attentionPolicy: DEFAULT_BOT_ATTENTION_POLICY,
  createdAt: 1,
  updatedAt: 1,
}

const BOT_B: BotDefinition = {
  id: 'bot-beta',
  kind: 'scenario',
  name: 'Beta 巡检',
  avatar: '🛡️',
  description: '',
  personaPrompt: '',
  hostDeviceId: 'dev-1',
  scope: { mode: 'cluster' },
  attentionPolicy: DEFAULT_BOT_ATTENTION_POLICY,
  createdAt: 1,
  updatedAt: 1,
}

function makeSummary(botId: string): HostAgentSummary {
  return {
    hostId: botId,
    scope: { kind: 'device' },
    title: botId,
    turnState: 'idle',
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
    updatedAt: '2026-12-18T00:00:00Z',
  }
}

function createMockConnection(options?: {
  entriesByBot?: Record<string, { seq: number; kind: 'user' | 'assistant'; text: string; at: number }[]>
  ideasByBot?: Record<string, BotIdeaItem[]>
}) {
  const ideasStore: Record<string, BotIdeaItem[]> = {
    'bot-alpha': [...(options?.ideasByBot?.['bot-alpha'] ?? [])],
    'bot-beta': [...(options?.ideasByBot?.['bot-beta'] ?? [])],
  }
  const sendBot = vi.fn(async () => ({ hostId: 'bot-alpha', seq: 99 }))
  const upsertIdea = vi.fn(async (botId: string, payload: Record<string, unknown>) => {
    const idea: BotIdeaItem = {
      id: `idea-${Date.now()}`,
      title: String(payload.title ?? ''),
      ...(typeof payload.notes === 'string' ? { notes: payload.notes } : {}),
      priority: (payload.priority as 'p0' | 'p1' | 'p2') ?? 'p1',
      status: 'backlog',
      ...(typeof payload.projectPath === 'string' ? { projectPath: payload.projectPath } : {}),
      ...(typeof payload.deviceId === 'string' ? { deviceId: payload.deviceId } : {}),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    ideasStore[botId] = [idea, ...(ideasStore[botId] ?? [])]
    return { idea, ideas: ideasStore[botId]! }
  })
  const promoteToTask = vi.fn(async (botId: string, ideaId: string) => {
    const list = ideasStore[botId] ?? []
    const target = list.find(i => i.id === ideaId)!
    const promoted: BotIdeaItem = {
      ...target,
      status: 'promoted',
      linkedTaskChatId: 'task-research-1',
      linkedTaskDeviceId: 'dev-1',
      promotedAt: Date.now(),
    }
    ideasStore[botId] = list.map(i => (i.id === ideaId ? promoted : i))
    return { accepted: true, idea: promoted }
  })

  const conn = {
    state: 'open',
    subscribe: vi.fn(() => () => undefined),
    subscribeChat: vi.fn(async () => undefined),
    unsubscribeChat: vi.fn(async () => undefined),
    bot: {
      listSummaries: vi.fn(async () => ({ summaries: {} })),
      get: vi.fn(async (botId: string) => ({
        summary: makeSummary(botId),
        board: {
          activeTasks: [],
          pendingDecisions: [],
          pendingTaskConfirmations: [],
          activeTriggersCount: 0,
        },
        models: [],
        memory: '',
        projectMemories: {},
      })),
      subscribe: vi.fn(async (botId: string) => ({
        hostId: botId,
        summary: makeSummary(botId),
        entries: options?.entriesByBot?.[botId] ?? [],
        hasMore: false,
        queue: [],
        queueSupported: false,
      })),
      unsubscribe: vi.fn(async () => undefined),
      history: vi.fn(async (botId: string) => ({ hostId: botId, entries: [], hasMore: false })),
      send: sendBot,
      abort: vi.fn(async () => undefined),
      listCrons: vi.fn(async () => ({ jobs: [], recentRuns: [] })),
      listTriggers: vi.fn(async () => ({ triggers: [], recentRuns: [] })),
      listFlows: vi.fn(async () => ({ flows: [], recentRuns: [] })),
      ideas: {
        list: vi.fn(async (botId: string) => ({
          ideas: ideasStore[botId] ?? [],
          updatedAt: Date.now(),
        })),
        upsert: upsertIdea,
        delete: vi.fn(async () => ({ deleted: true, ideas: [] })),
        promoteToTask,
      },
      ui: {
        listPages: vi.fn(async () => ({ pages: [], rev: 'r1', lastKnownGoodCommit: null })),
      },
    },
  } as unknown as UiConnection

  return { conn, sendBot, upsertIdea, promoteToTask }
}

afterEach(() => {
  cleanup()
  localStorage.clear()
  delete window.__STARHIVE_ANDROID__
})

describe('Stage 2: Bot 工作区、草稿隔离、ForwardBlock、随手记 Idea 与 4A 项目收敛', () => {
  it('多 Bot 草稿严格按 bot:${id} 隔离，并支持快速切换 Bot Sheet 与双段切换', async () => {
    const { conn } = createMockConnection()
    render(
      <MobileShell
        api={{} as ApiClient}
        connection={conn}
        connectionPhase="open"
        gatewayInfo={undefined}
        devices={[DEV]}
        projects={[PROJ]}
        chatsByDevice={{}}
        sessionsByDevice={{}}
        bots={[BOT_A, BOT_B]}
        botSummaries={{ 'bot-alpha': makeSummary('bot-alpha'), 'bot-beta': makeSummary('bot-beta') }}
        offlineBotIds={new Set()}
        canWrite
        now={Date.now()}
        onCreateShell={vi.fn()}
        onRefreshChats={vi.fn()}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId('mobile-tab-bots'))
    fireEvent.click(screen.getByTestId('mobile-bot-card-bot-alpha'))
    expect(screen.getByTestId('mobile-bot-workspace')).toBeInTheDocument()

    // 在 Alpha 输入草稿
    const inputA = screen.getByTestId('mobile-bot-composer-input') as HTMLTextAreaElement
    fireEvent.change(inputA, { target: { value: 'Alpha 专属草稿' } })
    expect(inputA.value).toBe('Alpha 专属草稿')

    // 切换到「展示区」再切回「对话」
    fireEvent.click(screen.getByTestId('mobile-bot-seg-display'))
    expect(screen.getByTestId('mobile-bot-display-pane')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('mobile-bot-seg-chat'))

    // 弹出快速切换 Bot Sheet 并切到 Beta
    fireEvent.click(screen.getByTestId('mobile-bot-switcher-btn'))
    expect(screen.getByTestId('mobile-bot-switcher-sheet')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('mobile-bot-switch-item-bot-beta'))

    const inputB = screen.getByTestId('mobile-bot-composer-input') as HTMLTextAreaElement
    expect(inputB.value).toBe('')
    fireEvent.change(inputB, { target: { value: 'Beta 专属草稿' } })

    // 切回 Alpha，草稿互不串线
    fireEvent.click(screen.getByTestId('mobile-bot-switcher-btn'))
    fireEvent.click(screen.getByTestId('mobile-bot-switch-item-bot-alpha'))
    expect((screen.getByTestId('mobile-bot-composer-input') as HTMLTextAreaElement).value).toBe(
      'Alpha 专属草稿',
    )
  })

  it('ForwardBlock 移动端仅安全追加预填目标 Bot 草稿并切换，绝不静默发送', async () => {
    writeChatDraft(botDraftKey('bot-beta'), '已有草稿内容')
    const { conn, sendBot } = createMockConnection({
      entriesByBot: {
        'bot-alpha': [
          {
            seq: 1,
            kind: 'assistant',
            at: Date.now(),
            text: '请交由巡检助手处理：\n```forward bot:bot-beta\n检查线上 502 日志\n```',
          },
        ],
      },
    })
    const onToast = vi.fn()

    render(
      <MobileShell
        api={{} as ApiClient}
        connection={conn}
        connectionPhase="open"
        gatewayInfo={undefined}
        devices={[DEV]}
        projects={[PROJ]}
        chatsByDevice={{}}
        sessionsByDevice={{}}
        bots={[BOT_A, BOT_B]}
        botSummaries={{ 'bot-alpha': makeSummary('bot-alpha'), 'bot-beta': makeSummary('bot-beta') }}
        offlineBotIds={new Set()}
        canWrite
        now={Date.now()}
        onCreateShell={vi.fn()}
        onRefreshChats={vi.fn()}
        onToast={onToast}
        onLogout={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId('mobile-tab-bots'))
    fireEvent.click(screen.getByTestId('mobile-bot-card-bot-alpha'))

    const forwardCard = await screen.findByTestId('md-forward-card')
    const forwardBtn = forwardCard.querySelector('[data-testid="md-forward-jump"]') as HTMLButtonElement
    expect(forwardBtn).not.toBeNull()
    fireEvent.click(forwardBtn)

    await waitFor(() => {
      expect(screen.getByTestId('mobile-bot-switcher-btn')).toHaveTextContent('Beta 巡检')
    })
    const composer = screen.getByTestId('mobile-bot-composer-input') as HTMLTextAreaElement
    expect(composer.value).toBe('已有草稿内容\n\n---\n\n检查线上 502 日志')
    expect(sendBot).not.toHaveBeenCalled()
  })

  it('随手记 Idea 提交与展示区一键转调研直达调研 Task 详情页', async () => {
    const { conn, upsertIdea, promoteToTask } = createMockConnection()
    render(
      <MobileShell
        api={{} as ApiClient}
        connection={conn}
        connectionPhase="open"
        gatewayInfo={undefined}
        devices={[DEV]}
        projects={[PROJ]}
        chatsByDevice={{}}
        sessionsByDevice={{}}
        bots={[BOT_A]}
        botSummaries={{ 'bot-alpha': makeSummary('bot-alpha') }}
        offlineBotIds={new Set()}
        canWrite
        now={Date.now()}
        onCreateShell={vi.fn()}
        onRefreshChats={vi.fn()}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    // 从助手 Tab FAB 打开随手记 Sheet
    fireEvent.click(screen.getByTestId('mobile-tab-bots'))
    fireEvent.click(screen.getByTestId('mobile-bots-fab-idea'))
    expect(screen.getByTestId('mobile-quick-idea-sheet')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('mobile-idea-priority-p0'))
    fireEvent.change(screen.getByTestId('mobile-idea-title-input'), {
      target: { value: '优化安卓端冷启动速度' },
    })
    fireEvent.click(screen.getByTestId('mobile-idea-save-btn'))

    await waitFor(() =>
      expect(upsertIdea).toHaveBeenCalledWith(
        'bot-alpha',
        expect.objectContaining({ title: '优化安卓端冷启动速度', priority: 'p0' }),
      ),
    )

    // 进入 Bot 展示区 -> Idea 胶囊 -> 点击一键转调研 -> 直达调研 Task 页
    fireEvent.click(screen.getByTestId('mobile-bot-card-bot-alpha'))
    fireEvent.click(screen.getByTestId('mobile-bot-seg-display'))
    fireEvent.click(screen.getByTestId('mobile-bot-pill-ideas'))

    const promoteBtn = await screen.findByRole('button', { name: /一键转调研/ })
    fireEvent.click(promoteBtn)

    await waitFor(() => expect(promoteToTask).toHaveBeenCalledTimes(1))
    expect(await screen.findByTestId('mobile-chat-page')).toBeInTheDocument()
  })

  it('4A 项目收敛至节点卡片与待确认 Fail-Closed 污点拦截及返回键栈闭环', async () => {
    const taintedConf: HostAgentTaskConfirmation = {
      id: 'conf-taint-1',
      taskRef: { chatId: 'c1', deviceId: 'dev-1', projectPath: '/Users/dev/starhive', title: '高危变更' },
      category: 'plan_approval',
      severity: 'high',
      summary: '外部不可信输入触发的变更',
      recommendedAction: { label: '批准执行', prompt: '批准执行该变更' },
      tainted: true,
      state: 'pending',
      createdAt: '2026-12-18T00:00:00Z',
      updatedAt: '2026-12-18T00:00:00Z',
    }
    const { conn } = createMockConnection()
    render(
      <MobileShell
        api={{} as ApiClient}
        connection={conn}
        connectionPhase="open"
        gatewayInfo={undefined}
        devices={[DEV]}
        projects={[PROJ]}
        chatsByDevice={{}}
        sessionsByDevice={{}}
        bots={[BOT_A]}
        botSummaries={{ 'bot-alpha': makeSummary('bot-alpha') }}
        offlineBotIds={new Set()}
        initialConfirmationsByAttentionId={{ 'bot:bot-alpha': [taintedConf] }}
        canWrite
        now={Date.now()}
        onCreateShell={vi.fn()}
        onRefreshChats={vi.fn()}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    // 验证底部仅有 4 个 Tab，无独立「项目」Tab
    const navButtons = screen.getByLabelText('主导航').querySelectorAll('button')
    expect(navButtons).toHaveLength(4)

    // 从节点卡片项目胶囊直达项目详情页
    fireEvent.click(screen.getByTestId('mobile-tab-nodes'))
    fireEvent.click(screen.getByTestId('mobile-device-project-dev-1-starhive'))
    expect(screen.getByTestId('mobile-project-detail')).toBeInTheDocument()

    // 返回并进入 Bot 工作区验证污点待确认项不展示一键直发按钮
    fireEvent.click(screen.getByLabelText('返回'))
    fireEvent.click(screen.getByTestId('mobile-tab-bots'))
    fireEvent.click(screen.getByTestId('mobile-bot-card-bot-alpha'))
    expect(screen.getByTestId('mobile-bot-confirm-blocked')).toBeInTheDocument()
    expect(screen.queryByTestId('mobile-bot-confirm-all-btn')).toBeNull()

    // 打开 Bot 切换 Sheet，验证返回键优先关闭 Sheet
    let backHandler: (() => boolean) | null = null
    window.__STARHIVE_ANDROID__ = {
      onBackButton: (cb: () => boolean) => {
        backHandler = cb
        return () => undefined
      },
    } as never
    fireEvent.click(screen.getByTestId('mobile-bot-switcher-btn'))
    expect(screen.getByTestId('mobile-bot-switcher-sheet')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape' })
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByTestId('mobile-bot-switcher-sheet')).toBeNull()
    expect(backHandler).toBeNull()
  })
})
