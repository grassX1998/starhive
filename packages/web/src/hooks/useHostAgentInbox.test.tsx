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
      hostAgent: {
        listProposals: vi.fn(async () => ({ proposals: [] })),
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
      engine: 'claude' as const,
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
                    engine: 'claude',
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
      hostAgent: { listProposals: vi.fn(async () => ({ proposals: [] })), get: getBoard },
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
      hostAgent: {
        listProposals: vi.fn(async () => ({ proposals: [] })),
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
      engine: 'claude' as const,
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
})
