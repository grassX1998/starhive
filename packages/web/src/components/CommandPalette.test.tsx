import { createGenesisStarhiveBot, type BotDefinition, type DeviceSummary, type Project } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { keyForProject } from '../state/workspaceState'
import { CommandPalette } from './CommandPalette'

afterEach(() => cleanup())

const DEVICE: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'alpha-box',
  os: 'linux',
  arch: 'x64',
  version: '0.45.0',
  home: '/home/demo',
  status: 'online',
  lastSeenAt: '2026-12-10T08:00:00.000Z',
}

const PROJECT: Project = {
  deviceId: 'dev-1',
  path: '/workspace/starhive',
  addedAt: '2026-12-10T08:00:00.000Z',
}

const BOT: BotDefinition = {
  ...createGenesisStarhiveBot('dev-1'),
  id: 'bot:scn_release',
  kind: 'scenario',
  name: '发布助手',
  avatar: '🚀',
  description: '负责版本发布',
  personaPrompt: '',
  hostDeviceId: 'dev-1',
  scope: { mode: 'scoped' },
}

describe('CommandPalette 快捷入口', () => {
  it('提供 Scenario Bot、Device Host 与新建 AI Task 入口并支持搜索与触发', () => {
    const onOpenBot = vi.fn()
    const onOpenDeviceHost = vi.fn()
    const onCreateTask = vi.fn()
    const onClose = vi.fn()

    const renderPalette = () =>
      render(
        <CommandPalette
          devices={[DEVICE]}
          sessions={{}}
          projects={[PROJECT]}
          bots={[BOT]}
          connection="open"
          activeDeviceId="dev-1"
          activeProjectKey={keyForProject(PROJECT)}
          onClose={onClose}
          onOpenBot={onOpenBot}
          onOpenDeviceHost={onOpenDeviceHost}
          onCreateTask={onCreateTask}
          onOpenSession={vi.fn()}
          onQuickCreate={vi.fn()}
          onOpenFolder={vi.fn()}
          onRunPanel={vi.fn()}
          onAddDevice={vi.fn()}
          onSettings={vi.fn()}
          onAgentConfig={vi.fn()}
          onToggleSidebar={vi.fn()}
          onLogout={vi.fn()}
          onDeviceInfo={vi.fn()}
        />,
      )

    renderPalette()
    const input = screen.getByLabelText('搜索')

    // 1. 搜索并打开 Scenario Bot
    fireEvent.change(input, { target: { value: '发布助手' } })
    fireEvent.click(screen.getByRole('option', { name: /发布助手/ }))
    expect(onOpenBot).toHaveBeenCalledWith('bot:scn_release')

    // 2. 搜索并打开 Device Host
    cleanup()
    renderPalette()
    fireEvent.change(screen.getByLabelText('搜索'), { target: { value: 'Device Host' } })
    fireEvent.click(screen.getByRole('option', { name: /alpha-box · Device Host/ }))
    expect(onOpenDeviceHost).toHaveBeenCalledWith('dev-1')

    // 3. 搜索并触发新建 AI Task
    cleanup()
    renderPalette()
    fireEvent.change(screen.getByLabelText('搜索'), { target: { value: '新建 AI Task' } })
    fireEvent.click(screen.getByRole('option', { name: /新建 AI Task/ }))
    expect(onCreateTask).toHaveBeenCalledWith(keyForProject(PROJECT))
  })
})
