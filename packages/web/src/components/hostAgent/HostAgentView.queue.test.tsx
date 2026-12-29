import type {
  ChatAttachment,
  DeviceSummary,
  HostAgentModelOption,
  HostAgentQueueItem,
  HostAgentReplyContext,
  HostAgentScope,
  HostAgentSummary,
} from '@starhive/protocol'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ConnectionEvent } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { HostAgentView } from './HostAgentView'
import { useHostAgentSession } from './useHostAgentSession'

const ONLINE_DEVICE: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'macbook-pro',
  os: 'darwin',
  arch: 'arm64',
  version: '0.40.4',
  status: 'online',
  lastSeenAt: '2026-12-04T00:00:00.000Z',
}

const PROJECT_SCOPE: HostAgentScope = { kind: 'project', projectPath: '/workspace/starhive' }

function makeSubscribeResponse(
  scope: HostAgentScope,
  opts: { queue?: HostAgentQueueItem[] } = {},
) {
  return {
    hostId: 'device:self',
    summary: {
      hostId: 'device:self',
      scope,
      title: 'macbook-pro · Host Agent',
      turnState: 'idle' as const,
      modelSelection: {},
      resolvedProviderId: 'magpie',
      resolvedModel: 'claude-sonnet-4-5',
      activeTasksCount: 1,
      pendingDecisionsCount: 0,
      enabledCronsCount: 1,
      singleHostMode: true,
      compression: {
        estimatedTokens: 1200,
        softBudgetTokens: 14000,
        hardBudgetTokens: 24000,
        compressedSpans: 0,
        prunedToolResults: 0,
        archiveDigestCount: 0,
        memoryBytes: 12,
      },
      lastSeq: 1,
      updatedAt: '2026-12-04T00:00:00.000Z',
    },
    board: {
      generatedAt: '2026-12-04T00:00:00.000Z',
      scope,
      activeTasks: [],
      pendingDecisions: [],
      enabledCronsCount: 1,
    },
    entries: [],
    hasMore: false,
    ...(opts.queue !== undefined ? { queue: opts.queue } : {}),
  }
}

type SendImpl = (
  deviceId: string,
  scope: HostAgentScope,
  text: string,
  attachments?: readonly ChatAttachment[],
  replyTo?: HostAgentReplyContext,
  options?: { delivery?: string; clientMessageId?: string },
) => Promise<unknown>

function createMockConnection(overrides?: {
  subscribeImpl?: (deviceId: string, scope: HostAgentScope) => Promise<unknown>
  queue?: HostAgentQueueItem[]
  sendImpl?: SendImpl
}) {
  const listeners = new Set<(ev: ConnectionEvent) => void>()
  const hostAgent = {
    subscribe: vi.fn(async (deviceId: string, scope: HostAgentScope) => {
      if (overrides?.subscribeImpl) return overrides.subscribeImpl(deviceId, scope)
      return makeSubscribeResponse(scope, {
        ...(overrides?.queue !== undefined ? { queue: overrides.queue } : {}),
      })
    }),
    get: vi.fn(async (_deviceId: string, scope: HostAgentScope) => ({
      summary: makeSubscribeResponse(scope).summary,
      board: makeSubscribeResponse(scope).board,
      memory: '',
      projectMemories: {},
      models: [],
    })),
    listProposals: vi.fn(async () => ({ proposals: [] })),
    listCrons: vi.fn(async () => ({ jobs: [], recentRuns: [] })),
    send: vi.fn(
      async (
        deviceId: string,
        scope: HostAgentScope,
        text: string,
        attachments?: readonly ChatAttachment[],
        replyTo?: HostAgentReplyContext,
        options?: { delivery?: string; clientMessageId?: string },
      ) =>
        overrides?.sendImpl
          ? overrides.sendImpl(deviceId, scope, text, attachments, replyTo, options)
          : { hostId: 'device:self', acceptedSeq: 1 },
    ),
    queueEdit: vi.fn(async () => ({
      hostId: 'device:self',
      items: overrides?.queue ?? [],
    })),
    abort: vi.fn(async () => ({})),
    configure: vi.fn(async (_deviceId: string, input: { scope: HostAgentScope }) => ({
      summary: makeSubscribeResponse(input.scope).summary,
    })),
    compress: vi.fn(async () => ({
      hostId: 'device:self',
      compression: makeSubscribeResponse(PROJECT_SCOPE).summary.compression,
    })),
  }
  const connection = {
    hostAgent,
    subscribe: vi.fn((listener: (ev: ConnectionEvent) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }),
  } as unknown as import('../bot/botConnectionAdapter').BotAdaptedConnection

  return {
    connection,
    hostAgent,
    emit(ev: ConnectionEvent): void {
      act(() => {
        for (const fn of listeners) fn(ev)
      })
    },
  }
}

describe('HostAgentView queue & steer (hostAgent.queue.v1)', () => {
  afterEach(() => {
    cleanup()
    localStorage.clear()
  })

  it('运行中且支持 queue.v1 时展示插话/排队/停止，Enter 插话、Ctrl+Enter 排队', async () => {
    const mock = createMockConnection({ queue: [] })
    render(
      <HostAgentView
        variant="column"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={PROJECT_SCOPE}
        title="starhive"
        connection={mock.connection}
        connectionOpen
        onToast={vi.fn()}
      />,
    )

    await waitFor(() => expect(mock.hostAgent.subscribe).toHaveBeenCalledTimes(1))
    mock.emit({
      type: 'host-agent-event',
      deviceId: 'dev-1',
      hostId: 'device:self',
      scope: PROJECT_SCOPE,
      event: { type: 'turn_start', origin: 'user' },
    })
    await waitFor(() => expect(screen.getByRole('button', { name: '插话' })).toBeTruthy())
    expect(screen.getByRole('button', { name: '排队' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '停止' })).toBeTruthy()

    const textarea = screen.getByLabelText('向 Host Agent 发送消息') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '先看看进度' } })
    fireEvent.keyDown(textarea, { key: 'Enter' })
    await waitFor(() =>
      expect(mock.hostAgent.send).toHaveBeenCalledWith(
        'dev-1',
        PROJECT_SCOPE,
        '先看看进度',
        undefined,
        undefined,
        { delivery: 'steer', clientMessageId: expect.any(String) },
      ),
    )
    await waitFor(() => expect(textarea.value).toBe(''))

    fireEvent.change(textarea, { target: { value: '顺便补个测试' } })
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true })
    await waitFor(() =>
      expect(mock.hostAgent.send).toHaveBeenLastCalledWith(
        'dev-1',
        PROJECT_SCOPE,
        '顺便补个测试',
        undefined,
        undefined,
        { delivery: 'queue', clientMessageId: expect.any(String) },
      ),
    )
  })

  it('插话被后台事件轮转为排队时 toast 提示', async () => {
    const mock = createMockConnection({
      queue: [],
      sendImpl: async (_deviceId, _scope, _text, _att, _rep, options) => ({
        hostId: 'device:self',
        ...(options?.clientMessageId !== undefined
          ? { clientMessageId: options.clientMessageId }
          : {}),
        outcome: 'queued',
      }),
    })
    const onToast = vi.fn()
    render(
      <HostAgentView
        variant="column"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={PROJECT_SCOPE}
        title="starhive"
        connection={mock.connection}
        connectionOpen
        onToast={onToast}
      />,
    )

    await waitFor(() => expect(mock.hostAgent.subscribe).toHaveBeenCalledTimes(1))
    mock.emit({
      type: 'host-agent-event',
      deviceId: 'dev-1',
      hostId: 'device:self',
      scope: PROJECT_SCOPE,
      event: { type: 'turn_start', origin: 'user' },
    })
    await waitFor(() => expect(screen.getByRole('button', { name: '插话' })).toBeTruthy())

    const textarea = screen.getByLabelText('向 Host Agent 发送消息')
    fireEvent.change(textarea, { target: { value: '插一句' } })
    fireEvent.keyDown(textarea, { key: 'Enter' })

    await waitFor(() => expect(onToast).toHaveBeenCalledWith('后台事件处理中，已转为排队'))
  })

  it('旧 broker 运行中不展示插话/排队，Enter 不发送', async () => {
    const mock = createMockConnection()
    render(
      <HostAgentView
        variant="column"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={PROJECT_SCOPE}
        title="starhive"
        connection={mock.connection}
        connectionOpen
        onToast={vi.fn()}
      />,
    )

    await waitFor(() => expect(mock.hostAgent.subscribe).toHaveBeenCalledTimes(1))
    mock.emit({
      type: 'host-agent-event',
      deviceId: 'dev-1',
      hostId: 'device:self',
      scope: PROJECT_SCOPE,
      event: { type: 'turn_start', origin: 'user' },
    })
    await waitFor(() => expect(screen.getByRole('button', { name: '停止' })).toBeTruthy())
    expect(screen.queryByRole('button', { name: '插话' })).toBeNull()
    expect(screen.queryByRole('button', { name: '排队' })).toBeNull()

    const textarea = screen.getByLabelText('向 Host Agent 发送消息')
    fireEvent.change(textarea, { target: { value: '运行中随便写点' } })
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(mock.hostAgent.send).not.toHaveBeenCalled()
  })

  it('队列条渲染排队项，点击取消调用 queueEdit', async () => {
    const item: HostAgentQueueItem = {
      clientMessageId: 'cm-1',
      preview: '补充测试覆盖',
      delivery: 'queue',
      state: 'queued',
      version: 2,
      actions: ['cancel', 'steer', 'replace'],
    }
    const mock = createMockConnection({ queue: [item] })
    render(
      <HostAgentView
        variant="column"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={PROJECT_SCOPE}
        title="starhive"
        connection={mock.connection}
        connectionOpen
        onToast={vi.fn()}
      />,
    )

    await waitFor(() => expect(screen.getByText('补充测试覆盖')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    await waitFor(() =>
      expect(mock.hostAgent.queueEdit).toHaveBeenCalledWith('dev-1', {
        scope: PROJECT_SCOPE,
        clientMessageId: 'cm-1',
        version: 2,
        op: 'cancel',
      }),
    )
  })

  it('queue 事件全量替换排队列表', async () => {
    const item: HostAgentQueueItem = {
      clientMessageId: 'cm-2',
      preview: '帮我看下 CI 失败原因',
      delivery: 'steer',
      state: 'queued',
      version: 1,
      actions: ['cancel'],
    }
    const mock = createMockConnection({ queue: [] })
    render(
      <HostAgentView
        variant="column"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={PROJECT_SCOPE}
        title="starhive"
        connection={mock.connection}
        connectionOpen
        onToast={vi.fn()}
      />,
    )

    await waitFor(() => expect(mock.hostAgent.subscribe).toHaveBeenCalledTimes(1))
    expect(screen.queryByText('帮我看下 CI 失败原因')).toBeNull()

    mock.emit({
      type: 'host-agent-event',
      deviceId: 'dev-1',
      hostId: 'device:self',
      scope: PROJECT_SCOPE,
      event: { type: 'queue', items: [item] },
    })
    await waitFor(() => expect(screen.getByText('帮我看下 CI 失败原因')).toBeTruthy())
  })

  it('运行中发送失败后重试复用同一 clientMessageId，草稿变化后换新 ID', async () => {
    let attempts = 0
    const sendImpl = vi.fn<SendImpl>(async (_d, _s, _t, _att, _rep, options) => {
      attempts += 1
      if (attempts === 1) throw new Error('network down')
      return {
        hostId: 'device:self',
        acceptedSeq: attempts,
        ...(options?.clientMessageId !== undefined
          ? { clientMessageId: options.clientMessageId }
          : {}),
      }
    })
    const mock = createMockConnection({ queue: [], sendImpl })
    render(
      <HostAgentView
        variant="column"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={PROJECT_SCOPE}
        title="starhive"
        connection={mock.connection}
        connectionOpen
        onToast={vi.fn()}
      />,
    )

    await waitFor(() => expect(mock.hostAgent.subscribe).toHaveBeenCalledTimes(1))
    mock.emit({
      type: 'host-agent-event',
      deviceId: 'dev-1',
      hostId: 'device:self',
      scope: PROJECT_SCOPE,
      event: { type: 'turn_start', origin: 'user' },
    })
    await waitFor(() => expect(screen.getByRole('button', { name: '插话' })).toBeTruthy())

    const textarea = screen.getByLabelText('向 Host Agent 发送消息') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '重试这条' } })
    fireEvent.keyDown(textarea, { key: 'Enter' })

    await waitFor(() => expect(sendImpl).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(textarea.value).toBe('重试这条'))

    fireEvent.keyDown(textarea, { key: 'Enter' })
    await waitFor(() => expect(sendImpl).toHaveBeenCalledTimes(2))
    const firstId = sendImpl.mock.calls[0]?.[5]?.clientMessageId
    const secondId = sendImpl.mock.calls[1]?.[5]?.clientMessageId
    expect(firstId).toBeTruthy()
    expect(secondId).toBe(firstId)
    await waitFor(() => expect(textarea.value).toBe(''))

    fireEvent.change(textarea, { target: { value: '换一条新的' } })
    fireEvent.keyDown(textarea, { key: 'Enter' })
    await waitFor(() => expect(sendImpl).toHaveBeenCalledTimes(3))
    expect(sendImpl.mock.calls[2]?.[5]?.clientMessageId).not.toBe(firstId)
  })

  it('发送等待期间修改草稿，成功后保留新内容', async () => {
    let resolveSend: ((value: unknown) => void) | null = null
    const sendImpl = vi.fn<SendImpl>(
      () =>
        new Promise<unknown>(resolve => {
          resolveSend = resolve
        }),
    )
    const mock = createMockConnection({ sendImpl })
    render(
      <HostAgentView
        variant="column"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={PROJECT_SCOPE}
        title="starhive"
        connection={mock.connection}
        connectionOpen
        onToast={vi.fn()}
      />,
    )

    await waitFor(() => expect(mock.hostAgent.subscribe).toHaveBeenCalledTimes(1))
    const textarea = screen.getByLabelText('向 Host Agent 发送消息') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '第一条' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() => expect(sendImpl).toHaveBeenCalledTimes(1))

    fireEvent.change(textarea, { target: { value: '等待期间的新内容' } })
    await act(async () => {
      resolveSend?.({ hostId: 'device:self', acceptedSeq: 1 })
    })

    expect(textarea.value).toBe('等待期间的新内容')
  })

  it('reloadAll 期间到达的 queue 事件不会被迟到的快照覆盖', async () => {
    const item: HostAgentQueueItem = {
      clientMessageId: 'cm-race',
      preview: '重连后仍应保留的排队项',
      delivery: 'queue',
      state: 'queued',
      version: 1,
      actions: ['cancel'],
    }
    let resolveSnapshot: ((value: unknown) => void) | null = null
    let subscribeCalls = 0
    const mock = createMockConnection({
      subscribeImpl: async (_deviceId, scope) => {
        subscribeCalls += 1
        if (subscribeCalls === 1) return makeSubscribeResponse(scope, { queue: [] })
        return new Promise(resolve => {
          resolveSnapshot = resolve
        })
      },
    })
    render(
      <HostAgentView
        variant="column"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={PROJECT_SCOPE}
        title="starhive"
        connection={mock.connection}
        connectionOpen
        onToast={vi.fn()}
      />,
    )

    await waitFor(() => expect(mock.hostAgent.subscribe).toHaveBeenCalledTimes(1))

    mock.emit({ type: 'state', state: 'open' })
    await waitFor(() => expect(mock.hostAgent.subscribe).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(resolveSnapshot).not.toBeNull())
    mock.emit({
      type: 'host-agent-event',
      deviceId: 'dev-1',
      hostId: 'device:self',
      scope: PROJECT_SCOPE,
      event: { type: 'queue', items: [item] },
    })
    await waitFor(() => expect(screen.getByText(item.preview)).toBeTruthy())

    await act(async () => {
      resolveSnapshot?.(makeSubscribeResponse(PROJECT_SCOPE, { queue: [] }))
    })
    expect(screen.getByText(item.preview)).toBeTruthy()
  })

  it('turn_end 之前到达 assistant entry_appended 时保持运行中 UI', async () => {
    const mock = createMockConnection({ queue: [] })
    render(
      <HostAgentView
        variant="column"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={PROJECT_SCOPE}
        title="starhive"
        connection={mock.connection}
        connectionOpen
        onToast={vi.fn()}
      />,
    )

    await waitFor(() => expect(mock.hostAgent.subscribe).toHaveBeenCalledTimes(1))
    mock.emit({
      type: 'host-agent-event',
      deviceId: 'dev-1',
      hostId: 'device:self',
      scope: PROJECT_SCOPE,
      event: { type: 'turn_start', origin: 'user' },
    })
    mock.emit({
      type: 'host-agent-event',
      deviceId: 'dev-1',
      hostId: 'device:self',
      scope: PROJECT_SCOPE,
      event: { type: 'text_delta', delta: '插话前的输出' },
    })
    await waitFor(() =>
      expect(screen.getByTestId('host-agent-streaming').textContent).toContain('插话前的输出'),
    )

    mock.emit({
      type: 'host-agent-event',
      deviceId: 'dev-1',
      hostId: 'device:self',
      scope: PROJECT_SCOPE,
      event: {
        type: 'entry_appended',
        entry: {
          seq: 2,
          at: '2026-12-04T00:00:01.000Z',
          kind: 'assistant',
          text: '插话前的输出',
          origin: 'user',
        },
      },
    })
    await waitFor(() =>
      expect(screen.getByTestId('host-agent-streaming').textContent).not.toContain('插话前的输出'),
    )
    expect(screen.getByText('插话前的输出')).toBeTruthy()
    expect(screen.getByRole('button', { name: '插话' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '排队' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '停止' })).toBeTruthy()

    mock.emit({
      type: 'host-agent-event',
      deviceId: 'dev-1',
      hostId: 'device:self',
      scope: PROJECT_SCOPE,
      event: { type: 'turn_end' },
    })
    await waitFor(() => expect(screen.queryByTestId('host-agent-streaming')).toBeNull())
    expect(screen.getByRole('button', { name: '发送' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '插话' })).toBeNull()
  })

  it('useHostAgentSession 切设备与卸载时调用 unsubscribe，切到离线设备不卡死 loading 且不污染 SWR 缓存', async () => {
    const unsubscribe = vi.fn(async () => undefined)
    let resolveSubA!: (val: unknown) => void
    const subAPromise = new Promise(resolve => {
      resolveSubA = resolve
    })
    const makeSummary = (hostId: string): HostAgentSummary => ({
      hostId,
      scope: { kind: 'device' },
      title: 'Host',
      turnState: 'idle',
      lastSeq: 0,
      activeTasksCount: 0,
      updatedAt: '2026-01-01T00:00:00.000Z',
      compression: {
        estimatedTokens: 0,
        softBudgetTokens: 10000,
        hardBudgetTokens: 20000,
        memoryBytes: 0,
        compressedSpans: 0,
        prunedToolResults: 0,
        archiveDigestCount: 0,
      },
      pendingDecisionsCount: 0,
      enabledCronsCount: 0,
      modelSelection: {},
    })
    const modelsA: HostAgentModelOption[] = [
      { providerId: 'p1', providerName: 'P1', model: 'm-a', protocol: 'openai-chat' },
    ]
    const conn = {
      subscribe: () => () => undefined,
      hostAgent: {
        subscribe: vi.fn((deviceId: string) =>
          deviceId === 'dev-a'
            ? subAPromise
            : Promise.resolve({
                summary: makeSummary(`host-${deviceId}`),
                board: { activeTasks: [], pendingDecisions: [], updatedAt: '2026-01-01T00:00:00.000Z' },
                entries: [],
                hasMore: false,
              }),
        ),
        get: vi.fn(async (deviceId: string) => ({
          summary: makeSummary(`host-${deviceId}`),
          board: { activeTasks: [], pendingDecisions: [], updatedAt: '2026-01-01T00:00:00.000Z' },
          memory: '',
          models: deviceId === 'dev-a' ? modelsA : [],
        })),
        listProposals: vi.fn(async () => ({ proposals: [] })),
        listCrons: vi.fn(async () => ({ jobs: [], recentRuns: [] })),
        unsubscribe,
      },
    }

    const { result, rerender, unmount } = renderHook(
      ({ deviceId, enabled }) =>
        useHostAgentSession({
          enabled,
          connection: conn as never,
          deviceId,
          scope: { kind: 'device' },
          onToast: vi.fn(),
        }),
      { initialProps: { deviceId: 'dev-a', enabled: true } },
    )

    await waitFor(() => expect(result.current.loading).toBe(true))
    rerender({ deviceId: 'dev-b', enabled: false })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.models).toEqual([])

    await act(async () => {
      resolveSubA({
        summary: makeSummary('host-dev-a'),
        board: { activeTasks: [], pendingDecisions: [], updatedAt: '2026-01-01T00:00:00.000Z' },
        entries: [{ seq: 1, kind: 'assistant', text: 'from A', at: '2026-01-01T00:00:00.000Z' }],
        hasMore: false,
      })
      await Promise.resolve()
    })
    await waitFor(() => expect(unsubscribe).toHaveBeenCalledWith('dev-a', 'host-dev-a'))
    expect(result.current.entries).toEqual([])

    rerender({ deviceId: 'dev-c', enabled: true })
    await waitFor(() => expect(result.current.summary?.hostId).toBe('host-dev-c'))
    unmount()
    expect(unsubscribe).toHaveBeenCalledWith('dev-c', 'host-dev-c')
  })

  it('运行中点击消息流推荐确认与「继续」按钮自动走 delivery:queue、切「已排队」并在队列取消后自动恢复', async () => {
    const onToast = vi.fn()
    const sendImpl = vi.fn<SendImpl>(async (_d, _s, _t, _att, _rep, options) => ({
      hostId: 'device:self',
      outcome: 'queued',
      ...(options?.clientMessageId !== undefined
        ? { clientMessageId: options.clientMessageId }
        : {}),
    }))
    const conf = {
      id: 'conf:task-q1',
      taskRef: { chatId: 'task-q1', title: '性能优化方案', projectPath: '/workspace/starhive' },
      category: 'plan_approval' as const,
      state: 'pending' as const,
      reportSeq: 5,
      summary: '建议按方案 A 落地',
      recommendedAction: { label: '按推荐推进', prompt: '按推荐推进性能优化' },
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z',
    }
    const mock = createMockConnection({
      sendImpl,
      subscribeImpl: async (_deviceId, scope) => ({
        ...makeSubscribeResponse(scope, { queue: [] }),
        summary: { ...makeSubscribeResponse(scope).summary, turnState: 'running' as const },
        board: {
          ...makeSubscribeResponse(scope).board,
          pendingTaskConfirmations: [conf],
        },
        entries: [
          {
            seq: 5,
            kind: 'assistant' as const,
            origin: 'event' as const,
            at: '2026-12-04T00:00:00.000Z',
            text: '调研完成，等待确认。',
            stopKind: 'max_steps' as const,
          },
        ],
      }),
    })

    render(
      <HostAgentView
        variant="column"
        deviceId="dev-1"
        device={ONLINE_DEVICE}
        scope={PROJECT_SCOPE}
        title="starhive"
        connection={mock.connection}
        connectionOpen
        onToast={onToast}
      />,
    )

    const confirmBtn = (await screen.findByTestId(
      'host-confirm-send-task-q1',
    )) as HTMLButtonElement
    const continueBtn = screen.getByTestId('host-agent-continue-btn') as HTMLButtonElement
    expect(confirmBtn.disabled).toBe(false)
    expect(continueBtn.disabled).toBe(false)

    // 1. 点击推荐确认 -> 带 delivery:'queue' + replyTo
    fireEvent.click(confirmBtn)
    await waitFor(() => expect(sendImpl).toHaveBeenCalledTimes(1))
    expect(sendImpl.mock.calls[0]?.[2]).toBe('按推荐推进性能优化')
    expect(sendImpl.mock.calls[0]?.[4]).toEqual(
      expect.objectContaining({ confirmationId: 'conf:task-q1', replyToSeq: 5 }),
    )
    const confClientMsgId = sendImpl.mock.calls[0]?.[5]?.clientMessageId
    expect(sendImpl.mock.calls[0]?.[5]).toEqual({
      delivery: 'queue',
      clientMessageId: expect.any(String),
    })
    await waitFor(() => expect(confirmBtn.textContent).toBe('已排队'))
    expect(confirmBtn.disabled).toBe(true)

    // 2. 点击「继续」-> 带 delivery:'queue'
    fireEvent.click(continueBtn)
    await waitFor(() => expect(sendImpl).toHaveBeenCalledTimes(2))
    const contClientMsgId = sendImpl.mock.calls[1]?.[5]?.clientMessageId
    expect(sendImpl.mock.calls[1]?.[5]).toEqual({
      delivery: 'queue',
      clientMessageId: expect.any(String),
    })
    await waitFor(() => expect(continueBtn.textContent).toBe('已排队'))
    expect(continueBtn.disabled).toBe(true)

    // 3. 模拟 WS queue 事件先出现两条，随后取消第一条 -> 推荐确认按钮恢复可点击，「继续」仍保持「已排队」
    act(() => {
      mock.emit({
        type: 'host-agent-event',
        deviceId: 'dev-1',
        hostId: 'device:self',
        scope: PROJECT_SCOPE,
        event: {
          type: 'queue',
          items: [
            {
              clientMessageId: confClientMsgId!,
              preview: '按推荐推进性能优化',
              delivery: 'queue',
              state: 'queued',
              version: 1,
              actions: ['cancel'],
            },
            {
              clientMessageId: contClientMsgId!,
              preview: '请继续完成上一轮未尽的排查与总结',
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
      mock.emit({
        type: 'host-agent-event',
        deviceId: 'dev-1',
        hostId: 'device:self',
        scope: PROJECT_SCOPE,
        event: {
          type: 'queue',
          items: [
            {
              clientMessageId: contClientMsgId!,
              preview: '请继续完成上一轮未尽的排查与总结',
              delivery: 'queue',
              state: 'queued',
              version: 1,
              actions: ['cancel'],
            },
          ],
        },
      })
    })

    await waitFor(() => expect(confirmBtn.textContent).toBe('✓ 按推荐推进'))
    expect(confirmBtn.disabled).toBe(false)
    expect(continueBtn.textContent).toBe('已排队')
    expect(continueBtn.disabled).toBe(true)
  })
})
