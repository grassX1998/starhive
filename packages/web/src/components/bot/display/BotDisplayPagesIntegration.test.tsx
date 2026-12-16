import {
  hostBotIdForDevice,
  type BotDefinition,
  type BotTagsRecord,
  type BotUiPageBundle,
  type BotUiPageDefinition,
  type DeviceSummary,
  type HostAgentScope,
  type Project,
} from '@starhive/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ConnectionEvent } from '../../../conn/types'
import type { UiConnection } from '../../../conn/UiConnection'
import { makeDevice } from '../../../test/fixtures'
import { DeviceHostWorkspace } from '../../hostAgent/DeviceHostWorkspace'
import { BotWorkspace } from '../BotWorkspace'

function makeBundle(page: BotUiPageDefinition, rev = 'rev-1'): BotUiPageBundle {
  return {
    page,
    rev,
    entry: page.entry,
    files: [
      {
        path: page.entry,
        mimeType: 'text/html',
        encoding: 'utf8',
        content: `<!DOCTYPE html><html><head></head><body><h1>${page.title}</h1></body></html>`,
        sizeBytes: 80,
      },
    ],
    totalBytes: 80,
  }
}

function extractChannelToken(iframe: HTMLIFrameElement): string {
  const srcDoc = iframe.getAttribute('srcdoc') ?? ''
  const match = srcDoc.match(/const TOKEN = "([0-9a-f]+)"/)
  if (match === null || match[1] === undefined) {
    throw new Error('channelToken not found in iframe srcdoc')
  }
  return match[1]
}

function dispatchIframeMessage(iframe: HTMLIFrameElement, payload: Record<string, unknown>): void {
  const win = iframe.contentWindow
  if (win === null) throw new Error('iframe.contentWindow is null')
  window.dispatchEvent(
    new MessageEvent('message', {
      source: win,
      data: { ...payload, channelToken: extractChannelToken(iframe) },
    }),
  )
}

function createIntegrationConnection(options: {
  pages: BotUiPageDefinition[]
  dataMap?: Record<string, { content: string; json?: unknown }>
  botId: string
  deviceId: string
  flowId?: string
  cronId?: string
}) {
  const listeners = new Set<(ev: ConnectionEvent) => void>()
  let currentPages = [...options.pages]
  const dataStore = new Map<string, { content: string; json?: unknown }>(
    Object.entries(options.dataMap ?? {}),
  )

  const ui = {
    listPages: vi.fn(async (_botId: string) => ({
      schemaVersion: 1 as const,
      rev: 'rev-head',
      lastKnownGoodCommit: 'aaaa1111bbbb2222',
      pages: currentPages,
    })),
    readPageBundle: vi.fn(async (_botId: string, pageId: string) => {
      const page = currentPages.find(p => p.id === pageId)
      if (page === undefined) throw new Error(`page not found: ${pageId}`)
      return { bundle: makeBundle(page, `rev-${pageId}`) }
    }),
    readData: vi.fn(async (_botId: string, key: string) => {
      const entry = dataStore.get(key)
      if (entry === undefined) throw new Error(`data not found: ${key}`)
      return {
        key,
        ext: '.json' as const,
        content: entry.content,
        ...(entry.json !== undefined ? { json: entry.json } : {}),
        sizeBytes: entry.content.length,
        updatedAt: '2026-12-16T10:00:00.000Z',
      }
    }),
    listProjectFiles: vi.fn(async (_botId: string, projectPath: string, dir?: string) => ({
      projectPath,
      dir: dir ?? '',
      entries: [{ name: 'README.md', path: 'README.md', kind: 'file' as const, sizeBytes: 12 }],
      truncated: false,
    })),
    readProjectFile: vi.fn(async (_botId: string, projectPath: string, filePath: string) => ({
      projectPath,
      filePath,
      content: '# Hello',
      sizeBytes: 7,
      updatedAt: '2026-12-16T10:00:00.000Z',
    })),
    history: vi.fn(async () => ({
      entries: [
        {
          commit: 'cccc3333dddd4444',
          message: 'feat(ui): add dash',
          at: '2026-12-16T10:00:00.000Z',
          isLastKnownGood: false,
        },
        {
          commit: 'aaaa1111bbbb2222',
          message: 'feat(ui): initial healthy',
          at: '2026-12-16T09:00:00.000Z',
          isLastKnownGood: true,
        },
      ],
      lastKnownGoodCommit: 'aaaa1111bbbb2222',
    })),
    rollback: vi.fn(async () => ({
      commit: 'eeee5555ffff6666',
      targetCommit: 'aaaa1111bbbb2222',
      rev: 'rev-rolled-back',
    })),
    deletePage: vi.fn(async (_botId: string, pageId: string) => {
      currentPages = currentPages.filter(p => p.id !== pageId)
      return {
        deleted: true,
        pageId,
        commit: 'ffff777788889999',
        rev: 'rev-after-delete',
      }
    }),
  }

  const makeSummary = (scope: HostAgentScope) => ({
    hostId: options.botId,
    scope,
    title: 'Bot Host',
    turnState: 'idle' as const,
    modelSelection: {},
    activeTasksCount: 1,
    pendingDecisionsCount: 0,
    enabledCronsCount: options.cronId !== undefined ? 1 : 0,
    lastSeq: 0,
    updatedAt: '2026-12-16T10:00:00.000Z',
  })

  const makeBoard = (scope: HostAgentScope) => ({
    generatedAt: '2026-12-16T10:00:00.000Z',
    scope,
    activeTasks: [
      {
        chatId: 'task-42',
        title: '巡检证书',
        engine: 'codex' as const,
        projectPath: '/srv/app',
        deviceId: options.deviceId,
        turnState: 'running' as const,
        updatedAt: '2026-12-16T10:00:00.000Z',
        orchestrator: {
          deviceId: options.deviceId,
          hostId: options.botId,
          botId: options.botId,
          botName: 'Proxy Ops',
          boundAt: '2026-12-16T09:50:00.000Z',
        },
      },
    ],
    pendingDecisions: [],
    pendingTaskConfirmations: [],
    enabledCronsCount: options.cronId !== undefined ? 1 : 0,
  })

  const bot = {
    ui,
    subscribe: vi.fn(async () => ({
      hostId: options.botId,
      summary: makeSummary({ kind: 'device' }),
      board: makeBoard({ kind: 'device' }),
      entries: [],
      hasMore: false,
    })),
    unsubscribe: vi.fn(async () => ({})),
    get: vi.fn(async () => ({
      summary: makeSummary({ kind: 'device' }),
      board: makeBoard({ kind: 'device' }),
      memory: '记住优先检查证书有效期',
      projectMemories: {},
      models: [],
    })),
    listCrons: vi.fn(async () => ({ jobs: [], recentRuns: [] })),
    listTriggers: vi.fn(async () => ({ triggers: [], recentRuns: [], taskMeta: {} })),
    listFlows: vi.fn(async () => ({
      flows:
        options.flowId !== undefined
          ? [
              {
                id: options.flowId,
                botId: options.botId,
                version: 1,
                name: '每日证书巡检',
                description: '检查证书状态',
                enabled: true,
                trigger: { kind: 'manual' as const },
                steps: [],
                attentionGate: { notifyWhen: 'always' as const },
                silentCount: 0,
                consecutiveFailures: 0,
                updatedAt: 1000,
              },
            ]
          : [],
      recentRuns: [],
    })),
    runFlowNow: vi.fn(async (_botId: string, flowId: string) => ({
      accepted: true,
      run: {
        runId: 'run-1',
        flowId,
        botId: options.botId,
        status: 'running' as const,
        startedAt: 1000,
      },
    })),
    send: vi.fn(async () => ({ hostId: options.botId, acceptedSeq: 1 })),
    abort: vi.fn(async () => ({})),
    compress: vi.fn(async () => ({ compression: undefined })),
  }

  const hostAgent = {
    subscribe: vi.fn(async (_d: string, scope: HostAgentScope) => ({
      hostId: 'device:self',
      summary: makeSummary(scope),
      board: makeBoard(scope),
      entries: [],
      hasMore: false,
    })),
    unsubscribe: vi.fn(async () => ({})),
    get: vi.fn(async (_d: string, scope: HostAgentScope) => ({
      summary: makeSummary(scope),
      board: makeBoard(scope),
      memory: '设备记忆摘要',
      projectMemories: {},
      models: [],
    })),
    listCrons: vi.fn(async () => ({
      jobs:
        options.cronId !== undefined
          ? [
              {
                id: options.cronId,
                name: '设备健康巡检',
                scope: { kind: 'device' as const },
                prompt: 'check health',
                enabled: true,
                trigger: { kind: 'cron' as const, expr: '0 * * * *' },
                consecutiveFailures: 0,
                createdAt: '2026-12-16T00:00:00.000Z',
                updatedAt: '2026-12-16T00:00:00.000Z',
              },
            ]
          : [],
      recentRuns: [],
    })),
    runCronNow: vi.fn(async (_d: string, jobId: string) => ({
      run: {
        runId: 'cron-run-1',
        jobId,
        status: 'running' as const,
        startedAt: '2026-12-16T10:00:00.000Z',
      },
    })),
    listTriggers: vi.fn(async () => ({ triggers: [], recentRuns: [], taskMeta: {} })),
    queueList: vi.fn(async () => ({ queue: [] })),
    send: vi.fn(async () => ({ hostId: 'device:self', acceptedSeq: 1 })),
    abort: vi.fn(async () => ({})),
  }

  const connection = {
    bot,
    hostAgent,
    subscribe: vi.fn((listener: (ev: ConnectionEvent) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }),
    getChatTranscript: vi.fn(async () => ({ entries: [], hasMore: false })),
  } as unknown as UiConnection

  return {
    connection,
    ui,
    bot,
    hostAgent,
    setData: (key: string, json: unknown) => {
      dataStore.set(key, { content: JSON.stringify(json), json })
    },
    emitEvent: (ev: ConnectionEvent) => {
      for (const l of listeners) l(ev)
    },
  }
}

describe('双工作区多页自举全链路集成（BotWorkspace & DeviceHostWorkspace）', () => {
  afterEach(() => {
    cleanup()
  })

  it('BotWorkspace 支持 pinned+order 排序、badgeDataKey 实时更新、LRU 3 页保活、菜单操作与 Bridge 联动', async () => {
    const remoteDevice: DeviceSummary = makeDevice({
      deviceId: 'remote-hk',
      hostname: 'hk-edge',
      status: 'online',
    })
    const remoteBot: BotDefinition = {
      id: 'bot:scn_remote_ops',
      kind: 'scenario',
      name: 'HK Edge Ops',
      avatar: '🧭',
      description: '远端节点运维',
      personaPrompt: '',
      scope: { mode: 'scoped', deviceIds: ['remote-hk'] },
      hostDeviceId: 'remote-hk',
      attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
      createdAt: 1000,
      updatedAt: 2000,
    }
    const emptyTags: BotTagsRecord = { version: 1, deviceTags: {}, projectTags: {} }
    const projects: Project[] = [
      { deviceId: 'remote-hk', path: '/srv/app', addedAt: '2026-12-16T00:00:00.000Z' },
    ]

    const pages: BotUiPageDefinition[] = [
      { id: 'p-norm', title: '常规页', entry: 'index.html', order: 1 },
      { id: 'p-pin', title: '置顶大盘', entry: 'index.html', order: 10, pinned: true, badgeDataKey: 'alerts.json' },
      { id: 'p-three', title: '第三页', entry: 'index.html', order: 2 },
      { id: 'p-four', title: '第四页', entry: 'index.html', order: 3 },
    ]

    const harness = createIntegrationConnection({
      pages,
      dataMap: { 'alerts.json': { content: '{"count":3}', json: { count: 3 } } },
      botId: remoteBot.id,
      deviceId: remoteDevice.deviceId,
      flowId: 'flow-cert',
    })
    const onToast = vi.fn()

    render(
      <BotWorkspace
        bot={remoteBot}
        allBots={[remoteBot]}
        tags={emptyTags}
        devices={[remoteDevice]}
        projects={projects}
        connection={harness.connection}
        connectionOpen
        canWrite
        sidebarVisible
        onShowSidebar={vi.fn()}
        onOpenUpdates={vi.fn()}
        onToast={onToast}
      />,
    )

    // 1. 验证 pinned 置顶排序与 badgeDataKey 角标
    await waitFor(() => expect(screen.getByTestId('bot-display-tab-p-pin')).toBeInTheDocument())
    const tabs = within(screen.getByTestId('bot-display-tab-bar')).getAllByRole('tab')
    expect(tabs.map(t => t.getAttribute('data-testid'))).toEqual([
      'bot-display-tab-overview',
      'bot-display-tab-p-pin',
      'bot-display-tab-p-norm',
      'bot-display-tab-p-three',
      'bot-display-tab-p-four',
    ])
    await waitFor(() =>
      expect(screen.getByTestId('bot-display-tab-badge-p-pin')).toHaveTextContent('3'),
    )

    // ui_data_changed 零重载更新角标
    harness.setData('alerts.json', { count: 7 })
    act(() => {
      harness.emitEvent({
        type: 'bot-event',
        botId: remoteBot.id,
        hostDeviceId: remoteDevice.deviceId,
        event: { type: 'ui_data_changed', keys: ['alerts.json'], at: '2026-12-16T10:01:00.000Z' },
      })
    })
    await waitFor(() =>
      expect(screen.getByTestId('bot-display-tab-badge-p-pin')).toHaveTextContent('7'),
    )

    // 2. 验证 LRU 最多保活 3 个自举页
    fireEvent.click(screen.getByTestId('bot-display-tab-p-pin'))
    await waitFor(() => expect(screen.getByTestId('bot-page-sandbox-p-pin')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('bot-display-tab-p-norm'))
    await waitFor(() => expect(screen.getByTestId('bot-page-sandbox-p-norm')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('bot-display-tab-p-three'))
    await waitFor(() => expect(screen.getByTestId('bot-page-sandbox-p-three')).toBeInTheDocument())

    // 切回概览，3 页均保持挂载（隐藏态）
    fireEvent.click(screen.getByTestId('bot-display-tab-overview'))
    expect(screen.getByTestId('bot-display-page-p-pin')).toHaveAttribute('data-page-hidden', 'true')
    expect(screen.getByTestId('bot-display-page-p-norm')).toHaveAttribute('data-page-hidden', 'true')
    expect(screen.getByTestId('bot-display-page-p-three')).toHaveAttribute('data-page-hidden', 'true')

    // 打开第 4 页后，淘汰最久未用的 p-pin
    fireEvent.click(screen.getByTestId('bot-display-tab-p-four'))
    await waitFor(() => expect(screen.getByTestId('bot-page-sandbox-p-four')).toBeInTheDocument())
    expect(screen.queryByTestId('bot-display-page-p-pin')).toBeNull()
    expect(screen.getByTestId('bot-display-page-p-norm')).toBeInTheDocument()
    expect(screen.getByTestId('bot-display-page-p-three')).toBeInTheDocument()

    // 3. Bridge 联动：prefillChat 仅预填不发、openTask 打开 BotSubtaskModal、requestRunFlow 弹出 BotPageConfirmDialog
    const iframe = screen.getByTitle('第四页') as HTMLIFrameElement
    act(() => {
      dispatchIframeMessage(iframe, {
        type: 'starhive:rpc',
        reqId: 'req-prefill',
        method: 'ui.prefillChat',
        params: { text: '请帮我分析证书到期风险' },
      })
    })
    await waitFor(() => {
      const box = within(screen.getByTestId('bot-chat-pane')).getByRole('textbox') as HTMLTextAreaElement
      expect(box.value).toBe('请帮我分析证书到期风险')
    })
    expect(harness.bot.send).not.toHaveBeenCalled()

    act(() => {
      dispatchIframeMessage(iframe, {
        type: 'starhive:rpc',
        reqId: 'req-open-task',
        method: 'ui.openTask',
        params: { chatId: 'task-42' },
      })
    })
    await waitFor(() => expect(screen.getByTestId('bot-subtask-modal')).toBeInTheDocument())
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('bot-subtask-modal')).toBeNull())

    act(() => {
      dispatchIframeMessage(iframe, {
        type: 'starhive:rpc',
        reqId: 'req-flow-cancel',
        method: 'ui.requestRunFlow',
        params: { flowId: 'flow-cert' },
      })
    })
    const cancelDialog = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[role="dialog"][aria-label="确认执行 Flow"]')
      expect(el).not.toBeNull()
      return el!
    })
    expect(within(cancelDialog).getByText('每日证书巡检')).toBeInTheDocument()
    fireEvent.click(within(cancelDialog).getByText('取消'))
    await waitFor(() =>
      expect(document.querySelector('[role="dialog"][aria-label="确认执行 Flow"]')).toBeNull(),
    )
    expect(harness.bot.runFlowNow).not.toHaveBeenCalled()

    act(() => {
      dispatchIframeMessage(iframe, {
        type: 'starhive:rpc',
        reqId: 'req-flow-ok',
        method: 'ui.requestRunFlow',
        params: { flowId: 'flow-cert' },
      })
    })
    const okDialog = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[role="dialog"][aria-label="确认执行 Flow"]')
      expect(el).not.toBeNull()
      return el!
    })
    fireEvent.click(within(okDialog).getByText('确认执行'))
    await waitFor(() =>
      expect(harness.bot.runFlowNow).toHaveBeenCalledWith(remoteBot.id, 'flow-cert'),
    )

    // 4. [⋮] 菜单：查看历史与回滚 + 删除此页（原生确认弹窗）
    fireEvent.click(screen.getByTestId('bot-display-more-menu-btn'))
    fireEvent.click(screen.getByTestId('bot-display-menu-history'))
    await waitFor(() => expect(screen.getByTestId('bot-page-history-modal')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('bot-page-history-rollback-lkg'))
    await waitFor(() =>
      expect(harness.ui.rollback).toHaveBeenCalledWith(remoteBot.id, { toLastKnownGood: true }),
    )
    const historyDialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="自举页版本历史"]')!
    fireEvent.click(within(historyDialog).getByText('关闭'))

    fireEvent.click(screen.getByTestId('bot-display-more-menu-btn'))
    fireEvent.click(screen.getByTestId('bot-display-menu-delete'))
    await waitFor(() => expect(screen.getByTestId('bot-page-delete-dialog')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('bot-page-delete-confirm-btn'))
    await waitFor(() =>
      expect(harness.ui.deletePage).toHaveBeenCalledWith(remoteBot.id, 'p-four'),
    )
    expect(screen.getByTestId('bot-display-tab-overview')).toHaveAttribute('aria-selected', 'true')
  })

  it('DeviceHostWorkspace 接入 hostBotIdForDevice、原地任务钻取、Cron 执行确认与宿主离线只读降级', async () => {
    const onlineDevice: DeviceSummary = makeDevice({
      deviceId: 'dev-edge',
      hostname: 'edge-box',
      status: 'online',
    })
    const hostBotId = hostBotIdForDevice(onlineDevice.deviceId)
    const projects: Project[] = [
      { deviceId: 'dev-edge', path: '/srv/app', addedAt: '2026-12-16T00:00:00.000Z' },
    ]
    const pages: BotUiPageDefinition[] = [
      { id: 'monitor', title: '主机监控', entry: 'index.html', order: 1 },
    ]

    const harness = createIntegrationConnection({
      pages,
      botId: hostBotId,
      deviceId: onlineDevice.deviceId,
      cronId: 'cron-health',
    })

    const onShowSidebar = vi.fn()
    const onOpenUpdates = vi.fn()
    const onToast = vi.fn()

    const { rerender } = render(
      <DeviceHostWorkspace
        device={onlineDevice}
        projects={projects}
        connection={harness.connection}
        connectionOpen
        sidebarVisible
        onShowSidebar={onShowSidebar}
        onOpenUpdates={onOpenUpdates}
        onToast={onToast}
      />,
    )

    const monitorTab = await screen.findByTestId('bot-display-tab-monitor')
    expect(harness.ui.listPages).toHaveBeenCalledWith(hostBotId)
    fireEvent.click(monitorTab)
    await waitFor(() => expect(screen.getByTestId('bot-page-sandbox-monitor')).toBeInTheDocument())

    // Bridge prefillChat → externalPrefill（仅预填不发）与 requestRunFlow → BotPageConfirmDialog → runCronNow
    const iframe = screen.getByTitle('主机监控') as HTMLIFrameElement
    act(() => {
      dispatchIframeMessage(iframe, {
        type: 'starhive:rpc',
        reqId: 'req-host-prefill',
        method: 'ui.prefillChat',
        params: { text: '请巡检当前节点磁盘占用' },
      })
    })
    await waitFor(() => {
      const box = within(screen.getByTestId('device-chat-pane')).getByRole('textbox') as HTMLTextAreaElement
      expect(box.value).toBe('请巡检当前节点磁盘占用')
    })
    expect(harness.hostAgent.send).not.toHaveBeenCalled()

    act(() => {
      dispatchIframeMessage(iframe, {
        type: 'starhive:rpc',
        reqId: 'req-cron',
        method: 'ui.requestRunFlow',
        params: { flowId: 'cron-health' },
      })
    })
    const cronDialog = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[role="dialog"][aria-label="确认执行 Flow"]')
      expect(el).not.toBeNull()
      return el!
    })
    expect(within(cronDialog).getByText('设备健康巡检')).toBeInTheDocument()
    fireEvent.click(within(cronDialog).getByText('确认执行'))
    await waitFor(() =>
      expect(harness.hostAgent.runCronNow).toHaveBeenCalledWith('dev-edge', 'cron-health'),
    )

    // 宿主离线降级：保留内存态自举页只读展示，展示离线徽标，并禁用新建/删除/回滚写操作
    const offlineDevice: DeviceSummary = { ...onlineDevice, status: 'offline' }
    rerender(
      <DeviceHostWorkspace
        device={offlineDevice}
        projects={projects}
        connection={harness.connection}
        connectionOpen
        sidebarVisible
        onShowSidebar={onShowSidebar}
        onOpenUpdates={onOpenUpdates}
        onToast={onToast}
      />,
    )

    expect(screen.getByTestId('bot-page-sandbox-monitor')).toBeInTheDocument()
    expect(screen.getByTestId('bot-display-offline-readonly')).toBeInTheDocument()
    expect(screen.getByTestId('bot-display-new-page-btn')).toBeDisabled()

    fireEvent.click(screen.getByTestId('bot-display-more-menu-btn'))
    expect(screen.getByTestId('bot-display-menu-delete')).toBeDisabled()
    expect(screen.getByTestId('bot-display-menu-edit')).toBeDisabled()
  })
})
