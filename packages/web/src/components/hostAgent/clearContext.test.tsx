import type {
  BotDefinition,
  DeviceSummary,
  HostAgentScope,
  HostAgentStreamEvent,
  HostAgentSummary,
  HostAgentTranscriptEntry,
} from '@starhive/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ConnectionEvent } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { MobileBotWorkspace } from '../../mobile/MobileBotWorkspace'
import { HostAgentView } from './HostAgentView'

const DEVICE: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'dev-box',
  os: 'linux',
  arch: 'x64',
  version: '0.2.0',
  status: 'online',
  lastSeenAt: '2026-04-20T00:00:00.000Z',
}

const SCOPE: HostAgentScope = { kind: 'device' }

function makeSummary(overrides?: Partial<HostAgentSummary>): HostAgentSummary {
  return {
    hostId: 'device:self',
    scope: SCOPE,
    title: 'dev-box · Host Agent',
    turnState: 'idle',
    modelSelection: {},
    resolvedProviderId: 'magpie',
    resolvedModel: 'claude-sonnet-4-5',
    activeTasksCount: 0,
    pendingDecisionsCount: 0,
    enabledCronsCount: 0,
    compression: {
      estimatedTokens: 1200,
      softBudgetTokens: 14000,
      hardBudgetTokens: 24000,
      compressedSpans: 0,
      prunedToolResults: 0,
      archiveDigestCount: 0,
      memoryBytes: 12,
    },
    lastSeq: 2,
    updatedAt: '2026-04-20T00:00:00.000Z',
    ...overrides,
  }
}

function makeMockConn(initial: {
  entries?: HostAgentTranscriptEntry[]
  summary?: Partial<HostAgentSummary>
}) {
  const listeners = new Set<(ev: ConnectionEvent) => void>()
  let currentEntries: HostAgentTranscriptEntry[] = initial.entries ?? []
  let currentSummary = makeSummary(initial.summary)

  const hostAgent = {
    subscribe: vi.fn(async () => ({
      hostId: currentSummary.hostId,
      summary: currentSummary,
      board: {
        generatedAt: '2026-04-20T00:00:00.000Z',
        scope: SCOPE,
        activeTasks: [],
        pendingDecisions: [],
        enabledCronsCount: 0,
      },
      entries: currentEntries,
      hasMore: false,
      queue: [],
    })),
    unsubscribe: vi.fn(async () => ({})),
    get: vi.fn(async () => ({
      summary: currentSummary,
      board: {
        generatedAt: '2026-04-20T00:00:00.000Z',
        scope: SCOPE,
        activeTasks: [],
        pendingDecisions: [],
        enabledCronsCount: 0,
      },
      memory: '',
      models: [],
    })),
    listCrons: vi.fn(async () => ({ jobs: [], recentRuns: [] })),
    listTriggers: vi.fn(async () => ({ triggers: [], recentRuns: [] })),
    send: vi.fn(async () => ({ hostId: currentSummary.hostId, acceptedSeq: 10 })),
    abort: vi.fn(async () => ({})),
    compress: vi.fn(async () => ({ hostId: currentSummary.hostId, compression: currentSummary.compression })),
    clear: vi.fn(async () => {
      const nextSeq = currentSummary.lastSeq
      currentEntries = []
      currentSummary = makeSummary({
        ...currentSummary,
        turnState: 'idle',
        contextStartSeq: nextSeq,
        compression: { ...currentSummary.compression, estimatedTokens: 0, compressedSpans: 0 },
      })
      return { hostId: currentSummary.hostId, contextStartSeq: nextSeq, summary: currentSummary }
    }),
  }

  const bot = {
    ...hostAgent,
    listFlows: vi.fn(async () => ({ flows: [], recentRuns: [] })),
    listSummaries: vi.fn(async () => ({ summaries: {}, offlineBotIds: [] })),
  }

  const conn = {
    hostAgent,
    bot,
    subscribe: (fn: (ev: ConnectionEvent) => void) => {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
  } as unknown as UiConnection

  return {
    conn,
    hostAgent,
    bot,
    setServerState: (entries: HostAgentTranscriptEntry[], summary: HostAgentSummary) => {
      currentEntries = entries
      currentSummary = summary
    },
    emitHostEvent: (event: HostAgentStreamEvent) => {
      for (const fn of listeners) {
        fn({
          type: 'host-agent-event',
          deviceId: DEVICE.deviceId,
          hostId: currentSummary.hostId,
          scope: SCOPE,
          event,
        })
      }
    },
    emitReconnect: () => {
      for (const fn of listeners) fn({ type: 'state', state: 'open' })
    },
  }
}

afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('Bot/Host Agent clear context UI (3A + 4A)', () => {
  it('toasts when context is empty on /clear without opening confirm dialog', async () => {
    const onToast = vi.fn()
    const { conn, hostAgent } = makeMockConn({ entries: [] })

    render(
      <HostAgentView
        variant="page"
        deviceId={DEVICE.deviceId}
        device={DEVICE}
        scope={SCOPE}
        title="Starhive"
        connection={conn}
        connectionOpen
        onToast={onToast}
      />,
    )

    await waitFor(() => expect(hostAgent.subscribe).toHaveBeenCalled())
    const input = screen.getByLabelText('向 Host Agent 发送消息')
    fireEvent.change(input, { target: { value: '/clear' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(screen.queryByTestId('clear-context-confirm-modal')).toBeNull()
    expect(hostAgent.clear).not.toHaveBeenCalled()
    expect(hostAgent.send).not.toHaveBeenCalled()
    expect(onToast).toHaveBeenCalledWith('当前上下文已为空')
  })

  it('opens confirm modal from /clear and ContextRing, clears messages and shows toast', async () => {
    const onToast = vi.fn()
    const { conn, hostAgent } = makeMockConn({
      entries: [
        { seq: 1, at: '2026-04-20T00:00:01.000Z', kind: 'user', text: '旧对话用户消息' },
        { seq: 2, at: '2026-04-20T00:00:02.000Z', kind: 'assistant', text: '旧对话助手回复', origin: 'user' },
      ],
    })

    render(
      <HostAgentView
        variant="page"
        deviceId={DEVICE.deviceId}
        device={DEVICE}
        scope={SCOPE}
        title="Starhive"
        connection={conn}
        connectionOpen
        onToast={onToast}
      />,
    )

    await screen.findByText('旧对话用户消息')

    // 通过 ContextRing 浮层打开清空确认
    fireEvent.click(screen.getByTestId('context-ring-trigger'))
    fireEvent.click(screen.getByTestId('context-ring-clear-btn'))
    expect(screen.getByTestId('clear-context-confirm-modal')).toBeTruthy()

    // 取消不清空
    fireEvent.click(screen.getByTestId('clear-context-cancel-btn'))
    expect(hostAgent.clear).not.toHaveBeenCalled()
    expect(screen.getByText('旧对话用户消息')).toBeTruthy()

    // 输入 /clear 回车确认清空
    const input = screen.getByLabelText('向 Host Agent 发送消息')
    fireEvent.change(input, { target: { value: '/clear' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByTestId('clear-context-confirm-modal')).toBeTruthy()

    fireEvent.click(screen.getByTestId('clear-context-confirm-btn'))
    await waitFor(() => expect(hostAgent.clear).toHaveBeenCalledTimes(1))
    expect(hostAgent.send).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByText('旧对话用户消息')).toBeNull())
    expect(onToast).toHaveBeenCalledWith('已清空会话上下文')
  })

  it('warns about aborting active output when running, and syncs live context_cleared & reconnect SWR', async () => {
    const onToast = vi.fn()
    const { conn, emitHostEvent, emitReconnect, setServerState } = makeMockConn({
      entries: [{ seq: 1, at: '2026-04-20T00:00:01.000Z', kind: 'user', text: '运行中的消息' }],
      summary: { turnState: 'running', lastSeq: 1 },
    })

    render(
      <HostAgentView
        variant="page"
        deviceId={DEVICE.deviceId}
        device={DEVICE}
        scope={SCOPE}
        title="Starhive"
        connection={conn}
        connectionOpen
        onToast={onToast}
      />,
    )

    await screen.findByText('运行中的消息')

    // 运行中点击 ContextRing 清空按钮，明示中止输出并清空排队消息
    fireEvent.click(screen.getByTestId('context-ring-trigger'))
    fireEvent.click(screen.getByTestId('context-ring-clear-btn'))
    expect(screen.getByText(/先中止当前输出并清空排队消息/)).toBeTruthy()
    fireEvent.click(screen.getByTestId('clear-context-cancel-btn'))

    // 另一端广播 context_cleared，本端实时清屏
    act(() => {
      emitHostEvent({
        type: 'context_cleared',
        contextStartSeq: 1,
        summary: makeSummary({ turnState: 'idle', contextStartSeq: 1, lastSeq: 1 }),
      })
    })
    await waitFor(() => expect(screen.queryByText('运行中的消息')).toBeNull())

    // 追加新消息后模拟离线期间另一端再次清空，重连 subscribe 携带更高 contextStartSeq 纠偏缓存
    act(() => {
      emitHostEvent({
        type: 'entry_appended',
        entry: { seq: 2, at: '2026-04-20T00:00:05.000Z', kind: 'user', text: '重连前消息' },
      })
    })
    await screen.findByText('重连前消息')

    setServerState([], makeSummary({ turnState: 'idle', contextStartSeq: 2, lastSeq: 2 }))
    act(() => {
      emitReconnect()
    })
    await waitFor(() => expect(screen.queryByText('重连前消息')).toBeNull())
  })

  it('supports clearing context from MobileBotWorkspace topbar menu and /clear', async () => {
    const onToast = vi.fn()
    const { conn, bot } = makeMockConn({
      entries: [{ seq: 1, at: '2026-04-20T00:00:01.000Z', kind: 'user', text: '移动端历史消息' }],
      summary: { hostId: 'bot:starhive', lastSeq: 1 },
    })
    const botDef: BotDefinition = {
      id: 'bot:starhive',
      kind: 'starhive',
      name: 'Starhive',
      description: '',
      personaPrompt: '',
      scope: { mode: 'cluster' },
      hostDeviceId: DEVICE.deviceId,
      attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
      createdAt: 1,
      updatedAt: 1,
    }

    render(
      <MobileBotWorkspace
        bot={botDef}
        botId={botDef.id}
        allBots={[botDef]}
        botSummaries={{}}
        offlineBotIds={new Set()}
        tags={{ version: 1, deviceTags: {}, projectTags: {} }}
        devices={[DEVICE]}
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

    await screen.findByText('移动端历史消息')

    fireEvent.click(screen.getByTestId('mobile-bot-menu-btn'))
    fireEvent.click(screen.getByTestId('mobile-bot-clear-context-btn'))
    expect(screen.getByTestId('mobile-bot-clear-confirm-sheet')).toBeTruthy()

    fireEvent.click(screen.getByTestId('mobile-bot-clear-confirm-btn'))
    await waitFor(() => expect(bot.clear).toHaveBeenCalledWith('bot:starhive'))
    await waitFor(() => expect(screen.queryByText('移动端历史消息')).toBeNull())
    expect(onToast).toHaveBeenCalledWith('已清空会话上下文')
  })
})
