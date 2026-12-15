import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ChatManager } from '../chat/manager.js'
import { HierarchicalMemoryStore } from '../memory/index.js'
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
    memoryStore: new HierarchicalMemoryStore(root),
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

describe('非项目级提案审批与存量脏提案清理闭环', () => {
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

  it('ProposalStore 读取时安全忽略存量 session-review:* 与 append_memory 脏 pending 提案', async () => {
    const root = makeRoot()
    const dispatchOps: Array<{ op: string; body: unknown }> = []
    const deps = buildDeps(root, dispatchOps)

    const valid = deps.proposals.create(
      {
        scope: { kind: 'device' },
        title: '保留正常设备运维提案',
        category: 'ops',
        severity: 'medium',
        fingerprint: 'ops:disk-cleanup',
        summary: '清理过期日志',
        context: '磁盘告警',
        proposedPlan: '执行日志轮转',
        affectedFiles: [],
      },
      '2026-12-15T00:00:00.000Z',
    )
    expect(valid).not.toBeNull()

    // 写入包含旧 session-review:* 与旧 append_memory 的持久化 JSON，模拟历史脏数据
    const { readFileSync, writeFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const proposalsFile = join(root, 'state', 'proposals', 'device-self', 'proposals.json')
    const raw = JSON.parse(readFileSync(proposalsFile, 'utf8')) as unknown[]
    raw.push(
      {
        ...valid!,
        id: 'prop-legacy-session-review',
        fingerprint: 'session-review:memory_underutilized:device-self',
        title: '旧 session-review 脏提案',
        status: 'pending',
      },
      {
        ...valid!,
        id: 'prop-legacy-append-memory',
        fingerprint: 'dcp:legacy-memory-rule',
        title: '旧 append_memory 脏提案',
        applyAction: 'append_memory',
        status: 'pending',
      },
    )
    writeFileSync(proposalsFile, JSON.stringify(raw, null, 2), 'utf8')

    const listed = deps.proposals.list(DEVICE_HOST_ID, 'pending')
    expect(listed.map(p => p.id)).toEqual([valid!.id])
  })

  it('approve_proposal 工具描述明确覆盖项目级 Worktree Task、设备级运维 Task 与 upsert_flow', () => {
    const tools = buildScopedControlTools(DEVICE_HOST_SCOPE, {} as HostToolsBackend)
    const approveTool = tools.find(t => t.name === 'approve_proposal')
    expect(approveTool).toBeDefined()
    expect(approveTool!.description).toContain('Worktree')
    expect(approveTool!.description).toContain('设备级')
    expect(approveTool!.description).toContain('upsert_flow')
  })
})
