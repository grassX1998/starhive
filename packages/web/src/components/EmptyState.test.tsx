import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { ApiClient } from '../api/client'
import { keyForProject } from '../state/workspaceState'
import { makeDevice } from '../test/fixtures'
import { EmptyState } from './EmptyState'
import { CronPanel } from './hostAgent/CronPanel'
import { Sidebar } from './Sidebar'

describe('EmptyState 3-step checklist, Sidebar alert badge & CronPanel presets', () => {
  it('EmptyState 展示 3 步 Checklist 并支持一键导入本机配置', async () => {
    const getAgentConfig = vi.fn(async () => ({ config: { rev: 3 } }))
    const scanAgentConfigImport = vi.fn(async () => ({
      scanId: 'scan-1',
      model: { defaultProvider: 'anthropic' },
      skills: [{ id: 'commit-zh' }],
      mcp: [],
      agents: [],
      plugins: [],
      hooks: [],
    }))
    const applyAgentConfigImport = vi.fn(async () => ({ ok: true }))
    const api = {
      getAgentConfig,
      scanAgentConfigImport,
      applyAgentConfigImport,
    } as unknown as ApiClient
    const onToast = vi.fn()
    const onOpenFolder = vi.fn()

    render(
      <EmptyState
        devices={[
          makeDevice({
            deviceId: 'd-1',
            hostname: 'macbook',
            status: 'online',
            tools: { codex: false },
          }),
        ]}
        projects={[]}
        api={api}
        sessions={{}}
        connection="open"
        canWrite
        sidebarVisible
        creatingKind={null}
        creatingDeviceId={null}
        cwdForDevice={() => '/Users/demo'}
        onSelectDevice={vi.fn()}
        onOpenSession={vi.fn()}
        onCreate={vi.fn()}
        onAddDevice={vi.fn()}
        onOpenFolder={onOpenFolder}
        onOpenAgentConfig={vi.fn()}
        onToast={onToast}
        onShowSidebar={vi.fn()}
        onMoreOptions={vi.fn()}
      />,
    )

    expect(screen.getByTestId('empty-step-device')).toHaveClass('done')
    expect(screen.getByTestId('empty-step-project')).not.toHaveClass('done')
    expect(screen.getByTestId('empty-step-engine')).not.toHaveClass('done')

    fireEvent.click(screen.getByRole('button', { name: '添加项目' }))
    expect(onOpenFolder).toHaveBeenCalledWith('d-1')

    fireEvent.click(screen.getByTestId('empty-import-local-config'))
    await waitFor(() => expect(applyAgentConfigImport).toHaveBeenCalledTimes(1))
    expect(applyAgentConfigImport).toHaveBeenCalledWith({
      scanId: 'scan-1',
      expectedRev: 3,
      scope: 'global',
      selection: { model: true, skills: [{ id: 'commit-zh' }] },
    })
    expect(onToast).toHaveBeenCalledWith('已一键导入本机 Agent 配置')
  })

  it('EmptyState 一键导入检测到缺少 API Key 时拉起 ImportWizard 第 3 步并支持阶段 2 渐进展开', async () => {
    const getAgentConfig = vi.fn(async () => ({
      config: {
        rev: 5,
        model: { baseUrl: '', keySecret: { secretId: 'model.apiKey' } },
        instructions: { text: '' },
        skills: [],
        mcp: [],
        agents: [],
      },
    }))
    const scanAgentConfigImport = vi.fn(async () => ({
      scanId: 'scan-key-1',
      model: { name: 'OpenAI', baseUrl: 'https://api.openai.com', needsSecret: true },
      skills: [],
      mcp: [],
      agents: [],
      plugins: [],
      hooks: [],
    }))
    const applyAgentConfigImport = vi.fn(async () => ({ ok: true }))
    const api = {
      getAgentConfig,
      scanAgentConfigImport,
      applyAgentConfigImport,
    } as unknown as ApiClient
    const onToast = vi.fn()

    render(
      <EmptyState
        devices={[
          makeDevice({
            deviceId: 'd-1',
            hostname: 'macbook',
            status: 'online',
            tools: { codex: false },
          }),
        ]}
        projects={[]}
        api={api}
        sessions={{}}
        connection="open"
        canWrite
        sidebarVisible
        creatingKind={null}
        creatingDeviceId={null}
        cwdForDevice={() => '/Users/demo'}
        onSelectDevice={vi.fn()}
        onOpenSession={vi.fn()}
        onCreate={vi.fn()}
        onAddDevice={vi.fn()}
        onOpenFolder={vi.fn()}
        onOpenAgentConfig={vi.fn()}
        onToast={onToast}
        onShowSidebar={vi.fn()}
        onMoreOptions={vi.fn()}
      />,
    )

    // 阶段 2 默认折叠，点击后渐进展开
    fireEvent.click(screen.getByTestId('empty-stage2-toggle'))
    expect(screen.getByRole('button', { name: '接入更多设备' })).toBeInTheDocument()

    // 一键导入检测到缺 Key，不静默 apply，而是提示并拉起 ImportWizard 第 3 步
    fireEvent.click(screen.getByTestId('empty-import-local-config'))
    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith('检测到本机配置缺少 API Key，请补填后完成导入')
    })
    expect(applyAgentConfigImport).not.toHaveBeenCalled()
    expect(await screen.findByPlaceholderText('粘贴密钥')).toBeInTheDocument()
  })

  it('Sidebar 在检测到 Agent 引擎异常时于侧栏底部图标展示异常徽标', () => {
    const failedDevice = makeDevice({
      deviceId: 'd-err',
      status: 'online',
      engines: {
        codex: { status: 'missing' },
        dsh: { status: 'missing' },
      },
    })
    render(
      <Sidebar
        devices={[failedDevice]}
        groups={[]}
        newDeviceIds={[]}
        updates={[]}
        ackedUpdates={[]}
        availableVersionFor={() => undefined}
        connection="open"
        now={Date.now()}
        canWrite
        active={null}
        orphans={[]}
        onActivateProject={vi.fn()}
        onOpenFolder={vi.fn()}
        onDeviceInfo={vi.fn()}
        onDeviceMenu={vi.fn()}
        onDeviceUpdate={vi.fn()}
        onClearNew={vi.fn()}
        onAddDevice={vi.fn()}
        onAgentConfig={vi.fn()}
        onSettings={vi.fn()}
        onPalette={vi.fn()}
        onUnsupported={vi.fn()}
      />,
    )

    expect(screen.getByTestId('sidebar-agent-config-alert')).toBeInTheDocument()
  })

  it('CronPanel 新建表单展示常用预设模板并一键填充字段', () => {
    render(
      <CronPanel
        scope={{ kind: 'project', projectPath: '/repo/starhive' }}
        jobs={[]}
        recentRuns={[]}
        disabled={false}
        onUpsert={vi.fn(async () => true)}
        onToggle={vi.fn(async () => true)}
        onDelete={vi.fn(async () => true)}
        onRunNow={vi.fn(async () => true)}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '+ 新建定时任务' }))
    expect(screen.getByTestId('cron-presets')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('cron-preset-ci-auto-triage'))
    expect(screen.getByLabelText('任务名称')).toHaveValue('CI 失败自动排查与修复')
    expect(screen.getByLabelText('触发类型')).toHaveValue('event')
    expect(screen.getByLabelText('触发事件')).toHaveValue('ci_failed')
  })

  it('EmptyState 有已就绪项目时点击「发起首个 Task」调用 onCreateTask', () => {
    const onCreateTask = vi.fn()
    const onActivateProject = vi.fn()
    render(
      <EmptyState
        devices={[makeDevice({ deviceId: 'd-1', hostname: 'macbook', status: 'online' })]}
        projects={[{ deviceId: 'd-1', path: '/repo/demo', addedAt: '2026-12-01T00:00:00.000Z' }]}
        sessions={{}}
        connection="open"
        canWrite
        sidebarVisible
        creatingKind={null}
        creatingDeviceId={null}
        cwdForDevice={() => '/repo/demo'}
        onSelectDevice={vi.fn()}
        onOpenSession={vi.fn()}
        onCreate={vi.fn()}
        onAddDevice={vi.fn()}
        onOpenFolder={vi.fn()}
        onActivateProject={onActivateProject}
        onCreateTask={onCreateTask}
        onOpenAgentConfig={vi.fn()}
        onToast={vi.fn()}
        onShowSidebar={vi.fn()}
        onMoreOptions={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByTestId('empty-hero-start-task'))
    expect(onCreateTask).toHaveBeenCalledWith(keyForProject({ deviceId: 'd-1', path: '/repo/demo' }))
    expect(onActivateProject).not.toHaveBeenCalled()
  })
})
