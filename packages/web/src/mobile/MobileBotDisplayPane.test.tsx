import {
  DEFAULT_BOT_ATTENTION_POLICY,
  type BotDefinition,
  type BotIdeaItem,
  type BotUiPageBundle,
  type DeviceSummary,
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

const BOT: BotDefinition = {
  id: 'bot-trade',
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

function createMockConnection(ideas: readonly BotIdeaItem[] = []) {
  const listPages = vi.fn(async () => ({
    schemaVersion: 1 as const,
    rev: 'rev-1',
    lastKnownGoodCommit: null,
    pages: [CUSTOM_BUNDLE.page],
  }))
  const readPageBundle = vi.fn(async () => ({ bundle: CUSTOM_BUNDLE }))

  const conn = {
    state: 'open',
    subscribe: vi.fn(() => () => undefined),
    readFileBytes: vi.fn(async () => new Uint8Array([137, 80, 78, 71])),
    bot: {
      ideas: {
        list: vi.fn(async () => ({ ideas, updatedAt: Date.now() })),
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

describe('MobileBotDisplayPane 自定义页布局与固定顶栏', () => {
  it('子 Tab 栏 .m-chips 固定在 .m-scroll 外部；选中自定义页时直接渲染全高 .m-sandbox-wrap 并脱离 .m-scroll', async () => {
    const { conn, readPageBundle } = createMockConnection()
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

    const pane = screen.getByTestId('mobile-bot-display-pane')
    const tablist = screen.getByRole('tablist', { name: '展示区子页' })

    // 概览态：.m-chips 直接作为 pane 子节点，不在 .m-scroll 内；内容在 .m-scroll.m-display-scroll 内
    expect(tablist.parentElement).toBe(pane)
    expect(tablist.classList.contains('m-display-chips')).toBe(true)
    const overviewSection = screen.getByTestId('mobile-bot-section-overview')
    const scrollEl = overviewSection.parentElement
    expect(scrollEl).not.toBeNull()
    expect(scrollEl!.classList.contains('m-scroll')).toBe(true)
    expect(scrollEl!.classList.contains('m-display-scroll')).toBe(true)

    // 切换到自定义页：脱离 .m-scroll，直接渲染 .m-sandbox-wrap 与 iframe
    const pagePill = await screen.findByTestId('mobile-bot-pill-page-dashboard')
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
    const { conn } = createMockConnection(ideas)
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

    fireEvent.click(screen.getByTestId('mobile-bot-pill-ideas'))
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
