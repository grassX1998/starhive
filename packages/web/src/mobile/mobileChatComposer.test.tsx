import {
  DEFAULT_BOT_ATTENTION_POLICY,
  type BotDefinition,
  type ChatQueueItem,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentSummary,
} from '@starhive/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { UiConnection } from '../conn/UiConnection'
import { CHAT_UI } from '../copy'
import { MobileBotWorkspace } from './MobileBotWorkspace'
import { MobileChatComposer } from './MobileChatComposer'
import { MobileChatMessageItem } from './MobileChatMessageItem'
import { MobileChatPage } from './MobileChatPage'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

const DEV: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'box-1',
  status: 'online',
  os: 'linux',
  arch: 'x64',
  version: '0.160.0',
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

function makeBotSummary(turnState: 'idle' | 'running'): HostAgentSummary {
  return {
    hostId: 'bot-alpha',
    scope: { kind: 'device' },
    title: 'Alpha 助手',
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

const QUEUE_ITEMS: ChatQueueItem[] = [
  {
    clientMessageId: 'q-1',
    version: 2,
    delivery: 'queue',
    state: 'queued',
    preview: '下一轮帮我跑单测',
    actions: ['replace', 'steer', 'cancel'],
  },
]

describe('MobileChatComposer 共享输入栏动态切换与幂等重试', () => {
  it('运行中空输入显示停止，输入文本或有就绪图片切换插话/排队+⏹，失败重试复用同一 clientMessageId', async () => {
    const sent: Array<{ delivery: string | undefined; id: string | undefined }> = []
    let shouldFail = true
    const onSend = vi.fn(async (delivery?: 'steer' | 'queue', clientMessageId?: string) => {
      sent.push({ delivery, id: clientMessageId })
      if (shouldFail) {
        shouldFail = false
        return false
      }
      return true
    })
    const onAbort = vi.fn()

    const { rerender } = render(
      <MobileChatComposer
        testIdPrefix="mobile-chat"
        draft=""
        onDraftChange={vi.fn()}
        placeholder="输入指令…"
        textareaAriaLabel="输入消息"
        online
        isRunning
        canSteer
        canQueue
        images={[]}
        onAddImages={vi.fn()}
        onRemoveImage={vi.fn()}
        onSend={onSend}
        onAbort={onAbort}
      />,
    )

    // 空输入运行中：仅显示「停止」，且输入框保持可用不禁用
    expect(screen.getByTestId('mobile-chat-stop-btn')).toHaveTextContent('停止')
    expect(screen.queryByTestId('mobile-chat-steer-btn')).toBeNull()
    expect(screen.getByTestId('mobile-chat-composer-input')).not.toBeDisabled()

    // 有已就绪图片即触发动态按钮组
    rerender(
      <MobileChatComposer
        testIdPrefix="mobile-chat"
        draft=""
        onDraftChange={vi.fn()}
        placeholder="输入指令…"
        textareaAriaLabel="输入消息"
        online
        isRunning
        canSteer
        canQueue
        images={[
          {
            id: 'img-1',
            name: 'a.png',
            status: 'ready',
            attachment: { kind: 'image', path: '/tmp/a.png', mimeType: 'image/png' },
          },
        ]}
        onAddImages={vi.fn()}
        onRemoveImage={vi.fn()}
        onSend={onSend}
        onAbort={onAbort}
      />,
    )
    expect(screen.getByTestId('mobile-chat-steer-btn')).toHaveTextContent(CHAT_UI.sendSteer)
    expect(screen.getByTestId('mobile-chat-queue-btn')).toHaveTextContent(CHAT_UI.sendQueue)
    const stopIconBtn = screen.getByTestId('mobile-chat-stop-icon-btn')
    expect(stopIconBtn).toHaveAttribute('aria-label', '停止')
    expect(stopIconBtn.querySelector('svg')).not.toBeNull()
    expect(screen.getByTestId('mobile-chat-composer-shell')).toHaveClass('is-running-split')
    const splitBar = screen.getByTestId('mobile-chat-split-bar')
    expect(splitBar.contains(screen.getByTestId('mobile-chat-attach-btn'))).toBe(true)
    expect(splitBar.contains(screen.getByTestId('mobile-chat-running-actions'))).toBe(true)
    expect(splitBar.contains(screen.getByTestId('mobile-chat-composer-input'))).toBe(false)
    expect(screen.getByTestId('mobile-chat-attach-btn').querySelector('svg')).not.toBeNull()

    // 首次点击插话失败，再次点击重试应复用同一 clientMessageId
    fireEvent.click(screen.getByTestId('mobile-chat-steer-btn'))
    await waitFor(() => expect(sent).toHaveLength(1))
    fireEvent.click(screen.getByTestId('mobile-chat-steer-btn'))
    await waitFor(() => expect(sent).toHaveLength(2))
    expect(sent[0]?.delivery).toBe('steer')
    expect(sent[1]?.id).toBe(sent[0]?.id)

    // 后端不支持 steer/queue 时降级仅显示「停止」
    rerender(
      <MobileChatComposer
        testIdPrefix="mobile-chat"
        draft="插话内容"
        onDraftChange={vi.fn()}
        placeholder="输入指令…"
        textareaAriaLabel="输入消息"
        online
        isRunning
        canSteer={false}
        canQueue={false}
        images={[]}
        onAddImages={vi.fn()}
        onRemoveImage={vi.fn()}
        onSend={onSend}
        onAbort={onAbort}
      />,
    )
    expect(screen.getByTestId('mobile-chat-stop-btn')).toBeInTheDocument()
    expect(screen.queryByTestId('mobile-chat-steer-btn')).toBeNull()
  })
})

describe('MobileBotWorkspace 运行中插话/排队与队列管理条', () => {
  it('支持运行中动态切换、hostAgent.send 透传 delivery/clientMessageId 与队列编辑/插话/撤回', async () => {
    const sendBot = vi.fn(async (_botId: string, _text: string, _att?: unknown, _rep?: unknown, opts?: { delivery?: string }) => ({
      hostId: 'bot-alpha',
      seq: 10,
      outcome: opts?.delivery === 'steer' ? 'steered' : 'queued',
    }))
    const queueEditBot = vi.fn(async () => ({ ok: true }))
    const abortBot = vi.fn(async () => undefined)
    const onToast = vi.fn()

    const conn = {
      state: 'open',
      subscribe: vi.fn(() => () => undefined),
      bot: {
        listSummaries: vi.fn(async () => ({ summaries: {} })),
        get: vi.fn(async () => ({
          summary: makeBotSummary('running'),
          board: { activeTasks: [], pendingDecisions: [], pendingTaskConfirmations: [], activeTriggersCount: 0 },
          models: [],
          memory: '',
          projectMemories: {},
        })),
        subscribe: vi.fn(async () => ({
          hostId: 'bot-alpha',
          summary: makeBotSummary('running'),
          entries: [],
          hasMore: false,
          queue: QUEUE_ITEMS,
          queueSupported: true,
        })),
        unsubscribe: vi.fn(async () => undefined),
        history: vi.fn(async () => ({ hostId: 'bot-alpha', entries: [], hasMore: false })),
        send: sendBot,
        queueEdit: queueEditBot,
        abort: abortBot,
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
        botSummaries={{ 'bot-alpha': makeBotSummary('running') }}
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

    // 运行中空输入显示「停止」且队列条可见
    expect(await screen.findByTestId('mobile-bot-stop-btn')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-bot-queue-bar')).toHaveTextContent('下一轮帮我跑单测')

    // 输入后切换「插话」「排队」+ 紧凑「⏹」
    const input = screen.getByTestId('mobile-bot-composer-input')
    fireEvent.change(input, { target: { value: '先看下日志' } })
    expect(screen.getByTestId('mobile-bot-steer-btn')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-bot-queue-btn')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-bot-stop-icon-btn')).toBeInTheDocument()

    // 点击插话 → 透传 delivery: 'steer' + clientMessageId 并弹出 toast
    fireEvent.click(screen.getByTestId('mobile-bot-steer-btn'))
    await waitFor(() => expect(sendBot).toHaveBeenCalledTimes(1))
    expect(sendBot).toHaveBeenCalledWith(
      'bot-alpha',
      '先看下日志',
      undefined,
      undefined,
      expect.objectContaining({ delivery: 'steer', clientMessageId: expect.any(String) }),
    )
    expect(onToast).toHaveBeenCalledWith(CHAT_UI.sendSteerQueued)

    // 输入后点击排队 → 透传 delivery: 'queue'
    fireEvent.change(input, { target: { value: '随后补文档' } })
    fireEvent.click(screen.getByTestId('mobile-bot-queue-btn'))
    await waitFor(() => expect(sendBot).toHaveBeenCalledTimes(2))
    expect(sendBot).toHaveBeenLastCalledWith(
      'bot-alpha',
      '随后补文档',
      undefined,
      undefined,
      expect.objectContaining({ delivery: 'queue', clientMessageId: expect.any(String) }),
    )
    expect(onToast).toHaveBeenCalledWith(CHAT_UI.sendQueued)

    // 队列条行内编辑、插话提权、撤回
    const queueBar = screen.getByTestId('mobile-bot-queue-bar')
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.queueEdit }))
    const editInput = queueBar.querySelector('input.cqi-input') as HTMLInputElement
    fireEvent.change(editInput, { target: { value: '改为全量回归' } })
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.queueEditSave }))
    await waitFor(() =>
      expect(queueEditBot).toHaveBeenCalledWith('bot-alpha', {
        clientMessageId: 'q-1',
        version: 2,
        op: 'replace',
        text: '改为全量回归',
      }),
    )

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.queueSteer }))
    await waitFor(() =>
      expect(queueEditBot).toHaveBeenCalledWith('bot-alpha', {
        clientMessageId: 'q-1',
        version: 2,
        op: 'steer',
      }),
    )

    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.queueCancel }))
    await waitFor(() =>
      expect(queueEditBot).toHaveBeenCalledWith('bot-alpha', {
        clientMessageId: 'q-1',
        version: 2,
        op: 'cancel',
      }),
    )
  })
})

describe('MobileChatPage Task 运行中插话/排队与队列管理条', () => {
  it('按 catalog.features 启用 sendChatV3(delivery) 与 chatQueueEdit，并响应紧凑停止按钮', async () => {
    let listener: ((ev: unknown) => void) | null = null
    const sendChatV3 = vi.fn(async () => undefined)
    const chatQueueEdit = vi.fn(async () => undefined)
    const interruptChat = vi.fn(async () => undefined)
    const onToast = vi.fn()

    const conn = {
      subscribe: vi.fn((fn: (ev: unknown) => void) => {
        listener = fn
        return () => {
          listener = null
        }
      }),
      subscribeChat: vi.fn(async () => ({ subscriptionId: 'sub-1', replayTo: 1 })),
      unsubscribeChat: vi.fn(async () => undefined),
      catalogChat: vi.fn(async () => ({
        features: ['steer', 'queue', 'interrupt'],
        modes: ['default'],
        commands: [],
      })),
      sendChat: vi.fn(async () => undefined),
      sendChatV3,
      chatQueueEdit,
      interruptChat,
      approveChat: vi.fn(async () => undefined),
      chatAnswer: vi.fn(async () => undefined),
    } as unknown as UiConnection

    const summary: ChatSummary = {
      chatId: 'task-q-1',
      engine: 'agy',
      cwd: '/repo',
      mode: 'default',
      turnState: 'running',
      pendingApprovals: 0,
      lastSeq: 1,
      createdAt: '2026-12-28T00:00:00Z',
      updatedAt: '2026-12-28T00:00:00Z',
    }

    render(
      <MobileChatPage
        connection={conn}
        deviceId="dev-1"
        deviceHostname="box-1"
        projectPath="/repo"
        summary={summary}
        connectionOpen
        deviceOnline
        onBack={vi.fn()}
        onOpenTerminal={vi.fn()}
        onToast={onToast}
      />,
    )

    // 推送队列事件
    await waitFor(() => expect(conn.catalogChat).toHaveBeenCalled())
    act(() => {
      listener?.({
        type: 'chat-event',
        deviceId: 'dev-1',
        chatId: 'task-q-1',
        seq: 2,
        event: { type: 'queue', items: QUEUE_ITEMS },
      })
    })

    expect(await screen.findByTestId('mobile-chat-stop-btn')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-chat-queue-bar')).toHaveTextContent('下一轮帮我跑单测')

    // 输入后切换为「插话」「排队」+ 紧凑「⏹」
    const input = screen.getByTestId('mobile-chat-composer-input')
    fireEvent.change(input, { target: { value: '优先修复边界条件' } })
    expect(screen.getByTestId('mobile-chat-steer-btn')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-chat-queue-btn')).toBeInTheDocument()

    // 点击插话 → sendChatV3(delivery: 'steer')
    fireEvent.click(screen.getByTestId('mobile-chat-steer-btn'))
    await waitFor(() => expect(sendChatV3).toHaveBeenCalledTimes(1))
    expect(sendChatV3).toHaveBeenCalledWith(
      'dev-1',
      'task-q-1',
      expect.objectContaining({
        clientMessageId: expect.any(String),
        input: { kind: 'prompt', text: '优先修复边界条件' },
        delivery: 'steer',
      }),
    )
    expect(onToast).toHaveBeenCalledWith(CHAT_UI.sendSteerQueued)

    // 输入后点击紧凑停止按钮 → interruptChat
    fireEvent.change(input, { target: { value: '待会再跑' } })
    fireEvent.click(screen.getByTestId('mobile-chat-stop-icon-btn'))
    await waitFor(() => expect(interruptChat).toHaveBeenCalledWith('dev-1', 'task-q-1'))

    // 队列条点击撤回 → chatQueueEdit
    fireEvent.click(screen.getByRole('button', { name: CHAT_UI.queueCancel }))
    await waitFor(() =>
      expect(chatQueueEdit).toHaveBeenCalledWith('dev-1', 'task-q-1', 'q-1', 2, 'cancel', undefined),
    )
  })
})

describe('MobileChatComposer 待发附件缩略图灯箱与引用增强（AC-5 / AC-6）', () => {
  it('待发附件含 previewUrl 时渲染缩略图、状态指示与移除按钮，点击弹出全屏灯箱', () => {
    const onRemoveImage = vi.fn()
    render(
      <MobileChatComposer
        testIdPrefix="mobile-bot"
        draft=""
        onDraftChange={vi.fn()}
        placeholder="输入…"
        textareaAriaLabel="输入"
        online
        isRunning={false}
        canSteer={false}
        canQueue={false}
        images={[
          {
            id: 'img-ok',
            name: 'chart.png',
            status: 'ready',
            previewUrl: 'blob:http://localhost/chart',
            attachment: { kind: 'image', path: '/tmp/chart.png', mimeType: 'image/png' },
          },
          {
            id: 'img-up',
            name: 'uploading.png',
            status: 'uploading',
            previewUrl: 'blob:http://localhost/uploading',
          },
          {
            id: 'img-err',
            name: 'broken.png',
            status: 'error',
            previewUrl: 'blob:http://localhost/broken',
            error: '上传失败',
          },
        ]}
        onAddImages={vi.fn()}
        onRemoveImage={onRemoveImage}
        onSend={vi.fn(async () => true)}
        onAbort={vi.fn()}
      />,
    )

    expect(screen.getAllByTestId('mobile-bot-attach-thumb')).toHaveLength(3)
    expect(screen.getByLabelText('上传中')).toBeInTheDocument()
    expect(screen.getByLabelText('上传失败')).toBeInTheDocument()

    // 点击缩略图弹出共享 MobileChatLightbox
    fireEvent.click(screen.getByTestId('mobile-bot-attach-preview-img-ok'))
    const lightbox = screen.getByTestId('mobile-chat-lightbox')
    expect(lightbox).toHaveTextContent('chart.png')
    fireEvent.click(screen.getByTestId('mobile-chat-lightbox-close'))
    expect(screen.queryByTestId('mobile-chat-lightbox')).toBeNull()

    // 移除附件
    fireEvent.click(screen.getAllByRole('button', { name: '移除附件' })[0]!)
    expect(onRemoveImage).toHaveBeenCalledWith('img-ok')
  })

  it('m-reply-bar 支持点击跳回原 seq，以及切换与解绑关联任务', () => {
    const onJumpToReplySeq = vi.fn()
    const onChangeReplyTask = vi.fn()
    render(
      <MobileChatComposer
        testIdPrefix="mobile-bot"
        draft=""
        onDraftChange={vi.fn()}
        placeholder="输入…"
        textareaAriaLabel="输入"
        online
        isRunning={false}
        canSteer={false}
        canQueue={false}
        replyTo={{
          replyToSeq: 42,
          quotedExcerpt: '任务已完成自检',
          quotedRole: 'assistant',
          taskRef: { chatId: 't-1', title: '任务一', projectPath: '/repo/a' },
        }}
        availableTasks={[
          {
            chatId: 't-1',
            title: '任务一',
            projectPath: '/repo/a',
            engine: 'agy',
            turnState: 'idle',
            updatedAt: '2026-12-28T00:00:00Z',
          },
          {
            chatId: 't-2',
            title: '任务二',
            projectPath: '/repo/b',
            engine: 'agy',
            turnState: 'running',
            updatedAt: '2026-12-28T00:00:00Z',
          },
        ]}
        onJumpToReplySeq={onJumpToReplySeq}
        onChangeReplyTask={onChangeReplyTask}
        onCancelReply={vi.fn()}
        images={[]}
        onAddImages={vi.fn()}
        onRemoveImage={vi.fn()}
        onSend={vi.fn(async () => true)}
        onAbort={vi.fn()}
      />,
    )

    // 点击主体触发跳回原 seq
    fireEvent.click(screen.getByTestId('mobile-bot-reply-jump'))
    expect(onJumpToReplySeq).toHaveBeenCalledWith(42)

    // 打开任务切换抽屉并切换到任务二
    fireEvent.click(screen.getByTestId('mobile-bot-reply-task-btn'))
    expect(screen.getByTestId('mobile-bot-reply-task-sheet')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('mobile-bot-reply-task-opt-t-2'))
    expect(onChangeReplyTask).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 't-2', title: '任务二', projectPath: '/repo/b' }),
    )

    // 再次打开抽屉解绑关联任务
    fireEvent.click(screen.getByTestId('mobile-bot-reply-task-btn'))
    fireEvent.click(screen.getByTestId('mobile-bot-reply-task-unbind'))
    expect(onChangeReplyTask).toHaveBeenLastCalledWith(undefined)
  })

  it('MobileChatMessageItem 透传 baseDir 与 onPreviewImage，点击相对路径 Markdown 图片弹出预览', async () => {
    const loadImage = vi.fn(async () => 'blob:http://localhost/shot')
    const onPreviewImage = vi.fn()
    render(
      <MobileChatMessageItem
        item={{ id: 'm-1', kind: 'assistant', text: '截图如下：\n\n![架构图](docs/arch.png)', draft: false }}
        deviceId="dev-1"
        baseDir="/repo/demo"
        loadImage={loadImage}
        onPreviewImage={onPreviewImage}
      />,
    )

    const img = await screen.findByRole('img', { name: '架构图' })
    expect(loadImage).toHaveBeenCalledWith('/repo/demo/docs/arch.png', 'image/png')
    fireEvent.click(img)
    expect(onPreviewImage).toHaveBeenCalledWith('blob:http://localhost/shot', '/repo/demo/docs/arch.png')
  })

  it('MobileChatComposer 支持通过底部 ActionSheet 切换模式/模型/思考强度，并保留文件上传入口', async () => {
    const onSetMode = vi.fn()
    const onSetModel = vi.fn(async () => true)
    render(
      <MobileChatComposer
        testIdPrefix="mobile-chat"
        draft=""
        onDraftChange={vi.fn()}
        placeholder="输入指令"
        textareaAriaLabel="输入消息"
        online
        isRunning={false}
        canSteer={false}
        canQueue={false}
        images={[]}
        onAddImages={vi.fn()}
        onRemoveImage={vi.fn()}
        onSend={vi.fn(async () => true)}
        onAbort={vi.fn()}
        configBar={{
          engine: 'agy',
          mode: 'auto',
          modes: ['auto', 'plan'],
          features: new Set(['setModel']),
          catalog: {
            configRev: 1,
            features: ['setModel'],
            commands: [],
            skills: [],
            agents: [],
            mcp: [],
            current: { model: 'gemini-4-neon-medium' },
            models: [
              { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
              { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
              { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
              { id: 'claude-sonnet', label: 'Claude Sonnet', efforts: ['low', 'high'] },
            ],
          },
          model: { model: 'gemini-4-neon-medium' },
          onSetMode,
          onSetModel,
        }}
      />,
    )

    // 保留通用文件上传按钮
    expect(screen.getByTestId('mobile-chat-attach-btn')).toBeInTheDocument()

    // 切换模式
    fireEvent.click(screen.getByTestId('mobile-chat-mode-pill'))
    fireEvent.click(screen.getByTestId('mobile-chat-mode-opt-plan'))
    expect(onSetMode).toHaveBeenCalledWith('plan')

    // 切换思考强度（Effort）
    fireEvent.click(screen.getByTestId('mobile-chat-effort-pill'))
    fireEvent.click(screen.getByTestId('mobile-chat-effort-opt-high'))
    expect(onSetModel).toHaveBeenCalledWith({ model: 'gemini-4-neon-high' })

    // 切换模型
    fireEvent.click(screen.getByTestId('mobile-chat-model-pill'))
    fireEvent.click(screen.getByTestId('mobile-chat-model-opt-claude-sonnet'))
    expect(onSetModel).toHaveBeenLastCalledWith({ model: 'claude-sonnet', effort: 'low' })
  })
})
