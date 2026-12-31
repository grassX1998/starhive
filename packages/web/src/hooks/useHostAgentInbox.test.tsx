import type { DeviceSummary, HostAgentSummary } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ApiClient } from '../api/client'
import type { UiConnection } from '../conn/UiConnection'
import { useHostAgentInbox } from './useHostAgentInbox'

afterEach(() => cleanup())

const DEVICE: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'macbook-pro',
  os: 'darwin',
  arch: 'arm64',
  version: '0.45.0',
  home: '/Users/demo',
  status: 'online',
  lastSeenAt: '2026-12-04T08:00:00.000Z',
}

const SUMMARY: HostAgentSummary = {
  hostId: 'project:plain',
  scope: { kind: 'project', projectPath: '/workspace/plain-dir' },
  title: 'plain-dir',
  turnState: 'idle',
  modelSelection: {},
  activeTasksCount: 1,
  pendingDecisionsCount: 0,
  enabledCronsCount: 0,
  compression: {
    estimatedTokens: 0,
    softBudgetTokens: 14000,
    hardBudgetTokens: 24000,
    compressedSpans: 0,
    prunedToolResults: 0,
    archiveDigestCount: 0,
    memoryBytes: 0,
  },
  lastSeq: 1,
  updatedAt: '2026-12-04T08:00:00.000Z',
}

describe('useHostAgentInbox 侧栏待审批摘要与快捷审批', () => {
  it('聚合待审批摘要并支持侧栏 quickApproveChat 原地调用 approveChat', async () => {
    const approveChat = vi.fn(async () => undefined)
    const getBoard = vi.fn(async () => ({
      board: {
        activeTasks: [],
        pendingDecisions: [
          {
            chatId: 'chat-wait-1',
            taskTitle: '执行迁移',
            projectPath: '/repo/demo',
            kind: 'approval' as const,
            requestId: 'req-approve-99',
            summary: '运行测试脚本',
            tool: 'Bash',
            command: 'pnpm test',
          },
        ],
        pendingTaskConfirmations: [],
        updatedAt: '2026-04-01T00:00:00.000Z',
      },
    }))
    const connection = {
      subscribe: vi.fn(() => () => undefined),
      approveChat,
      bot: {
        get: getBoard,
      },
    } as unknown as UiConnection
    const onRefreshDeviceChats = vi.fn()
    const onToast = vi.fn()

    const api = {
      getWorkspaceStatus: vi.fn(async () => ({ canWrite: true, isRoot: true, pendingRequests: [] })),
    } as unknown as ApiClient
    const devices = [DEVICE]
    const waitingChat = {
      chatId: 'chat-wait-1',
      engine: 'agy' as const,
      cwd: '/repo/demo',
      mode: 'default' as const,
      title: '执行迁移',
      turnState: 'idle' as const,
      pendingApprovals: 1,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
      lastSeq: 2,
    }
    const chatsByDevice = { 'dev-1': [waitingChat] }

    function QuickApproveHarness() {
      const inbox = useHostAgentInbox({
        api,
        auth: 'authed',
        connection,
        connectionOpen: true,
        devices,
        chatsByDevice,
        onRefreshDeviceChats,
        onToast,
      })
      const preview = inbox.approvalPreviewsByChat['dev-1\u0000chat-wait-1']
      return (
        <div>
          <span data-testid="preview-cmd">{preview?.command ?? ''}</span>
          <button
            type="button"
            data-testid="quick-approve-btn"
            onClick={() =>
              void inbox.quickApproveChat(
                {
                  hotkeyId: 'chat-wait-1',
                  projectKey: 'dev-1\u0000/repo/demo',
                  projectName: 'demo',
                  projectPath: '/repo/demo',
                  duplicateProject: false,
                  device: DEVICE,
                  offline: false,
                  chat: {
                    chatId: 'chat-wait-1',
                    engine: 'agy',
                    cwd: '/repo/demo',
                    mode: 'default',
                    turnState: 'idle',
                    pendingApprovals: 1,
                    createdAt: '2026-04-01T00:00:00.000Z',
                    updatedAt: '2026-04-01T00:00:00.000Z',
                    lastSeq: 2,
                  },
                  bucket: 'attention',
                  attentionKind: 'waiting',
                  merged: false,
                  unread: false,
                  promotedSession: false,
                },
                'once',
              )
            }
          >
            允许
          </button>
        </div>
      )
    }

    render(<QuickApproveHarness />)
    await waitFor(() => expect(screen.getByTestId('preview-cmd').textContent).toBe('pnpm test'))
    fireEvent.click(screen.getByTestId('quick-approve-btn'))
    await waitFor(() => {
      expect(approveChat).toHaveBeenCalledWith('dev-1', 'chat-wait-1', 'req-approve-99', 'once')
      expect(onRefreshDeviceChats).toHaveBeenCalledWith('dev-1')
      expect(onToast).toHaveBeenCalledWith('已允许本次操作')
    })
  })

  it('quickApproveChat 支持 boundMission 真实审批并在 preview 缺失时刷新设备会话并跳转', async () => {
    const approveChat = vi.fn(async () => undefined)
    const getBoard = vi.fn(async () => ({
      board: {
        activeTasks: [],
        pendingDecisions: [],
        pendingTaskConfirmations: [],
        updatedAt: '2026-04-01T00:00:00.000Z',
      },
    }))
    const connection = {
      subscribe: vi.fn(() => () => undefined),
      approveChat,
      bot: { get: getBoard },
    } as unknown as UiConnection
    const onRefreshDeviceChats = vi.fn()
    const onOpenProjectChat = vi.fn()
    const onToast = vi.fn()
    const api = {
      getWorkspaceStatus: vi.fn(async () => ({ canWrite: true, isRoot: true, pendingRequests: [] })),
    } as unknown as ApiClient

    function FallbackHarness() {
      const inbox = useHostAgentInbox({
        api,
        auth: 'authed',
        connection,
        connectionOpen: true,
        devices: [DEVICE],
        chatsByDevice: { 'dev-1': [] },
        onRefreshDeviceChats,
        onOpenProjectChat,
        onToast,
      })
      return (
        <button
          type="button"
          data-testid="approve-bound-mission"
          onClick={() =>
            void inbox.quickApproveChat(
              {
                hotkeyId: 'plan-1',
                projectKey: 'dev-1\u0000/repo/demo',
                projectName: 'demo',
                projectPath: '/repo/demo',
                duplicateProject: false,
                device: DEVICE,
                offline: false,
                chat: {
                  chatId: 'plan-1',
                  engine: 'agy',
                  cwd: '/repo/demo',
                  mode: 'default',
                  turnState: 'idle',
                  pendingApprovals: 0,
                  createdAt: '2026-04-01T00:00:00.000Z',
                  updatedAt: '2026-04-01T00:00:00.000Z',
                  lastSeq: 1,
                },
                boundMission: {
                  chatId: 'miss-1',
                  engine: 'agy',
                  cwd: '/repo/demo',
                  mode: 'default',
                  taskKind: 'orchestrator',
                  turnState: 'idle',
                  pendingApprovals: 1,
                  createdAt: '2026-04-01T00:00:00.000Z',
                  updatedAt: '2026-04-01T00:00:00.000Z',
                  lastSeq: 2,
                },
                bucket: 'attention',
                attentionKind: 'waiting',
                merged: false,
                unread: false,
                promotedSession: false,
              },
              'once',
            )
          }
        >
          触发
        </button>
      )
    }

    render(<FallbackHarness />)
    fireEvent.click(screen.getByTestId('approve-bound-mission'))
    await waitFor(() => {
      expect(approveChat).not.toHaveBeenCalled()
      expect(onRefreshDeviceChats).toHaveBeenCalledWith('dev-1')
      expect(onOpenProjectChat).toHaveBeenCalledWith('dev-1\u0000/repo/demo', 'miss-1')
    })
  })

  it('quickApproveChat 对高危命令执行层二次拦截，拒绝静默放行并跳转对话内确认', async () => {
    const approveChat = vi.fn(async () => undefined)
    const getBoard = vi.fn(async () => ({
      board: {
        activeTasks: [],
        pendingDecisions: [
          {
            chatId: 'chat-danger-1',
            taskTitle: '强推分支',
            projectPath: '/repo/demo',
            kind: 'approval' as const,
            requestId: 'req-danger-1',
            summary: '强制推送远程分支',
            tool: 'Bash',
            command: 'git push origin main --force',
          },
        ],
        pendingTaskConfirmations: [],
        updatedAt: '2026-04-01T00:00:00.000Z',
      },
    }))
    const connection = {
      subscribe: vi.fn(() => () => undefined),
      approveChat,
      bot: {
        get: getBoard,
      },
    } as unknown as UiConnection
    const onOpenProjectChat = vi.fn()
    const onToast = vi.fn()
    const api = {
      getWorkspaceStatus: vi.fn(async () => ({ canWrite: true, isRoot: true, pendingRequests: [] })),
    } as unknown as ApiClient
    const devices = [DEVICE]
    const dangerChat = {
      chatId: 'chat-danger-1',
      engine: 'agy' as const,
      cwd: '/repo/demo',
      mode: 'default' as const,
      title: '强推分支',
      turnState: 'idle' as const,
      pendingApprovals: 1,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
      lastSeq: 2,
    }
    const chatsByDevice = { 'dev-1': [dangerChat] }

    function DangerHarness() {
      const inbox = useHostAgentInbox({
        api,
        auth: 'authed',
        connection,
        connectionOpen: true,
        devices,
        chatsByDevice,
        onOpenProjectChat,
        onToast,
      })
      const preview = inbox.approvalPreviewsByChat['dev-1\u0000chat-danger-1']
      return (
        <div>
          <span data-testid="danger-cmd">{preview?.command ?? ''}</span>
          <button
            type="button"
            data-testid="danger-approve-btn"
            onClick={() =>
              void inbox.quickApproveChat(
                {
                  hotkeyId: 'chat-danger-1',
                  projectKey: 'dev-1\u0000/repo/demo',
                  projectName: 'demo',
                  projectPath: '/repo/demo',
                  duplicateProject: false,
                  device: DEVICE,
                  offline: false,
                  chat: dangerChat,
                  bucket: 'attention',
                  attentionKind: 'waiting',
                  merged: false,
                  unread: false,
                  promotedSession: false,
                },
                'once',
              )
            }
          >
            允许
          </button>
        </div>
      )
    }

    render(<DangerHarness />)
    await waitFor(() =>
      expect(screen.getByTestId('danger-cmd').textContent).toBe('git push origin main --force'),
    )
    fireEvent.click(screen.getByTestId('danger-approve-btn'))
    await waitFor(() => {
      expect(approveChat).not.toHaveBeenCalled()
      expect(onOpenProjectChat).toHaveBeenCalledWith('dev-1\u0000/repo/demo', 'chat-danger-1')
      expect(onToast).toHaveBeenCalledWith('高风险操作请在对话内确认')
    })
  })

  it('修复 #6：多设备并发仅触发 1 次 bot.get、远端最后一条审批清空后清除旧预览、纯 bot 模式支持 quickApproveChat 补拉', async () => {
    const device2: DeviceSummary = { ...DEVICE, deviceId: 'dev-2', hostname: 'linux-box' }
    const listeners = new Set<(ev: import('../conn/types').ConnectionEvent) => void>()
    const approveChat = vi.fn(async () => undefined)
    const botGet = vi.fn(async () => ({
      board: {
        activeTasks: [],
        pendingDecisions: [
          {
            chatId: 'chat-dev1',
            deviceId: 'dev-1',
            taskTitle: '任务1',
            projectPath: '/repo/a',
            kind: 'approval' as const,
            requestId: 'req-1',
            summary: '运行检查',
            tool: 'Bash',
            command: 'pnpm lint',
          },
          {
            chatId: 'chat-dev2',
            deviceId: 'dev-2',
            taskTitle: '远端任务2',
            projectPath: '/repo/b',
            kind: 'approval' as const,
            requestId: 'req-2',
            summary: '运行测试',
            tool: 'Bash',
            command: 'pnpm test',
          },
        ],
        pendingTaskConfirmations: [],
        updatedAt: '2026-04-01T00:00:00.000Z',
      },
    }))
    // 纯 connection.bot 模式（无 connection.hostAgent）
    const connection = {
      subscribe: (fn: (ev: import('../conn/types').ConnectionEvent) => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      approveChat,
      bot: { get: botGet },
    } as unknown as UiConnection
    const api = {
      getWorkspaceStatus: vi.fn(async () => ({ canWrite: true, isRoot: true, pendingRequests: [] })),
    } as unknown as ApiClient
    const makeChat = (chatId: string) => ({
      chatId,
      engine: 'agy' as const,
      cwd: '/repo/a',
      mode: 'default' as const,
      turnState: 'idle' as const,
      pendingApprovals: 1,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
      lastSeq: 2,
    })
    const devices = [DEVICE, device2]
    const chatsByDevice = {
      'dev-1': [makeChat('chat-dev1')],
      'dev-2': [makeChat('chat-dev2')],
    }
    const onToast = vi.fn()

    function PureBotHarness() {
      const inbox = useHostAgentInbox({
        api,
        auth: 'authed',
        connection,
        connectionOpen: true,
        devices,
        chatsByDevice,
        onToast,
      })
      return (
        <div>
          <span data-testid="p1">{inbox.approvalPreviewsByChat['dev-1\u0000chat-dev1']?.command ?? ''}</span>
          <span data-testid="p2">{inbox.approvalPreviewsByChat['dev-2\u0000chat-dev2']?.command ?? ''}</span>
          <button
            type="button"
            data-testid="approve-missing-preview"
            onClick={() =>
              void inbox.quickApproveChat(
                {
                  hotkeyId: 'chat-dev2',
                  projectKey: 'dev-2\u0000/repo/b',
                  projectName: 'b',
                  projectPath: '/repo/b',
                  duplicateProject: false,
                  device: device2,
                  offline: false,
                  chat: makeChat('chat-dev2'),
                  bucket: 'attention',
                  attentionKind: 'waiting',
                  merged: false,
                  unread: false,
                  promotedSession: false,
                },
                'once',
              )
            }
          >
            快速审批
          </button>
        </div>
      )
    }

    render(<PureBotHarness />)
    await waitFor(() => {
      expect(screen.getByTestId('p1').textContent).toBe('pnpm lint')
      expect(screen.getByTestId('p2').textContent).toBe('pnpm test')
    })
    // 多设备并发仅触发 1 次 bot.get(STARHIVE_BOT_ID)
    expect(botGet).toHaveBeenCalledTimes(1)

    // 远端 dev-2 最后一条审批清空后，bot-event(state_board) 仅剩 dev-1 -> dev-2 旧预览必须被清除
    for (const fn of listeners) {
      fn({
        type: 'bot-event',
        botId: 'bot:starhive',
        hostDeviceId: 'dev-1',
        event: {
          type: 'state_board',
          board: {
            generatedAt: '2026-04-01T00:01:00.000Z',
            scope: { kind: 'device' },
            activeTasks: [],
            pendingDecisions: [
              {
                chatId: 'chat-dev1',
                deviceId: 'dev-1',
                taskTitle: '任务1',
                projectPath: '/repo/a',
                kind: 'approval',
                requestId: 'req-1',
                summary: '运行检查',
                tool: 'Bash',
                command: 'pnpm lint',
                createdAt: '2026-04-01T00:00:00.000Z',
              },
            ],
            pendingTaskConfirmations: [],
            enabledCronsCount: 0,
          },
        },
      })
    }
    await waitFor(() => {
      expect(screen.getByTestId('p2').textContent).toBe('')
      expect(screen.getByTestId('p1').textContent).toBe('pnpm lint')
    })

    // 纯 connection.bot 模式下 preview 缺失时，quickApproveChat 应补拉 bot.get 并成功审批
    fireEvent.click(screen.getByTestId('approve-missing-preview'))
    await waitFor(() => {
      expect(botGet).toHaveBeenCalledTimes(2)
      expect(approveChat).toHaveBeenCalledWith('dev-2', 'chat-dev2', 'req-2', 'once')
    })
  })

  it('High-8：缺失 d.deviceId 的宿主本机决策严格归属真实 starhiveHostDeviceId 而非 changedDevices[0]，宿主离线自动清空旧预览', async () => {
    const devRoot: DeviceSummary = { ...DEVICE, deviceId: 'dev-root', hostname: 'root-box', status: 'online' }
    const devGpu: DeviceSummary = { ...DEVICE, deviceId: 'dev-gpu', hostname: 'gpu-box', status: 'online' }
    const botGet = vi.fn(async () => ({
      board: {
        activeTasks: [],
        pendingDecisions: [
          {
            chatId: 'chat-root-local',
            taskTitle: '宿主本机任务',
            projectPath: '/repo/root',
            kind: 'approval' as const,
            requestId: 'req-root',
            summary: '执行本机命令',
            tool: 'Bash',
            command: 'pnpm build',
          },
          {
            chatId: 'chat-gpu-remote',
            deviceId: 'dev-gpu',
            taskTitle: '远端 GPU 任务',
            projectPath: '/repo/gpu',
            kind: 'question' as const,
            requestId: 'req-gpu',
            summary: '确认批次大小？',
          },
        ],
        pendingTaskConfirmations: [],
        updatedAt: '2026-04-01T00:00:00.000Z',
      },
    }))
    const connection = {
      subscribe: vi.fn(() => () => undefined),
      approveChat: vi.fn(async () => undefined),
      bot: { get: botGet },
    } as unknown as UiConnection
    const api = {
      getWorkspaceStatus: vi.fn(async () => ({ canWrite: true, isRoot: true, pendingRequests: [] })),
    } as unknown as ApiClient
    const makeWaitChat = (chatId: string) => ({
      chatId,
      engine: 'agy' as const,
      cwd: '/repo',
      mode: 'default' as const,
      turnState: 'idle' as const,
      pendingApprovals: 1,
      createdAt: '2026-04-01T00:00:00.000Z',
      updatedAt: '2026-04-01T00:00:00.000Z',
      lastSeq: 1,
    })

    function HostAttributionHarness({ devices }: { devices: DeviceSummary[] }) {
      const inbox = useHostAgentInbox({
        api,
        auth: 'authed',
        connection,
        connectionOpen: true,
        devices,
        starhiveHostDeviceId: 'dev-root',
        // 故意让 dev-gpu 排在最前触发变更，dev-root 也有待审批
        chatsByDevice: {
          'dev-gpu': [makeWaitChat('chat-gpu-remote')],
          'dev-root': [makeWaitChat('chat-root-local')],
        },
        onToast: vi.fn(),
      })
      return (
        <div>
          <span data-testid="root-preview">{inbox.approvalPreviewsByChat['dev-root\u0000chat-root-local']?.command ?? ''}</span>
          <span data-testid="wrong-gpu-preview">{inbox.approvalPreviewsByChat['dev-gpu\u0000chat-root-local']?.command ?? ''}</span>
          <span data-testid="gpu-preview">{inbox.approvalPreviewsByChat['dev-gpu\u0000chat-gpu-remote']?.summary ?? ''}</span>
        </div>
      )
    }

    const { rerender } = render(<HostAttributionHarness devices={[devGpu, devRoot]} />)
    await waitFor(() => {
      expect(screen.getByTestId('root-preview').textContent).toBe('pnpm build')
      expect(screen.getByTestId('gpu-preview').textContent).toBe('确认批次大小？')
    })
    // 缺失 d.deviceId 的本机决策绝不会错归 changedDevices[0] (dev-gpu)
    expect(screen.getByTestId('wrong-gpu-preview').textContent).toBe('')
    expect(botGet).toHaveBeenCalledTimes(1)

    // Starhive 宿主 dev-root 离线后自动清空旧预览，不再发起无意义 bot.get
    rerender(<HostAttributionHarness devices={[devGpu, { ...devRoot, status: 'offline' }]} />)
    await waitFor(() => {
      expect(screen.getByTestId('root-preview').textContent).toBe('')
      expect(screen.getByTestId('gpu-preview').textContent).toBe('')
    })
    expect(botGet).toHaveBeenCalledTimes(1)
  })
})
