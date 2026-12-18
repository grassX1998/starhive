import type { ChatStallLevel, HostAgentTaskDigest } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { HostControlPanel } from '../hostAgent/HostControlPanel'
import { ChatViewBanners } from './ChatViewBanners'
import { SessionStatusIcon, sessionStatusDetail, sessionStatusOf } from './SessionStatusIcon'
import { StallAlertBanner, type ChatStallControl } from './StallAlertBanner'
import { computeSilentMinutes, formatStallBadgeLabel, formatStallTooltip } from './stallFormat'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('Stall UI 可视化与快捷解卡', () => {
  it.each([
    {
      level: 'warn' as ChatStallLevel,
      tool: 'run_command: pnpm test',
      expectCritical: false,
      expectDetail: '等待工具：run_command: pnpm test',
    },
    {
      level: 'critical' as ChatStallLevel,
      tool: undefined,
      expectCritical: true,
      expectDetail: '等待模型响应',
    },
  ])(
    'SessionStatusIcon 在 running + stallLevel=$level 时渲染区分化警告态与完整 tooltip',
    ({ level, tool, expectCritical, expectDetail }) => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-12-18T10:12:00.000Z'))
      const chat = {
        turnState: 'running' as const,
        pendingApprovals: 0,
        stallLevel: level,
        lastActivityAt: '2026-12-18T10:04:00.000Z',
        ...(tool === undefined ? {} : { activeToolSummary: tool }),
      }

      expect(sessionStatusOf(chat)).toBe('stalled')
      const detail = sessionStatusDetail(chat)
      expect(detail).toBe(`疑似卡死 · 已静默 8 分钟（${expectDetail}）`)

      const { container } = render(<SessionStatusIcon chat={chat} />)
      const badge = container.querySelector('.sst.stalled')
      expect(badge).not.toBeNull()
      expect(badge?.classList.contains('critical')).toBe(expectCritical)
      expect(badge?.getAttribute('title')).toBe(detail)
      expect(container.querySelector('.sst.run')).toBeNull()
    },
  )

  it('SessionStatusIcon 保持 pendingApprovals 优先级高于 stalled，且非 running 不误报 stalled', () => {
    const waiting = {
      turnState: 'running' as const,
      pendingApprovals: 1,
      stallLevel: 'critical' as const,
    }
    expect(sessionStatusOf(waiting)).toBe('waiting')

    const idleWithStaleField = {
      turnState: 'idle' as const,
      pendingApprovals: 0,
      stallLevel: 'warn' as const,
    }
    expect(sessionStatusOf(idleWithStaleField)).toBe('ready')
  })

  it('StallAlertBanner 展示静默时长与挂起工具，并支持静音、停止与重启引擎二次确认交互', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-18T10:15:00.000Z'))

    const onMute = vi.fn()
    const onStop = vi.fn()
    const onRestartEngine = vi.fn()
    const control: ChatStallControl = {
      summary: {
        turnState: 'running',
        stallLevel: 'warn',
        lastActivityAt: '2026-12-18T10:06:00.000Z',
        activeToolSummary: 'bash: npm run build',
      },
      onMute,
      onStop,
      onRestartEngine,
    }

    render(<StallAlertBanner control={control} offline={false} />)
    const banner = screen.getByTestId('chat-stall-banner')
    expect(banner.textContent).toContain('疑似卡死 · 已静默 9 分钟')
    expect(banner.textContent).toContain('等待工具：bash: npm run build')

    fireEvent.click(screen.getByTestId('stall-action-mute'))
    expect(onMute).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('stall-action-stop'))
    expect(onStop).toHaveBeenCalledTimes(1)

    // 重启引擎需先经过轻量二次确认
    fireEvent.click(screen.getByTestId('stall-action-restart'))
    expect(onRestartEngine).not.toHaveBeenCalled()
    expect(screen.getByTestId('stall-restart-confirm')).toBeTruthy()

    // 取消不触发重启
    fireEvent.click(screen.getByTestId('stall-action-restart-cancel'))
    expect(onRestartEngine).not.toHaveBeenCalled()
    expect(screen.queryByTestId('stall-restart-confirm')).toBeNull()

    // 再次点击并确认触发重启
    fireEvent.click(screen.getByTestId('stall-action-restart'))
    fireEvent.click(screen.getByTestId('stall-action-restart-confirm'))
    expect(onRestartEngine).toHaveBeenCalledTimes(1)
  })

  it('ChatViewBanners 在已静音当前轮或进入子会话视图时隐藏疑似卡死横幅', () => {
    const baseControl: ChatStallControl = {
      summary: {
        turnState: 'running',
        stallLevel: 'critical',
        lastActivityAt: '2026-12-18T10:00:00.000Z',
        stallMutedTurnId: 't42',
      },
      onMute: vi.fn(),
      onStop: vi.fn(),
      onRestartEngine: vi.fn(),
    }

    const { rerender } = render(
      <ChatViewBanners
        connectionOpen
        deviceOnline
        reconcile={false}
        offline={false}
        inChildView={false}
        stallControl={baseControl}
      />,
    )
    expect(screen.queryByTestId('chat-stall-banner')).toBeNull()

    rerender(
      <ChatViewBanners
        connectionOpen
        deviceOnline
        reconcile={false}
        offline={false}
        inChildView
        childTitle="子代理"
        stallControl={{
          ...baseControl,
          summary: {
            turnState: 'running',
            stallLevel: 'critical',
            lastActivityAt: '2026-12-18T10:00:00.000Z',
          },
        }}
      />,
    )
    expect(screen.queryByTestId('chat-stall-banner')).toBeNull()
  })

  it('HostControlPanel 为本地与跨设备(ivo-wsl)疑似卡死任务卡片渲染「已静默 Xm」警告徽章', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-18T10:20:00.000Z'))

    const tasks: HostAgentTaskDigest[] = [
      {
        chatId: 'remote-stalled-1',
        title: '远端 WSL 编译卡死任务',
        engine: 'claude',
        projectPath: '/home/dev/app',
        turnState: 'running',
        stallLevel: 'critical',
        lastActivityAt: '2026-12-18T10:03:00.000Z',
        activeToolSummary: 'bash: cargo build',
        updatedAt: '2026-12-18T10:03:00.000Z',
        isRemote: true,
        deviceId: 'dev-ivo-wsl',
        deviceHostname: 'ivo-wsl',
      },
      {
        chatId: 'local-healthy-1',
        title: '正常执行中的本地任务',
        engine: 'agy',
        projectPath: '/home/dev/starhive',
        turnState: 'running',
        stallLevel: 'none',
        lastActivityAt: '2026-12-18T10:19:40.000Z',
        updatedAt: '2026-12-18T10:19:40.000Z',
      },
    ]

    render(
      <HostControlPanel
        tasks={tasks}
        decisions={[]}
        activeCanvasId=""
        disabled={false}
        onFocusDecision={vi.fn()}
        onPreviewTask={vi.fn()}
        onEnterTask={vi.fn()}
      />,
    )

    const stalledBadge = screen.getByTestId('host-control-task-running-stalled-remote-stalled-1')
    expect(stalledBadge.textContent).toBe('已静默 17m')
    expect(stalledBadge.getAttribute('title')).toBe(
      '疑似卡死 · 已静默 17 分钟（等待工具：bash: cargo build）',
    )
    expect(screen.getByTestId('host-control-task-remote-remote-stalled-1').textContent).toContain('[ivo-wsl]')
    expect(screen.queryByTestId('host-control-task-running-stalled-local-healthy-1')).toBeNull()
  })

  it('stallFormat 边界计算与文案格式化', () => {
    const now = Date.parse('2026-12-18T10:10:00.000Z')
    expect(computeSilentMinutes({ lastActivityAt: '2026-12-18T10:09:50.000Z' }, now)).toBe(1)
    expect(computeSilentMinutes({}, now)).toBeUndefined()
    expect(formatStallBadgeLabel({}, now)).toBe('疑似卡死')
    expect(formatStallTooltip({}, now)).toBe('疑似卡死（等待模型响应）')
  })
})
