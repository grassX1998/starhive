import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { BotDefinition, BotTagsRecord, Project } from '@starhive/protocol'

import { makeDevice } from '../../test/fixtures'
import { BotEditorModal } from './BotEditorModal'
import { BotRightDrawer } from './BotRightDrawer'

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
})
