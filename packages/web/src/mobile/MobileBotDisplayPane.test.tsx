import {
  DEFAULT_BOT_ATTENTION_POLICY,
  scenarioFlowSchema,
  type BotDefinition,
  type BotIdeaItem,
  type BotUiPageBundle,
  type ChatSummary,
  type DeviceSummary,
  type Project,
} from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { resetChatImagePreviews } from '../components/chat/chatImages'
import type { UiConnection } from '../conn/UiConnection'
import { MobileBotDisplayPane } from './MobileBotDisplayPane'

const DEV: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'mac-studio',
  status: 'online',
  os: 'darwin',
  arch: 'arm64',
  version: '0.169.0',
  home: '/Users/dev',
  lastSeenAt: '2026-12-28T00:00:00Z',
}

const PROJ: Project = {
  deviceId: 'dev-1',
  path: '/Users/dev/starhive',
  addedAt: '2026-12-28T00:00:00Z',
}

const BOT: BotDefinition = {
  id: 'bot:trade',
  kind: 'scenario',
  name: 'Gluttonous 交易与数据流 Bot',
  avatar: '🤖',
  description: '',
  personaPrompt: '',
  hostDeviceId: 'dev-1',
  attentionPolicy: DEFAULT_BOT_ATTENTION_POLICY,
  createdAt: 1,
  updatedAt: 1,
}

const CUSTOM_BUNDLE: BotUiPageBundle = {
  page: { id: 'dashboard', title: '行情看板', icon: '📈', entry: 'index.html', order: 1 },
  rev: 'rev-1',
  entry: 'index.html',
  totalBytes: 88,
  files: [
    {
      path: 'index.html',
      mimeType: 'text/html',
      encoding: 'utf8',
      content: '<!doctype html><html><body><main style="height:1600px">Long Content</main></body></html>',
      sizeBytes: 88,
    },
  ],
}

function createMockConnection(options?: {
  withCustomPage?: boolean
  ideas?: readonly BotIdeaItem[]
}) {
  const withCustomPage = options?.withCustomPage ?? true
  const listPages = vi.fn(async () => ({
    schemaVersion: 1 as const,
    rev: 'rev-1',
    lastKnownGoodCommit: null,
    pages: withCustomPage ? [CUSTOM_BUNDLE.page] : [],
  }))
  const readPageBundle = vi.fn(async () => ({ bundle: CUSTOM_BUNDLE }))

  const conn = {
    state: 'open',
    subscribe: vi.fn(() => () => undefined),
    readFileBytes: vi.fn(async () => new Uint8Array([137, 80, 78, 71])),
    bot: {
      ideas: {
        list: vi.fn(async () => ({ ideas: options?.ideas ?? [], updatedAt: Date.now() })),
        upsert: vi.fn(),
        delete: vi.fn(),
        promoteToTask: vi.fn(),
      },
      ui: {
        listPages,
        readPageBundle,
        readData: vi.fn(),
        listProjectFiles: vi.fn(),
        readProjectFile: vi.fn(),
      },
    },
  } as unknown as UiConnection

  return { conn, listPages, readPageBundle }
}

afterEach(() => {
  cleanup()
  resetChatImagePreviews()
})

describe('MobileBotDisplayPane 概览合并任务与自定义页子 Tab 收敛', () => {
  it('有自定义页时仅展示「概览 + 自定义页」二级条；选中自定义页维持全高 .m-sandbox-wrap 并脱离 .m-scroll', async () => {
    const { conn, readPageBundle } = createMockConnection({ withCustomPage: true })
    render(
      <MobileBotDisplayPane
        bot={BOT}
        allBots={[BOT]}
        devices={[DEV]}
        projects={[PROJ]}
        connection={conn}
        online
        canWrite
        board={null}
        crons={[]}
        busyAction={false}
        onPrefillChat={vi.fn()}
        onOpenTask={vi.fn()}
        onOpenQuickIdea={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    const pane = screen.getByTestId('mobile-bot-display-pane')
    const pagePill = await screen.findByTestId('mobile-bot-pill-page-dashboard')
    const tablist = screen.getByRole('tablist', { name: '展示区子页' })

    // 二级子 Tab 仅含「📊 概览」与自定义页，不含已并入概览的 Idea / Flows 胶囊
    expect(tablist.parentElement).toBe(pane)
    expect(tablist.classList.contains('m-display-chips')).toBe(true)
    expect(tablist.querySelectorAll('button')).toHaveLength(2)
    expect(screen.queryByTestId('mobile-bot-pill-ideas')).toBeNull()
    expect(screen.queryByTestId('mobile-bot-pill-flows')).toBeNull()

    // 概览态：仅有唯一一层 .m-scroll.m-display-scroll，无双层滚动
    const overviewSection = screen.getByTestId('mobile-bot-section-overview')
    const scrollEl = overviewSection.parentElement
    expect(scrollEl).not.toBeNull()
    expect(scrollEl!.classList.contains('m-scroll')).toBe(true)
    expect(scrollEl!.classList.contains('m-display-scroll')).toBe(true)
    expect(pane.querySelectorAll('.m-scroll')).toHaveLength(1)

    // 切换到自定义页：脱离 .m-scroll，直接渲染 .m-sandbox-wrap 与 iframe
    fireEvent.click(pagePill)

    const sandboxWrap = await screen.findByTestId('mobile-bot-custom-page-dashboard')
    expect(sandboxWrap.parentElement).toBe(pane)
    expect(sandboxWrap.classList.contains('m-sandbox-wrap')).toBe(true)
    expect(pane.querySelector('.m-scroll')).toBeNull()

    await waitFor(() => expect(readPageBundle).toHaveBeenCalledWith(BOT.id, 'dashboard'))
    await waitFor(() => {
      const iframe = sandboxWrap.querySelector('iframe')
      expect(iframe).not.toBeNull()
    })

    // 切回概览：恢复 .m-scroll.m-display-scroll
    fireEvent.click(screen.getByTestId('mobile-bot-pill-overview'))
    expect(screen.getByTestId('mobile-bot-section-overview').parentElement?.classList.contains('m-display-scroll')).toBe(true)
    expect(pane.querySelector('.m-sandbox-wrap')).toBeNull()
  })

  it('无自定义页时自动隐藏二级条；概览依次承载紧凑状态条、单层滚动任务区与默认折叠的 Idea / Flows 区', async () => {
    const sampleIdea: BotIdeaItem = {
      id: 'idea-1',
      title: '支持策略回测对比',
      priority: 'p1',
      status: 'backlog',
      createdAt: 1,
      updatedAt: 1,
    }
    const sampleFlow = scenarioFlowSchema.parse({
      id: 'flow-daily',
      botId: BOT.id,
      name: '收盘日报巡检',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 16 * * 1-5' },
      steps: [{ id: 'step-1', kind: 'bot_synthesize', promptTemplate: '生成收盘日报' }],
      updatedAt: 1,
    })
    const sampleChat: ChatSummary = {
      chatId: 'chat-t1',
      engine: 'agy',
      cwd: '/Users/dev/starhive',
      mode: 'default',
      kind: 'task',
      turnState: 'running',
      pendingApprovals: 0,
      lastSeq: 1,
      title: '行情数据回放任务',
      createdAt: '2026-12-28T00:00:00Z',
      updatedAt: '2026-12-28T00:05:00Z',
    }
    const onRunFlowNow = vi.fn(async () => undefined)
    const onOpenQuickIdea = vi.fn()
    const { conn } = createMockConnection({ withCustomPage: false, ideas: [sampleIdea] })

    render(
      <MobileBotDisplayPane
        bot={BOT}
        allBots={[BOT]}
        devices={[DEV]}
        projects={[PROJ]}
        chatsByDevice={{ 'dev-1': [sampleChat] }}
        connection={conn}
        connectionOpen
        online
        canWrite
        board={null}
        crons={[]}
        flows={[sampleFlow]}
        flowRuns={[]}
        busyAction={false}
        onPrefillChat={vi.fn()}
        onOpenTask={vi.fn()}
        onOpenQuickIdea={onOpenQuickIdea}
        onRunFlowNow={onRunFlowNow}
        onToast={vi.fn()}
      />,
    )

    const pane = screen.getByTestId('mobile-bot-display-pane')
    await waitFor(() => {
      expect(screen.getByTestId('mobile-bot-overview-ideas-count')).toHaveTextContent('待调研 1')
    })

    // 无自定义页时隐藏二级子 Tab 条
    expect(screen.queryByRole('tablist', { name: '展示区子页' })).toBeNull()
    expect(pane.querySelectorAll('.m-scroll')).toHaveLength(1)

    // ① 紧凑状态条点击展开纳管项目胶囊
    expect(screen.getByTestId('mobile-bot-overview-status')).toHaveTextContent('mac-studio')
    expect(screen.queryByTestId('mobile-bot-managed-projects')).toBeNull()
    fireEvent.click(screen.getByTestId('mobile-bot-overview-status'))
    expect(screen.getByTestId('mobile-bot-managed-projects')).toHaveTextContent('starhive')

    // ② 任务区直接展示归属任务
    expect(screen.getByTestId('mobile-task-card-chat-t1')).toBeInTheDocument()

    // ③ Idea List 默认折叠，右侧 `+ 随手记` 直接可用，展开后展示卡片
    expect(screen.queryByTestId('mobile-bot-section-ideas')).toBeNull()
    fireEvent.click(screen.getByTestId('mobile-bot-ideas-add-btn'))
    expect(onOpenQuickIdea).toHaveBeenCalledWith(BOT.id)
    fireEvent.click(screen.getByTestId('mobile-bot-overview-ideas-toggle'))
    expect(screen.getByTestId('mobile-idea-card-idea-1')).toBeInTheDocument()

    // ④ Flows & 定时默认折叠，展开后支持立即运行
    expect(screen.getByTestId('mobile-bot-overview-flows-count')).toHaveTextContent('已启用 1')
    expect(screen.queryByTestId('mobile-bot-section-flows')).toBeNull()
    fireEvent.click(screen.getByTestId('mobile-bot-overview-flows-toggle'))
    expect(screen.getByTestId('mobile-flow-card-flow-daily')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('mobile-flow-run-flow-daily'))
    expect(onRunFlowNow).toHaveBeenCalledWith('flow-daily')
  })

  it('Idea 列表渲染附图缩略图条并支持点击弹出多图灯箱与切图（AC-5）', async () => {
    const ideas: BotIdeaItem[] = [
      {
        id: 'idea-img-1',
        title: '带两张附图的想法',
        priority: 'p1',
        status: 'backlog',
        images: [
          { path: '/tmp/idea-1.png', mimeType: 'image/png', name: '图一.png' },
          { path: '/tmp/idea-2.png', mimeType: 'image/png', name: '图二.png' },
        ],
        createdAt: 1,
        updatedAt: 1,
      },
    ]
    const { conn } = createMockConnection({ withCustomPage: true, ideas })
    render(
      <MobileBotDisplayPane
        bot={BOT}
        allBots={[BOT]}
        devices={[DEV]}
        projects={[]}
        connection={conn}
        online
        canWrite
        board={null}
        crons={[]}
        busyAction={false}
        onPrefillChat={vi.fn()}
        onOpenTask={vi.fn()}
        onOpenQuickIdea={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByTestId('mobile-bot-overview-ideas-toggle'))
    const thumbs = await screen.findAllByTestId('idea-image-thumb')
    expect(thumbs).toHaveLength(2)

    fireEvent.click(thumbs[0]!)
    const lightbox = await screen.findByTestId('idea-image-lightbox')
    expect(lightbox).toHaveTextContent('1/2 · 图一.png')

    fireEvent.click(screen.getByTestId('idea-lightbox-next'))
    expect(screen.getByTestId('idea-image-lightbox')).toHaveTextContent('2/2 · 图二.png')

    fireEvent.click(screen.getByTestId('idea-lightbox-close'))
    expect(screen.queryByTestId('idea-image-lightbox')).toBeNull()
  })
})
