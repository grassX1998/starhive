import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type {
  BotDefinition,
  BotTagsRecord,
  HostAgentStateBoard,
  Project,
} from '@starhive/protocol'

import { makeDevice } from '../../test/fixtures'
import { BotEditorModal } from './BotEditorModal'
import {
  BotWorkspaceRightPane,
  filterBotDispatchedSubtasks,
} from './BotWorkspaceRightPane'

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

describe('Scenario Bot UI 组件（BotEditorModal & BotWorkspaceRightPane）', () => {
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

    expect(screen.queryByTestId('bot-editor-overlap-warning')).toBeNull()
    fireEvent.click(screen.getByTestId('bot-editor-device-nas'))
    expect(screen.getByTestId('bot-editor-overlap-warning')).toHaveTextContent('NAS 管家')

    expect(screen.queryByTestId('bot-editor-migration-hint')).toBeNull()
    fireEvent.change(screen.getByTestId('bot-editor-host-select'), {
      target: { value: 'root-node' },
    })
    expect(screen.getByTestId('bot-editor-migration-hint')).toBeInTheDocument()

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

  it('filterBotDispatchedSubtasks 仅保留由当前 Bot 派发的子任务及对应待决策与待确认', () => {
    const board: HostAgentStateBoard = {
      generatedAt: '2026-12-09T09:00:00Z',
      scope: { kind: 'device' },
      activeTasks: [
        {
          chatId: 't-own',
          title: '本 Bot 派发任务',
          engine: 'codex',
          projectPath: '/srv/caddy',
          deviceId: 'hk-gw',
          turnState: 'running',
          updatedAt: '2026-12-09T09:00:00Z',
          orchestrator: {
            deviceId: 'hk-gw',
            hostId: 'bot:scn_proxy',
            botId: 'bot:scn_proxy',
            botName: 'Proxy Ops',
            boundAt: '2026-12-09T08:50:00Z',
          },
        },
        {
          chatId: 't-other-bot',
          title: '其他 Bot 任务',
          engine: 'codex',
          projectPath: '/srv/caddy',
          deviceId: 'hk-gw',
          turnState: 'running',
          updatedAt: '2026-12-09T09:00:00Z',
          orchestrator: {
            deviceId: 'hk-gw',
            hostId: 'bot:scn_nas',
            botId: 'bot:scn_nas',
            botName: 'NAS 管家',
            boundAt: '2026-12-09T08:50:00Z',
          },
        },
        {
          chatId: 't-manual',
          title: '手动创建任务',
          engine: 'claude',
          projectPath: '/srv/caddy',
          deviceId: 'hk-gw',
          turnState: 'idle',
          updatedAt: '2026-12-09T08:40:00Z',
        },
      ],
      pendingDecisions: [
        {
          kind: 'approval',
          chatId: 't-own',
          projectPath: '/srv/caddy',
          taskTitle: '本 Bot 派发任务',
          requestId: 'req-1',
          summary: '需要审批重启 Caddy',
          createdAt: '2026-12-09T09:00:00Z',
        },
        {
          kind: 'approval',
          chatId: 't-other-bot',
          projectPath: '/srv/caddy',
          taskTitle: '其他 Bot 任务',
          requestId: 'req-2',
          summary: '无关审批',
          createdAt: '2026-12-09T09:00:00Z',
        },
      ],
      pendingTaskConfirmations: [
        {
          id: 'conf-own',
          taskRef: { chatId: 't-own', title: '本 Bot 派发任务', projectPath: '/srv/caddy' },
          category: 'review_result',
          state: 'pending',
          summary: '请确认变更',
          createdAt: '2026-12-09T09:00:00Z',
          updatedAt: '2026-12-09T09:00:00Z',
        },
        {
          id: 'conf-manual',
          taskRef: { chatId: 't-manual', title: '手动创建任务', projectPath: '/srv/caddy' },
          category: 'review_result',
          state: 'pending',
          summary: '无关确认',
          createdAt: '2026-12-09T09:00:00Z',
          updatedAt: '2026-12-09T09:00:00Z',
        },
      ],
      pendingProposalsCount: 0,
      enabledCronsCount: 0,
    }

    const filtered = filterBotDispatchedSubtasks(board, 'bot:scn_proxy')
    expect(filtered.tasks.map(t => t.chatId)).toEqual(['t-own'])
    expect(filtered.decisions.map(d => d.chatId)).toEqual(['t-own'])
    expect(filtered.confirmations.map(c => c.id)).toEqual(['conf-own'])
    expect(filterBotDispatchedSubtasks(null, 'bot:scn_proxy')).toEqual({
      tasks: [],
      decisions: [],
      confirmations: [],
    })
  })

  it('BotWorkspaceRightPane 对齐三栏结构：展示子任务状态、支持跳转/拍板/折叠与留空主展示区', () => {
    const dGw = makeDevice({ deviceId: 'hk-gw', hostname: 'hk-gw', status: 'online' })
    const proxyBot = makeScenarioBot()
    const nasBot = makeScenarioBot({
      id: 'bot:scn_nas',
      name: 'NAS 管家',
      hostDeviceId: 'hk-gw',
      scope: { mode: 'scoped', deviceIds: ['hk-gw'] },
    })
    const proj: Project = {
      deviceId: 'hk-gw',
      path: '/srv/caddy',
      addedAt: '2026-12-01T00:00:00Z',
    }
    const onEnterTask = vi.fn()
    const onFocusDecision = vi.fn()
    const onSideTabChange = vi.fn()
    const onToggleTree = vi.fn()

    render(
      <BotWorkspaceRightPane
        bot={proxyBot}
        allBots={[proxyBot, nasBot]}
        tags={emptyTags}
        devices={[dGw]}
        projects={[proj]}
        hostOffline={false}
        sideTab="tasks"
        treeCollapsed={false}
        treeWidth={280}
        onSideTabChange={onSideTabChange}
        onTreeWidth={vi.fn()}
        onToggleTree={onToggleTree}
        onShowTree={vi.fn()}
        subtasks={{
          tasks: [
            {
              chatId: 't-cert',
              title: '检查 jp-gw TLS 证书',
              engine: 'codex',
              projectPath: '/srv/caddy',
              deviceId: 'hk-gw',
              turnState: 'running',
              prNumber: 42,
              prState: 'open',
              ciState: 'passed',
              updatedAt: '2026-12-09T09:00:00Z',
              orchestrator: {
                deviceId: 'hk-gw',
                hostId: 'bot:scn_proxy',
                botId: 'bot:scn_proxy',
                botName: 'Proxy Ops',
                boundAt: '2026-12-09T08:50:00Z',
              },
            },
          ],
          decisions: [
            {
              kind: 'approval',
              chatId: 't-cert',
              projectPath: '/srv/caddy',
              taskTitle: '检查 jp-gw TLS 证书',
              requestId: 'req-cert',
              summary: '确认续签证书',
              createdAt: '2026-12-09T09:00:00Z',
            },
          ],
          confirmations: [],
        }}
        crons={[]}
        recentRuns={[]}
        memoryDraft=""
        onMemoryDraftChange={vi.fn()}
        onSaveMemory={vi.fn(async () => true)}
        onCompressNow={vi.fn(async () => undefined)}
        onFocusDecision={onFocusDecision}
        onEnterTask={onEnterTask}
        onUpsertCron={vi.fn(async () => true)}
        onToggleCron={vi.fn(async () => true)}
        onDeleteCron={vi.fn(async () => true)}
        onRunCronNow={vi.fn(async () => true)}
        busyAction={false}
      />,
    )

    // 右侧主展示区存在且留空
    const rightCanvas = screen.getByTestId('bot-right-canvas')
    expect(rightCanvas).toBeInTheDocument()
    expect(rightCanvas.textContent?.trim()).toBe('')

    // 中栏子任务展示 PR / CI / 同领地提示
    const taskCard = screen.getByTestId('host-control-task-t-cert')
    expect(taskCard).toHaveTextContent('检查 jp-gw TLS 证书')
    expect(taskCard).toHaveTextContent('#42')
    expect(screen.getByTestId('host-control-task-ci-t-cert')).toBeInTheDocument()
    expect(screen.getByTestId('bot-overlap-hint')).toHaveTextContent('NAS 管家')

    // 点击任务行跳转进入项目工作区
    fireEvent.click(taskCard)
    expect(onEnterTask).toHaveBeenCalledWith('t-cert', '/srv/caddy', 'hk-gw')

    // 点击去拍板联动焦点决策
    fireEvent.click(screen.getByRole('button', { name: '去拍板' }))
    expect(onFocusDecision).toHaveBeenCalledTimes(1)

    // 再次点击当前激活的 tasks tab 折叠中栏
    fireEvent.click(screen.getByTestId('bot-side-tab-tasks'))
    expect(onToggleTree).toHaveBeenCalledTimes(1)

    // 点击 scope tab 切换侧栏
    fireEvent.click(screen.getByTestId('bot-side-tab-scope'))
    expect(onSideTabChange).toHaveBeenCalledWith('scope')
  })
})
