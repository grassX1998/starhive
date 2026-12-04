import type { ChatSummary, HostAgentTaskDigest } from '@starhive/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useStandardChatController } from './useStandardChatController'
import type { UiConnection } from '../conn/UiConnection'
import type { ConnectionEvent } from '../conn/types'
import { HostCanvasTaskPreview } from '../components/hostAgent/HostCanvasTaskPreview'

type Listener = (ev: ConnectionEvent) => void

function makeSummary(chatId: string): ChatSummary {
  return {
    chatId,
    engine: 'claude',
    cwd: '/workspace/demo',
    projectPath: '/workspace/demo',
    mode: 'bypassPermissions',
    title: `Task ${chatId}`,
    turnState: 'idle',
    pendingApprovals: 0,
    createdAt: '2026-12-04T07:00:00.000Z',
    updatedAt: '2026-12-04T07:10:00.000Z',
    lastSeq: 2,
  }
}

function makeTaskDigest(chatId: string): HostAgentTaskDigest {
  return {
    chatId,
    title: `Task ${chatId}`,
    engine: 'claude',
    projectPath: '/workspace/demo',
    turnState: 'running',
    updatedAt: '2026-12-04T07:10:00.000Z',
  }
}

function createMockConn(overrides: Partial<{
  subscribeChat: ReturnType<typeof vi.fn>
  chatHistory: ReturnType<typeof vi.fn>
}> = {}) {
  const listeners = new Set<Listener>()
  const subscribe = vi.fn((fn: Listener) => {
    listeners.add(fn)
    return () => {
      listeners.delete(fn)
    }
  })
  const subscribeChat = overrides.subscribeChat ?? vi.fn(async () => ({ ok: true }))
  const unsubscribeChat = vi.fn(async () => ({ ok: true }))
  const catalogChat = vi.fn(async () => ({
    configRev: 1,
    features: ['subagents', 'toolOutput', 'childHistory', 'reasoningEnd', 'compaction'],
    commands: [],
    models: [],
    current: { model: 'claude-sonnet', mode: 'bypassPermissions' },
    agents: [],
    skills: [],
    mcp: [],
  }))
  const chatHistory =
    overrides.chatHistory ??
    vi.fn(async () => ({
      events: [],
      hasMore: false,
    }))

  const emit = (ev: ConnectionEvent): void => {
    for (const fn of [...listeners]) fn(ev)
  }

  return {
    connection: {
      subscribe,
      subscribeChat,
      unsubscribeChat,
      catalogChat,
      chatHistory,
    } as unknown as UiConnection,
    emit,
    subscribeChat,
    unsubscribeChat,
    chatHistory,
  }
}

function ConsumerHarness({
  connection,
  chatId,
  label,
}: {
  connection: UiConnection
  chatId: string
  label: string
}) {
  const ctrl = useStandardChatController({
    connection,
    deviceId: 'dev-1',
    chatId,
    engine: 'claude',
    summary: makeSummary(chatId),
    connectionOpen: true,
    deviceOnline: true,
  })
  return (
    <div data-testid={label}>
      <span data-testid={`${label}-phase`}>{ctrl.loadPhase}</span>
      <span data-testid={`${label}-count`}>{ctrl.state.items.length}</span>
      {ctrl.state.items.map(item => (
        <div key={item.id}>{'text' in item ? item.text : item.kind}</div>
      ))}
    </div>
  )
}

describe('chatCore 统一订阅通道、SWR 缓存与尾页快路径', () => {
  afterEach(() => {
    cleanup()
  })

  it('多视图并发订阅同一任务时共享单条订阅通道（引用计数），先卸载一侧不误退订', async () => {
    const mock = createMockConn()
    const { rerender } = render(
      <>
        <ConsumerHarness connection={mock.connection} chatId="shared-1" label="workspace" />
        <ConsumerHarness connection={mock.connection} chatId="shared-1" label="preview" />
      </>,
    )

    await waitFor(() => expect(mock.subscribeChat).toHaveBeenCalledTimes(1))

    act(() => {
      mock.emit({
        type: 'chat-subscribed',
        deviceId: 'dev-1',
        chatId: 'shared-1',
        subscriptionId: 'sub-1',
        summary: makeSummary('shared-1'),
        replayTo: 1,
      })
      mock.emit({
        type: 'chat-event',
        deviceId: 'dev-1',
        chatId: 'shared-1',
        seq: 1,
        event: {
          type: 'message',
          message: { id: 'm1', role: 'assistant', text: '双视图共享实时进展', at: '2026-12-04T07:05:00Z' },
        },
      })
      mock.emit({ type: 'chat-live', deviceId: 'dev-1', chatId: 'shared-1' })
    })

    expect(screen.getByTestId('workspace-count').textContent).toBe('1')
    expect(screen.getByTestId('preview-count').textContent).toBe('1')

    // 卸载 preview 后 workspace 仍在活跃，不应触发 unsubscribeChat
    rerender(<ConsumerHarness connection={mock.connection} chatId="shared-1" label="workspace" />)
    expect(mock.unsubscribeChat).not.toHaveBeenCalled()

    // 全部卸载后才真正退订
    rerender(<div />)
    expect(mock.unsubscribeChat).toHaveBeenCalledTimes(1)
    expect(mock.unsubscribeChat).toHaveBeenCalledWith('dev-1', 'shared-1')
  })

  it('SWR 缓存：切走再切回已访问任务时 0ms 回显上次内容并增量 fromSeq 续订', async () => {
    const mock = createMockConn()
    const { rerender } = render(
      <ConsumerHarness connection={mock.connection} chatId="swr-1" label="view" />,
    )

    await waitFor(() => expect(mock.subscribeChat).toHaveBeenCalledWith('dev-1', 'swr-1', 0))
    act(() => {
      mock.emit({
        type: 'chat-subscribed',
        deviceId: 'dev-1',
        chatId: 'swr-1',
        subscriptionId: 'sub-a',
        summary: makeSummary('swr-1'),
        replayTo: 2,
      })
      mock.emit({
        type: 'chat-event',
        deviceId: 'dev-1',
        chatId: 'swr-1',
        seq: 1,
        event: {
          type: 'message',
          message: { id: 'u1', role: 'user', text: '检查缓存秒开', at: '2026-12-04T07:01:00Z' },
        },
      })
      mock.emit({
        type: 'chat-event',
        deviceId: 'dev-1',
        chatId: 'swr-1',
        seq: 2,
        event: {
          type: 'message',
          message: { id: 'a1', role: 'assistant', text: '已命中缓存快照', at: '2026-12-04T07:02:00Z' },
        },
      })
      mock.emit({ type: 'chat-live', deviceId: 'dev-1', chatId: 'swr-1' })
    })
    expect(screen.getByText('已命中缓存快照')).toBeInTheDocument()

    // 切换到另一个任务再切回 swr-1
    rerender(<ConsumerHarness connection={mock.connection} chatId="swr-2" label="view" />)
    rerender(<ConsumerHarness connection={mock.connection} chatId="swr-1" label="view" />)

    // 无需等待 chat-live，瞬间展示缓存快照，且处于 stale-revalidating 并从 lastSeq=2 增量订阅
    expect(screen.getByText('已命中缓存快照')).toBeInTheDocument()
    expect(screen.getByTestId('view-phase').textContent).toBe('stale-revalidating')
    await waitFor(() => expect(mock.subscribeChat).toHaveBeenCalledWith('dev-1', 'swr-1', 2))
  })

  it('冷启动订阅较慢时自动走 chat.history 尾部快路径秒出内容，不再长时间卡在同步 Spinner', async () => {
    const neverResolvingSubscribe = vi.fn(() => new Promise(() => undefined))
    const chatHistory = vi.fn(async () => ({
      events: [
        {
          seq: 50,
          event: {
            type: 'message' as const,
            message: { id: 'm50', role: 'assistant' as const, text: '尾页快路径秒开内容', at: '2026-12-04T07:09:00Z' },
          },
        },
      ],
      hasMore: true,
      nextBeforeSeq: 50,
    }))
    const mock = createMockConn({ subscribeChat: neverResolvingSubscribe, chatHistory })

    render(
      <HostCanvasTaskPreview
        deviceId="dev-1"
        connection={mock.connection}
        connectionOpen
        deviceOnline
        task={makeTaskDigest('slow-1')}
        decisions={[]}
        confirmation={undefined}
        disabled={false}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
      />,
    )

    // 初始展示加载态，随后尾页快路径迅速产出内容并展示「加载更早历史」
    expect(await screen.findByText('尾页快路径秒开内容', {}, { timeout: 2000 })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '加载更早历史' })).toBeInTheDocument()
    expect(screen.getByTestId('unified-chat-revalidating-strip')).toBeInTheDocument()
  })

  it('订阅失败时展示明确错误提示与「重试」按钮而非永久转圈，点击重试可恢复加载', async () => {
    const mock = createMockConn()

    render(
      <HostCanvasTaskPreview
        deviceId="dev-1"
        connection={mock.connection}
        connectionOpen
        deviceOnline
        task={makeTaskDigest('fail-1')}
        decisions={[]}
        confirmation={undefined}
        disabled={false}
        onFocusDecision={vi.fn()}
        onEnterTask={vi.fn()}
      />,
    )

    await waitFor(() => expect(mock.subscribeChat).toHaveBeenCalledTimes(1))

    act(() => {
      mock.emit({
        type: 'chat-subscribe-failed',
        deviceId: 'dev-1',
        chatId: 'fail-1',
        error: { code: 'TIMEOUT', message: '请求上游超时' },
      })
    })

    expect(screen.getByText('请求上游超时')).toBeInTheDocument()
    expect(screen.queryByText('正在同步任务会话记录…')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(mock.subscribeChat).toHaveBeenCalledTimes(2))

    act(() => {
      mock.emit({
        type: 'chat-subscribed',
        deviceId: 'dev-1',
        chatId: 'fail-1',
        subscriptionId: 'sub-retry',
        summary: makeSummary('fail-1'),
        replayTo: 1,
      })
      mock.emit({
        type: 'chat-event',
        deviceId: 'dev-1',
        chatId: 'fail-1',
        seq: 1,
        event: {
          type: 'message',
          message: { id: 'ok1', role: 'assistant', text: '重试后成功同步', at: '2026-12-04T07:10:00Z' },
        },
      })
      mock.emit({ type: 'chat-live', deviceId: 'dev-1', chatId: 'fail-1' })
    })

    expect(await screen.findByText('重试后成功同步')).toBeInTheDocument()
  })
})
