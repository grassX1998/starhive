import type { DeviceSummary, HostAgentSummary, HostProposal } from '@starhive/protocol'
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

const PROPOSAL: HostProposal = {
  id: 'prop-lock-1',
  hostId: 'project:plain',
  scope: { kind: 'project', projectPath: '/workspace/plain-dir' },
  status: 'pending',
  title: '修复非 Git 目录配置',
  category: 'bugfix',
  severity: 'high',
  fingerprint: 'fp-lock-1',
  summary: '更新配置文件',
  context: '非 Git 目录',
  proposedPlan: '直接修改配置',
  affectedFiles: ['config.json'],
  createdAt: '2026-12-04T08:00:00.000Z',
  updatedAt: '2026-12-04T08:00:00.000Z',
}

const SUMMARY: HostAgentSummary = {
  hostId: 'project:plain',
  scope: { kind: 'project', projectPath: '/workspace/plain-dir' },
  title: 'plain-dir',
  turnState: 'idle',
  modelSelection: {},
  activeTasksCount: 1,
  pendingDecisionsCount: 0,
  pendingProposalsCount: 1,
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

const DEVICES: readonly DeviceSummary[] = [DEVICE]
const HOST_AGENTS_BY_DEVICE: Record<string, HostAgentSummary[]> = { 'dev-1': [SUMMARY] }
const MOCK_API = {
  getWorkspaceStatus: vi.fn(async () => ({ canWrite: true, isRoot: true, pendingRequests: [] })),
} as unknown as ApiClient

function Harness(props: {
  connection: UiConnection
  onOpenProjectChat: (projectKey: string, chatId: string) => void
  onToast: (msg: string) => void
}) {
  const inbox = useHostAgentInbox({
    api: MOCK_API,
    auth: 'authed',
    connection: props.connection,
    connectionOpen: true,
    devices: DEVICES,
    hostAgentsByDevice: HOST_AGENTS_BY_DEVICE,
    onOpenProjectChat: props.onOpenProjectChat,
    onToast: props.onToast,
  })

  return (
    <div>
      {inbox.pendingProposals.map(item => (
        <button
          key={item.id}
          type="button"
          data-testid={`approve-${item.id}`}
          onClick={() => void inbox.approveProposal(item)}
        >
          批准 {item.proposal.title}
        </button>
      ))}
      {inbox.conflictDialog}
    </div>
  )
}

describe('useHostAgentInbox 侧栏审批非 Git 独占锁冲突', () => {
  it('遇 INPLACE_LOCKED 时弹出锁冲突弹窗，支持一键归档占用任务并派发', async () => {
    let calls = 0
    const approveProposal = vi.fn(async () => {
      calls += 1
      if (calls === 1) {
        throw new Error('INPLACE_LOCKED:chat-holder-1:旧配置任务')
      }
      return { taskChatId: 'chat-new-2' }
    })
    const archiveTask = vi.fn(async () => ({ archived: true }))
    const connection = {
      subscribe: vi.fn(() => () => undefined),
      archiveTask,
      hostAgent: {
        listProposals: vi.fn(async () => ({ proposals: [PROPOSAL] })),
        approveProposal,
      },
    } as unknown as UiConnection

    const onToast = vi.fn()
    render(<Harness connection={connection} onOpenProjectChat={vi.fn()} onToast={onToast} />)

    const approveBtn = await waitFor(() => screen.getByTestId('approve-prop-lock-1'))
    fireEvent.click(approveBtn)

    const dialog = await waitFor(() => screen.getByTestId('inplace-lock-conflict-dialog'))
    expect(dialog.textContent).toContain('旧配置任务')
    expect(dialog.textContent).toContain('chat-holder-1')

    fireEvent.click(screen.getByTestId('inplace-lock-archive-retry'))
    await waitFor(() => {
      expect(archiveTask).toHaveBeenCalledWith('dev-1', 'chat-holder-1', false)
      expect(approveProposal).toHaveBeenCalledTimes(2)
    })
    await waitFor(() => expect(screen.queryByTestId('inplace-lock-conflict-dialog')).toBeNull())
    expect(screen.queryByTestId('approve-prop-lock-1')).toBeNull()
  })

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
    const hostAgentsByDevice = { 'dev-1': [SUMMARY] }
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
        hostAgentsByDevice,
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
})
