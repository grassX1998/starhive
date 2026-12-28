import type { HostAgentStopKind, HostAgentTranscriptEntry } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { HostAgentMessageList } from './HostAgentMessageList'
import { formatUsageBadge } from './HostAgentStopBanner'

afterEach(() => {
  cleanup()
})

describe('formatUsageBadge 多步统计呈现', () => {
  it('单步仅展示输入输出与缓存命中率', () => {
    const badge = formatUsageBadge({
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadTokens: 800,
      steps: 1,
      lastInputTokens: 2000,
    })
    expect(badge?.label).toBe('↑1.2k ↓300 · 缓存 40%')
  })

  it('多步展示累计消耗、步数、末步上下文、耗时与缓存命中率', () => {
    const badge = formatUsageBadge({
      inputTokens: 120_000,
      outputTokens: 2_500,
      cacheReadTokens: 80_000,
      steps: 6,
      lastInputTokens: 34_200,
      durationMs: 135_000,
    })
    expect(badge?.label).toBe('↑120k ↓2.5k · 6 步 · 末步上下文 34.2k · 2m 15s · 缓存 40%')
    expect(badge?.title).toContain('本轮共 6 步')
    expect(badge?.title).toContain('34,200')
    expect(badge?.title).toContain('耗时 2m 15s')
  })
})

describe('HostAgentMessageList 非 normal 收尾提示条与继续按钮', () => {
  it.each([
    ['max_steps', '最大工具步数上限', undefined],
    ['budget_exceeded', '已达本轮最大耗时预算（5m 2s / 5m）', '已达本轮最大耗时预算（5m 2s / 5m）'],
    ['loop_broken', '重复工具调用、停滞空转或连续工具报错', undefined],
    ['max_tokens', '单次输出长度上限', undefined],
    ['empty_fallback', '未返回有效正文', undefined],
  ] as const)(
    '展示 stopKind=%s 提示条、步数/耗时统计并触发继续回调',
    (stopKind: HostAgentStopKind, expectedText, stopDetail) => {
      const onContinueTurn = vi.fn()
      const entries: HostAgentTranscriptEntry[] = [
        {
          seq: 1,
          at: '2026-04-20T10:00:00.000Z',
          kind: 'assistant',
          text: '阶段性内容',
          origin: 'user',
          stopKind,
          ...(stopDetail !== undefined ? { stopDetail } : {}),
          usage: {
            inputTokens: 48_000,
            outputTokens: 1_200,
            steps: 4,
            lastInputTokens: 16_000,
            durationMs: 42_000,
          },
        },
      ]

      render(
        <HostAgentMessageList
          title="Host Agent"
          scopeKind="device"
          online
          deviceId="self"
          unsupported={false}
          loading={false}
          errorMsg={null}
          hasMore={false}
          loadingOlder={false}
          entries={entries}
          isRunning={false}
          ready
          streamingText=""
          streamingReasoning=""
          liveTools={[]}
          olderSentinelRef={createRef<HTMLDivElement>()}
          onTriggerLoadOlder={vi.fn()}
          onContinueTurn={onContinueTurn}
        />,
      )

      const banner = screen.getByTestId('host-agent-stop-banner')
      expect(banner.getAttribute('data-stop-kind')).toBe(stopKind)
      expect(banner.textContent).toContain(expectedText)
      expect(screen.getByTestId('host-agent-stop-meta').textContent).toBe('4 步 · 42s')
      expect(screen.getByTestId('host-usage-1').textContent).toContain('4 步')
      expect(screen.getByTestId('host-usage-1').textContent).toContain('末步上下文 16.0k')

      fireEvent.click(screen.getByTestId('host-agent-continue-btn'))
      expect(onContinueTurn).toHaveBeenCalledWith(stopKind, 1)
    },
  )
})
