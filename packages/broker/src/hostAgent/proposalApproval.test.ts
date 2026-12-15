import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ChatManager } from '../chat/manager.js'
import { TaskConfirmationStore } from './confirmationStore.js'
import { deviceWorkspacePathFor } from './deviceWorkspace.js'
import { approveDeviceProposal, type ManagerHelperDeps } from './managerHelpers.js'
import { ProposalStore } from './proposalStore.js'
import { HostAgentStore } from './store.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE } from './storeHelpers.js'
import { HostTaskBridge } from './taskBridge.js'
import { buildScopedControlTools } from './toolsScoped.js'
import type { HostToolsBackend } from './toolsShared.js'

const tempDirs: string[] = []
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-prop-approval-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function buildDeps(root: string, dispatchOps: Array<{ op: string; body: unknown }>): ManagerHelperDeps {
  const store = new HostAgentStore(root)
  const proposals = new ProposalStore(root)
  const confirmations = new TaskConfirmationStore(root)
  const fakeChat = {
    dispatch: vi.fn(async (op: string, body: unknown) => {
      dispatchOps.push({ op, body })
      if (op === 'task.create') {
        return {
          chatId: `chat-dev-${dispatchOps.length}`,
          worktree: { branch: 'task/device-ops' },
          workspace: { mode: 'worktree' },
        }
      }
      return {}
    }),
  } as unknown as ChatManager

  const taskBridge = new HostTaskBridge({
    brokerRoot: root,
    getChat: () => fakeChat,
    listManagedProjects: () => ['/workspace/app-a'],
    proposals,
    confirmations,
    countEnabledCrons: () => 0,
  })

  return {
    store,
    proposals,
    confirmations,
    taskBridge,
    ensureMeta: () => store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-15T00:00:00.000Z'),
    listManagedProjects: () => ['/workspace/app-a'],
    listCrons: () => [],
    resolveLlmRoute: () => ({ ok: false, reason: 'unused' }),
    getTurnState: () => 'idle',
    now: () => new Date('2026-12-15T01:00:00.000Z'),
    emit: vi.fn(),
    buildSummary: vi.fn(async () => ({}) as never),
    broadcastDeviceState: vi.fn(async () => undefined),
    runWithProposalLock: async fn => fn(),
  }
}

describe('非项目级提案与 append_memory 审批闭环', () => {
  it('approveDeviceProposal 派发 scope.kind=device 提案至 device-workspace 并更新提案状态', async () => {
    const root = makeRoot()
    const dispatchOps: Array<{ op: string; body: unknown }> = []
    const deps = buildDeps(root, dispatchOps)

    const created = deps.proposals.create(
      {
        scope: { kind: 'device' },
        title: '清理设备级失效记忆索引',
        category: 'dcp_memory',
        severity: 'medium',
        fingerprint: 'dcp:device-clean',
        summary: '清理过期设备索引并校验目录状态',
        context: '检测到残留设备索引文件',
        proposedPlan: '在设备工作区执行巡检并清理失效条目',
        affectedFiles: [],
        suggestedEngine: 'claude',
        applyAction: 'dispatch_task',
      },
      '2026-12-15T00:00:00.000Z',
    )
    expect(created).not.toBeNull()

    const res = await approveDeviceProposal(deps, {
      proposalId: created!.id,
      engine: 'claude',
      userNote: '优先保留最近 7 天记录',
    })

    expect(res.taskChatId).toBe('chat-dev-1')
    expect(res.proposal.status).toBe('dispatched')
    expect(res.proposal.dispatchedTaskChatId).toBe('chat-dev-1')
    expect(dispatchOps).toHaveLength(1)
    expect(dispatchOps[0]!.op).toBe('task.create')
    expect((dispatchOps[0]!.body as { projectPath?: string }).projectPath).toBe(
      deviceWorkspacePathFor(root),
    )
    expect((dispatchOps[0]!.body as { engine?: string }).engine).toBe('claude')
    expect(deps.emit).toHaveBeenCalledWith(
      DEVICE_HOST_ID,
      DEVICE_HOST_SCOPE,
      expect.objectContaining({ type: 'proposals_changed' }),
    )
  })

  it('approveDeviceProposal 采纳 append_memory 提案时直接写入 memory.md 且不派发任务', async () => {
    const root = makeRoot()
    const dispatchOps: Array<{ op: string; body: unknown }> = []
    const deps = buildDeps(root, dispatchOps)

    const created = deps.proposals.create(
      {
        scope: { kind: 'device' },
        title: '沉淀端口冲突排障规则',
        category: 'dcp_memory',
        severity: 'low',
        fingerprint: 'dcp:port-rule',
        summary: '记录隔离端口约定',
        context: '多次遇到默认端口占用',
        proposedPlan: '本地 E2E 与排障统一使用隔离端口 19xxx。',
        affectedFiles: [],
        applyAction: 'append_memory',
      },
      '2026-12-15T00:00:00.000Z',
    )
    expect(created).not.toBeNull()

    const res = await approveDeviceProposal(deps, {
      proposalId: created!.id,
      userNote: '适用全部 Linux/macOS 节点',
    })

    expect(res.taskChatId).toBeUndefined()
    expect(res.proposal.status).toBe('dispatched')
    expect(res.proposal.dispatchedTaskChatId).toBeUndefined()
    expect(res.proposal.adoptedAt).toBe('2026-12-15T01:00:00.000Z')
    expect(dispatchOps).toHaveLength(0)

    const memory = deps.store.readMemory(DEVICE_HOST_ID)
    expect(memory).toContain('沉淀端口冲突排障规则')
    expect(memory).toContain('本地 E2E 与排障统一使用隔离端口 19xxx。')
    expect(memory).toContain('适用全部 Linux/macOS 节点')
  })

  it('approve_proposal 工具描述明确覆盖项目级 Worktree Task、设备级运维 Task 与 append_memory', () => {
    const tools = buildScopedControlTools(DEVICE_HOST_SCOPE, {} as HostToolsBackend)
    const approveTool = tools.find(t => t.name === 'approve_proposal')
    expect(approveTool).toBeDefined()
    expect(approveTool!.description).toContain('Worktree')
    expect(approveTool!.description).toContain('设备级')
    expect(approveTool!.description).toContain('append_memory')
  })
})
