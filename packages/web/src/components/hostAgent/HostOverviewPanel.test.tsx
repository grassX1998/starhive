import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { projectKey } from '../../state/projects'
import { makeDevice, makeSession } from '../../test/fixtures'
import { HostOverviewPanel, type HostDeviceOperations } from './HostOverviewPanel'

afterEach(() => {
  cleanup()
})

describe('HostOverviewPanel：设备态势总览与托管项目工作台', () => {
  it('合并展示所有托管项目并支持聚焦筛选、进入工作区、新建任务与项目菜单', () => {
    const device = makeDevice({
      deviceId: 'd-1',
      hostname: 'workstation',
      home: '/home/dev',
      caps: ['fs', 'git', 'chat'],
      version: '0.45.0',
    })
    const onSelectProjectFilter = vi.fn()
    const onEnterProject = vi.fn()
    const onStartTaskDraft = vi.fn()
    const onProjectMenu = vi.fn()
    const onOpenFolder = vi.fn()
    const onDeviceInfo = vi.fn()
    const onDeviceUpdate = vi.fn()
    const onNewSession = vi.fn()
    const onRunCommand = vi.fn()

    const deviceOps: HostDeviceOperations = {
      connectionPhase: 'open',
      canWrite: true,
      now: Date.now(),
      availableVersion: '0.46.0',
      onOpenFolder,
      onStartTaskDraft,
      onProjectMenu,
      onDeviceInfo,
      onDeviceUpdate,
      onNewSession,
      onRunCommand,
    }

    render(
      <HostOverviewPanel
        projectName="workstation"
        deviceId="d-1"
        device={device}
        deviceHome="/home/dev"
        deviceOnline
        scope={{ kind: 'device' }}
        managedProjects={['/home/dev/starhive', '/home/dev/empty-repo']}
        projectOverviews={[
          {
            projectPath: '/home/dev/starhive',
            hostId: 'device:self',
            activeTasks: 2,
            blockedDecisions: 1,
            unconfirmedTasks: 1,
            pendingProposals: 1,
            enabledCrons: 2,
          },
        ]}
        focusedProjectPath={null}
        decisions={[]}
        pendingConfirmations={[]}
        pendingProposals={[]}
        enabledCrons={2}
        deviceOps={deviceOps}
        onSelectProjectFilter={onSelectProjectFilter}
        onEnterProject={onEnterProject}
        onSelectTab={vi.fn()}
        onOpenGovernance={vi.fn()}
      />,
    )

    // 即使 empty-repo 不在 projectOverviews 中，也完整展示在托管项目工作台
    const starhiveCard = screen.getByTestId('host-project-card-starhive')
    const emptyCard = screen.getByTestId('host-project-card-empty-repo')
    expect(within(starhiveCard).getByText('~/starhive')).toBeInTheDocument()
    expect(within(starhiveCard).getByText('任务 2')).toBeInTheDocument()
    expect(within(emptyCard).getByText('~/empty-repo')).toBeInTheDocument()

    // 聚焦筛选 / 进入工作区 / + 任务 / 项目菜单
    fireEvent.click(within(starhiveCard).getByRole('button', { name: '聚焦筛选' }))
    expect(onSelectProjectFilter).toHaveBeenCalledWith('/home/dev/starhive')

    fireEvent.click(within(starhiveCard).getByRole('button', { name: '进入工作区 ↗' }))
    expect(onEnterProject).toHaveBeenCalledWith('/home/dev/starhive')

    fireEvent.click(within(starhiveCard).getByRole('button', { name: '+ 任务' }))
    expect(onStartTaskDraft).toHaveBeenCalledWith(projectKey('d-1', '/home/dev/starhive'))

    fireEvent.click(within(starhiveCard).getByRole('button', { name: 'starhive 的项目操作' }))
    expect(onProjectMenu).toHaveBeenCalled()

    // 顶栏设备运维按钮与打开文件夹
    fireEvent.click(screen.getByTestId('host-overview-add-project'))
    expect(onOpenFolder).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId('host-overview-device-info'))
    expect(onDeviceInfo).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: /更新到 0\.46\.0/ }))
    expect(onDeviceUpdate).toHaveBeenCalledWith('0.46.0')
    fireEvent.click(screen.getByRole('button', { name: '运行命令' }))
    expect(onRunCommand).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '新建终端' }))
    expect(onNewSession).toHaveBeenCalledTimes(1)
  })

  it('支持目录发现建议（添加/忽略）与游离终端会话展开进入', () => {
    const device = makeDevice({
      deviceId: 'd-1',
      hostname: 'alpha',
      home: '/home/alpha',
      caps: ['fs', 'git'],
    })
    const loose = makeSession({
      name: 'shell-mi2p0d-77e1f0',
      kind: 'shell',
      cwd: '/home/alpha/scratch',
    })
    const onAddProject = vi.fn()
    const onDismissSuggestion = vi.fn()
    const onActivateLoose = vi.fn()

    render(
      <HostOverviewPanel
        projectName="alpha"
        deviceId="d-1"
        device={device}
        deviceHome="/home/alpha"
        deviceOnline
        scope={{ kind: 'device' }}
        managedProjects={[]}
        decisions={[]}
        pendingConfirmations={[]}
        pendingProposals={[]}
        enabledCrons={0}
        deviceOps={{
          connectionPhase: 'open',
          canWrite: true,
          now: Date.now(),
          suggestions: [{ deviceId: 'd-1', path: '/home/alpha/work/dataset', sessionCount: 3 }],
          dismissedHints: [],
          looseSessions: [loose],
          onAddProject,
          onDismissSuggestion,
          onActivateLoose,
        }}
        onSelectTab={vi.fn()}
        onOpenGovernance={vi.fn()}
      />,
    )

    expect(screen.getByText(/发现 3 个会话位于 dataset/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '加为项目' }))
    expect(onAddProject).toHaveBeenCalledWith('/home/alpha/work/dataset')
    fireEvent.click(screen.getByRole('button', { name: '忽略这条建议' }))
    expect(onDismissSuggestion).toHaveBeenCalledWith('/home/alpha/work/dataset')

    fireEvent.click(screen.getByRole('button', { name: '其他会话 (1)' }))
    fireEvent.click(screen.getByText('Shell · scratch'))
    expect(onActivateLoose).toHaveBeenCalledWith(loose)
  })

  it('设备离线时仍展示离线提示、设备信息入口与只读托管项目列表', () => {
    const offline = makeDevice({
      deviceId: 'd-off',
      hostname: 'nas-arm64',
      status: 'offline',
      home: '/home/user',
    })
    const onDeviceInfo = vi.fn()

    render(
      <HostOverviewPanel
        projectName="nas-arm64"
        deviceId="d-off"
        device={offline}
        deviceHome="/home/user"
        deviceOnline={false}
        scope={{ kind: 'device' }}
        managedProjects={['/home/user/backup']}
        decisions={[]}
        pendingConfirmations={[]}
        pendingProposals={[]}
        enabledCrons={0}
        deviceOps={{
          connectionPhase: 'open',
          canWrite: true,
          now: Date.now(),
          onDeviceInfo,
          onOpenFolder: vi.fn(),
        }}
        onEnterProject={vi.fn()}
        onSelectTab={vi.fn()}
        onOpenGovernance={vi.fn()}
      />,
    )

    expect(screen.getByTestId('host-overview-offline-notice')).toBeInTheDocument()
    const card = screen.getByTestId('host-project-card-backup')
    expect(within(card).getByRole('button', { name: '进入工作区 ↗' })).toBeDisabled()
    fireEvent.click(screen.getByTestId('host-overview-device-info'))
    expect(onDeviceInfo).toHaveBeenCalledTimes(1)
  })
})
