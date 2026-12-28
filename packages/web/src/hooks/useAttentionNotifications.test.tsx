import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { UnifiedAttentionItem } from '../components/sidebar/taskQueue'
import type { DesktopAttentionNotificationPayload, DesktopNotificationTarget } from '../lib/clientBridge'
import { makeDevice } from '../test/fixtures'
import { buildAttentionNotification, useAttentionNotifications } from './useAttentionNotifications'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  delete window.__STARHIVE_DESKTOP__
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
})
