import type { HostAgentSummary, HostAgentTaskConfirmation } from '@starhive/protocol'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { UnifiedAttentionItem } from '../components/sidebar/taskQueue'
import type { DesktopAttentionNotificationPayload, DesktopNotificationTarget } from '../lib/clientBridge'
import { makeDevice } from '../test/fixtures'
import {
  botReplyNotificationId,
  buildAttentionNotification,
  buildBotReplyNotification,
  taskConfirmationNotificationId,
  useAttentionNotifications,
} from './useAttentionNotifications'
import { resolveActiveAttentionId } from './useWorkspaceViewModel'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  delete window.__STARHIVE_DESKTOP__
  delete window.__STARHIVE_ANDROID__
  window.localStorage.clear()
})

describe('useAttentionNotifications', () => {
  it('合并同源 chat waiting 与 host_attention 为单次通知，且点击 Bot 通知精准跳转目标 Bot', () => {
    vi.useFakeTimers()
    const showNotification = vi.fn<(payload: DesktopAttentionNotificationPayload) => Promise<boolean>>(
      async () => true,
    )
    const setAttentionBadge = vi.fn<(count: number) => Promise<number>>(async count => count)
    let clickListener: ((target?: DesktopNotificationTarget) => void) | null = null

    window.__STARHIVE_DESKTOP__ = {
      platform: 'darwin',
      arch: 'arm64',
      getBackendInfo: vi.fn(),
      openExternal: vi.fn(),
      probeLocalBroker: vi.fn(),
      attachLocalBroker: vi.fn(),
      restartHost: vi.fn(),
      checkForUpdates: vi.fn(),
      installUpdate: vi.fn(),
      setAttentionBadge,
      showNotification,
      onNotificationClick: listener => {
        clickListener = listener
        return () => {
          clickListener = null
        }
      },
    }

    const onOpenProjectChat = vi.fn()
    const onOpenProject = vi.fn()
    const onOpenDevice = vi.fn()
    const onOpenBot = vi.fn()
    const onOpenWorkspaceSettings = vi.fn()
    const onToast = vi.fn()

    const { rerender } = renderHook(
      ({ items }: { items: readonly UnifiedAttentionItem[] }) =>
        useAttentionNotifications({
          items,
          onOpenProjectChat,
          onOpenProject,
          onOpenDevice,
          onOpenBot,
          onOpenWorkspaceSettings,
          onToast,
          coalesceWindowMs: 3000,
        }),
      { initialProps: { items: [] as readonly UnifiedAttentionItem[] } },
    )

    const dev = makeDevice({ deviceId: 'd-1', hostname: 'alpha', status: 'online' })
    const botItem: UnifiedAttentionItem = {
      kind: 'host_attention',
      id: 'host_att:bot:scn-1',
      priority: 0,
      updatedAtMs: 2000,
      attention: {
        id: 'bot:scn-1',
        sourceKind: 'bot',
        targetId: 'scn-1',
        label: '发布管家',
        pendingDecisionsCount: 1,
        unconfirmedTasksCount: 0,
        updatedAtMs: 2000,
      },
    }
    expect(buildAttentionNotification(botItem)?.target).toEqual({ kind: 'bot', botId: 'scn-1' })

    const chatItem: UnifiedAttentionItem = {
      kind: 'chat',
      id: 'chat:d-1::/repo\u0000c-1',
      priority: 0,
      updatedAtMs: 2100,
      item: {
        hotkeyId: 'chat:d-1::/repo\u0000c-1',
        projectKey: 'd-1::/repo',
        projectName: 'repo',
        projectPath: '/repo',
        duplicateProject: false,
        device: dev,
        offline: false,
        chat: {
          chatId: 'c-1',
          engine: 'agy',
          cwd: '/repo',
          mode: 'default',
          title: '发布校验',
          kind: 'task',
          turnState: 'idle',
          pendingApprovals: 1,
          createdAt: '2026-12-10T00:00:00Z',
          updatedAt: '2026-12-10T00:01:00Z',
          lastSeq: 1,
        },
        bucket: 'attention',
        attentionKind: 'waiting',
        merged: false,
        unread: false,
        promotedSession: false,
      },
    }

    // 3s 合并窗内先后到达 bot host_attention 与 chat waiting -> 合并为 1 次桌面通知
    rerender({ items: [botItem] })
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    rerender({ items: [botItem, chatItem] })
    act(() => {
      vi.advanceTimersByTime(2500)
    })

    expect(showNotification).toHaveBeenCalledTimes(1)
    const sent = showNotification.mock.calls[0]?.[0]
    expect(sent?.target).toEqual({ kind: 'bot', botId: 'scn-1' })

    // 点击该 Bot 通知 -> 精准跳转目标 Bot，而非错误跳 Host
    act(() => {
      clickListener?.(sent?.target)
    })
    expect(onOpenBot).toHaveBeenCalledWith('scn-1')
    expect(onOpenDevice).not.toHaveBeenCalled()
  })

  it('桌面通知区分「待审批」与「Mission 待决策/异常」，复合条目指向 boundMission', () => {
    const dev = {
      deviceId: 'd-1',
      hostname: 'node-1',
      os: 'linux' as const,
      arch: 'x64' as const,
      version: '0.50.0',
      status: 'online' as const,
      lastSeenAt: '2026-12-10T00:00:00Z',
    }
    const missionItem: UnifiedAttentionItem = {
      kind: 'chat',
      id: 'chat:d-1:/repo\u0000plan-1',
      priority: 1,
      updatedAtMs: 2000,
      item: {
        hotkeyId: 'chat:d-1:/repo\u0000plan-1',
        projectKey: 'd-1:/repo',
        projectName: 'repo',
        projectPath: '/repo',
        duplicateProject: false,
        device: dev,
        offline: false,
        chat: {
          chatId: 'plan-1',
          engine: 'agy',
          cwd: '/repo',
          mode: 'default',
          title: '发布自动化',
          kind: 'task',
          turnState: 'idle',
          pendingApprovals: 0,
          createdAt: '2026-12-10T00:00:00Z',
          updatedAt: '2026-12-10T00:01:00Z',
          lastSeq: 1,
        },
        boundMission: {
          chatId: 'miss-1',
          engine: 'agy',
          cwd: '/repo',
          mode: 'default',
          title: '发布自动化 Mission',
          kind: 'task',
          taskKind: 'orchestrator',
          turnState: 'idle',
          pendingApprovals: 0,
          createdAt: '2026-12-10T00:00:00Z',
          updatedAt: '2026-12-10T00:02:00Z',
          lastSeq: 2,
        },
        bucket: 'attention',
        attentionKind: 'mission_attention',
        merged: false,
        unread: false,
        promotedSession: false,
      },
    }
    const payload = buildAttentionNotification(missionItem)
    expect(payload?.title).toBe('Mission 待决策/异常 · 发布自动化')
    expect(payload?.channel).toBe('decisions')
    expect(payload?.target).toEqual({ kind: 'chat', projectKey: 'd-1:/repo', chatId: 'miss-1' })
  })

  it('Alt+A 仅在计入角标的阻塞项内轮转；当阻塞项为 0 时仅弹 Toast 不跳页', () => {
    const dev = makeDevice({ deviceId: 'd-1', hostname: 'alpha', status: 'online' })
    const onOpenProjectChat = vi.fn()
    const onOpenProject = vi.fn()
    const onOpenDevice = vi.fn()
    const onOpenBot = vi.fn()
    const onOpenWorkspaceSettings = vi.fn()
    const onToast = vi.fn()

    const makeChat = (chatId: string, attentionKind: 'waiting' | 'ci_failed', fixingCi = false): UnifiedAttentionItem => ({
      kind: 'chat',
      id: `chat:d-1::/repo\u0000${chatId}`,
      priority: attentionKind === 'waiting' ? 0 : 4,
      updatedAtMs: 2000,
      item: {
        hotkeyId: `chat:d-1::/repo\u0000${chatId}`,
        projectKey: 'd-1::/repo',
        projectName: 'repo',
        projectPath: '/repo',
        duplicateProject: false,
        device: dev,
        offline: false,
        chat: {
          chatId,
          engine: 'agy',
          cwd: '/repo',
          mode: 'default',
          title: chatId,
          kind: 'task',
          turnState: 'idle',
          pendingApprovals: attentionKind === 'waiting' ? 1 : 0,
          ...(fixingCi
            ? {
                remoteStatus: {
                  provider: 'github' as const,
                  host: 'github.com',
                  ownerRepo: 'org/repo',
                  branch: 'task/fix',
                  baseBranch: 'master',
                  mergedIntoBase: false,
                  ci: { state: 'failed' as const, total: 1, passed: 0, failed: 1, pending: 0, checks: [] },
                  delivery: {
                    phase: 'fixing_ci' as const,
                    policy: {
                      autoMerge: true,
                      mergeMethod: 'squash' as const,
                      autoFixCi: true,
                      autoResolveConflict: true,
                      conflictStrategy: 'rebase' as const,
                      maxCiFixRounds: 3,
                      maxConflictRounds: 2,
                    },
                    ciFixRounds: 1,
                    conflictRounds: 0,
                    updatedAt: '2026-12-28T00:00:00Z',
                  },
                  syncedAt: '2026-12-28T00:00:00Z',
                },
              }
            : {}),
          createdAt: '2026-12-28T00:00:00Z',
          updatedAt: '2026-12-28T00:01:00Z',
          lastSeq: 1,
        },
        bucket: 'attention',
        attentionKind,
        merged: false,
        unread: false,
        promotedSession: false,
      },
    })

    const silentLowPlan: UnifiedAttentionItem = {
      kind: 'plan_approval',
      id: 'plan_approval:d-1::/repo\u0000p-low',
      priority: 5,
      updatedAtMs: 1800,
      severity: 'low',
      item: {
        ...(makeChat('p-low', 'waiting') as Extract<UnifiedAttentionItem, { kind: 'chat' }>).item,
      },
    }
    const silentFixingCi = makeChat('c-fixing', 'ci_failed', true)
    const blockingA = makeChat('c-block-a', 'waiting')
    const blockingB: UnifiedAttentionItem = {
      kind: 'host_attention',
      id: 'host_att:bot:scn-1',
      priority: 0,
      updatedAtMs: 1900,
      attention: {
        id: 'bot:scn-1',
        sourceKind: 'bot',
        targetId: 'scn-1',
        label: '发布管家',
        pendingDecisionsCount: 1,
        unconfirmedTasksCount: 0,
        updatedAtMs: 1900,
      },
    }

    // 1. 仅有静默项（阻塞项为 0）：触发 Toast，不调用任何导航回调
    const { result, rerender } = renderHook(
      ({ items }: { items: readonly UnifiedAttentionItem[] }) =>
        useAttentionNotifications({
          items,
          onOpenProjectChat,
          onOpenProject,
          onOpenDevice,
          onOpenBot,
          onOpenWorkspaceSettings,
          onToast,
        }),
      { initialProps: { items: [silentLowPlan, silentFixingCi] as readonly UnifiedAttentionItem[] } },
    )

    act(() => {
      result.current.jumpToNextAttention()
    })
    expect(onToast).toHaveBeenCalledWith('当前没有阻塞待处理事项（可在收件箱底部查看静默项）')
    expect(onOpenProjectChat).not.toHaveBeenCalled()
    expect(onOpenProject).not.toHaveBeenCalled()
    expect(onOpenBot).not.toHaveBeenCalled()
    expect(onOpenWorkspaceSettings).not.toHaveBeenCalled()

    // 2. 混合阻塞项与静默项：连续 Alt+A 仅在 blockingA <-> blockingB 之间轮转，跳过静默项
    rerender({ items: [blockingA, silentFixingCi, blockingB, silentLowPlan] })
    act(() => {
      result.current.jumpToNextAttention()
    })
    expect(onOpenProjectChat).toHaveBeenCalledWith('d-1::/repo', 'c-block-a')

    act(() => {
      result.current.jumpToNextAttention()
    })
    expect(onOpenBot).toHaveBeenCalledWith('scn-1')

    act(() => {
      result.current.jumpToNextAttention()
    })
    expect(onOpenProjectChat).toHaveBeenCalledTimes(2)
    expect(onOpenProjectChat).toHaveBeenLastCalledWith('d-1::/repo', 'c-block-a')
  })

  it('高优待确认事项按条目级去重、首次基线与重连不重弹、新增同 Bot/新汇报必弹且消解自动撤回', () => {
    vi.useFakeTimers()
    const notifyAttention = vi.fn<
      (payload: DesktopAttentionNotificationPayload) => Promise<{ notified: boolean }>
    >(async () => ({ notified: true }))
    const cancelAttentionNotification = vi.fn<
      (id: string) => Promise<{ cancelled: boolean }>
    >(async () => ({ cancelled: true }))
    const onNotificationClick = vi.fn(() => () => undefined)
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: vi.fn(async () => ({
        version: '0.160.0',
        wsBaseUrl: 'ws://127.0.0.1:18080',
        mode: 'paired' as const,
      })),
      scanQrCode: vi.fn(async () => null),
      probeTailnet: vi.fn(async () => ({ checked: true, reachable: true })),
      openExternal: vi.fn(async () => true),
      checkForUpdates: vi.fn(async () => ({ status: 'idle' as const })),
      installUpdate: vi.fn(async () => undefined),
      notifyAttention,
      cancelAttentionNotification,
      onNotificationClick,
    }

    const makeConf = (overrides: Partial<HostAgentTaskConfirmation>): HostAgentTaskConfirmation => ({
      id: 'conf-1',
      taskRef: { chatId: 'task-1', title: '发布任务', projectPath: '/repo' },
      category: 'pr_merge',
      state: 'pending',
      reportSeq: 10,
      summary: 'PR #101 已通过 CI，请确认是否合并',
      createdAt: '2026-12-28T01:00:00Z',
      updatedAt: '2026-12-28T01:00:00Z',
      ...overrides,
    })

    const initialOld = makeConf({ id: 'conf-old', taskRef: { chatId: 'task-old', title: '历史任务', projectPath: '/repo' }, reportSeq: 5 })
    const lowPriorityPlan = makeConf({
      id: 'conf-low',
      taskRef: { chatId: 'task-low', title: '低危巡检', projectPath: '/repo' },
      category: 'plan_approval',
      severity: 'low',
      reportSeq: 8,
    })

    const storageKey = 'test:notified-confirm-keys'
    const baseOpts = {
      items: [] as readonly UnifiedAttentionItem[],
      botLabelsById: { 'bot-a': '发布管家' },
      handleNotificationClicks: false,
      persistStorageKey: storageKey,
      coalesceWindowMs: 100,
      onOpenProjectChat: vi.fn(),
      onOpenProject: vi.fn(),
      onOpenWorkspaceSettings: vi.fn(),
      onToast: vi.fn(),
    }

    // 1. 移动端禁用点击监听，不与 MobileShell 冲突；confirmationsReady=false 时不弹窗
    const { rerender, unmount } = renderHook(
      (props: {
        confirmationsByBotId: Record<string, readonly HostAgentTaskConfirmation[]>
        confirmationsReady: boolean
      }) =>
        useAttentionNotifications({
          ...baseOpts,
          taskConfirmationsByBotId: props.confirmationsByBotId,
          confirmationsReady: props.confirmationsReady,
        }),
      {
        initialProps: {
          confirmationsByBotId: { 'bot-a': [initialOld, lowPriorityPlan] },
          confirmationsReady: false,
        },
      },
    )
    expect(onNotificationClick).not.toHaveBeenCalled()

    // 2. 首次基线建仓（confirmationsReady: false -> true）静默收录历史旧项，绝不弹窗
    rerender({
      confirmationsByBotId: { 'bot-a': [initialOld, lowPriorityPlan] },
      confirmationsReady: true,
    })
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(notifyAttention).not.toHaveBeenCalled()

    // 3. 同一 Bot 新增高优待确认 + 低危巡检 -> 仅高优项弹出，携带 channel='confirmations' 与 reportSeq
    const newHigh = makeConf({ id: 'conf-2', taskRef: { chatId: 'task-2', title: '重构任务', projectPath: '/repo' }, reportSeq: 12 })
    const newLow = makeConf({
      id: 'conf-3',
      taskRef: { chatId: 'task-3', title: '中危巡检', projectPath: '/repo' },
      category: 'plan_approval',
      severity: 'medium',
      reportSeq: 13,
    })
    rerender({
      confirmationsByBotId: { 'bot-a': [initialOld, newHigh, newLow] },
      confirmationsReady: true,
    })
    act(() => {
      vi.advanceTimersByTime(150)
    })
    expect(notifyAttention).toHaveBeenCalledTimes(1)
    const firstSent = notifyAttention.mock.calls[0]?.[0]
    expect(firstSent?.id).toBe(taskConfirmationNotificationId('bot-a', newHigh))
    expect(firstSent?.id).toBe('confirm:bot-a:task-2:12')
    expect(firstSent?.channel).toBe('confirmations')
    expect(firstSent?.target).toEqual({
      kind: 'bot',
      botId: 'bot-a',
      reportSeq: 12,
      confirmationId: 'conf-2',
      chatId: 'task-2',
    })

    // 4. 同一任务产生新汇报（reportSeq 12 -> 18）必弹新通知，旧通知消解自动撤回
    const newerReport = makeConf({
      id: 'conf-2',
      taskRef: { chatId: 'task-2', title: '重构任务', projectPath: '/repo' },
      reportSeq: 18,
      summary: '已补充修复，再次请确认',
    })
    rerender({
      confirmationsByBotId: { 'bot-a': [initialOld, newerReport] },
      confirmationsReady: true,
    })
    expect(cancelAttentionNotification).toHaveBeenCalledWith('confirm:bot-a:task-2:12')
    act(() => {
      vi.advanceTimersByTime(150)
    })
    expect(notifyAttention).toHaveBeenCalledTimes(2)
    expect(notifyAttention.mock.calls[1]?.[0]?.id).toBe(
      'confirm:bot-a:task-2:18',
    )

    // 5. 跨端消解（state 变为 resolved）自动撤回通知
    rerender({
      confirmationsByBotId: { 'bot-a': [initialOld, { ...newerReport, state: 'resolved' }] },
      confirmationsReady: true,
    })
    expect(cancelAttentionNotification).toHaveBeenCalledWith('confirm:bot-a:task-2:18')

    // 6. 模拟冷启动/重连重新挂载并收到包含历史项的快照 -> 持久化去重保证绝不重弹
    unmount()
    const remount = renderHook(() =>
      useAttentionNotifications({
        ...baseOpts,
        taskConfirmationsByBotId: { 'bot-a': [initialOld, newHigh, newerReport] },
        confirmationsReady: true,
      }),
    )
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(notifyAttention).toHaveBeenCalledTimes(2)
    remount.unmount()
  })

  it('High-7：复合 waiting 指向 boundMission、question 标题为待回答、plan_approval/boundMission 防自跳、桌面 Bot 通知携带深链上下文', () => {
    let clickListener: ((target?: DesktopNotificationTarget) => void) | null = null
    window.__STARHIVE_DESKTOP__ = {
      platform: 'darwin',
      arch: 'arm64',
      getBackendInfo: vi.fn(),
      openExternal: vi.fn(),
      probeLocalBroker: vi.fn(),
      attachLocalBroker: vi.fn(),
      restartHost: vi.fn(),
      checkForUpdates: vi.fn(),
      installUpdate: vi.fn(),
      setAttentionBadge: vi.fn(async c => c),
      showNotification: vi.fn(async () => true),
      onNotificationClick: listener => {
        clickListener = listener
        return () => {
          clickListener = null
        }
      },
    }

    const dev = makeDevice({ deviceId: 'd-1', hostname: 'alpha', status: 'online' })
    const compositeWaiting: UnifiedAttentionItem = {
      kind: 'chat',
      id: 'chat:d-1::/repo\u0000plan-1',
      priority: 0,
      updatedAtMs: 3000,
      item: {
        hotkeyId: 'chat:d-1::/repo\u0000plan-1',
        projectKey: 'd-1::/repo',
        projectName: 'repo',
        projectPath: '/repo',
        duplicateProject: false,
        device: dev,
        offline: false,
        chat: {
          chatId: 'plan-1',
          engine: 'agy',
          cwd: '/repo',
          mode: 'default',
          title: '发布计划',
          kind: 'task',
          turnState: 'idle',
          pendingApprovals: 0,
          createdAt: '2026-12-10T00:00:00Z',
          updatedAt: '2026-12-10T00:01:00Z',
          lastSeq: 1,
        },
        boundMission: {
          chatId: 'miss-1',
          engine: 'agy',
          cwd: '/repo',
          mode: 'default',
          title: '发布 Mission',
          kind: 'task',
          taskKind: 'orchestrator',
          turnState: 'idle',
          pendingApprovals: 1,
          createdAt: '2026-12-10T00:00:00Z',
          updatedAt: '2026-12-10T00:02:00Z',
          lastSeq: 2,
        },
        bucket: 'attention',
        attentionKind: 'waiting',
        merged: false,
        unread: false,
        promotedSession: false,
      },
    }
    const highPlan: UnifiedAttentionItem = {
      kind: 'plan_approval',
      id: 'plan_approval:d-1::/repo\u0000p-high',
      priority: 2,
      updatedAtMs: 2500,
      severity: 'high',
      item: {
        ...compositeWaiting.item,
        hotkeyId: 'chat:d-1::/repo\u0000p-high',
        chat: { ...compositeWaiting.item.chat, chatId: 'p-high', title: '高危方案', pendingApprovals: 0 },
        boundMission: undefined,
      },
    }

    // 1. 复合 waiting 通知目标落到 boundMission，且 question 预览显示「待回答」
    const payload = buildAttentionNotification(compositeWaiting, {
      'd-1\u0000miss-1': { requestId: 'q-1', kind: 'question', summary: '确认继续？' },
    })
    expect(payload?.target).toEqual({ kind: 'chat', projectKey: 'd-1::/repo', chatId: 'miss-1' })
    expect(payload?.title).toBe('待回答 · 发布计划')

    // 2. activeAttentionId 反向匹配 plan_approval 与 boundMission
    const items = [compositeWaiting, highPlan]
    expect(
      resolveActiveAttentionId({
        active: { type: 'project', key: 'd-1::/repo' },
        workspaces: { 'd-1::/repo': { activeChatId: 'p-high', openTabs: [], dirty: false } as never },
        unifiedAttention: items,
      }),
    ).toBe('plan_approval:d-1::/repo\u0000p-high')
    expect(
      resolveActiveAttentionId({
        active: { type: 'project', key: 'd-1::/repo' },
        workspaces: { 'd-1::/repo': { activeChatId: 'miss-1', openTabs: [], dirty: false } as never },
        unifiedAttention: items,
      }),
    ).toBe('chat:d-1::/repo\u0000plan-1')

    // 3. 当前在 plan_approval 时 Alt+A 跳过自身落到复合 waiting 的 boundMission；仅剩自身时不自跳
    const onOpenProjectChat = vi.fn()
    const onOpenBot = vi.fn()
    const onToast = vi.fn()
    const { result, rerender } = renderHook(
      (p: { list: readonly UnifiedAttentionItem[]; activeId: string | null }) =>
        useAttentionNotifications({
          items: p.list,
          activeAttentionId: p.activeId,
          onOpenProjectChat,
          onOpenProject: vi.fn(),
          onOpenBot,
          onOpenWorkspaceSettings: vi.fn(),
          onToast,
        }),
      { initialProps: { list: items as readonly UnifiedAttentionItem[], activeId: highPlan.id } },
    )

    act(() => result.current.jumpToNextAttention())
    expect(onOpenProjectChat).toHaveBeenCalledWith('d-1::/repo', 'miss-1')

    rerender({ list: [highPlan], activeId: highPlan.id })
    act(() => result.current.jumpToNextAttention())
    expect(onOpenProjectChat).toHaveBeenCalledTimes(1)
    expect(onToast).toHaveBeenCalledWith('当前已在唯一待处理事项中')

    // 4. 桌面端点击 task_confirmation 通知透传完整深链焦点上下文
    act(() => {
      clickListener?.({
        kind: 'bot',
        botId: 'bot-a',
        reportSeq: 12,
        confirmationId: 'conf-2',
        chatId: 'task-2',
      })
    })
    expect(onOpenBot).toHaveBeenCalledWith('bot-a', {
      reportSeq: 12,
      confirmationId: 'conf-2',
      chatId: 'task-2',
    })
  })

  it('前台浏览 A Bot 时对 B Bot 的 turn_end 触发 replies 提醒，抑制当前 A Bot 且与同 seq 待确认去重', () => {
    const notifyAttention = vi.fn<
      (payload: DesktopAttentionNotificationPayload) => Promise<{ notified: boolean }>
    >(async () => ({ notified: true }))
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: vi.fn(),
      scanQrCode: vi.fn(),
      probeTailnet: vi.fn(),
      openExternal: vi.fn(),
      checkForUpdates: vi.fn(),
      installUpdate: vi.fn(),
      notifyAttention,
      cancelAttentionNotification: vi.fn(async () => ({ cancelled: true })),
    }

    const makeBotSummary = (
      botId: string,
      lastAssistantReply?: HostAgentSummary['lastAssistantReply'],
    ): HostAgentSummary => ({
      hostId: botId,
      scope: { kind: 'device' },
      title: botId,
      turnState: 'idle',
      modelSelection: {},
      activeTasksCount: 0,
      pendingDecisionsCount: 0,
      enabledCronsCount: 0,
      compression: {
        estimatedTokens: 0,
        softBudgetTokens: 10_000,
        hardBudgetTokens: 20_000,
        compressedSpans: 0,
        prunedToolResults: 0,
        archiveDigestCount: 0,
        memoryBytes: 0,
      },
      lastSeq: lastAssistantReply?.seq ?? 0,
      ...(lastAssistantReply !== undefined ? { lastAssistantReply } : {}),
      updatedAt: '2026-12-31T00:00:00.000Z',
    })

    const initialSummaries: Record<string, HostAgentSummary> = {
      'bot-a': makeBotSummary('bot-a', { seq: 4, origin: 'user', preview: '历史旧回复 A' }),
      'bot-b': makeBotSummary('bot-b', { seq: 2, origin: 'user', preview: '历史旧回复 B' }),
    }

    type ReplyHookProps = {
      botSummaries: Record<string, HostAgentSummary>
      activeBotId: string | null
      confirmationsByBotId?: Record<string, readonly HostAgentTaskConfirmation[]>
      confirmationsReady: boolean
    }
    const { rerender, unmount } = renderHook<
      ReturnType<typeof useAttentionNotifications>,
      ReplyHookProps
    >(
      props =>
        useAttentionNotifications({
          items: [],
          botSummaries: props.botSummaries,
          activeBotId: props.activeBotId,
          ...(props.confirmationsByBotId !== undefined
            ? { taskConfirmationsByBotId: props.confirmationsByBotId }
            : {}),
          botLabelsById: { 'bot-a': '助手 A', 'bot-b': '助手 B' },
          confirmationsReady: props.confirmationsReady,
          handleNotificationClicks: false,
          onOpenProjectChat: vi.fn(),
          onOpenProject: vi.fn(),
          onOpenWorkspaceSettings: vi.fn(),
          onToast: vi.fn(),
        }),
      {
        initialProps: {
          botSummaries: initialSummaries,
          activeBotId: 'bot-a',
          confirmationsReady: true,
        },
      },
    )

    // 1. 首次基线静默建仓，不弹历史旧回复
    expect(notifyAttention).not.toHaveBeenCalled()

    // 2. 前台正在查看 bot-a，bot-a 完成新回复 -> 抑制重复提醒
    rerender({
      botSummaries: {
        ...initialSummaries,
        'bot-a': makeBotSummary('bot-a', { seq: 5, origin: 'user', preview: '当前正在看的回复' }),
      },
      activeBotId: 'bot-a',
      confirmationsReady: true,
    })
    expect(notifyAttention).not.toHaveBeenCalled()

    // 3. 前台仍在查看 bot-a，此时 bot-b 完成 turn_end -> 立即通过 replies 通道提醒
    rerender({
      botSummaries: {
        'bot-a': makeBotSummary('bot-a', { seq: 5, origin: 'user', preview: '当前正在看的回复' }),
        'bot-b': makeBotSummary('bot-b', { seq: 3, origin: 'event', preview: '后端构建已完成，请查收' }),
      },
      activeBotId: 'bot-a',
      confirmationsReady: true,
    })
    expect(notifyAttention).toHaveBeenCalledTimes(1)
    expect(notifyAttention.mock.calls[0]?.[0]).toEqual({
      id: botReplyNotificationId('bot-b', 3),
      title: '任务汇报 · 助手 B',
      body: '后端构建已完成，请查收',
      channel: 'replies',
      target: { kind: 'bot', botId: 'bot-b', reportSeq: 3 },
    })

    // 4. bot-b 新增回复且同 seq 已存在高优待确认事项 -> 去重，不重复弹 replies 通知
    const sameSeqConfirm: HostAgentTaskConfirmation = {
      id: 'conf-b-4',
      state: 'pending',
      category: 'decision_needed',
      severity: 'high',
      taskRef: { chatId: 'task-b', title: '发布审批', projectPath: '/repo' },
      summary: '等待确认',
      reportSeq: 4,
      createdAt: '2026-12-31T00:01:00.000Z',
      updatedAt: '2026-12-31T00:01:00.000Z',
    }
    rerender({
      botSummaries: {
        'bot-a': makeBotSummary('bot-a', { seq: 5, origin: 'user', preview: '当前正在看的回复' }),
        'bot-b': makeBotSummary('bot-b', { seq: 4, origin: 'event', preview: '等待确认' }),
      },
      activeBotId: 'bot-a',
      confirmationsByBotId: { 'bot-b': [sameSeqConfirm] },
      confirmationsReady: true,
    })
    expect(notifyAttention).toHaveBeenCalledTimes(1)

    // 5. buildBotReplyNotification 过滤空文本
    expect(buildBotReplyNotification('bot-b', '助手 B', { seq: 9, origin: 'user', preview: '   ' })).toBeNull()

    unmount()
  })
})
