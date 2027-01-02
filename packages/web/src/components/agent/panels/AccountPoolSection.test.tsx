import type { AccountClusterStatus, DeviceSummary } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ChatComposer } from '../../chat/ChatComposer'
import { TaskDraftView } from '../../chat/TaskDraftView'
import { MobileChatComposer } from '../../../mobile/MobileChatComposer'
import { MobileNewChatSheet } from '../../../mobile/MobileNewChatSheet'
import { AccountPoolSection } from './AccountPoolSection'

afterEach(cleanup)

const DEVICES: DeviceSummary[] = [
  {
    deviceId: 'dev-host',
    hostname: 'host-alpha',
    os: 'linux',
    arch: 'x64',
    version: '1.0.0',
    status: 'online',
    lastSeenAt: '2026-04-01T00:00:00.000Z',
    caps: ['fs', 'git', 'chat'],
    engines: {
      agy: { status: 'ready', activeVersion: '1.5.18' },
      codex: { status: 'ready', activeVersion: '0.172.0' },
    },
  },
  {
    deviceId: 'dev-peer',
    hostname: 'peer-beta',
    os: 'linux',
    arch: 'x64',
    version: '1.0.0',
    status: 'online',
    lastSeenAt: '2026-04-01T00:00:00.000Z',
    caps: ['fs', 'git', 'chat'],
    engines: {
      agy: { status: 'ready', activeVersion: '1.5.18' },
      codex: { status: 'ready', activeVersion: '0.172.0' },
    },
  },
]

function makeAccounts(nowMs = Date.now()): AccountClusterStatus[] {
  return [
    {
      account: {
        id: 'acc_111111111111',
        engine: 'agy',
        label: '主力 Google Pro',
        hostDeviceId: 'dev-host',
        storageKind: 'managed',
        sharedTo: 'all',
        enabled: true,
        accountEmail: 'main@example.com',
        createdAt: '2026-04-01T00:00:00.000Z',
      },
      hostHostname: 'host-alpha',
      hostOnline: true,
      authState: 'ok',
      quota: {
        state: 'ok',
        windows: [
          {
            key: '5h:gemini',
            label: '5h',
            scope: 'gemini',
            usedPercent: 32,
            resetsAtMs: nowMs + 2 * 3_600_000 + 15 * 60_000,
          },
          {
            key: '5h:3p',
            label: '5h',
            scope: '3p',
            usedPercent: 88,
            resetsAtMs: nowMs + 45 * 60_000,
          },
        ],
        checkedAtMs: nowMs,
      },
      activeSessions: 1,
      updatedAtMs: nowMs,
    },
    {
      account: {
        id: 'acc_222222222222',
        engine: 'agy',
        label: '备用 Google Ultra',
        hostDeviceId: 'dev-peer',
        storageKind: 'host-home',
        sharedTo: ['dev-host'],
        enabled: true,
        accountEmail: 'backup@example.com',
        createdAt: '2026-04-01T00:00:00.000Z',
      },
      hostHostname: 'peer-beta',
      hostOnline: true,
      authState: 'ok',
      quota: {
        state: 'ok',
        windows: [{ key: '5h:gemini', label: '5h', scope: 'gemini', usedPercent: 10 }],
        checkedAtMs: nowMs,
      },
      activeSessions: 0,
      updatedAtMs: nowMs,
    },
  ]
}

describe('AccountPoolSection & 对话栏多账号选择器', () => {
  it('展示 agy Gemini/3P Quota 进度条与倒计时、一键纳管、共享范围编辑与删除确认', async () => {
    const accounts = makeAccounts()
    const onAdoptLocal = vi.fn()
    const onToggleEnabled = vi.fn()
    const onUpdateAccount = vi.fn(async () => true)
    const onDeleteAccount = vi.fn(async () => true)
    const onRefreshQuota = vi.fn()

    render(
      <AccountPoolSection
        engine="agy"
        accounts={accounts}
        adoptable={[
          { deviceId: 'dev-host', hostname: 'host-alpha', engine: 'agy', account: 'local@example.com' },
        ]}
        devices={DEVICES}
        canWrite
        refreshingIds={{}}
        adoptingKeys={{}}
        busyIds={{}}
        onAddAccount={vi.fn()}
        onReloginAccount={vi.fn()}
        onAdoptLocal={onAdoptLocal}
        onToggleEnabled={onToggleEnabled}
        onUpdateAccount={onUpdateAccount}
        onDeleteAccount={onDeleteAccount}
        onRefreshQuota={onRefreshQuota}
      />,
    )

    // Quota 区分 Gemini 与 3P + 重置倒计时
    expect(screen.getAllByText('Gemini · 5h').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('3P (Claude/GPT) · 5h')).toBeTruthy()
    expect(screen.getByText('32%')).toBeTruthy()
    expect(screen.getByText('88%')).toBeTruthy()
    expect(screen.getAllByText(/后重置/).length).toBeGreaterThanOrEqual(2)

    // 一键纳管本机登录
    fireEvent.click(screen.getByTestId('account-adopt-btn-agy-dev-host'))
    expect(onAdoptLocal).toHaveBeenCalledTimes(1)

    // 停用与刷新 Quota
    fireEvent.click(screen.getByTestId('account-toggle-acc_111111111111'))
    expect(onToggleEnabled).toHaveBeenCalledWith(accounts[0]!.account, false)
    fireEvent.click(screen.getByTestId('account-refresh-acc_111111111111'))
    expect(onRefreshQuota).toHaveBeenCalledWith('acc_111111111111')

    // 编辑改名与切换为指定节点白名单（展示风控提示）
    fireEvent.click(screen.getByTestId('account-edit-acc_111111111111'))
    expect(screen.getByText(/出口代理或 Tailnet Exit Node/)).toBeTruthy()
    fireEvent.change(screen.getByTestId('account-edit-label-input'), {
      target: { value: '主力改名' },
    })
    fireEvent.click(screen.getByTestId('account-share-custom'))
    fireEvent.click(screen.getByTestId('account-edit-save-btn'))
    await waitFor(() =>
      expect(onUpdateAccount).toHaveBeenCalledWith(
        'acc_111111111111',
        expect.objectContaining({ label: '主力改名', sharedTo: ['dev-peer'] }),
      ),
    )

    // 删除二次确认
    fireEvent.click(screen.getByTestId('account-delete-acc_222222222222'))
    fireEvent.click(screen.getByTestId('account-delete-confirm-acc_222222222222'))
    await waitFor(() => expect(onDeleteAccount).toHaveBeenCalledWith(accounts[1]!.account))
  })

  it('桌面 TaskDraftView 多账号（>=2）时展示选择器并透传 accountId + accountPinned 至 task.create；单账号隐藏', async () => {
    const accounts = makeAccounts()
    const createTask = vi.fn(async () => ({ chatId: 'chat-task-1' }))
    const conn = {
      projectInspect: vi.fn(async () => ({
        projectPath: '/repo',
        exists: true,
        vcsKind: 'git-remote',
        gitInstalled: true,
        isGitRepo: true,
        hasCommits: true,
        hasRemotes: true,
        remotes: [],
        defaultBranch: 'main',
        scmBound: false,
        supportedTaskModes: ['worktree'],
        defaultTaskMode: 'worktree',
        activeInplaceTasks: [],
      })),
      gitBranches: vi.fn(async () => ({
        current: 'main',
        branches: [{ name: 'main', current: true, remote: false }],
      })),
      createTask,
      subscribe: vi.fn(() => () => undefined),
    } as never

    // 单账号时不渲染选择器（D5）
    const single = render(
      <TaskDraftView
        connection={conn}
        connectionOpen
        deviceId="dev-host"
        projectPath="/repo"
        device={DEVICES[0]}
        subscriptionAccounts={[accounts[0]!]}
        onDismiss={vi.fn()}
        onCreated={vi.fn()}
        onNotice={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('draft-account-select')).toBeNull()
    single.unmount()

    // 多账号时展示并透传 task.create
    render(
      <TaskDraftView
        connection={conn}
        connectionOpen
        deviceId="dev-host"
        projectPath="/repo"
        device={DEVICES[0]}
        subscriptionAccounts={accounts}
        onDismiss={vi.fn()}
        onCreated={vi.fn()}
        onNotice={vi.fn()}
      />,
    )
    const select = screen.getByTestId('draft-account-select') as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'acc_222222222222' } })
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '修复登录页样式' } })
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
    await waitFor(() =>
      expect(createTask).toHaveBeenCalledWith(
        'dev-host',
        expect.objectContaining({
          engine: 'agy',
          accountId: 'acc_222222222222',
          accountPinned: true,
        }),
      ),
    )
  })

  it('桌面 ComposerBar 与移动端 MobileChatComposer / MobileNewChatSheet 支持多账号切换与透传 chat.create', async () => {
    const accounts = makeAccounts()
    const onSelectDesktop = vi.fn()
    const desktop = render(
      <ChatComposer
        engine="agy"
        mode="default"
        modes={['default']}
        busy={false}
        connectionOpen
        deviceOnline
        attachments={[]}
        onAttach={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onSend={vi.fn()}
        onInterrupt={vi.fn()}
        onSetMode={vi.fn()}
        accountSelector={{
          options: [
            { id: 'acc_111111111111', label: '主力 Google Pro', subtitle: 'host-alpha' },
            { id: 'acc_222222222222', label: '备用 Google Ultra', subtitle: 'peer-beta' },
          ],
          onSelectAccount: onSelectDesktop,
        }}
      />,
    )
    fireEvent.click(screen.getByTestId('composer-account-btn'))
    fireEvent.click(screen.getByTestId('composer-account-opt-acc_222222222222'))
    expect(onSelectDesktop).toHaveBeenCalledWith('acc_222222222222')
    desktop.unmount()

    // 移动端 MobileChatComposer 底部 ActionSheet 切换账号
    const onSelectMobile = vi.fn()
    const mobileComposer = render(
      <MobileChatComposer
        testIdPrefix="mobile-chat"
        draft=""
        onDraftChange={vi.fn()}
        placeholder="输入"
        textareaAriaLabel="输入消息"
        online
        isRunning={false}
        canSteer={false}
        canQueue={false}
        images={[]}
        onAddImages={vi.fn()}
        onRemoveImage={vi.fn()}
        onSend={vi.fn()}
        onAbort={vi.fn()}
        configBar={{
          engine: 'agy',
          mode: 'default',
          modes: ['default'],
          features: new Set(),
          onSetMode: vi.fn(),
          accountSelector: {
            options: [
              { id: 'acc_111111111111', label: '主力 Google Pro', subtitle: 'host-alpha' },
              { id: 'acc_222222222222', label: '备用 Google Ultra', subtitle: 'peer-beta' },
            ],
            onSelectAccount: onSelectMobile,
          },
        }}
      />,
    )
    fireEvent.click(screen.getByTestId('mobile-chat-account-pill'))
    fireEvent.click(screen.getByTestId('mobile-chat-account-opt-acc_222222222222'))
    expect(onSelectMobile).toHaveBeenCalledWith('acc_222222222222')
    mobileComposer.unmount()

    // 移动端 MobileNewChatSheet 选择账号并透传 chat.create
    const onCreateChat = vi.fn(async () => undefined)
    render(
      <MobileNewChatSheet
        open
        devices={DEVICES}
        projects={[{ deviceId: 'dev-host', path: '/repo', addedAt: '2026-04-01T00:00:00.000Z' }]}
        subscriptionAccounts={accounts}
        onClose={vi.fn()}
        onCreateChat={onCreateChat}
      />,
    )
    fireEvent.change(screen.getByTestId('mobile-new-chat-account-select'), {
      target: { value: 'acc_222222222222' },
    })
    fireEvent.click(screen.getByRole('button', { name: '创建并进入对话' }))
    await waitFor(() =>
      expect(onCreateChat).toHaveBeenCalledWith('dev-host', '/repo', 'agy', '', {
        accountId: 'acc_222222222222',
        accountPinned: true,
      }),
    )
  })
})
