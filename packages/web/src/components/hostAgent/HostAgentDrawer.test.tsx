import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { DeviceSummary, Project } from '@starhive/protocol'

import type { ConnectionEvent } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { HostAgentDrawer } from './HostAgentDrawer'

function makeDevice(): DeviceSummary {
  return {
    deviceId: 'dev-1',
    hostname: 'workstation',
    os: 'linux',
    arch: 'x64',
    version: '0.1.0',
    status: 'online',
    lastSeenAt: '2026-12-02T00:00:00.000Z',
    caps: ['chat', 'fs', 'git'],
  }
}

function makeProject(): Project {
  return {
    deviceId: 'dev-1',
    path: '/workspace/starhive',
    addedAt: '2026-12-02T00:00:00.000Z',
  }
}

describe('HostAgentDrawer (Round 5)', () => {
  it('renders chat, proposals, crons, model picker, and dispatches approve/send actions', async () => {
    const listeners = new Set<(ev: ConnectionEvent) => void>()
    const sendMock = vi.fn().mockResolvedValue({ hostId: 'project:123', acceptedSeq: 1 })
    const approveMock = vi.fn().mockResolvedValue({
      proposal: { id: 'prop-1', status: 'dispatched' },
      taskChatId: 'task-99',
    })
    const upsertCronMock = vi.fn().mockResolvedValue({ job: { id: 'cron-1' } })
    const compressMock = vi.fn().mockResolvedValue({
      hostId: 'project:123',
      compression: {
        estimatedTokens: 1200,
        softBudgetTokens: 14000,
        hardBudgetTokens: 24000,
        compressedSpans: 2,
        prunedToolResults: 5,
        archiveDigestCount: 1,
        memoryBytes: 20,
      },
    })

    const fakeConn = {
      subscribe: (fn: (ev: ConnectionEvent) => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      approveChat: vi.fn().mockResolvedValue({}),
      chatAnswer: vi.fn().mockResolvedValue({}),
      hostAgent: {
        subscribe: vi.fn().mockResolvedValue({
          hostId: 'project:123',
          summary: {
            hostId: 'project:123',
            scope: { kind: 'project', projectPath: '/workspace/starhive' },
            title: '项目管家 · starhive',
            turnState: 'idle',
            modelSelection: {},
            resolvedProviderId: 'magpie',
            resolvedModel: 'group/main',
            activeTasksCount: 1,
            pendingDecisionsCount: 0,
            pendingProposalsCount: 1,
            enabledCronsCount: 0,
            compression: {
              estimatedTokens: 3200,
              softBudgetTokens: 14000,
              hardBudgetTokens: 24000,
              compressedSpans: 1,
              prunedToolResults: 2,
              archiveDigestCount: 1,
              memoryBytes: 12,
            },
            lastSeq: 1,
            updatedAt: '2026-12-02T00:00:00.000Z',
          },
          board: {
            generatedAt: '2026-12-02T00:00:00.000Z',
            scope: { kind: 'project', projectPath: '/workspace/starhive' },
            activeTasks: [],
            pendingDecisions: [],
            pendingProposalsCount: 1,
            enabledCronsCount: 0,
          },
          entries: [
            {
              seq: 1,
              at: '2026-12-02T00:00:00.000Z',
              kind: 'assistant',
              text: '当前有 1 条凌晨巡检提案待确认。',
              origin: 'event',
            },
          ],
        }),
        get: vi.fn().mockResolvedValue({
          summary: {
            hostId: 'project:123',
            scope: { kind: 'project', projectPath: '/workspace/starhive' },
            title: '项目管家 · starhive',
            turnState: 'idle',
            modelSelection: {},
            resolvedProviderId: 'magpie',
            resolvedModel: 'group/main',
            activeTasksCount: 1,
            pendingDecisionsCount: 0,
            pendingProposalsCount: 1,
            enabledCronsCount: 0,
            compression: {
              estimatedTokens: 3200,
              softBudgetTokens: 14000,
              hardBudgetTokens: 24000,
              compressedSpans: 1,
              prunedToolResults: 2,
              archiveDigestCount: 1,
              memoryBytes: 12,
            },
            lastSeq: 1,
            updatedAt: '2026-12-02T00:00:00.000Z',
          },
          board: {
            generatedAt: '2026-12-02T00:00:00.000Z',
            scope: { kind: 'project', projectPath: '/workspace/starhive' },
            activeTasks: [],
            pendingDecisions: [],
            pendingProposalsCount: 1,
            enabledCronsCount: 0,
          },
          memory: '合并前必须我确认',
          models: [
            {
              providerId: 'magpie',
              providerName: 'magpie',
              model: 'group/main',
              protocol: 'anthropic-messages',
            },
          ],
        }),
        listProposals: vi.fn().mockResolvedValue({
          proposals: [
            {
              id: 'prop-1',
              hostId: 'project:123',
              scope: { kind: 'project', projectPath: '/workspace/starhive' },
              status: 'pending',
              title: '修复并发锁泄漏',
              category: 'bug',
              severity: 'high',
              fingerprint: 'bug:lock',
              summary: '异常路径未释放锁',
              context: 'lock.ts L22',
              proposedPlan: '使用 try/finally',
              affectedFiles: ['src/lock.ts'],
              createdAt: '2026-12-02T03:00:00.000Z',
              updatedAt: '2026-12-02T03:00:00.000Z',
            },
          ],
        }),
        listCrons: vi.fn().mockResolvedValue({ jobs: [], recentRuns: [] }),
        send: sendMock,
        approveProposal: approveMock,
        rejectProposal: vi.fn().mockResolvedValue({ proposal: { id: 'prop-1', status: 'rejected' } }),
        upsertCron: upsertCronMock,
        toggleCron: vi.fn(),
        deleteCron: vi.fn(),
        runCronNow: vi.fn(),
        compress: compressMock,
        configure: vi.fn(),
        abort: vi.fn(),
      },
    } as unknown as UiConnection

    const onToast = vi.fn()
    render(
      <HostAgentDrawer
        open
        connection={fakeConn}
        devices={[makeDevice()]}
        projects={[makeProject()]}
        initialDeviceId="dev-1"
        initialProjectPath="/workspace/starhive"
        onClose={() => undefined}
        onToast={onToast}
      />,
    )

    await screen.findByText('当前有 1 条凌晨巡检提案待确认。')

    // 1. 发送对话指令
    fireEvent.change(screen.getByLabelText('输入管家指令'), {
      target: { value: '总结一下当前进度' },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await waitFor(() =>
      expect(sendMock).toHaveBeenCalledWith(
        'dev-1',
        { kind: 'project', projectPath: '/workspace/starhive' },
        '总结一下当前进度',
      ),
    )

    // 2. 点击立即 DCP 压缩
    fireEvent.click(screen.getByRole('button', { name: '立即 DCP 压缩' }))
    await waitFor(() => expect(compressMock).toHaveBeenCalledTimes(1))

    // 3. 切到提案 Tab 并确认派发执行
    fireEvent.click(screen.getByRole('tab', { name: /待确认提案/ }))
    await screen.findByText('修复并发锁泄漏')
    fireEvent.click(screen.getByRole('button', { name: '确认派发执行' }))
    await waitFor(() => expect(approveMock).toHaveBeenCalledTimes(1))

    // 4. 切到定时任务 Tab 并新建 Cron
    fireEvent.click(screen.getByRole('tab', { name: /定时任务/ }))
    fireEvent.click(screen.getByRole('button', { name: '+ 新建定时任务' }))
    fireEvent.click(screen.getByRole('button', { name: '保存定时任务' }))
    await waitFor(() => expect(upsertCronMock).toHaveBeenCalledTimes(1))
  })

  it('switches devices without snapping back and forwards question answers via chatAnswer', async () => {
    const chatAnswerMock = vi.fn().mockResolvedValue({})
    const pendingBoard = {
      generatedAt: '2026-12-02T00:00:00.000Z',
      scope: { kind: 'device' as const },
      activeTasks: [],
      pendingDecisions: [
        {
          chatId: 'task-42',
          taskTitle: '重构缓存层',
          kind: 'question' as const,
          requestId: 'req-q1',
          summary: '请选择缓存策略',
          questionKey: 'cache_strategy',
          questionOptions: [
            { label: 'LRU 内存缓存', value: 'lru' },
            { label: '磁盘持久化', value: 'disk' },
          ],
          allowOther: true,
        },
      ],
      pendingProposalsCount: 0,
      enabledCronsCount: 0,
    }
    const subscribeMock = vi.fn().mockImplementation(async (deviceId: string) => ({
      hostId: `${deviceId}:device`,
      summary: {
        hostId: `${deviceId}:device`,
        scope: { kind: 'device' },
        title: `设备管家 · ${deviceId}`,
        turnState: 'idle',
        modelSelection: {},
        resolvedProviderId: 'magpie',
        resolvedModel: 'group/main',
        activeTasksCount: 1,
        pendingDecisionsCount: 1,
        pendingProposalsCount: 0,
        enabledCronsCount: 0,
        compression: {
          estimatedTokens: 800,
          softBudgetTokens: 14000,
          hardBudgetTokens: 24000,
          compressedSpans: 0,
          prunedToolResults: 0,
          archiveDigestCount: 0,
          memoryBytes: 0,
        },
        lastSeq: 0,
        updatedAt: '2026-12-02T00:00:00.000Z',
      },
      board: pendingBoard,
      entries: [],
    }))

    const fakeConn = {
      subscribe: () => () => undefined,
      approveChat: vi.fn().mockResolvedValue({}),
      chatAnswer: chatAnswerMock,
      hostAgent: {
        subscribe: subscribeMock,
        get: vi.fn().mockImplementation(async (deviceId: string) => ({
          summary: {
            hostId: `${deviceId}:device`,
            scope: { kind: 'device' },
            title: `设备管家 · ${deviceId}`,
            turnState: 'idle',
            modelSelection: {},
            resolvedProviderId: 'magpie',
            resolvedModel: 'group/main',
            activeTasksCount: 1,
            pendingDecisionsCount: 1,
            pendingProposalsCount: 0,
            enabledCronsCount: 0,
            compression: {
              estimatedTokens: 800,
              softBudgetTokens: 14000,
              hardBudgetTokens: 24000,
              compressedSpans: 0,
              prunedToolResults: 0,
              archiveDigestCount: 0,
              memoryBytes: 0,
            },
            lastSeq: 0,
            updatedAt: '2026-12-02T00:00:00.000Z',
          },
          board: pendingBoard,
          memory: '',
          models: [],
        })),
        listProposals: vi.fn().mockResolvedValue({ proposals: [] }),
        listCrons: vi.fn().mockResolvedValue({ jobs: [], recentRuns: [] }),
        send: vi.fn(),
        approveProposal: vi.fn(),
        rejectProposal: vi.fn(),
        upsertCron: vi.fn(),
        toggleCron: vi.fn(),
        deleteCron: vi.fn(),
        runCronNow: vi.fn(),
        compress: vi.fn(),
        configure: vi.fn(),
        abort: vi.fn(),
      },
    } as unknown as UiConnection

    const dev1 = makeDevice()
    const dev2: DeviceSummary = { ...makeDevice(), deviceId: 'dev-2', hostname: 'gpu-node' }

    render(
      <HostAgentDrawer
        open
        connection={fakeConn}
        devices={[dev1, dev2]}
        projects={[makeProject()]}
        initialDeviceId="dev-1"
        onClose={() => undefined}
        onToast={vi.fn()}
      />,
    )

    await screen.findByText('请选择缓存策略')

    // 点击 DecisionBar 中的问题选项按钮，校验严格调用 conn.chatAnswer 与真实 questionKey/value
    fireEvent.click(screen.getByRole('button', { name: 'LRU 内存缓存' }))
    await waitFor(() =>
      expect(chatAnswerMock).toHaveBeenCalledWith('dev-1', 'task-42', 'req-q1', {
        answers: { cache_strategy: ['lru'] },
      }),
    )

    // 切换设备下拉框到 dev-2，确认不会被 useEffect 重置回 dev-1
    const deviceSelect = screen.getByLabelText('选择设备') as HTMLSelectElement
    fireEvent.change(deviceSelect, { target: { value: 'dev-2' } })
    await waitFor(() =>
      expect(subscribeMock).toHaveBeenCalledWith('dev-2', { kind: 'device' }),
    )
    expect(deviceSelect.value).toBe('dev-2')
  })

  it('updates turnState on turn_start/turn_end, avoids redundant get on reconnect, merges entries by seq, and hides unwired git_push trigger', async () => {
    const listeners = new Set<(ev: ConnectionEvent) => void>()
    const getMock = vi.fn().mockResolvedValue({
      summary: {
        hostId: 'device:self',
        scope: { kind: 'device' },
        title: '设备管家',
        turnState: 'idle',
        modelSelection: {},
        activeTasksCount: 0,
        pendingDecisionsCount: 0,
        pendingProposalsCount: 0,
        enabledCronsCount: 0,
        compression: {
          estimatedTokens: 100,
          softBudgetTokens: 14000,
          hardBudgetTokens: 24000,
          compressedSpans: 0,
          prunedToolResults: 0,
          archiveDigestCount: 0,
          memoryBytes: 0,
        },
        lastSeq: 1,
        updatedAt: '2026-12-02T00:00:00.000Z',
      },
      board: {
        generatedAt: '2026-12-02T00:00:00.000Z',
        scope: { kind: 'device' },
        activeTasks: [],
        pendingDecisions: [],
        pendingProposalsCount: 0,
        enabledCronsCount: 0,
      },
      memory: '记住红线',
      models: [],
    })
    const subscribeMock = vi.fn().mockResolvedValue({
      hostId: 'device:self',
      summary: {
        hostId: 'device:self',
        scope: { kind: 'device' },
        title: '设备管家',
        turnState: 'idle',
        modelSelection: {},
        activeTasksCount: 0,
        pendingDecisionsCount: 0,
        pendingProposalsCount: 0,
        enabledCronsCount: 0,
        compression: {
          estimatedTokens: 100,
          softBudgetTokens: 14000,
          hardBudgetTokens: 24000,
          compressedSpans: 0,
          prunedToolResults: 0,
          archiveDigestCount: 0,
          memoryBytes: 0,
        },
        lastSeq: 1,
        updatedAt: '2026-12-02T00:00:00.000Z',
      },
      board: {
        generatedAt: '2026-12-02T00:00:00.000Z',
        scope: { kind: 'device' },
        activeTasks: [],
        pendingDecisions: [],
        pendingProposalsCount: 0,
        enabledCronsCount: 0,
      },
      entries: [
        { seq: 1, at: '2026-12-02T00:00:00.000Z', kind: 'user', text: '初始消息' },
      ],
    })

    const fakeConn = {
      subscribe: (fn: (ev: ConnectionEvent) => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      approveChat: vi.fn(),
      chatAnswer: vi.fn(),
      hostAgent: {
        subscribe: subscribeMock,
        get: getMock,
        listProposals: vi.fn().mockResolvedValue({ proposals: [] }),
        listCrons: vi.fn().mockResolvedValue({ jobs: [], recentRuns: [] }),
        send: vi.fn(),
        approveProposal: vi.fn(),
        rejectProposal: vi.fn(),
        upsertCron: vi.fn(),
        toggleCron: vi.fn(),
        deleteCron: vi.fn(),
        runCronNow: vi.fn(),
        compress: vi.fn(),
        configure: vi.fn(),
        abort: vi.fn(),
      },
    } as unknown as UiConnection

    render(
      <HostAgentDrawer
        open
        connection={fakeConn}
        devices={[makeDevice()]}
        projects={[makeProject()]}
        initialDeviceId="dev-1"
        onClose={() => undefined}
        onToast={vi.fn()}
      />,
    )

    await screen.findByText('初始消息')
    expect(getMock).toHaveBeenCalledTimes(1)

    // 1. turn_start switches UI to running (中止 button visible); turn_end restores idle (发送 button visible)
    for (const fn of listeners) {
      fn({
        type: 'host-agent-event',
        deviceId: 'dev-1',
        hostId: 'device:self',
        scope: { kind: 'device' },
        event: { type: 'turn_start', origin: 'user' },
      })
    }
    await screen.findByRole('button', { name: '中止' })
    expect(screen.getByText('思考与编排中…')).toBeTruthy()

    for (const fn of listeners) {
      fn({
        type: 'host-agent-event',
        deviceId: 'dev-1',
        hostId: 'device:self',
        scope: { kind: 'device' },
        event: {
          type: 'entry_appended',
          entry: { seq: 2, at: '2026-12-02T00:00:05.000Z', kind: 'assistant', text: '在途回复', origin: 'user' },
        },
      })
      fn({
        type: 'host-agent-event',
        deviceId: 'dev-1',
        hostId: 'device:self',
        scope: { kind: 'device' },
        event: { type: 'turn_end' },
      })
    }
    await screen.findByRole('button', { name: '发送' })
    await screen.findByText('在途回复')

    // 2. Reconnect reloadAll does NOT re-call get and preserves seq=2 entry when subscribe only returned seq=1
    for (const fn of listeners) {
      fn({ type: 'state', state: 'open' })
    }
    await waitFor(() => expect(subscribeMock).toHaveBeenCalledTimes(2))
    expect(getMock).toHaveBeenCalledTimes(1)
    expect(screen.getByText('在途回复')).toBeTruthy()

    // 3. CronPanel hides unwired git_push trigger
    fireEvent.click(screen.getByRole('tab', { name: /定时任务/ }))
    fireEvent.click(screen.getByRole('button', { name: '+ 新建定时任务' }))
    fireEvent.change(screen.getByLabelText('触发类型'), { target: { value: 'event' } })
    const eventSelect = screen.getByLabelText('触发事件')
    expect(eventSelect.innerHTML).not.toContain('git_push')
    expect(eventSelect.innerHTML).toContain('ci_failed')
    expect(eventSelect.innerHTML).toContain('task_merged')
  })
})
