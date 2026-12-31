import type {
  BotDefinition,
  TelemetryFindingInboxItem,
} from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { makeDevice } from '../../../test/fixtures'
import { BotEditorModal } from '../BotEditorModal'
import { BotTelemetryObservationsCard } from './BotTelemetryObservationsCard'
import { useBotTelemetry, type BotTelemetryConnection } from './useBotTelemetry'

afterEach(() => {
  cleanup()
})

function makeItem(
  overrides: Partial<TelemetryFindingInboxItem> = {},
  options?: { untrusted?: boolean },
): TelemetryFindingInboxItem {
  const untrusted = options?.untrusted ?? true
  return {
    fingerprint: 'engine_adapter:retry_storm:codex',
    botId: 'bot:scn_platform',
    domain: 'platform_engine',
    category: 'engine_adapter',
    signalKind: 'retry_storm',
    targetKey: 'codex',
    severity: 'medium',
    score: 28,
    occurrenceCount: 3,
    sourceDevices: ['dev-edge-1', 'dev-root'],
    evidenceRefs: ['chat-a', 'chat-b'],
    projectPaths: ['/srv/app'],
    details: ['codex 适配器连续重试超时'],
    snippets: ['[untrusted] retry count=4'],
    sourceTrust: untrusted ? 'untrusted' : 'trusted',
    ...(untrusted ? { taintSources: ['telemetry:untrusted_peer:dev-edge-1'] } : {}),
    firstSeenAt: '2026-12-17T09:00:00Z',
    lastSeenAt: '2026-12-17T10:00:00Z',
    ...overrides,
  }
}

describe('BotTelemetryObservationsCard & useBotTelemetry', () => {
  const devices = [
    makeDevice({ deviceId: 'dev-root', hostname: 'root-box', status: 'online' }),
    makeDevice({ deviceId: 'dev-edge-1', hostname: 'edge-node', status: 'online' }),
  ]

  it('无观测数据且无错误时静默折叠，不渲染卡片', () => {
    const { container } = render(
      <BotTelemetryObservationsCard
        items={[]}
        devices={devices}
        canWrite={true}
        offline={false}
        onPromoteToPlan={vi.fn().mockResolvedValue(null)}
        onDismiss={vi.fn().mockResolvedValue(null)}
      />,
    )
    expect(container.firstChild).toBeNull()
    expect(screen.queryByTestId('bot-telemetry-observations-card')).toBeNull()
  })

  it('完整渲染指纹、类别、严重度、命中次数、来源设备、T2 untrusted 徽标与脱敏证据', () => {
    const item = makeItem()
    render(
      <BotTelemetryObservationsCard
        items={[item]}
        devices={devices}
        canWrite={true}
        offline={false}
        onPromoteToPlan={vi.fn().mockResolvedValue(null)}
        onDismiss={vi.fn().mockResolvedValue(null)}
      />,
    )

    expect(screen.getByTestId('bot-telemetry-observations-card')).toBeInTheDocument()
    expect(screen.getByTestId('telemetry-observations-count')).toHaveTextContent('1 条待分诊')
    expect(screen.getByTestId('telemetry-item-fingerprint')).toHaveTextContent(item.fingerprint)
    expect(screen.getByTestId('telemetry-item-severity')).toHaveTextContent('中危 (medium)')
    expect(screen.getByTestId('telemetry-item-category')).toHaveTextContent('引擎适配 · 平台与引擎')
    expect(screen.getByTestId('telemetry-item-count')).toHaveTextContent('累计 3 次')
    expect(screen.getByTestId('telemetry-item-t2-badge')).toHaveTextContent('untrusted')
    expect(screen.getByTestId('telemetry-item-devices')).toHaveTextContent('edge-node')
    expect(screen.getByTestId('telemetry-item-devices')).toHaveTextContent('root-box')
    expect(screen.getByTestId('telemetry-item-evidence')).toHaveTextContent('codex 适配器连续重试超时')
  })

  it('通过 useBotTelemetry 执行升级 Plan Task 与永久忽略并实时刷新列表与状态板', async () => {
    const itemPromote = makeItem(
      { fingerprint: 'engine_adapter:error_or_crash:agy' },
      { untrusted: false },
    )
    const itemDismiss = makeItem({ fingerprint: 'engine_adapter:retry_storm:codex' })
    let serverItems: TelemetryFindingInboxItem[] = [itemPromote, itemDismiss]

    const list = vi.fn(async () => ({
      items: serverItems,
      updatedAt: '2026-12-17T10:05:00Z',
    }))
    const promoteToPlan = vi.fn(async (_botId: string, input: { fingerprint: string }) => {
      serverItems = serverItems.filter(i => i.fingerprint !== input.fingerprint)
      return {
        item: { ...itemPromote, promotedChatId: 'chat-plan-1', promotedAt: '2026-12-17T10:06:00Z' },
        chatId: 'chat-plan-1',
        reused: false,
        projectPath: '/srv/starhive',
      }
    })
    const dismiss = vi.fn(async (_botId: string, input: { fingerprint: string }) => {
      serverItems = serverItems.filter(i => i.fingerprint !== input.fingerprint)
      return { dismissed: true, fingerprint: input.fingerprint }
    })

    const connection: BotTelemetryConnection = {
      bot: {
        telemetry: { list, promoteToPlan, dismiss },
      },
    }
    const onBoardMutated = vi.fn()
    const onToast = vi.fn()

    function Harness() {
      const state = useBotTelemetry(connection, 'bot:scn_platform', true, {
        onBoardMutated,
        onToast,
      })
      return (
        <BotTelemetryObservationsCard
          items={state.items}
          devices={devices}
          loading={state.loading}
          error={state.error}
          busyFingerprints={state.busyFingerprints}
          canWrite={true}
          offline={false}
          onClearError={state.clearError}
          onRefresh={() => void state.refresh()}
          onPromoteToPlan={state.promoteToPlan}
          onDismiss={state.dismiss}
        />
      )
    }

    render(<Harness />)

    await waitFor(() => {
      expect(screen.getByTestId('telemetry-observations-count')).toHaveTextContent('2 条待分诊')
    })

    fireEvent.click(screen.getByTestId(`telemetry-promote-btn-${itemPromote.fingerprint}`))
    await waitFor(() => {
      expect(promoteToPlan).toHaveBeenCalledWith('bot:scn_platform', {
        fingerprint: itemPromote.fingerprint,
      })
      expect(screen.queryByTestId(`telemetry-item-${itemPromote.fingerprint}`)).toBeNull()
    })
    expect(onBoardMutated).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId(`telemetry-dismiss-btn-${itemDismiss.fingerprint}`))
    await waitFor(() => {
      expect(dismiss).toHaveBeenCalledWith('bot:scn_platform', {
        fingerprint: itemDismiss.fingerprint,
      })
      expect(screen.queryByTestId('bot-telemetry-observations-card')).toBeNull()
    })
    expect(onBoardMutated).toHaveBeenCalledTimes(2)
  })

  it('useBotTelemetry 在 WS state:open 重连与切回前台 visibilitychange(5s 节流) 时自动补拉', async () => {
    const listeners = new Set<(ev: import('../../../conn/types').ConnectionEvent) => void>()
    const list = vi.fn(async () => ({ items: [], updatedAt: '2026-12-17T10:05:00Z' }))
    const connection: BotTelemetryConnection = {
      bot: {
        telemetry: {
          list,
          promoteToPlan: vi.fn(),
          dismiss: vi.fn(),
        },
      },
      subscribe: fn => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    }

    function SyncHarness() {
      useBotTelemetry(connection, 'bot:scn_platform', true)
      return <div />
    }

    render(<SyncHarness />)
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1))

    // WS 重连触发补拉
    for (const fn of listeners) fn({ type: 'state', state: 'open' })
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2))

    // visibilitychange 切回前台触发补拉，5s 内连续触发被节流为 1 次
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
    document.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() => expect(list).toHaveBeenCalledTimes(3))
  })
})

describe('BotEditorModal telemetrySubscriptions 配置', () => {
  const devices = [makeDevice({ deviceId: 'dev-root', hostname: 'root-box', status: 'online' })]

  it('创建与编辑 Bot 时支持回显、勾选与清空 telemetrySubscriptions', async () => {
    const existing: BotDefinition = {
      id: 'bot:scn_ops',
      kind: 'scenario',
      name: '运维观测助手',
      description: '负责运维告警',
      personaPrompt: '',
      hostDeviceId: 'dev-root',
      attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
      telemetrySubscriptions: ['infra_ops'],
      createdAt: 1,
      updatedAt: 1,
    }
    const onSubmit = vi.fn(async () => undefined)
    const onClose = vi.fn()

    render(
      <BotEditorModal
        editing={existing}
        allBots={[existing]}
        devices={devices}
        projects={[]}
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    )

    const platformBox = screen.getByTestId('bot-editor-telemetry-platform_engine') as HTMLInputElement
    const infraBox = screen.getByTestId('bot-editor-telemetry-infra_ops') as HTMLInputElement
    const projectBox = screen.getByTestId('bot-editor-telemetry-project_domain') as HTMLInputElement

    expect(platformBox.checked).toBe(false)
    expect(infraBox.checked).toBe(true)
    expect(projectBox.checked).toBe(false)

    fireEvent.click(platformBox)
    fireEvent.click(projectBox)
    fireEvent.click(screen.getByTestId('bot-editor-submit-btn'))

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'bot:scn_ops',
        telemetrySubscriptions: ['infra_ops', 'platform_engine', 'project_domain'],
      }),
    )
  })
})
