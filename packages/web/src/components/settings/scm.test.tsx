import type { DeviceSummary } from '@starhive/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { ScmAccountSummary } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { ScmView } from '../editor/ScmView'
import { ProjectScmDrawer } from '../project/ProjectScmDrawer'
import { SettingsScmPane } from './SettingsScmPane'

const DEVICES: DeviceSummary[] = [
  {
    deviceId: 'dev-1',
    hostname: 'hub-node',
    os: 'linux',
    arch: 'x64',
    version: '1.0.0',
    status: 'online',
    lastSeenAt: '2026-11-25T10:00:00.000Z',
  },
  {
    deviceId: 'dev-2',
    hostname: 'macbook-pro',
    os: 'darwin',
    arch: 'arm64',
    version: '1.0.0',
    status: 'online',
    lastSeenAt: '2026-11-25T10:00:00.000Z',
  },
]

function makeScmConnection() {
  const acc: ScmAccountSummary = {
    accountId: 'scm_1',
    provider: 'github',
    name: 'Personal GH',
    host: 'github.com',
    apiBaseUrl: 'https://api.github.com',
    username: 'alice',
    tokenSet: true,
    tokenHint: '••••4321',
    proxyMode: 'auto',
    updatedAt: '2026-11-25T10:00:00.000Z',
  }
  const scm = {
    gitRemoteInfo: vi.fn(async () => ({ remotes: [], defaultBranch: 'main' })),
    gitFetch: vi.fn(async () => undefined),
    gitPush: vi.fn(async () => ({ remote: 'origin', branch: 'feat/scm', headSha: 'abc123' })),
    accountList: vi.fn(async () => ({ accounts: [acc] })),
    accountPut: vi.fn(async (_dev: string, body: Record<string, unknown>) => ({
      account: { ...acc, name: String(body.name ?? acc.name) },
    })),
    accountDelete: vi.fn(async () => undefined),
    accountTest: vi.fn(async () => ({
      ok: true,
      username: 'alice',
      scopes: ['repo'],
      latencyMs: 45,
    })),
    nodeDeliveryGet: vi.fn(async () => ({})),
    nodeDeliveryPut: vi.fn(async (_dev: string, deliveryDefaults?: Record<string, unknown>) => ({
      ...(deliveryDefaults !== undefined ? { deliveryDefaults } : {}),
    })),
    projectGet: vi.fn(async () => ({
      detected: {
        remotes: [
          {
            name: 'origin',
            url: 'git@github.com:org/starhive.git',
            transport: 'ssh' as const,
            host: 'github.com',
            ownerRepo: 'org/starhive',
            provider: 'github' as const,
          },
        ],
        defaultBranch: 'main',
      },
      config: {
        remoteName: 'origin',
        defaultBranch: 'main',
        ciMonitorEnabled: true,
      },
    })),
    projectPut: vi.fn(async (_d: string, _p: string, config: unknown) => ({ config })),
    prCreate: vi.fn(async () => ({
      pr: {
        number: 77,
        title: 'Add SCM UI',
        url: 'https://github.com/org/starhive/pull/77',
        state: 'open' as const,
        draft: false,
      },
      remoteStatus: {
        provider: 'github' as const,
        host: 'github.com',
        ownerRepo: 'org/starhive',
        branch: 'feat/scm',
        baseBranch: 'main',
        pr: {
          number: 77,
          title: 'Add SCM UI',
          url: 'https://github.com/org/starhive/pull/77',
          state: 'open' as const,
          draft: false,
        },
        ci: { state: 'none' as const, total: 0, passed: 0, failed: 0, pending: 0, checks: [] },
        mergedIntoBase: false,
        syncedAt: '2026-11-25T10:00:00.000Z',
      },
    })),
  }
  const connection = {
    scm,
    gitStatus: vi.fn(async () => ({
      branch: 'feat/scm',
      ahead: 0,
      behind: 0,
      changes: [],
    })),
    gitBranches: vi.fn(async () => ({ current: 'feat/scm', branches: [] })),
    gitCheckout: vi.fn(async () => undefined),
    gitStage: vi.fn(async () => undefined),
    gitUnstage: vi.fn(async () => undefined),
    gitDiscard: vi.fn(async () => undefined),
    gitCommit: vi.fn(async () => undefined),
  }
  return { connection: connection as unknown as UiConnection, scm }
}

describe('Web SCM 凭据管理、项目设置抽屉与 ScmView 远端操作', () => {
  it('SettingsScmPane 展示设备凭据、支持测试连接、编辑留空不传 token 与多设备同步新增', async () => {
    const { connection, scm } = makeScmConnection()
    const onToast = vi.fn()
    render(
      <SettingsScmPane
        devices={DEVICES}
        uiConnection={connection}
        canWrite={true}
        onToast={onToast}
      />,
    )

    expect(await screen.findByText('Personal GH')).toBeInTheDocument()
    expect(screen.getByText(/••••4321/)).toBeInTheDocument()

    // 测试连接
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    expect(await screen.findByText(/连通正常：@alice（Scopes: repo） · 45ms/)).toBeInTheDocument()

    // 编辑账号并留空 token：不应传 token 字段
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    fireEvent.change(screen.getByLabelText('账号别名'), { target: { value: 'Renamed GH' } })
    fireEvent.click(screen.getByRole('button', { name: '保存账号' }))
    await waitFor(() =>
      expect(scm.accountPut).toHaveBeenCalledWith(
        'dev-1',
        expect.objectContaining({ accountId: 'scm_1', name: 'Renamed GH' }),
      ),
    )
    const editPayload = scm.accountPut.mock.calls[0]![1] as Record<string, unknown>
    expect(editPayload.token).toBeUndefined()

    // 新增账号并勾选同步到另一台在线设备 macbook-pro
    scm.accountPut.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '新增账号' }))
    fireEvent.change(screen.getByLabelText('账号别名'), { target: { value: 'Company GitLab' } })
    fireEvent.change(screen.getByLabelText('Host'), { target: { value: 'git.corp.local' } })
    fireEvent.change(screen.getByLabelText('访问令牌（PAT）'), { target: { value: 'glpat_sync_99' } })
    fireEvent.click(screen.getByLabelText('macbook-pro'))
    fireEvent.click(screen.getByRole('button', { name: '保存账号' }))

    await waitFor(() => expect(scm.accountPut).toHaveBeenCalledTimes(2))
    expect(scm.accountPut).toHaveBeenNthCalledWith(
      1,
      'dev-1',
      expect.objectContaining({ name: 'Company GitLab', token: 'glpat_sync_99' }),
    )
    expect(scm.accountPut).toHaveBeenNthCalledWith(
      2,
      'dev-2',
      expect.objectContaining({ name: 'Company GitLab', token: 'glpat_sync_99' }),
    )
  })

  it('ProjectScmDrawer 读取并保存项目远端配置与 Task 默认值', async () => {
    const { connection, scm } = makeScmConnection()
    const onClose = vi.fn()
    const onOpenScmSettings = vi.fn()
    render(
      <ProjectScmDrawer
        deviceId="dev-1"
        projectPath="/repo/starhive"
        projectName="starhive"
        online={true}
        canWrite={true}
        uiConnection={connection}
        onClose={onClose}
        onOpenScmSettings={onOpenScmSettings}
      />,
    )

    expect((await screen.findAllByText(/org\/starhive/)).length).toBeGreaterThan(0)
    fireEvent.click(screen.getByText(/当 remote 为 SSH 时/))
    fireEvent.change(screen.getByLabelText(/默认 Setup 脚本/), { target: { value: 'pnpm install' } })
    fireEvent.click(screen.getByRole('button', { name: '保存项目配置' }))

    await waitFor(() =>
      expect(scm.projectPut).toHaveBeenCalledWith(
        'dev-1',
        '/repo/starhive',
        expect.objectContaining({
          remoteName: 'origin',
          preferHttpsWithToken: true,
          setupCommand: 'pnpm install',
          ciMonitorEnabled: true,
        }),
      ),
    )
    expect(onClose).toHaveBeenCalled()
  })

  it('ProjectScmDrawer 展示四层默认继承来源、支持节点默认配置与项目自治策略持久化', async () => {
    const { connection, scm } = makeScmConnection()
    const onToast = vi.fn()
    render(
      <ProjectScmDrawer
        deviceId="dev-1"
        projectPath="/repo/starhive"
        projectName="starhive"
        online={true}
        canWrite={true}
        uiConnection={connection}
        onClose={vi.fn()}
        onOpenScmSettings={vi.fn()}
        onToast={onToast}
      />,
    )

    // 默认未显式覆盖项目时，选中「继承默认」且生效全局默认 autopilot（展示继承来源与 autopilot 子项）
    const inheritBtn = await screen.findByTestId('delivery-mode-inherit')
    expect(inheritBtn).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByTestId('delivery-inheritance-badge')).toHaveTextContent(
      /当前生效：全自动直交（来自全局默认）/,
    )
    expect(screen.getByTestId('delivery-autopilot-options')).toBeInTheDocument()
    expect(screen.getByTestId('delivery-builtin-high-risk-hint')).toHaveTextContent(
      /内置高危路径保护仅对外部触发来源生效/,
    )

    // 展开节点级默认配置并将该节点设为「提交前确认（prompt）」，生效来源实时切换为节点默认
    fireEvent.click(screen.getByTestId('toggle-node-delivery-btn'))
    fireEvent.click(screen.getByTestId('node-delivery-mode-prompt'))
    fireEvent.click(screen.getByTestId('node-delivery-save-btn'))
    await waitFor(() =>
      expect(scm.nodeDeliveryPut).toHaveBeenCalledWith('dev-1', { mode: 'prompt' }),
    )
    expect(screen.getByTestId('delivery-inheritance-badge')).toHaveTextContent(
      /当前生效：提交前确认（来自节点默认）/,
    )
    expect(screen.queryByTestId('delivery-autopilot-options')).toBeNull()

    // 项目显式覆写为全自动直交（autopilot），并配置自定义高危路径
    fireEvent.click(screen.getByTestId('delivery-mode-autopilot'))
    expect(screen.getByTestId('delivery-inheritance-badge')).toHaveTextContent(
      /当前生效：全自动直交（来自项目设置）/,
    )
    expect(screen.getByTestId('delivery-autopilot-options')).toBeInTheDocument()
    expect(screen.getByTestId('delivery-auto-merge')).toBeChecked()

    fireEvent.click(screen.getByTestId('delivery-auto-fix-conflict'))
    fireEvent.change(screen.getByTestId('delivery-high-risk-paths'), {
      target: { value: 'packages/billing/**\ninfra/prod/**\npackages/billing/**' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存项目配置' }))

    await waitFor(() =>
      expect(scm.projectPut).toHaveBeenCalledWith(
        'dev-1',
        '/repo/starhive',
        expect.objectContaining({
          deliveryDefaults: expect.objectContaining({
            mode: 'autopilot',
            autoMerge: true,
            autoFixCi: true,
            autoFixConflict: false,
            highRiskPaths: ['packages/billing/**', 'infra/prod/**'],
          }),
        }),
      ),
    )
    const savedDelivery = (
      scm.projectPut.mock.calls[0] as unknown[]
    )[2] as { deliveryDefaults?: Record<string, unknown> }
    expect(savedDelivery.deliveryDefaults).not.toHaveProperty('deliveryPromptEnabled')
    expect(onToast).toHaveBeenCalledWith('已保存项目远端与 Task 配置')
  })

  it('ScmView 支持拉取、推送，并可通过 CreatePrDialog 创建 PR 后直接展示 PR 链接', async () => {
    const { connection, scm } = makeScmConnection()
    const onOpenProjectSettings = vi.fn()
    render(
      <ScmView
        connection={connection}
        connectionOpen={true}
        deviceId="dev-1"
        rootPath="/wt/starhive/feat-scm"
        canWrite={true}
        refreshToken={0}
        baseBranch="main"
        chatId="taskchat1234"
        chatTitle="实现远端仓库功能"
        onOpenDiff={vi.fn()}
        onOpenProjectSettings={onOpenProjectSettings}
      />,
    )

    await screen.findByRole('button', { name: '拉取' })

    fireEvent.click(screen.getByRole('button', { name: '拉取' }))
    await waitFor(() =>
      expect(scm.gitFetch).toHaveBeenCalledWith('dev-1', '/wt/starhive/feat-scm'),
    )

    fireEvent.click(screen.getByRole('button', { name: '推送' }))
    await waitFor(() =>
      expect(scm.gitPush).toHaveBeenCalledWith('dev-1', '/wt/starhive/feat-scm', { setUpstream: true }),
    )

    fireEvent.click(screen.getByRole('button', { name: '创建 PR' }))
    expect(await screen.findByRole('dialog', { name: '创建 Pull / Merge Request' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '提交创建' }))

    await waitFor(() =>
      expect(scm.prCreate).toHaveBeenCalledWith('dev-1', {
        chatId: 'taskchat1234',
        title: '实现远端仓库功能',
        baseBranch: 'main',
        draft: false,
      }),
    )

    const prLink = await screen.findByRole('link', { name: /PR #77/ })
    expect(prLink).toHaveAttribute('href', 'https://github.com/org/starhive/pull/77')
  })
})
