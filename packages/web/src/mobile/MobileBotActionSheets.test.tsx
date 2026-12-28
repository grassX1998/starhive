import {
  DEFAULT_BOT_ATTENTION_POLICY,
  type BotDefinition,
  type DeviceSummary,
  type HostAgentModelOption,
  type HostAgentSummary,
} from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { rememberChatImagePreview, resetChatImagePreviews } from '../components/chat/chatImages'
import { MarkdownView, resetMarkdownImageCache } from '../components/chat/MarkdownView'
import type { UiConnection } from '../conn/UiConnection'
import { MobileBotWorkspace } from './MobileBotWorkspace'

afterEach(() => {
  cleanup()
  resetChatImagePreviews()
  resetMarkdownImageCache()
  localStorage.clear()
})

const DEV: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'box-1',
  status: 'online',
  os: 'linux',
  arch: 'x64',
  version: '0.170.0',
  home: '/home/dev',
  lastSeenAt: '2026-12-28T00:00:00Z',
}

const BOT: BotDefinition = {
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

const MODELS: HostAgentModelOption[] = [
  {
    providerId: 'openai',
    providerName: 'OpenAI',
    model: 'gpt-5',
    label: 'GPT-5',
    protocol: 'openai-responses',
    contextWindow: 128_000,
  },
  {
    providerId: 'anthropic',
    providerName: 'Anthropic',
    model: 'claude-4',
    label: 'Claude 4',
    protocol: 'anthropic-messages',
    contextWindow: 200_000,
  },
]

function makeSummary(overrides?: Partial<HostAgentSummary>): HostAgentSummary {
  return {
    hostId: 'bot-alpha',
    scope: { kind: 'device' },
    title: 'Alpha 助手',
    turnState: 'idle',
    modelSelection: {},
    resolvedModel: 'gpt-5',
    pendingDecisionsCount: 0,
    unconfirmedTasksCount: 0,
    activeTasksCount: 0,
    enabledCronsCount: 0,
    compression: {
      estimatedTokens: 24_000,
      softBudgetTokens: 100_000,
      hardBudgetTokens: 160_000,
      compressedSpans: 2,
      prunedToolResults: 5,
      archiveDigestCount: 1,
      memoryBytes: 2048,
    },
    lastSeq: 2,
    updatedAt: '2026-12-28T00:00:00Z',
    ...overrides,
  }
}

describe('MarkdownView onPreviewImage 回退与桌面端优先 onOpenFile（AC-5）', () => {
  it('无 onOpenFile 时点击本地图片回退触发 onPreviewImage；传入 onOpenFile 时优先走 onOpenFile', async () => {
    const loadImage = vi.fn(async () => 'blob:http://localhost/local-img')
    const onPreviewImage = vi.fn()
    const onOpenFile = vi.fn()

    const { rerender } = render(
      <MarkdownView
        text="![示例](/tmp/demo.png)"
        imageCacheScope="dev-1"
        loadImage={loadImage}
        onPreviewImage={onPreviewImage}
      />,
    )

    const img = await screen.findByRole('img', { name: '示例' })
    fireEvent.click(img)
    expect(onPreviewImage).toHaveBeenCalledWith('blob:http://localhost/local-img', '/tmp/demo.png')

    rerender(
      <MarkdownView
        text="![示例](/tmp/demo.png)"
        imageCacheScope="dev-1"
        loadImage={loadImage}
        onOpenFile={onOpenFile}
        onPreviewImage={onPreviewImage}
      />,
    )
    fireEvent.click(screen.getByRole('img', { name: '示例' }))
    expect(onOpenFile).toHaveBeenCalledWith('/tmp/demo.png')
    expect(onPreviewImage).toHaveBeenCalledTimes(1)
  })
})

describe('MobileBotWorkspace 模型路由切换、上下文压缩与 Bot Markdown 图片灯箱（AC-5 / AC-6）', () => {
  it('顶栏 ⋯ 菜单展示模型分组与上下文用量，支持切换模型、手动压缩与点击 Markdown 图片弹灯箱', async () => {
    rememberChatImagePreview('dev-1', '/tmp/trend.png', 'blob:http://localhost/trend')
    const configure = vi.fn(async (_botId: string, input: { modelSelection?: Record<string, string> }) => ({
      summary: makeSummary({ modelSelection: input.modelSelection ?? {} }),
    }))
    const compress = vi.fn(async () => ({
      hostId: 'bot-alpha',
      compression: {
        estimatedTokens: 8_000,
        softBudgetTokens: 100_000,
        hardBudgetTokens: 160_000,
        compressedSpans: 3,
        prunedToolResults: 6,
        archiveDigestCount: 2,
        memoryBytes: 2048,
      },
    }))
    const onToast = vi.fn()

    const conn = {
      state: 'open',
      subscribe: vi.fn(() => () => undefined),
      readFileBytes: vi.fn(async () => new Uint8Array([137, 80, 78, 71])),
      bot: {
        listSummaries: vi.fn(async () => ({ summaries: {} })),
        get: vi.fn(async () => ({
          summary: makeSummary(),
          board: { activeTasks: [], pendingDecisions: [], pendingTaskConfirmations: [], activeTriggersCount: 0 },
          models: MODELS,
          memory: '',
          projectMemories: {},
        })),
        subscribe: vi.fn(async () => ({
          hostId: 'bot-alpha',
          summary: makeSummary(),
          entries: [
            {
              seq: 2,
              kind: 'assistant' as const,
              text: '结果图：![走势](/tmp/trend.png)',
              at: '2026-12-28T00:00:00Z',
            },
          ],
          hasMore: false,
          queue: [],
          queueSupported: false,
        })),
        unsubscribe: vi.fn(async () => undefined),
        history: vi.fn(async () => ({ hostId: 'bot-alpha', entries: [], hasMore: false })),
        configure,
        compress,
        send: vi.fn(),
        abort: vi.fn(),
        listCrons: vi.fn(async () => ({ jobs: [], recentRuns: [] })),
        listTriggers: vi.fn(async () => ({ triggers: [], recentRuns: [] })),
        listFlows: vi.fn(async () => ({ flows: [], recentRuns: [] })),
      },
    } as unknown as UiConnection

    render(
      <MobileBotWorkspace
        bot={BOT}
        botId="bot-alpha"
        allBots={[BOT]}
        botSummaries={{ 'bot-alpha': makeSummary() }}
        offlineBotIds={new Set()}
        devices={[DEV]}
        projects={[]}
        connection={conn}
        connectionOpen
        canWrite
        onBack={vi.fn()}
        onSwitchBot={vi.fn()}
        onOpenTask={vi.fn()}
        onOpenQuickIdea={vi.fn()}
        onToast={onToast}
      />,
    )

    // Bot 消息内 Markdown 图片点击弹出灯箱
    const img = await screen.findByRole('img', { name: '走势' })
    fireEvent.click(img)
    expect(await screen.findByRole('dialog', { name: '图片预览' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    // 打开 ⋯ 菜单 Sheet：检查当前模型、分组列表、上下文用量与压缩摘要
    fireEvent.click(screen.getByTestId('mobile-bot-menu-btn'))
    expect(await screen.findByTestId('mobile-bot-model-section')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-bot-current-model')).toHaveTextContent('自动 · GPT-5')
    expect(screen.getByTestId('mobile-bot-context-usage')).toHaveTextContent('24.0k / 160k (15%)')
    expect(screen.getByTestId('mobile-bot-context-summary')).toHaveTextContent('已压缩 2 段')

    // 切换指定模型
    fireEvent.click(screen.getByTestId('mobile-bot-model-opt-anthropic::claude-4'))
    await waitFor(() =>
      expect(configure).toHaveBeenCalledWith('bot-alpha', {
        modelSelection: { providerId: 'anthropic', model: 'claude-4' },
      }),
    )

    // 再次打开菜单并手动压缩上下文
    fireEvent.click(screen.getByTestId('mobile-bot-menu-btn'))
    expect(await screen.findByTestId('mobile-bot-current-model')).toHaveTextContent('Anthropic · Claude 4')
    fireEvent.click(screen.getByTestId('mobile-bot-compress-btn'))
    await waitFor(() => expect(compress).toHaveBeenCalledWith('bot-alpha'))
    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith('已压缩上下文，当前约 8.0k tokens'),
    )
  })
})
