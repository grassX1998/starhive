import {
  DEFAULT_BOT_ATTENTION_POLICY,
  STARHIVE_BOT_ID,
  type BotDefinition,
  type BotIdeaItem,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentSummary,
  type HostAgentTaskConfirmation,
  type HostAgentTaskDigest,
  type HostAgentTranscriptEntry,
  type Project,
  type TaskTriggerRecord,
} from '@starhive/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ApiClient } from '../api/client'
import { resetChatImagePreviews } from '../components/chat/chatImages'
import type { UiConnection } from '../conn/UiConnection'
import { botDraftKey, writeChatDraft } from '../state/persistence'
import { buildMobileBotTriggerContext } from './MobileBotChatPane'
import { MobileShell } from './MobileShell'
import {
  filterMobileChatsForBot,
  mergeBotBoardTasksIntoMobileChats,
  resolveMobileTaskOwnerBotId,
} from './mobileShellHelpers'
import { LONG_PRESS_DELAY_MS } from './useLongPress'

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
  entriesByBot?: Record<string, HostAgentTranscriptEntry[]>
  ideasByBot?: Record<string, BotIdeaItem[]>
  activeTasksByBot?: Record<string, HostAgentTaskDigest[]>
  triggersByBot?: Record<string, TaskTriggerRecord[]>
  subscribeBoardByBot?: Record<string, {
    activeTasks: HostAgentTaskDigest[]
    pendingDecisions: []
    pendingTaskConfirmations: HostAgentTaskConfirmation[]
    activeTriggersCount: number
  }>
}) {
  const ideasStore: Record<string, BotIdeaItem[]> = {
    'bot-alpha': [...(options?.ideasByBot?.['bot-alpha'] ?? [])],
    'bot-beta': [...(options?.ideasByBot?.['bot-beta'] ?? [])],
  }
  const sendBot = vi.fn(
    async (
      _botId?: string,
      _text?: string,
      _attachments?: unknown,
      _replyTo?: unknown,
      _options?: { delivery?: string; clientMessageId?: string },
    ): Promise<{ hostId: string; seq?: number; outcome?: string; clientMessageId?: string }> => ({
      hostId: 'bot-alpha',
      seq: 99,
    }),
  )
  const retryBot = vi.fn(async () => ({ hostId: 'bot-alpha', seq: 100 }))
  const interruptChat = vi.fn(async () => undefined)
  const readFileBytes = vi.fn(async () => new Uint8Array([137, 80, 78, 71]))
  const upsertIdea = vi.fn(async (botId: string, payload: Record<string, unknown>) => {
    const now = Date.now()
    if (typeof payload.id === 'string') {
      const list = ideasStore[botId] ?? []
      ideasStore[botId] = list.map(item =>
        item.id === payload.id
          ? {
              ...item,
              ...(typeof payload.title === 'string' ? { title: payload.title } : {}),
              ...(typeof payload.notes === 'string' ? { notes: payload.notes } : {}),
              ...(payload.priority !== undefined
                ? { priority: payload.priority as 'p0' | 'p1' | 'p2' }
                : {}),
              ...(payload.status !== undefined
                ? { status: payload.status as BotIdeaItem['status'] }
                : {}),
              updatedAt: now,
            }
          : item,
      )
      const updated = ideasStore[botId]!.find(i => i.id === payload.id)!
      return { idea: updated, ideas: ideasStore[botId]! }
    }
    const idea: BotIdeaItem = {
      id: `idea-${now}`,
      title: String(payload.title ?? ''),
      ...(typeof payload.notes === 'string' ? { notes: payload.notes } : {}),
      priority: (payload.priority as 'p0' | 'p1' | 'p2') ?? 'p1',
      status: 'backlog',
      ...(typeof payload.projectPath === 'string' ? { projectPath: payload.projectPath } : {}),
      ...(typeof payload.deviceId === 'string' ? { deviceId: payload.deviceId } : {}),
      createdAt: now,
      updatedAt: now,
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

  const eventHandlers = new Set<(event: unknown) => void>()
  const conn = {
    state: 'open',
    subscribe: vi.fn((fn: (event: unknown) => void) => {
      eventHandlers.add(fn)
      return () => { eventHandlers.delete(fn) }
    }),
    subscribeChat: vi.fn(async () => undefined),
    unsubscribeChat: vi.fn(async () => undefined),
    interruptChat,
    readFileBytes,
    bot: {
      listSummaries: vi.fn(async () => ({ summaries: {} })),
      get: vi.fn(async (botId: string) => ({
        summary: makeSummary(botId),
        board: {
          activeTasks: options?.activeTasksByBot?.[botId] ?? [],
          pendingDecisions: [],
          pendingTaskConfirmations: [],
          activeTriggersCount: (options?.triggersByBot?.[botId] ?? []).length,
        },
        models: [],
        memory: '',
        projectMemories: {},
      })),
      subscribe: vi.fn(async (botId: string) => ({
        hostId: botId,
        summary: makeSummary(botId),
        ...(options?.subscribeBoardByBot?.[botId] !== undefined
          ? { board: options.subscribeBoardByBot[botId] }
          : options?.activeTasksByBot?.[botId] !== undefined
            ? {
                board: {
                  generatedAt: '2026-12-18T00:00:00Z',
                  activeTasks: options.activeTasksByBot[botId],
                  pendingDecisions: [],
                  pendingTaskConfirmations: [],
                  recentCompleted: [],
                  activeTriggersCount: (options?.triggersByBot?.[botId] ?? []).length,
                },
              }
            : {}),
        entries: options?.entriesByBot?.[botId] ?? [],
        hasMore: false,
        queue: [],
        queueSupported: false,
      })),
      unsubscribe: vi.fn(async () => undefined),
      history: vi.fn(async (botId: string) => ({ hostId: botId, entries: [], hasMore: false })),
      send: sendBot,
      retry: retryBot,
      abort: vi.fn(async () => undefined),
      listCrons: vi.fn(async () => ({ jobs: [], recentRuns: [] })),
      listTriggers: vi.fn(async (botId: string) => ({
        triggers: options?.triggersByBot?.[botId] ?? [],
        recentRuns: [],
      })),
      cancelTrigger: vi.fn(async () => ({ ok: true })),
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

  const emitEvent = (event: unknown) => {
    for (const fn of eventHandlers) fn(event)
  }
  return { conn, emitEvent, sendBot, retryBot, interruptChat, readFileBytes, upsertIdea, promoteToTask }
}

afterEach(() => {
  cleanup()
  resetChatImagePreviews()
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
            origin: 'user',
            at: new Date().toISOString(),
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

    // 进入 Bot 展示区 -> 概览中展开 Idea List 折叠区 -> 点击一键转调研 -> 直达调研 Task 页
    fireEvent.click(screen.getByTestId('mobile-bot-card-bot-alpha'))
    fireEvent.click(screen.getByTestId('mobile-bot-seg-display'))
    expect(screen.queryByTestId('mobile-bot-section-ideas')).toBeNull()
    fireEvent.click(screen.getByTestId('mobile-bot-overview-ideas-toggle'))
    expect(screen.getByTestId('mobile-bot-section-ideas')).toBeInTheDocument()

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

    // 验证底部仅有 2 个 Tab（助手 / 节点），无独立「待办」「任务」与「项目」Tab
    const navButtons = screen.getByLabelText('主导航').querySelectorAll('button')
    expect(navButtons).toHaveLength(2)
    expect(screen.queryByTestId('mobile-tab-inbox')).toBeNull()
    expect(screen.queryByTestId('mobile-tab-tasks')).toBeNull()

    // 从节点紧凑行打开底部抽屉，再进入托管项目详情页
    fireEvent.click(screen.getByTestId('mobile-tab-nodes'))
    fireEvent.click(screen.getByTestId('mobile-device-card-dev-1'))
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

  it('AC-1: Bot 对话渲染用户带图/纯图缩略图与 Markdown 图片，点击可靠弹出并关闭 Lightbox', async () => {
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => 'blob:mobile-bot-img'),
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => undefined),
    })
    try {
      const { conn, readFileBytes } = createMockConnection({
        entriesByBot: {
          'bot-alpha': [
            {
              seq: 1,
              kind: 'user',
              at: '2026-12-18T00:00:00Z',
              text: '请帮我分析这张截图',
              attachments: [
                {
                  kind: 'image',
                  path: '/Users/dev/.cache/starhive/chat-images/bot-alpha/with-text.png',
                  mimeType: 'image/png',
                },
              ],
            },
            {
              seq: 2,
              kind: 'user',
              at: '2026-12-18T00:00:01Z',
              text: '',
              attachments: [
                {
                  kind: 'image',
                  path: '/Users/dev/.cache/starhive/chat-images/bot-alpha/image-only.png',
                  mimeType: 'image/png',
                },
              ],
            },
            {
              seq: 3,
              kind: 'assistant',
              origin: 'user',
              at: '2026-12-18T00:00:02Z',
              text: '架构对比如下：\n\n![架构图](/Users/dev/arch.png)',
            },
          ],
        },
      })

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

      fireEvent.click(screen.getByTestId('mobile-tab-bots'))
      fireEvent.click(screen.getByTestId('mobile-bot-card-bot-alpha'))

      const imgWithText = await screen.findByAltText('with-text.png')
      const imgOnly = await screen.findByAltText('image-only.png')
      expect(imgWithText).toHaveAttribute('src', 'blob:mobile-bot-img')
      expect(imgOnly).toHaveAttribute('src', 'blob:mobile-bot-img')

      // 纯图消息不渲染空白气泡
      const pureImgEntry = imgOnly.closest('[data-entry-seq="2"]')
      expect(pureImgEntry?.querySelector('.cbubble')).toBeNull()

      // MarkdownView 传入了 loadImage 并触发加载 /Users/dev/arch.png
      await waitFor(() =>
        expect(readFileBytes).toHaveBeenCalledWith('dev-1', '/Users/dev/arch.png', expect.any(Number)),
      )

      // 点击缩略图弹出全屏 Lightbox 并可通过「关闭」与 Esc 关闭
      fireEvent.click(imgWithText.closest('button')!)
      const dialog = await screen.findByRole('dialog', { name: '图片预览' })
      expect(dialog).toBeInTheDocument()
      fireEvent.click(dialog.querySelector('button')!)
      expect(screen.queryByRole('dialog', { name: '图片预览' })).toBeNull()

      fireEvent.click(imgOnly.closest('button')!)
      expect(await screen.findByRole('dialog', { name: '图片预览' })).toBeInTheDocument()
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(screen.queryByRole('dialog', { name: '图片预览' })).toBeNull()
    } finally {
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: origCreate })
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: origRevoke })
    }
  })

  it('AC-2: Bot 对话完整渲染思考/工具/派发任务跳转/Trigger/回复引用/错误重试与停止继续横幅', async () => {
    const activeTask: HostAgentTaskDigest = {
      chatId: 'task-dispatch-1',
      deviceId: 'dev-1',
      projectPath: '/Users/dev/starhive',
      title: '修复移动端图片预览',
      engine: 'agy',
      turnState: 'running',
      updatedAt: '2026-12-18T00:00:05Z',
    }
    const trigger: TaskTriggerRecord = {
      id: 'trg-1',
      name: '完成后汇报',
      status: 'pending',
      when: {
        kind: 'task_event',
        target: { chatId: 'task-dispatch-1', deviceId: 'dev-1' },
        on: ['completed'],
      },
      then: {
        kind: 'wake_bot',
        instruction: '汇总任务结果',
        severity: 'high',
        includeSourceContext: true,
      },
      createdAt: '2026-12-18T00:00:03Z',
      updatedAt: '2026-12-18T00:00:03Z',
      expiresAt: '2026-12-19T00:00:03Z',
      onExpire: 'wake_bot',
      category: 'host',
      chainId: 'chn-1',
      chainDepth: 0,
      createdOrigin: 'user',
    }
    const entries: HostAgentTranscriptEntry[] = [
      {
        seq: 1,
        kind: 'assistant',
        origin: 'user',
        at: '2026-12-18T00:00:02Z',
        reasoning: '先检查当前分支并派发修复任务',
        toolCalls: [
          {
            callId: 'tc-reg-1',
            name: 'list_tasks',
            inputJson: '{}',
            outputText: JSON.stringify({ tasks: [] }),
            isError: false,
          },
          {
            callId: 'tc-del-1',
            name: 'dispatch_task',
            inputJson: JSON.stringify({ projectPath: '/Users/dev/starhive', title: '修复移动端图片预览' }),
            outputText: JSON.stringify({
              chatId: 'task-dispatch-1',
              projectPath: '/Users/dev/starhive',
              title: '修复移动端图片预览',
            }),
            isError: false,
          },
          {
            callId: 'tc-trg-1',
            name: 'upsert_task_trigger',
            inputJson: JSON.stringify({
              targetChatId: 'task-dispatch-1',
              events: ['turn_completed'],
              action: { kind: 'notify_host', message: '汇总任务结果' },
            }),
            outputText: JSON.stringify({
              trigger: { id: 'trg-1', name: '完成后汇报', status: 'pending' },
            }),
            isError: false,
          },
        ],
        text: '已派发任务并挂载触发器。',
      },
      {
        seq: 2,
        kind: 'user',
        at: '2026-12-18T00:00:04Z',
        text: '收到，帮我跟进',
        replyTo: {
          replyToSeq: 1,
          quotedExcerpt: '已派发任务并挂载触发器。',
          quotedRole: 'assistant',
        },
      },
      {
        seq: 3,
        kind: 'error',
        at: '2026-12-18T00:00:06Z',
        message: '上游模型连接超时',
        sideEffects: false,
      },
    ]

    const { conn, sendBot, retryBot } = createMockConnection({
      entriesByBot: { 'bot-alpha': entries },
      activeTasksByBot: { 'bot-alpha': [activeTask] },
      triggersByBot: { 'bot-alpha': [trigger] },
    })

    const { rerender } = render(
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

    fireEvent.click(screen.getByTestId('mobile-tab-bots'))
    fireEvent.click(screen.getByTestId('mobile-bot-card-bot-alpha'))

    // 思考过程、控制面工具、Trigger 卡片、引用定位、错误重试均渲染
    expect(await screen.findByText('思考过程')).toBeInTheDocument()
    expect(screen.getByTestId('host-tool-work-block')).toBeInTheDocument()
    expect(screen.getByTestId('task-trigger-card-trg-1')).toBeInTheDocument()
    expect(screen.getByTestId('host-quote-ref-2')).toBeInTheDocument()
    expect(screen.getByTestId('host-agent-error-3')).toHaveTextContent('上游模型连接超时')

    // 点击重试调用 retryFailedTurn -> bot.retry
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(retryBot).toHaveBeenCalledWith('bot-alpha'))

    // 点击回复按钮展示输入框上方引用条，发送时透传 replyTo
    fireEvent.click(screen.getByTestId('host-reply-btn-1'))
    expect(screen.getByTestId('mobile-bot-reply-bar')).toHaveTextContent('回复 #1')
    fireEvent.change(screen.getByTestId('mobile-bot-composer-input'), { target: { value: '请补充截图' } })
    fireEvent.click(screen.getByTestId('mobile-bot-send-btn'))
    await waitFor(() =>
      expect(sendBot).toHaveBeenCalledWith(
        'bot-alpha',
        '请补充截图',
        undefined,
        expect.objectContaining({ replyToSeq: 1 }),
        undefined,
      ),
    )

    // 点击派发任务卡片的「打开任务」切入 MobileChatPage
    const openTaskBtns = screen.getAllByRole('button', { name: '打开任务' })
    expect(openTaskBtns.length).toBeGreaterThan(0)
    fireEvent.click(openTaskBtns[0]!)
    expect(await screen.findByTestId('mobile-chat-page')).toBeInTheDocument()

    // 返回并验证停止/继续横幅（切换至带 stopKind 的 Beta Bot）
    fireEvent.click(screen.getByTestId('mobile-chat-back-btn'))
    const stopConn = createMockConnection({
      entriesByBot: {
        'bot-beta': [
          {
            seq: 1,
            kind: 'assistant',
            origin: 'user',
            at: '2026-12-18T00:00:10Z',
            text: '已达到最大步数限制',
            stopKind: 'max_steps',
          },
        ],
      },
    })
    rerender(
      <MobileShell
        api={{} as ApiClient}
        connection={stopConn.conn}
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
    fireEvent.click(screen.getByTestId('mobile-bot-switcher-btn'))
    fireEvent.click(screen.getByTestId('mobile-bot-switch-item-bot-beta'))
    const continueBtn = await screen.findByRole('button', { name: /继续/ })
    fireEvent.click(continueBtn)
    await waitFor(() => expect(stopConn.sendBot).toHaveBeenCalledTimes(1))
  })

  it.each([
    {
      label: '场景 Bot 仅归属匹配自身 botId 的任务',
      bot: BOT_B,
      expectedIds: ['chat-beta-1'],
    },
    {
      label: 'Starhive 主助手兜底归属无主手动任务与独立 Mission，且不串入活跃场景 Bot 任务',
      bot: { ...BOT_A, id: STARHIVE_BOT_ID, kind: 'starhive' as const },
      expectedIds: ['chat-manual-1', 'chat-mission-standalone', 'chat-archived-bot-1'],
    },
  ])('filterMobileChatsForBot 归属过滤：$label', ({ bot, expectedIds }) => {
    const baseChat: ChatSummary = {
      chatId: 'base',
      engine: 'agy',
      cwd: '/Users/dev/starhive',
      mode: 'default',
      turnState: 'idle',
      pendingApprovals: 0,
      lastSeq: 1,
      createdAt: '2026-12-18T00:00:00Z',
      updatedAt: '2026-12-18T00:00:00Z',
    }
    const archivedBot: BotDefinition = { ...BOT_B, id: 'bot-archived', archived: true }
    const allBots: BotDefinition[] = [
      { ...BOT_A, id: STARHIVE_BOT_ID, kind: 'starhive' },
      BOT_B,
      archivedBot,
    ]
    const chats: ChatSummary[] = [
      { ...baseChat, chatId: 'chat-beta-1', orchestrator: { deviceId: 'dev-1', hostId: 'bot-beta', botId: 'bot-beta', boundAt: '2026-12-18T00:00:00Z' } },
      { ...baseChat, chatId: 'chat-manual-1' },
      {
        ...baseChat,
        chatId: 'chat-mission-standalone',
        taskKind: 'orchestrator',
        orchestrator: { deviceId: 'dev-1', hostId: 'mission:chat-mission-standalone', boundAt: '2026-12-18T00:00:00Z' },
      },
      { ...baseChat, chatId: 'chat-archived-bot-1', orchestrator: { deviceId: 'dev-1', hostId: 'bot-archived', botId: 'bot-archived', boundAt: '2026-12-18T00:00:00Z' } },
      { ...baseChat, chatId: 'chat-archived-done', archived: true },
    ]
    const filtered = filterMobileChatsForBot({ 'dev-1': chats }, bot, allBots)
    expect((filtered['dev-1'] ?? []).map(c => c.chatId)).toEqual(expectedIds)
  })

  it('助手 2-Tab（对话 / 展示区）保活切换、展示区徽标优先级、概览并入任务与 Bot 列表待审批联动', async () => {
    const dev2: DeviceSummary = { ...DEV, deviceId: 'dev-2', hostname: 'linux-gpu' }
    const botBetaOnDev2: BotDefinition = { ...BOT_B, hostDeviceId: 'dev-2' }
    const betaPendingChat: ChatSummary = {
      chatId: 'chat-beta-pending',
      engine: 'agy',
      cwd: '/Users/dev/starhive',
      mode: 'default',
      kind: 'task',
      turnState: 'running',
      pendingApprovals: 2,
      lastSeq: 3,
      title: 'Beta 待审批巡检任务',
      orchestrator: { deviceId: 'dev-2', hostId: 'bot-beta', botId: 'bot-beta', boundAt: '2026-12-18T00:00:00Z' },
      createdAt: '2026-12-18T00:00:00Z',
      updatedAt: '2026-12-18T00:05:00Z',
    }
    const alphaManualChat: ChatSummary = {
      chatId: 'chat-alpha-manual',
      engine: 'agy',
      cwd: '/Users/dev/starhive',
      mode: 'default',
      kind: 'task',
      turnState: 'running',
      pendingApprovals: 0,
      lastSeq: 2,
      title: '无主手动任务',
      createdAt: '2026-12-18T00:00:00Z',
      updatedAt: '2026-12-18T00:04:00Z',
    }
    const { conn } = createMockConnection()
    render(
      <MobileShell
        api={{} as ApiClient}
        connection={conn}
        connectionPhase="open"
        gatewayInfo={undefined}
        devices={[DEV, dev2]}
        projects={[PROJ]}
        chatsByDevice={{ 'dev-1': [alphaManualChat], 'dev-2': [betaPendingChat] }}
        sessionsByDevice={{}}
        bots={[BOT_A, botBetaOnDev2]}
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

    // 助手列表页：Beta 卡片应联动展示归属任务待审批提示与角标
    fireEvent.click(screen.getByTestId('mobile-tab-bots'))
    expect(screen.getByTestId('mobile-bot-card-pending-approvals-bot-beta')).toHaveTextContent('1 待审批')
    expect(screen.getByTestId('mobile-bot-card-badge-bot-beta')).toHaveTextContent('1')

    // 进入 Beta 详情页：顶层收敛为 2-Tab（.m-segmented-2），无独立任务 Tab，展示区承接待审批告警徽标
    fireEvent.click(screen.getByTestId('mobile-bot-card-bot-beta'))
    const tablist = screen.getByRole('tablist', { name: 'Bot 工作区视图' })
    expect(tablist.classList.contains('m-segmented-2')).toBe(true)
    expect(tablist.querySelectorAll('[role="tab"]')).toHaveLength(2)
    expect(screen.queryByTestId('mobile-bot-seg-tasks')).toBeNull()
    const displayBadge = screen.getByTestId('mobile-bot-seg-display-badge')
    expect(displayBadge).toHaveTextContent('1')
    expect(displayBadge.classList.contains('subtle')).toBe(false)
    expect(screen.queryByTestId('mobile-bot-pane-display')).toBeNull()

    // 在对话输入草稿，切换到「展示区」再切回「对话」，验证草稿保留且展示区分栏 CSS 保活不卸载
    const composer = screen.getByTestId('mobile-bot-composer-input') as HTMLTextAreaElement
    fireEvent.change(composer, { target: { value: '切 Tab 不丢草稿' } })

    fireEvent.click(screen.getByTestId('mobile-bot-seg-display'))
    const displayPane = screen.getByTestId('mobile-bot-pane-display')
    expect(displayPane).toHaveStyle({ display: 'flex' })
    expect(screen.getByTestId('mobile-bot-pane-chat')).toHaveStyle({ display: 'none' })
    // 展示区概览首屏直接呈现任务列表且仅有一层 .m-scroll
    expect(screen.getByTestId('mobile-task-card-chat-beta-pending')).toBeInTheDocument()
    expect(screen.queryByTestId('mobile-task-card-chat-alpha-manual')).toBeNull()
    expect(displayPane.querySelectorAll('.m-scroll')).toHaveLength(1)

    // 概览区 `+ 新建` 应预选当前 Bot 宿主节点 dev-2
    fireEvent.click(screen.getByTestId('mobile-tasks-new-btn'))
    expect((screen.getByLabelText('选择设备') as HTMLSelectElement).value).toBe('dev-2')
    fireEvent.keyDown(window, { key: 'Escape' })

    // 紧凑状态条默认收起项目胶囊，点击展开
    expect(screen.queryByTestId('mobile-bot-managed-projects')).toBeNull()
    fireEvent.click(screen.getByTestId('mobile-bot-overview-status'))
    expect(screen.getByTestId('mobile-bot-managed-projects')).toHaveTextContent('starhive')

    // 切回「对话」，展示区以 display:none 保活，草稿完好无损
    fireEvent.click(screen.getByTestId('mobile-bot-seg-chat'))
    expect(screen.getByTestId('mobile-bot-pane-chat')).toHaveStyle({ display: 'flex' })
    expect(screen.getByTestId('mobile-bot-pane-display')).toHaveStyle({ display: 'none' })
    expect((screen.getByTestId('mobile-bot-composer-input') as HTMLTextAreaElement).value).toBe(
      '切 Tab 不丢草稿',
    )
  })

  it('mergeBotBoardTasksIntoMobileChats 补齐缺失 orchestrator 并合入缺失的 board 归属任务且兜底 hostDeviceId', () => {
    const dev2Bot: BotDefinition = { ...BOT_B, hostDeviceId: 'dev-remote' }
    const allBots: BotDefinition[] = [
      { ...BOT_A, id: STARHIVE_BOT_ID, kind: 'starhive' },
      dev2Bot,
    ]
    const rawChatWithoutOrchestrator: ChatSummary = {
      chatId: 'chat-beta-legacy',
      engine: 'agy',
      cwd: '/repo/trade',
      mode: 'default',
      kind: 'task',
      turnState: 'running',
      pendingApprovals: 1,
      lastSeq: 4,
      title: '未升级 Broker 返回的归属任务',
      createdAt: '2026-12-18T00:00:00Z',
      updatedAt: '2026-12-18T00:05:00Z',
    }
    const boardTasks: HostAgentTaskDigest[] = [
      {
        chatId: 'chat-beta-legacy',
        title: '未升级 Broker 返回的归属任务',
        engine: 'agy',
        projectPath: '/repo/trade',
        turnState: 'running',
        deviceId: 'dev-remote',
        orchestrator: {
          deviceId: 'dev-remote',
          hostId: 'bot-beta',
          botId: 'bot-beta',
          boundAt: '2026-12-18T00:00:00Z',
        },
        updatedAt: '2026-12-18T00:05:00Z',
      },
      {
        chatId: 'chat-beta-board-only',
        title: '仅在状态板出现的归属任务',
        engine: 'codex',
        projectPath: '/repo/trade',
        turnState: 'running',
        blockedKind: 'approval',
        orchestrator: {
          deviceId: 'dev-remote',
          hostId: 'bot-beta',
          botId: 'bot-beta',
          boundAt: '2026-12-18T00:01:00Z',
        },
        updatedAt: '2026-12-18T00:06:00Z',
      },
      {
        chatId: 'chat-starhive-other',
        title: '主助手任务不应串入场景 Bot',
        engine: 'agy',
        projectPath: '/repo/starhive',
        turnState: 'running',
        orchestrator: {
          deviceId: 'dev-1',
          hostId: STARHIVE_BOT_ID,
          botId: STARHIVE_BOT_ID,
          boundAt: '2026-12-18T00:01:00Z',
        },
        updatedAt: '2026-12-18T00:06:00Z',
      },
    ]

    const merged = mergeBotBoardTasksIntoMobileChats(
      { 'dev-remote': [rawChatWithoutOrchestrator] },
      boardTasks,
      dev2Bot,
      allBots,
    )
    const filtered = filterMobileChatsForBot(merged, dev2Bot, allBots)
    expect((filtered['dev-remote'] ?? []).map(c => c.chatId)).toEqual([
      'chat-beta-legacy',
      'chat-beta-board-only',
    ])
    expect(filtered['dev-remote']?.[0]?.pendingApprovals).toBe(1)
    expect(filtered['dev-remote']?.[1]?.pendingApprovals).toBe(1)
  })

  it('buildMobileBotTriggerContext 缺省 deviceId 时回落 hostDeviceId，且工作区顶栏包裹 mobile-bot-status', async () => {
    const onOpenTask = vi.fn()
    const ctx = buildMobileBotTriggerContext({
      session: {
        board: {
          generatedAt: '2026-12-18T00:00:00Z',
          activeTasks: [
            {
              chatId: 'chat-remote-1',
              title: '远端宿主任务',
              engine: 'agy',
              projectPath: '/repo/trade',
              turnState: 'running',
              updatedAt: '2026-12-18T00:00:00Z',
            },
          ],
          pendingDecisions: [],
          recentCompleted: [],
        },
        triggers: [],
        triggerRecentRuns: [],
        triggerTaskMeta: {},
        cancelTrigger: vi.fn(async () => undefined),
      } as never,
      hostDeviceId: 'dev-remote-glu',
      actionDisabled: false,
      onOpenTask,
      onToast: vi.fn(),
    })
    ctx.onOpenTask?.('chat-remote-1')
    expect(onOpenTask).toHaveBeenCalledWith('chat-remote-1', '/repo/trade', 'dev-remote-glu')

    const devRemote: DeviceSummary = { ...DEV, deviceId: 'dev-remote-glu', hostname: 'glu-research' }
    const longNameBot: BotDefinition = {
      ...BOT_B,
      id: 'bot:scn_gluttonous_trade',
      name: 'Gluttonous 交易与数据流 Bot',
      hostDeviceId: 'dev-remote-glu',
    }
    const { conn } = createMockConnection({
      activeTasksByBot: {
        'bot:scn_gluttonous_trade': [
          {
            chatId: 'chat-glu-1',
            title: '实时行情回放',
            engine: 'agy',
            projectPath: '/repo/trade',
            turnState: 'running',
            orchestrator: {
              deviceId: 'dev-remote-glu',
              hostId: 'bot:scn_gluttonous_trade',
              botId: 'bot:scn_gluttonous_trade',
              boundAt: '2026-12-18T00:00:00Z',
            },
            updatedAt: '2026-12-18T00:05:00Z',
          },
        ],
      },
    })
    render(
      <MobileShell
        api={{} as ApiClient}
        connection={conn}
        connectionPhase="open"
        gatewayInfo={undefined}
        devices={[DEV, devRemote]}
        projects={[PROJ]}
        chatsByDevice={{}}
        sessionsByDevice={{}}
        bots={[BOT_A, longNameBot]}
        botSummaries={{
          'bot-alpha': makeSummary('bot-alpha'),
          'bot:scn_gluttonous_trade': makeSummary('bot:scn_gluttonous_trade'),
        }}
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
    fireEvent.click(screen.getByTestId('mobile-bot-card-bot:scn_gluttonous_trade'))
    const statusEl = screen.getByTestId('mobile-bot-status')
    expect(statusEl).toHaveAttribute('aria-label', '在线')
    expect(statusEl).toHaveTextContent('')
    expect(screen.getByTestId('mobile-bot-switcher-btn')).toContainElement(statusEl)

    await waitFor(() => {
      const badge = screen.getByTestId('mobile-bot-seg-display-badge')
      expect(badge).toHaveTextContent('1')
      expect(badge.classList.contains('subtle')).toBe(true)
    })
    fireEvent.click(screen.getByTestId('mobile-bot-seg-display'))
    expect(await screen.findByTestId('mobile-task-card-chat-glu-1')).toBeInTheDocument()
  })

  it('移动端消息底部实时渲染推荐快捷确认按钮、支持编辑预填与一键直发，且实时清空后不残留 fallback 按钮', async () => {
    const staleFallback: HostAgentTaskConfirmation = {
      id: 'conf:task-rec-1',
      taskRef: { chatId: 'task-rec-1', deviceId: 'dev-1', projectPath: '/Users/dev/starhive', title: '原型设计' },
      category: 'plan_approval',
      summary: '待你拍板：原型已就绪',
      reportSeq: 5,
      recommendedAction: { label: '原型通过', prompt: '原型通过，挂接自动转正' },
      state: 'pending',
      createdAt: '2026-12-18T00:00:00Z',
      updatedAt: '2026-12-18T00:00:00Z',
    }
    const { conn, emitEvent, sendBot } = createMockConnection({
      entriesByBot: {
        'bot-alpha': [
          {
            seq: 5,
            kind: 'assistant',
            origin: 'event',
            at: '2026-12-18T00:01:00Z',
            text: '待你拍板：原型已就绪，请确认。',
          },
        ],
      },
      subscribeBoardByBot: {
        'bot-alpha': {
          activeTasks: [],
          pendingDecisions: [],
          pendingTaskConfirmations: [],
          activeTriggersCount: 0,
        },
      },
    })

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
        initialConfirmationsByAttentionId={{ 'bot:bot-alpha': [staleFallback] }}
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

    // 初始 bot.get 返回的 board.pendingTaskConfirmations 为 []，因此不残留 fallback 旧按钮
    await screen.findByText(/待你拍板：原型已就绪/)
    await waitFor(() => {
      expect(screen.queryByTestId('host-confirm-send-task-rec-1')).toBeNull()
    })

    // 收到实时 state_board 推送后，零刷新立即出现消息底部推荐确认按钮与编辑按钮
    act(() => {
      emitEvent({
        type: 'bot-event',
        botId: 'bot-alpha',
        event: {
          type: 'state_board',
          board: {
            activeTasks: [],
            pendingDecisions: [],
            pendingTaskConfirmations: [staleFallback],
            activeTriggersCount: 0,
          },
        },
      })
    })
    const sendBtn = await screen.findByTestId('host-confirm-send-task-rec-1')
    expect(sendBtn).toHaveTextContent('✓ 原型通过')
    expect(screen.getByTestId('mobile-bot-confirm-all-btn')).not.toBeDisabled()

    // 点击「编辑」将推荐 prompt 与引用上下文预填到输入框
    fireEvent.click(screen.getByTestId('host-confirm-edit-task-rec-1'))
    expect((screen.getByTestId('mobile-bot-composer-input') as HTMLTextAreaElement).value).toBe(
      '原型通过，挂接自动转正',
    )
    expect(screen.getByTestId('mobile-bot-reply-bar')).toHaveTextContent('回复 #5')

    // 点击一键推荐确认直发带 replyTo 与 delivery:'queue' 的消息
    fireEvent.click(sendBtn)
    await waitFor(() =>
      expect(sendBot).toHaveBeenCalledWith(
        'bot-alpha',
        '原型通过，挂接自动转正',
        undefined,
        expect.objectContaining({
          replyToSeq: 5,
          confirmationId: 'conf:task-rec-1',
        }),
        { delivery: 'queue', clientMessageId: expect.any(String) },
      ),
    )

    // 支持队列时，运行中（summary.turnState === 'running'）底部批量确认按钮仍可点击自动加入排队
    act(() => {
      emitEvent({
        type: 'bot-event',
        botId: 'bot-alpha',
        event: {
          type: 'summary_updated',
          summary: { ...makeSummary('bot-alpha'), turnState: 'running' },
        },
      })
    })
    await waitFor(() => {
      expect(screen.getByTestId('mobile-bot-confirm-all-btn')).not.toBeDisabled()
    })

    // 实时收到 state_board 清空后立即收起，不回退到 fallbackConfirmations
    act(() => {
      emitEvent({
        type: 'bot-event',
        botId: 'bot-alpha',
        event: {
          type: 'state_board',
          board: {
            activeTasks: [],
            pendingDecisions: [],
            pendingTaskConfirmations: [],
            activeTriggersCount: 0,
          },
        },
      })
    })
    await waitFor(() => {
      expect(screen.queryByTestId('host-confirm-send-task-rec-1')).toBeNull()
      expect(screen.queryByTestId('mobile-bot-confirm-all-btn')).toBeNull()
    })
  })

  it('Bot 工作区支持 2 栏左右手势滑切（草稿保活与触觉反馈），且输入栏与 ActionSheet 不误切', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 })
    const haptic = vi.fn()
    window.__STARHIVE_ANDROID__ = { haptic } as unknown as typeof window.__STARHIVE_ANDROID__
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

    const input = screen.getByTestId('mobile-bot-composer-input') as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: '滑切保活草稿' } })

    const swipe = (el: HTMLElement, fromX: number, toX: number) => {
      fireEvent.touchStart(el, { touches: [{ clientX: fromX, clientY: 220 }] })
      fireEvent.touchMove(el, { touches: [{ clientX: (fromX + toX) / 2, clientY: 220 }] })
      fireEvent.touchMove(el, { touches: [{ clientX: toX, clientY: 220 }] })
      fireEvent.touchEnd(el, { changedTouches: [{ clientX: toX, clientY: 220 }] })
    }

    // 1. 输入栏区域（data-swipe-ignore="true"）左滑不误切
    swipe(input, 260, 120)
    expect(screen.getByTestId('mobile-bot-seg-chat')).toHaveAttribute('aria-selected', 'true')

    // 2. 对话内容区左滑切入展示区
    swipe(screen.getByTestId('mobile-bot-chat-scroll'), 280, 140)
    expect(screen.getByTestId('mobile-bot-seg-display')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('mobile-bot-display-pane')).toBeInTheDocument()
    expect(haptic).toHaveBeenCalledWith('light')

    // 3. 打开 Bot 操作菜单（aria-modal 浮层）后右滑不误切
    fireEvent.click(screen.getByTestId('mobile-bot-menu-btn'))
    expect(screen.getByTestId('mobile-bot-menu-sheet')).toBeInTheDocument()
    swipe(screen.getByTestId('mobile-bot-workspace'), 120, 260)
    expect(screen.getByTestId('mobile-bot-seg-display')).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(screen.getByRole('button', { name: '关闭抽屉' }))

    // 4. 展示区右滑切回对话，草稿完好保活
    swipe(screen.getByTestId('mobile-bot-seg-display'), 120, 260)
    expect(screen.getByTestId('mobile-bot-seg-chat')).toHaveAttribute('aria-selected', 'true')
    expect((screen.getByTestId('mobile-bot-composer-input') as HTMLTextAreaElement).value).toBe(
      '滑切保活草稿',
    )
  })

  it('助手展示区长按任务卡片自动切回「对话」Tab 挂载引用条并随发送透传 replyTo.taskRef', async () => {
    const taskChat: ChatSummary = {
      chatId: 'task-lp-1',
      engine: 'codex',
      cwd: '/Users/dev/starhive',
      projectPath: '/Users/dev/starhive',
      mode: 'default',
      kind: 'task',
      turnState: 'idle',
      pendingApprovals: 0,
      lastSeq: 3,
      title: '移动端长按引用联调',
      createdAt: '2026-12-18T00:00:00Z',
      updatedAt: '2026-12-18T00:05:00Z',
    }
    const { conn, sendBot } = createMockConnection({
      entriesByBot: {
        'bot-alpha': [
          {
            seq: 12,
            kind: 'assistant',
            origin: 'user',
            at: '2026-12-18T00:05:00Z',
            text: '任务已完成自检。',
            relatedTasks: [
              {
                chatId: 'task-lp-1',
                title: '移动端长按引用联调',
                projectPath: '/Users/dev/starhive',
              },
            ],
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
        chatsByDevice={{ 'dev-1': [taskChat] }}
        sessionsByDevice={{}}
        bots={[BOT_A]}
        botSummaries={{ 'bot-alpha': makeSummary('bot-alpha') }}
        offlineBotIds={new Set()}
        canWrite
        now={Date.now()}
        onCreateShell={vi.fn()}
        onRefreshChats={vi.fn()}
        onToast={onToast}
        onLogout={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId('mobile-bot-card-bot-alpha'))
    await waitFor(() => {
      expect(screen.getByTestId('mobile-bot-seg-display')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId('mobile-bot-seg-display'))
    const taskCard = await screen.findByTestId('mobile-task-card-task-lp-1')

    vi.useFakeTimers()
    try {
      fireEvent.touchStart(taskCard, { touches: [{ clientX: 120, clientY: 200 }] })
      act(() => {
        vi.advanceTimersByTime(LONG_PRESS_DELAY_MS + 20)
      })
      fireEvent.touchEnd(taskCard)
      fireEvent.click(taskCard)
    } finally {
      vi.useRealTimers()
    }

    // 应自动切回「对话」Tab，且未误跳转至任务详情页
    expect(screen.getByTestId('mobile-bot-seg-chat')).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByTestId('mobile-chat-page')).not.toBeInTheDocument()
    const replyBar = screen.getByTestId('mobile-bot-reply-bar')
    expect(replyBar).toHaveTextContent('移动端长按引用联调')
    expect(onToast).toHaveBeenCalledWith('已引用任务「移动端长按引用联调」')

    // 输入并发送，校验请求体携带 taskRef 且自动关联最近汇报 seq #12
    const input = screen.getByTestId('mobile-bot-composer-input')
    fireEvent.change(input, { target: { value: '请继续补充 E2E 用例' } })
    fireEvent.click(screen.getByTestId('mobile-bot-send-btn'))

    await waitFor(() => {
      expect(sendBot).toHaveBeenCalled()
    })
    const sendCall = (sendBot.mock.calls[0] as unknown[] | undefined) ?? []
    expect(sendCall[0]).toBe('bot-alpha')
    expect(sendCall[1]).toBe('请继续补充 E2E 用例')
    expect(sendCall[3]).toMatchObject({
      replyToSeq: 12,
      taskRef: {
        chatId: 'task-lp-1',
        title: '移动端长按引用联调',
        projectPath: '/Users/dev/starhive',
        deviceId: 'dev-1',
        deviceHostname: 'mac-studio',
      },
    })
  })

  it('急件抽屉与项目详情跨入口长按任务卡片可自动路由归属 Bot（无归属兜底 Starhive）', async () => {
    const betaChat: ChatSummary = {
      chatId: 'task-beta-urgent',
      engine: 'codex',
      cwd: '/Users/dev/starhive',
      projectPath: '/Users/dev/starhive',
      mode: 'default',
      kind: 'task',
      turnState: 'idle',
      pendingApprovals: 1,
      lastSeq: 2,
      title: '巡检告警待审批',
      orchestrator: {
        deviceId: 'dev-1',
        hostId: 'bot-beta',
        botId: 'bot-beta',
        boundAt: '2026-12-18T00:00:00Z',
      },
      createdAt: '2026-12-18T00:00:00Z',
      updatedAt: '2026-12-18T00:05:00Z',
    }
    const manualChat: ChatSummary = {
      chatId: 'task-manual-proj',
      engine: 'codex',
      cwd: '/Users/dev/starhive',
      projectPath: '/Users/dev/starhive',
      mode: 'default',
      turnState: 'idle',
      pendingApprovals: 0,
      lastSeq: 1,
      title: '项目无主手工对话',
      createdAt: '2026-12-18T00:00:00Z',
      updatedAt: '2026-12-18T00:04:00Z',
    }

    expect(resolveMobileTaskOwnerBotId(betaChat, [BOT_A, BOT_B])).toBe('bot-beta')
    expect(resolveMobileTaskOwnerBotId(manualChat, [BOT_A, BOT_B])).toBe('bot-alpha')
    expect(resolveMobileTaskOwnerBotId(manualChat, [BOT_B])).toBe(STARHIVE_BOT_ID)

    const { conn } = createMockConnection()
    render(
      <MobileShell
        api={{} as ApiClient}
        connection={conn}
        connectionPhase="open"
        gatewayInfo={undefined}
        devices={[DEV]}
        projects={[PROJ]}
        chatsByDevice={{ 'dev-1': [betaChat, manualChat] }}
        sessionsByDevice={{}}
        bots={[BOT_A, BOT_B]}
        botSummaries={{
          'bot-alpha': makeSummary('bot-alpha'),
          'bot-beta': makeSummary('bot-beta'),
        }}
        offlineBotIds={new Set()}
        canWrite
        now={Date.now()}
        onCreateShell={vi.fn()}
        onRefreshChats={vi.fn()}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    // 1. 急件抽屉长按归属 Beta 的任务 → 关闭抽屉并跳 Beta 助手对话页挂载引用
    fireEvent.click(screen.getByTestId('mobile-open-urgent-inbox-btn'))
    const urgentCard = await screen.findByTestId('mobile-urgent-chat-task-beta-urgent')
    vi.useFakeTimers()
    try {
      fireEvent.touchStart(urgentCard, { touches: [{ clientX: 100, clientY: 160 }] })
      act(() => {
        vi.advanceTimersByTime(LONG_PRESS_DELAY_MS + 20)
      })
      fireEvent.touchEnd(urgentCard)
      fireEvent.click(urgentCard)
    } finally {
      vi.useRealTimers()
    }
    expect(screen.getByTestId('mobile-bot-workspace')).toHaveTextContent('Beta 巡检')
    expect(screen.getByTestId('mobile-bot-reply-bar')).toHaveTextContent('巡检告警待审批')

    // 2. 返回首页进入「节点 → 抽屉 → 项目详情」长按无归属对话 → 兜底跳 Alpha（starhive）挂载引用
    fireEvent.click(screen.getByRole('button', { name: '返回' }))
    fireEvent.click(screen.getByTestId('mobile-tab-nodes'))
    fireEvent.click(screen.getByTestId('mobile-device-card-dev-1'))
    fireEvent.click(screen.getByTestId('mobile-device-project-dev-1-starhive'))
    const projChatCard = await screen.findByTestId('mobile-project-chat-task-manual-proj')
    vi.useFakeTimers()
    try {
      fireEvent.touchStart(projChatCard, { touches: [{ clientX: 100, clientY: 160 }] })
      act(() => {
        vi.advanceTimersByTime(LONG_PRESS_DELAY_MS + 20)
      })
      fireEvent.touchEnd(projChatCard)
      fireEvent.click(projChatCard)
    } finally {
      vi.useRealTimers()
    }
    expect(screen.getByTestId('mobile-bot-workspace')).toHaveTextContent('Alpha 助手')
    expect(screen.getByTestId('mobile-bot-reply-bar')).toHaveTextContent('项目无主手工对话')
  })

  it('移动端 Bot 运行中点击消息流推荐确认、吸底 Dock 与「继续」自动入队，队列取消后按钮恢复可点', async () => {
    const conf: HostAgentTaskConfirmation = {
      id: 'conf-run-1',
      taskRef: { chatId: 'task-run-1', deviceId: 'dev-1', projectPath: '/Users/dev/starhive', title: '移动端排队确认' },
      category: 'plan_approval',
      summary: '方案已就绪',
      recommendedAction: { label: '按推荐推进', prompt: '按推荐推进移动端改造' },
      reportSeq: 8,
      state: 'pending',
      createdAt: '2026-12-18T00:00:00Z',
      updatedAt: '2026-12-18T00:00:00Z',
    }
    const { conn, sendBot, emitEvent } = createMockConnection({
      entriesByBot: {
        'bot-alpha': [
          {
            seq: 8,
            kind: 'assistant',
            origin: 'event',
            at: '2026-12-18T00:00:00Z',
            text: '调研已完成',
            stopKind: 'max_steps',
          },
        ],
      },
      subscribeBoardByBot: {
        'bot-alpha': {
          activeTasks: [],
          pendingDecisions: [],
          pendingTaskConfirmations: [conf],
          activeTriggersCount: 0,
        },
      },
    })
    // 覆盖 subscribe 使 Bot 处于 running 且支持 queue
    const origSubscribe = conn.bot.subscribe as ReturnType<typeof vi.fn>
    origSubscribe.mockImplementationOnce(async () => ({
      hostId: 'bot-alpha',
      summary: { ...makeSummary('bot-alpha'), turnState: 'running' },
      board: {
        activeTasks: [],
        pendingDecisions: [],
        pendingTaskConfirmations: [conf],
        activeTriggersCount: 0,
      },
      entries: [
        {
          seq: 8,
          kind: 'assistant',
          origin: 'event',
          at: '2026-12-18T00:00:00Z',
          text: '调研已完成',
          stopKind: 'max_steps',
        },
      ],
      hasMore: false,
      queue: [],
    }))
    sendBot.mockImplementation(async (_botId, _text, _att, _rep, opts) => ({
      hostId: 'bot-alpha',
      outcome: 'queued',
      ...(opts?.clientMessageId !== undefined ? { clientMessageId: opts.clientMessageId } : {}),
    }))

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
        bots={[BOT_A]}
        botSummaries={{ 'bot-alpha': { ...makeSummary('bot-alpha'), turnState: 'running' } }}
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

    const msgConfirmBtn = (await screen.findByTestId(
      'host-confirm-send-task-run-1',
    )) as HTMLButtonElement
    const dockConfirmBtn = screen.getByTestId('mobile-bot-confirm-all-btn') as HTMLButtonElement
    const continueBtn = screen.getByTestId('host-agent-continue-btn') as HTMLButtonElement
    expect(msgConfirmBtn.disabled).toBe(false)
    expect(dockConfirmBtn.disabled).toBe(false)
    expect(continueBtn.disabled).toBe(false)

    // 点击消息流推荐确认 -> 走 delivery:'queue'，消息流与底部 Dock 同步变为「已排队」
    fireEvent.click(msgConfirmBtn)
    await waitFor(() => expect(sendBot).toHaveBeenCalledTimes(1))
    const sentClientMsgId = (sendBot.mock.calls[0]?.[4] as { clientMessageId?: string } | undefined)
      ?.clientMessageId
    expect(sendBot.mock.calls[0]?.[4]).toEqual({
      delivery: 'queue',
      clientMessageId: expect.any(String),
    })
    await waitFor(() => {
      expect(msgConfirmBtn.textContent).toBe('已排队')
      expect(dockConfirmBtn.textContent).toBe('已排队')
    })
    expect(dockConfirmBtn.disabled).toBe(true)

    // 模拟 WS 推入队列后再取消 -> 按钮恢复可点
    act(() => {
      emitEvent({
        type: 'bot-event',
        botId: 'bot-alpha',
        deviceId: 'dev-1',
        event: {
          type: 'queue',
          items: [
            {
              clientMessageId: sentClientMsgId!,
              preview: '按推荐推进移动端改造',
              delivery: 'queue',
              state: 'queued',
              version: 1,
              actions: ['cancel'],
            },
          ],
        },
      })
    })
    act(() => {
      emitEvent({
        type: 'bot-event',
        botId: 'bot-alpha',
        deviceId: 'dev-1',
        event: { type: 'queue', items: [] },
      })
    })
    await waitFor(() => {
      expect(msgConfirmBtn.textContent).toBe('✓ 按推荐推进')
      expect(msgConfirmBtn.disabled).toBe(false)
      expect(dockConfirmBtn.disabled).toBe(false)
    })

    // 点击「继续」-> 也自动走 delivery:'queue'
    fireEvent.click(continueBtn)
    await waitFor(() => expect(sendBot).toHaveBeenCalledTimes(2))
    expect(sendBot.mock.calls[1]?.[4]).toEqual({
      delivery: 'queue',
      clientMessageId: expect.any(String),
    })
    await waitFor(() => expect(continueBtn.textContent).toBe('已排队'))
  })

  it('移动端 Idea List 分层过滤：转调研推送后移入默认折叠历史区、支持历史跳转与 promoting 退回待调研', async () => {
    const now = Date.now()
    const backlogIdea: BotIdeaItem = {
      id: 'idea-backlog-1',
      title: '移动端分层过滤测试条目',
      priority: 'p0',
      status: 'backlog',
      projectPath: '/Users/dev/starhive',
      deviceId: 'dev-1',
      createdAt: now,
      updatedAt: now,
    }
    const promotingIdea: BotIdeaItem = {
      id: 'idea-promoting-1',
      title: '排队派发中的条目',
      priority: 'p1',
      status: 'promoting',
      promotingAt: now - 5_000,
      createdAt: now - 10_000,
      updatedAt: now - 5_000,
    }
    const archivedIdea: BotIdeaItem = {
      id: 'idea-archived-1',
      title: '历史归档条目',
      priority: 'p2',
      status: 'archived',
      createdAt: now - 20_000,
      updatedAt: now - 20_000,
    }

    const { conn, emitEvent, upsertIdea, promoteToTask } = createMockConnection({
      ideasByBot: { 'bot-alpha': [backlogIdea, promotingIdea, archivedIdea] },
    })
    promoteToTask.mockImplementationOnce(async (_botId: string, ideaId: string) => ({
      accepted: true,
      idea: { ...backlogIdea, id: ideaId, status: 'promoting' as const, promotingAt: Date.now() },
    }))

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
        now={now}
        onCreateShell={vi.fn()}
        onRefreshChats={vi.fn()}
        onToast={vi.fn()}
        onLogout={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId('mobile-tab-bots'))
    fireEvent.click(screen.getByTestId('mobile-bot-card-bot-alpha'))
    fireEvent.click(screen.getByTestId('mobile-bot-seg-display'))

    // 折叠态计数只统计待调研（backlog + promoting = 2）
    await waitFor(() => {
      expect(screen.getByTestId('mobile-bot-overview-ideas-count')).toHaveTextContent('待调研 2')
    })

    // 展开 Idea List：顶部仅显示 inbox，历史条目在默认折叠的「已转 / 归档 (1)」中
    fireEvent.click(screen.getByTestId('mobile-bot-overview-ideas-toggle'))
    expect(screen.getByTestId('mobile-idea-card-idea-backlog-1')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-idea-card-idea-promoting-1')).toBeInTheDocument()
    expect(screen.queryByTestId('mobile-idea-card-idea-archived-1')).toBeNull()
    expect(screen.getByTestId('mobile-bot-ideas-history-toggle')).toHaveTextContent(
      '已转 / 归档 (1)',
    )
    expect(screen.queryByTestId('mobile-bot-ideas-history-list')).toBeNull()

    // promoting 条目支持点击「退回待调研」恢复为 backlog
    fireEvent.click(screen.getByTestId('mobile-idea-revert-idea-promoting-1'))
    await waitFor(() => {
      expect(upsertIdea).toHaveBeenCalledWith('bot-alpha', {
        id: 'idea-promoting-1',
        status: 'backlog',
      })
      expect(screen.getByTestId('mobile-idea-promote-idea-promoting-1')).toBeInTheDocument()
    })

    // 点击「一键转调研」后收到 ideas_changed(promoted) 推送 -> 立即从顶部待调研移入默认折叠的历史区
    fireEvent.click(screen.getByTestId('mobile-idea-promote-idea-backlog-1'))
    await waitFor(() => expect(promoteToTask).toHaveBeenCalledWith('bot-alpha', 'idea-backlog-1'))

    const promotedIdea: BotIdeaItem = {
      ...backlogIdea,
      status: 'promoted',
      linkedTaskChatId: 'task-research-promoted-1',
      linkedTaskDeviceId: 'dev-1',
      promotedAt: Date.now(),
    }
    act(() => {
      emitEvent({
        type: 'bot-event',
        botId: 'bot-alpha',
        hostDeviceId: 'dev-1',
        event: {
          type: 'ideas_changed',
          ideas: [promotedIdea, { ...promotingIdea, status: 'backlog' }, archivedIdea],
          updatedAt: Date.now(),
        },
      })
    })

    await waitFor(() => {
      expect(screen.getByTestId('mobile-bot-overview-ideas-count')).toHaveTextContent('待调研 1')
      expect(screen.queryByTestId('mobile-idea-card-idea-backlog-1')).toBeNull()
      expect(screen.getByTestId('mobile-bot-ideas-history-toggle')).toHaveTextContent(
        '已转 / 归档 (2)',
      )
    })

    // 展开「已转 / 归档」后可看到已转条目并点击「查看调研 Task →」跳转
    fireEvent.click(screen.getByTestId('mobile-bot-ideas-history-toggle'))
    expect(screen.getByTestId('mobile-bot-ideas-history-list')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-idea-card-idea-backlog-1')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-idea-card-idea-archived-1')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('mobile-idea-open-task-idea-backlog-1'))
    expect(await screen.findByTestId('mobile-chat-page')).toBeInTheDocument()
  })
})
