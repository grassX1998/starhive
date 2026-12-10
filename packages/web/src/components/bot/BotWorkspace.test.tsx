import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import {
  STARHIVE_BOT_ID,
  type BotDefinition,
  type BotTagsRecord,
  type HostAgentSummary,
  type HostAgentTranscriptEntry,
  type Project,
} from '@starhive/protocol'

import type { ConnectionEvent } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { makeDevice } from '../../test/fixtures'
import { BotEditorModal } from './BotEditorModal'
import { BotRightDrawer } from './BotRightDrawer'
import { BotWorkspace } from './BotWorkspace'

function makeScenarioBot(overrides: Partial<BotDefinition> = {}): BotDefinition {
  return {
    id: 'bot:scn_proxy',
    kind: 'scenario',
    name: 'Proxy Ops',
    avatar: '🧭',
    description: '跨境代理与证书巡检',
    personaPrompt: '',
    scope: { mode: 'scoped', deviceIds: ['hk-gw'], tags: ['domain:proxy'] },
    hostDeviceId: 'hk-gw',
    attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  }
}

describe('Scenario Bot UI 组件（BotEditorModal & BotRightDrawer）', () => {
  const emptyTags: BotTagsRecord = { version: 1, deviceTags: {}, projectTags: {} }

  it('BotEditorModal 支持选择宿主、检测领地重叠并展示宿主迁移提示', async () => {
    const dRoot = makeDevice({ deviceId: 'root-node', hostname: 'root-box', status: 'online' })
    const dWsl = makeDevice({ deviceId: 'ivo-wsl', hostname: 'ivo-wsl', status: 'online' })
    const dNas = makeDevice({ deviceId: 'nas', hostname: 'nas-box', status: 'online' })
    const existingNas = makeScenarioBot({
      id: 'bot:scn_nas',
      name: 'NAS 管家',
      hostDeviceId: 'nas',
      scope: { mode: 'scoped', deviceIds: ['nas'] },
    })
    const editingProxy = makeScenarioBot({
      id: 'bot:scn_proxy',
      name: 'Proxy Ops',
      hostDeviceId: 'ivo-wsl',
      scope: { mode: 'scoped', deviceIds: ['ivo-wsl'] },
    })
    const onSubmit = vi.fn(async () => undefined)
    const onClose = vi.fn()

    render(
      <BotEditorModal
        editing={editingProxy}
        allBots={[existingNas, editingProxy]}
        tags={emptyTags}
        devices={[dRoot, dWsl, dNas]}
        projects={[]}
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    )

    // 勾选 nas 设备触发领地重叠提示
    expect(screen.queryByTestId('bot-editor-overlap-warning')).toBeNull()
    fireEvent.click(screen.getByTestId('bot-editor-device-nas'))
    expect(screen.getByTestId('bot-editor-overlap-warning')).toHaveTextContent('NAS 管家')

    // 切换宿主设备触发宿主迁移提示
    expect(screen.queryByTestId('bot-editor-migration-hint')).toBeNull()
    fireEvent.change(screen.getByTestId('bot-editor-host-select'), { target: { value: 'root-node' } })
    expect(screen.getByTestId('bot-editor-migration-hint')).toBeInTheDocument()

    // 提交保存
    fireEvent.click(screen.getByTestId('bot-editor-submit-btn'))
    await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'bot:scn_proxy',
        hostDeviceId: 'root-node',
        scope: expect.objectContaining({ deviceIds: ['ivo-wsl', 'nas'] }),
      }),
    )
  })

  it('BotRightDrawer 展示活跃任务一键下钻、同领地协作提示及领地与记忆 Tab', () => {
    const dGw = makeDevice({ deviceId: 'hk-gw', hostname: 'hk-gw', status: 'online' })
    const proxyBot = makeScenarioBot()
    const nasBot = makeScenarioBot({
      id: 'bot:scn_nas',
      name: 'NAS 管家',
      hostDeviceId: 'hk-gw',
      scope: { mode: 'scoped', deviceIds: ['hk-gw'] },
    })
    const proj: Project = { deviceId: 'hk-gw', path: '/srv/caddy', addedAt: '2026-12-01T00:00:00Z' }
    const onEnterTask = vi.fn()
    const onTabChange = vi.fn()

    render(
      <BotRightDrawer
        bot={proxyBot}
        allBots={[proxyBot, nasBot]}
        tags={emptyTags}
        devices={[dGw]}
        projects={[proj]}
        hostOffline={false}
        activeTab="tasks"
        onTabChange={onTabChange}
        onClose={vi.fn()}
        board={{
          generatedAt: '2026-12-09T09:00:00Z',
          scope: { kind: 'device' },
          activeTasks: [
            {
              chatId: 't-cert',
              title: '检查 jp-gw TLS 证书',
              engine: 'codex',
              projectPath: '/srv/caddy',
              deviceId: 'hk-gw',
              turnState: 'running',
              updatedAt: '2026-12-09T09:00:00Z',
            },
          ],
          pendingDecisions: [],
          pendingProposalsCount: 0,
          enabledCronsCount: 0,
        }}
        crons={[]}
        recentRuns={[]}
        memoryDraft=""
        onMemoryDraftChange={vi.fn()}
        onSaveMemory={vi.fn(async () => true)}
        onCompressNow={vi.fn(async () => undefined)}
        onEnterTask={onEnterTask}
        onUpsertCron={vi.fn(async () => true)}
        onToggleCron={vi.fn(async () => true)}
        onDeleteCron={vi.fn(async () => true)}
        onRunCronNow={vi.fn(async () => true)}
        busyAction={false}
      />,
    )

    expect(screen.getByTestId('bot-drawer-task-t-cert')).toHaveTextContent('检查 jp-gw TLS 证书')
    expect(screen.getByTestId('bot-overlap-hint')).toHaveTextContent('NAS 管家')

    fireEvent.click(screen.getByTestId('bot-enter-task-t-cert'))
    expect(onEnterTask).toHaveBeenCalledWith('t-cert', '/srv/caddy', 'hk-gw')

    fireEvent.click(screen.getByTestId('bot-drawer-tab-scope'))
    expect(onTabChange).toHaveBeenCalledWith('scope')
  })

  it('BotWorkspace 在底层 subscribe/summary_updated 返回 device:self 时仍能实时渲染新消息与流式回复', async () => {
    const rootDevice = makeDevice({ deviceId: 'root-node', hostname: 'root-box', status: 'online' })
    const starhiveBot = makeScenarioBot({
      id: STARHIVE_BOT_ID,
      kind: 'starhive',
      name: 'Starhive',
      avatar: '✦',
      hostDeviceId: 'root-node',
      scope: { mode: 'cluster' },
    })

    const listeners = new Set<(ev: ConnectionEvent) => void>()
    const emit = (ev: ConnectionEvent): void => {
      for (const fn of listeners) fn(ev)
    }

    const legacySummary = (turnState: HostAgentSummary['turnState'] = 'idle'): HostAgentSummary => ({
      hostId: 'device:self',
      scope: { kind: 'device' },
      title: 'root-box · Host Agent',
      turnState,
      modelSelection: {},
      activeTasksCount: 0,
      pendingDecisionsCount: 0,
      pendingProposalsCount: 0,
      enabledCronsCount: 0,
      compression: {
        estimatedTokens: 200,
        softBudgetTokens: 14000,
        hardBudgetTokens: 24000,
        compressedSpans: 0,
        prunedToolResults: 0,
        archiveDigestCount: 0,
        memoryBytes: 0,
      },
      lastSeq: 1,
      updatedAt: '2026-12-10T05:00:00.000Z',
    })

    const initialEntries: HostAgentTranscriptEntry[] = [
      { seq: 1, at: '2026-12-10T05:00:00.000Z', kind: 'assistant', text: '上一条历史回复', origin: 'user' },
    ]

    const board = {
      generatedAt: '2026-12-10T05:00:00.000Z',
      scope: { kind: 'device' as const },
      activeTasks: [],
      pendingDecisions: [],
      pendingTaskConfirmations: [],
      pendingProposalsCount: 0,
      enabledCronsCount: 0,
    }

    const botClient = {
      listSummaries: vi.fn(async () => ({ summaries: { [STARHIVE_BOT_ID]: legacySummary() }, offlineBotIds: [] })),
      get: vi.fn(async () => ({
        summary: legacySummary(),
        board,
        memory: '',
        projectMemories: {},
        models: [],
      })),
      configure: vi.fn(async () => ({ summary: legacySummary() })),
      subscribe: vi.fn(async () => ({
        hostId: 'device:self',
        summary: legacySummary(),
        board,
        entries: initialEntries,
        hasMore: false,
        queue: [],
      })),
      unsubscribe: vi.fn(async () => ({})),
      history: vi.fn(async () => ({ hostId: 'device:self', entries: [], hasMore: false })),
      send: vi.fn(async (_botId: string, text: string) => {
        emit({
          type: 'bot-event',
          botId: STARHIVE_BOT_ID,
          hostDeviceId: 'root-node',
          event: {
            type: 'entry_appended',
            entry: { seq: 2, at: '2026-12-10T05:01:00.000Z', kind: 'user', text },
          },
        })
        emit({
          type: 'bot-event',
          botId: STARHIVE_BOT_ID,
          hostDeviceId: 'root-node',
          event: { type: 'turn_start', origin: 'user' },
        })
        return { hostId: 'device:self', acceptedSeq: 2 }
      }),
      listProposals: vi.fn(async () => ({ proposals: [] })),
      listCrons: vi.fn(async () => ({ jobs: [], recentRuns: [] })),
      listFlows: vi.fn(async () => ({ flows: [], recentRuns: [] })),
    }

    const connection = {
      bot: botClient,
      subscribe: (listener: (ev: ConnectionEvent) => void) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    } as unknown as UiConnection

    render(
      <BotWorkspace
        bot={starhiveBot}
        allBots={[starhiveBot]}
        tags={emptyTags}
        devices={[rootDevice]}
        projects={[]}
        connection={connection}
        connectionOpen
        canWrite
        sidebarVisible
        onShowSidebar={vi.fn()}
        onOpenUpdates={vi.fn()}
        onToast={vi.fn()}
      />,
    )

    const messagesEl = await screen.findByTestId('host-agent-messages')
    await waitFor(() => expect(messagesEl).toHaveTextContent('上一条历史回复'))

    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: '帮我检查一下当前集群状态' } })
    fireEvent.click(screen.getByRole('button', { name: '发送' }))

    // 1. 新发送的用户消息应立即渲染，且进入运行态
    await waitFor(() => expect(messagesEl).toHaveTextContent('帮我检查一下当前集群状态'))
    expect(botClient.send).toHaveBeenCalledWith(STARHIVE_BOT_ID, '帮我检查一下当前集群状态', undefined, undefined, undefined)

    // 2. 即使中途收到携带 device:self 的 summary_updated，后续流式增量与最终回复仍正常渲染
    act(() => {
      emit({
        type: 'bot-event',
        botId: STARHIVE_BOT_ID,
        hostDeviceId: 'root-node',
        event: { type: 'summary_updated', summary: legacySummary('running') },
      })
      emit({
        type: 'bot-event',
        botId: STARHIVE_BOT_ID,
        hostDeviceId: 'root-node',
        event: { type: 'text_delta', delta: '正在汇总节点状态…' },
      })
    })
    await waitFor(() => expect(messagesEl).toHaveTextContent('正在汇总节点状态…'))

    act(() => {
      emit({
        type: 'bot-event',
        botId: STARHIVE_BOT_ID,
        hostDeviceId: 'root-node',
        event: {
          type: 'entry_appended',
          entry: {
            seq: 3,
            at: '2026-12-10T05:01:05.000Z',
            kind: 'assistant',
            text: '集群全部节点运行正常。',
            origin: 'user',
          },
        },
      })
      emit({
        type: 'bot-event',
        botId: STARHIVE_BOT_ID,
        hostDeviceId: 'root-node',
        event: { type: 'turn_end', aborted: false },
      })
    })
    await waitFor(() => expect(messagesEl).toHaveTextContent('集群全部节点运行正常。'))
  })
})
