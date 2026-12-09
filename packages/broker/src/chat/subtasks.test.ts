import { PassThrough } from 'node:stream'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ChatSummary, LinkedSubtaskRef } from '@starhive/protocol'
import { describe, expect, it, vi } from 'vitest'

import { ChatOpError } from './errors.js'
import { appendChatEvents, ensureChatDir, readChatMeta, writeChatMeta } from './log.js'
import { createSubtaskOpHandlers } from './managerParts/subtasks.js'
import { archiveTaskInternal } from './managerParts/taskArchive.js'
import { createTaskOpHandlers } from './managerParts/tasks.js'
import type { ChatManagerOpsContext } from './managerParts/types.js'
import { createSubtaskIpcServer } from './subtaskIpc.js'
import { runTaskMcpServer } from './taskMcpServer.js'

async function makeTempRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'starhive-subtask-test-'))
}

describe('decentralized Subtask lifecycle, IPC, and built-in task-mcp', () => {
  it('supports idempotent subtask creation, anti-recursion, strict owner dispatch, and MCP JSON-RPC', async () => {
    const tmpBase = await makeTempRoot()
    const root = join(tmpBase, 'broker')
    await mkdir(root, { recursive: true, mode: 0o700 })
    try {
      const parentChatId = 'parent000001'
      const childChatId = 'subchat00001'
      const projectA = join(root, 'repo-a')
      const projectB = join(root, 'repo-b')
      await ensureChatDir(root, parentChatId)
      await writeChatMeta(root, {
        chatId: parentChatId,
        engine: 'claude',
        cwd: projectA,
        mode: 'default',
        title: '主任务 A',
        kind: 'task',
        projectPath: projectA,
        worktree: { path: projectA, branch: 'task/a', baseBranch: 'main', managed: true },
        createdAt: '2026-11-25T00:00:00.000Z',
        updatedAt: '2026-11-25T00:00:00.000Z',
        configRev: 0,
        baseSeq: 0,
        hostInstances: [],
        pendingNativeConfirms: [],
      })

      let seq = 0
      const sentToHost: Array<{ chatId: string; op: string; body: unknown }> = []
      const fakeCtx = {
        root,
        selfNodeId: 'node-a',
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        now: () => new Date('2026-11-25T01:00:00.000Z'),
        sink: { sendEvent: () => true },
        launcher: { ensure: vi.fn(), stop: vi.fn(), isAlive: vi.fn(async () => true) },
        git: {
          branches: vi.fn(async () => ({ branches: [{ name: 'main', current: true }] })),
          worktreeCreate: vi.fn(async () => ({
            path: join(root, 'wt-b'),
            branch: 'task/sub-b',
            baseBranch: 'main',
          })),
          worktreeRemove: vi.fn(async () => undefined),
          branchDelete: vi.fn(async () => undefined),
          status: vi.fn(async () => ({
            branch: 'task/sub-b',
            changes: [{ path: 'src/sdk.ts', kind: 'modified', staged: false }],
          })),
        },
        env: {},
        setupScriptTimeoutMs: 5000,
        systemEnginesAllowed: () => true,
        lazyEventsAllowed: () => true,
        tasksAllowed: () => true,
        notifyChatsChanged: vi.fn(),
        runtimes: new Map(),
        listSummaryCache: new Map(),
        withCwdLock: async <T>(_cwd: string, fn: () => Promise<T>) => fn(),
        runtimeFor: (chatId: string) => ({ chatId, connected: true }) as never,
        resolveChatCwd: async (cwd: string) => cwd,
        allocateChatId: async () => `subchat${String(++seq).padStart(5, '0')}`,
        requireMeta: async (chatId: string) => {
          const meta = await readChatMeta(root, chatId)
          if (meta === null) throw new Error('not found')
          return meta
        },
        closeServer: vi.fn(async () => undefined),
        ensureServer: vi.fn(async () => undefined),
        waitForConnection: vi.fn(async () => undefined),
        waitForAttach: vi.fn(async () => undefined),
        recoverAfterHostDeath: vi.fn(async () => undefined),
        ensureHost: async (chatId: string) => {
          const meta = await readChatMeta(root, chatId)
          if (meta === null) throw new Error('not found')
          return meta
        },
        recycleIfStale: vi.fn(async () => undefined),
        requestHost: async (runtime: { chatId: string }, op: string, body: unknown) => {
          sentToHost.push({ chatId: runtime.chatId, op, body })
          return {}
        },
        emit: vi.fn(),
      } as unknown as ChatManagerOpsContext

      const handlers = createSubtaskOpHandlers(fakeCtx)
      const ipc = createSubtaskIpcServer({
        root,
        local: {
          dispatch: async (op, body) => {
            if (op === 'subtask.create') return handlers.handleSubtaskCreate(body)
            if (op === 'subtask.dispatch') return handlers.handleSubtaskDispatch(body)
            if (op === 'subtask.detail') return handlers.handleSubtaskDetail(body)
            throw new Error(`unexpected op ${op}`)
          },
          attachSubtaskLink: (pId, link: LinkedSubtaskRef) => handlers.attachSubtaskLink(pId, link),
        },
        transport: {
          selfNodeId: 'node-a',
          listClusterProjects: async () => [
            { nodeId: 'node-a', hostname: 'hub-node', online: true, path: projectA, name: 'repo-a' },
            { nodeId: 'node-a', hostname: 'hub-node', online: true, path: projectB, name: 'repo-b' },
          ],
          callNode: vi.fn(),
        },
      })
      await ipc.start()

      try {
        const parentToken = ipc.issueToken(parentChatId)
        const stdin = new PassThrough()
        const outputs: string[] = []
        const serverDone = runTaskMcpServer(
          { STARHIVE_TASK_IPC: ipc.socketPath, STARHIVE_TASK_TOKEN: parentToken },
          {
            stdin,
            stdout: {
              write(chunk: string) {
                outputs.push(chunk)
                return true
              },
            },
          },
        )

        const sendRpc = (payload: Record<string, unknown>): void => {
          stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`)
        }

        sendRpc({ id: 1, method: 'initialize', params: {} })
        sendRpc({ id: 2, method: 'tools/list', params: {} })
        sendRpc({ id: 3, method: 'tools/call', params: { name: 'list_projects', arguments: {} } })
        sendRpc({
          id: 4,
          method: 'tools/call',
          params: {
            name: 'create_subtask',
            arguments: {
              projectPath: projectB,
              title: '同步 SDK 字段',
              prompt: '请在 repo-b 新增字段并跑单测',
              idempotencyKey: 'idem-sdk-1',
            },
          },
        })
        // 相同幂等键再次调用应复用同一个 Subtask
        sendRpc({
          id: 5,
          method: 'tools/call',
          params: {
            name: 'create_subtask',
            arguments: {
              projectPath: projectB,
              title: '同步 SDK 字段',
              prompt: '请在 repo-b 新增字段并跑单测',
              idempotencyKey: 'idem-sdk-1',
            },
          },
        })
        sendRpc({ id: 6, method: 'tools/call', params: { name: 'list_subtasks', arguments: {} } })
        sendRpc({
          id: 7,
          method: 'tools/call',
          params: {
            name: 'send_to_subtask',
            arguments: { chatId: childChatId, instruction: '把字段改成 camelCase' },
          },
        })
        sendRpc({
          id: 8,
          method: 'tools/call',
          params: { name: 'get_subtask_detail', arguments: { chatId: childChatId } },
        })
        stdin.end()
        await serverDone

        const parsed = outputs.map(line => JSON.parse(line) as { id: number; result?: Record<string, unknown> })
        expect(parsed.find(r => r.id === 1)?.result?.serverInfo).toEqual({
          name: 'starhive-tasks',
          version: '1.0.0',
        })
        const tools = (parsed.find(r => r.id === 2)?.result?.tools as Array<{ name: string }>) ?? []
        expect(tools.map(t => t.name)).toEqual([
          'list_projects',
          'create_subtask',
          'list_subtasks',
          'get_subtask_detail',
          'send_to_subtask',
          'stop_subtask',
          'archive_subtask',
        ])

        const firstCreate = JSON.parse(
          ((parsed.find(r => r.id === 4)?.result?.content as Array<{ text: string }>)[0]!).text,
        ) as { chatId: string; reused: boolean }
        expect(firstCreate.chatId).toBe(childChatId)
        expect(firstCreate.reused).toBe(false)

        const secondCreate = JSON.parse(
          ((parsed.find(r => r.id === 5)?.result?.content as Array<{ text: string }>)[0]!).text,
        ) as { chatId: string; reused: boolean }
        expect(secondCreate.chatId).toBe(childChatId)
        expect(secondCreate.reused).toBe(true)

        const listRes = JSON.parse(
          ((parsed.find(r => r.id === 6)?.result?.content as Array<{ text: string }>)[0]!).text,
        ) as { subtasks: Array<{ chatId: string; online: boolean }> }
        expect(listRes.subtasks).toHaveLength(1)
        expect(listRes.subtasks[0]).toMatchObject({ chatId: childChatId, online: true })

        const detailRes = JSON.parse(
          ((parsed.find(r => r.id === 8)?.result?.content as Array<{ text: string }>)[0]!).text,
        ) as { summary: ChatSummary; changedFiles?: string[] }
        expect(detailRes.summary.parentTask?.parent.chatId).toBe(parentChatId)
        expect(detailRes.changedFiles).toEqual(['src/sdk.ts'])

        // 父任务 meta.json 已落盘出边，且只包含 1 条去重后的 Subtask
        const updatedParent = await readChatMeta(root, parentChatId)
        expect(updatedParent?.subtasks).toHaveLength(1)
        expect(updatedParent?.subtasks?.[0]?.target.chatId).toBe(childChatId)

        // 原始首条 prompt + 一次 send_to_subtask 共发送两次
        expect(sentToHost.filter(item => item.chatId === childChatId)).toHaveLength(2)

        // 验证防递归：Subtask 本身调 create_subtask 必须被 IPC 拒绝
        const childToken = ipc.issueToken(childChatId)
        const childIn = new PassThrough()
        const childOut: string[] = []
        const childDone = runTaskMcpServer(
          { STARHIVE_TASK_IPC: ipc.socketPath, STARHIVE_TASK_TOKEN: childToken },
          {
            stdin: childIn,
            stdout: {
              write(chunk: string) {
                childOut.push(chunk)
                return true
              },
            },
          },
        )
        childIn.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: 9,
            method: 'tools/call',
            params: {
              name: 'create_subtask',
              arguments: { projectPath: projectA, title: '反向子任务', prompt: '循环' },
            },
          })}\n`,
        )
        childIn.end()
        await childDone
        const childRes = JSON.parse(childOut[0]!) as { result?: { isError?: boolean; content?: Array<{ text: string }> } }
        expect(childRes.result?.isError).toBe(true)
        expect(childRes.result?.content?.[0]?.text).toContain('禁止递归')

        // 同节点 Subtask 归档后，应同步回写父 Task 的 subtasks 出边快照 archived=true
        const archiveCtx = {
          ...fakeCtx,
          git: {
            ...fakeCtx.git,
            mergeCheck: vi.fn(async () => ({
              isAncestor: true,
              hasCommits: true,
              dirtyFiles: 0,
              unpushedCommits: 0,
              headSha: 'abc123',
            })),
          },
        } as unknown as ChatManagerOpsContext
        const taskHandlers = createTaskOpHandlers(archiveCtx, input =>
          archiveTaskInternal(
            { ctx: archiveCtx, closeChatInternal: vi.fn(async () => undefined) },
            input,
          ),
        )
        const archiveRes = await taskHandlers.handleTaskArchive({
          chatId: childChatId,
          clientProto: 3,
        })
        expect(archiveRes.archived).toBe(true)
        const parentAfterChildArchive = await readChatMeta(root, parentChatId)
        expect(parentAfterChildArchive?.subtasks?.[0]?.snapshot?.archived).toBe(true)
        expect(parentAfterChildArchive?.subtasks?.[0]?.snapshot?.merged).toBe(true)
      } finally {
        await ipc.stop()
      }
    } finally {
      await rm(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('supports running-state delivery (auto-queue, steer fallback, interrupt), stop_subtask, and archive_subtask (gate + force + cross-node snapshot sync)', async () => {
    const tmpBase = await makeTempRoot()
    const root = join(tmpBase, 'broker')
    await mkdir(root, { recursive: true, mode: 0o700 })
    try {
      const parentChatId = 'parent000002'
      const childChatId = 'subchat00001'
      const projectA = join(root, 'repo-a')
      const projectB = join(root, 'repo-b')
      const wtPath = join(root, 'wt-b')
      await mkdir(wtPath, { recursive: true })
      await ensureChatDir(root, parentChatId)
      await writeChatMeta(root, {
        chatId: parentChatId,
        engine: 'claude',
        cwd: projectA,
        mode: 'default',
        title: '主任务管理子任务',
        kind: 'task',
        projectPath: projectA,
        worktree: { path: projectA, branch: 'task/main-2', baseBranch: 'main', managed: true },
        createdAt: '2026-11-25T00:00:00.000Z',
        updatedAt: '2026-11-25T00:00:00.000Z',
        configRev: 0,
        baseSeq: 0,
        hostInstances: [],
        pendingNativeConfirms: [],
      })

      let seq = 0
      let eventSeq = 0
      let mergedBranch = false
      const sentToHost: Array<{ chatId: string; op: string; body: Record<string, unknown> }> = []
      const onChatInterrupt = vi.fn()
      const closeChatInternal = vi.fn(async (chatId: string) => {
        const meta = await readChatMeta(root, chatId)
        if (meta !== null) {
          await writeChatMeta(root, { ...meta, closedAt: '2026-11-25T02:00:00.000Z' })
        }
      })
      const runtimes = new Map<string, { chatId: string; connected: boolean }>()

      const fakeCtx = {
        root,
        selfNodeId: 'node-a',
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        now: () => new Date('2026-11-25T02:00:00.000Z'),
        sink: { sendEvent: () => true },
        launcher: { ensure: vi.fn(), stop: vi.fn(), isAlive: vi.fn(async () => true) },
        git: {
          branches: vi.fn(async () => ({ branches: [{ name: 'main', current: true }] })),
          worktreeCreate: vi.fn(async () => ({
            path: wtPath,
            branch: 'task/sub-run',
            baseBranch: 'main',
          })),
          worktreeRemove: vi.fn(async () => undefined),
          branchDelete: vi.fn(async () => undefined),
          status: vi.fn(async () => ({
            branch: 'task/sub-run',
            changes: [{ path: 'src/client.ts', kind: 'modified', staged: false }],
          })),
          mergeCheck: vi.fn(async () => ({
            isAncestor: mergedBranch,
            hasCommits: true,
            dirtyFiles: mergedBranch ? 0 : 1,
            unpushedCommits: mergedBranch ? 0 : 1,
            headSha: 'def456',
          })),
        },
        env: {},
        setupScriptTimeoutMs: 5000,
        archiveRemoteCheckTimeoutMs: 500,
        systemEnginesAllowed: () => true,
        lazyEventsAllowed: () => true,
        // 故意设为 false 验证 Zero-Hub / 未协商网关场景下 subtask.archive 依然可用
        tasksAllowed: () => false,
        onChatInterrupt,
        notifyChatsChanged: vi.fn(),
        runtimes,
        listSummaryCache: new Map(),
        withCwdLock: async <T>(_cwd: string, fn: () => Promise<T>) => fn(),
        runtimeFor: (chatId: string) => {
          let rt = runtimes.get(chatId)
          if (rt === undefined) {
            rt = { chatId, connected: true }
            runtimes.set(chatId, rt)
          }
          return rt as never
        },
        resolveChatCwd: async (cwd: string) => cwd,
        allocateChatId: async () => `subchat${String(++seq).padStart(5, '0')}`,
        requireMeta: async (chatId: string) => {
          const meta = await readChatMeta(root, chatId)
          if (meta === null) throw new ChatOpError('NOT_FOUND', 'not found')
          return meta
        },
        closeServer: vi.fn(async () => undefined),
        ensureServer: vi.fn(async () => undefined),
        waitForConnection: vi.fn(async () => undefined),
        waitForAttach: vi.fn(async () => undefined),
        recoverAfterHostDeath: vi.fn(async () => undefined),
        ensureHost: async (chatId: string) => {
          const meta = await readChatMeta(root, chatId)
          if (meta === null) throw new ChatOpError('NOT_FOUND', 'not found')
          runtimes.set(chatId, { chatId, connected: true })
          return meta
        },
        recycleIfStale: vi.fn(async () => undefined),
        requestHost: async (runtime: { chatId: string }, op: string, body: unknown) => {
          const record = (body ?? {}) as Record<string, unknown>
          sentToHost.push({ chatId: runtime.chatId, op, body: record })
          if (op === 'send' && record.delivery === 'steer') {
            throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持 steer 发送')
          }
          if (op === 'interrupt') {
            await appendChatEvents(root, runtime.chatId, [
              { seq: ++eventSeq, event: { type: 'turn_state', state: 'interrupted', reason: 'user_interrupt' } },
            ])
          }
          return {}
        },
        emit: vi.fn(),
      } as unknown as ChatManagerOpsContext

      const handlers = createSubtaskOpHandlers(fakeCtx, {
        archiveTask: input =>
          archiveTaskInternal({ ctx: fakeCtx, closeChatInternal }, input),
      })

      const callNodeMock = vi.fn(async (_nodeId: string, op: string, body: unknown) => {
        if (op === 'subtask.archive') {
          return {
            archived: true,
            reason: 'merged',
            cleanup: {
              worktreeRemoved: true,
              branchDeleted: true,
              terminalsKilled: 0,
              sharedByOthers: false,
            },
          }
        }
        throw new Error(`unexpected remote op ${op}: ${JSON.stringify(body)}`)
      })

      const ipc = createSubtaskIpcServer({
        root,
        local: {
          dispatch: async (op, body) => {
            if (op === 'subtask.create') return handlers.handleSubtaskCreate(body)
            if (op === 'subtask.dispatch') return handlers.handleSubtaskDispatch(body)
            if (op === 'subtask.detail') return handlers.handleSubtaskDetail(body)
            if (op === 'subtask.interrupt') return handlers.handleSubtaskInterrupt(body)
            if (op === 'subtask.archive') return handlers.handleSubtaskArchive(body)
            throw new Error(`unexpected op ${op}`)
          },
          attachSubtaskLink: (pId, link: LinkedSubtaskRef) => handlers.attachSubtaskLink(pId, link),
          updateSubtaskLinkSnapshot: (pId, linkId, patch) =>
            handlers.updateSubtaskLinkSnapshot(pId, linkId, patch),
        },
        transport: {
          selfNodeId: 'node-a',
          listClusterProjects: async () => [
            { nodeId: 'node-a', hostname: 'hub-node', online: true, path: projectA, name: 'repo-a' },
            { nodeId: 'node-a', hostname: 'hub-node', online: true, path: projectB, name: 'repo-b' },
          ],
          callNode: callNodeMock,
        },
      })
      await ipc.start()

      const callMcp = async (
        token: string,
        name: string,
        args: Record<string, unknown>,
      ): Promise<{ isError?: boolean; data?: unknown; text: string }> => {
        const stdin = new PassThrough()
        const outputs: string[] = []
        const done = runTaskMcpServer(
          { STARHIVE_TASK_IPC: ipc.socketPath, STARHIVE_TASK_TOKEN: token },
          {
            stdin,
            stdout: {
              write(chunk: string) {
                outputs.push(chunk)
                return true
              },
            },
          },
        )
        stdin.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: args },
          })}\n`,
        )
        stdin.end()
        await done
        const parsed = JSON.parse(outputs[0]!) as {
          result?: { isError?: boolean; content?: Array<{ text: string }> }
        }
        const text = parsed.result?.content?.[0]?.text ?? ''
        let data: unknown
        if (parsed.result?.isError !== true) {
          try {
            data = JSON.parse(text)
          } catch {
            // ignore
          }
        }
        return { isError: parsed.result?.isError, data, text }
      }

      try {
        const parentToken = ipc.issueToken(parentChatId)

        // 1. 创建子任务并模拟其处于 running 生成中且存在流式草稿
        const created = await callMcp(parentToken, 'create_subtask', {
          projectPath: projectB,
          title: '接入 TankStore SDK',
          prompt: '实现灰度切换',
          idempotencyKey: 'idem-run-1',
        })
        expect(created.isError).not.toBe(true)
        await appendChatEvents(root, childChatId, [
          { seq: ++eventSeq, event: { type: 'turn_state', state: 'running' } },
          { seq: ++eventSeq, event: { type: 'text_delta', text: '正在分析 TankStore 接入点...' } },
        ])

        // 2. 运行中 get_subtask_detail 应返回流式草稿
        const detailWhileRunning = await callMcp(parentToken, 'get_subtask_detail', {
          chatId: childChatId,
        })
        expect((detailWhileRunning.data as { lastAssistantText?: string }).lastAssistantText).toContain(
          '正在分析 TankStore 接入点',
        )

        // 3. 运行中 send_to_subtask 省略 delivery 自动排队，不再报「对话正在生成中」
        const autoQueued = await callMcp(parentToken, 'send_to_subtask', {
          chatId: childChatId,
          instruction: '补一个灰度开关单测',
        })
        expect(autoQueued.isError).not.toBe(true)
        expect(autoQueued.data).toEqual({ dispatched: true, delivery: 'queue', queued: true })

        // 4. 运行中传 delivery='steer' 在不支持 steer 的引擎上自动回退为 queue
        const steerFallback = await callMcp(parentToken, 'send_to_subtask', {
          chatId: childChatId,
          instruction: '优先处理错误重试',
          delivery: 'steer',
        })
        expect(steerFallback.isError).not.toBe(true)
        expect(steerFallback.data).toEqual({ dispatched: true, delivery: 'queue', queued: true })

        // 5. 运行中传 delivery='interrupt' 透传立即打断发送
        const interruptSend = await callMcp(parentToken, 'send_to_subtask', {
          chatId: childChatId,
          instruction: '改为先跑基线测试',
          delivery: 'interrupt',
        })
        expect(interruptSend.isError).not.toBe(true)
        expect(interruptSend.data).toEqual({ dispatched: true, delivery: 'interrupt', queued: false })

        // 6. 运行中调用 archive_subtask(force=false) 必须拒绝并引导先停止或 force=true
        const blockedRunningArchive = await callMcp(parentToken, 'archive_subtask', {
          chatId: childChatId,
        })
        expect(blockedRunningArchive.isError).toBe(true)
        expect(blockedRunningArchive.text).toContain('stop_subtask')

        // 7. stop_subtask 立即中断运行中的子任务
        const stopped = await callMcp(parentToken, 'stop_subtask', { chatId: childChatId })
        expect(stopped.isError).not.toBe(true)
        expect(stopped.data).toMatchObject({
          chatId: childChatId,
          interrupted: true,
          wasRunning: true,
          turnState: 'interrupted',
        })
        expect(onChatInterrupt).toHaveBeenCalledWith(childChatId)

        // 再次调用 stop_subtask 幂等返回
        const stoppedAgain = await callMcp(parentToken, 'stop_subtask', { chatId: childChatId })
        expect(stoppedAgain.isError).not.toBe(true)
        expect(stoppedAgain.data).toMatchObject({
          interrupted: false,
          wasRunning: false,
          turnState: 'interrupted',
        })

        // 8. 停止后分支未合并时，archive_subtask(force=false) 触发合并门禁返回 blocked
        const blockedUnmerged = await callMcp(parentToken, 'archive_subtask', {
          chatId: childChatId,
        })
        expect(blockedUnmerged.isError).not.toBe(true)
        expect(blockedUnmerged.data).toMatchObject({
          archived: false,
          blocked: { reason: 'not_merged', branch: 'task/sub-run' },
        })

        // 9. 重新进入 running 后直接 archive_subtask(force=true) 一键停止并强制归档
        await appendChatEvents(root, childChatId, [
          { seq: ++eventSeq, event: { type: 'turn_state', state: 'running' } },
        ])
        const forceArchived = await callMcp(parentToken, 'archive_subtask', {
          chatId: childChatId,
          force: true,
        })
        expect(forceArchived.isError).not.toBe(true)
        expect(forceArchived.data).toMatchObject({
          chatId: childChatId,
          archived: true,
          reason: 'abandoned',
          cleanup: { worktreeRemoved: true, branchDeleted: true },
        })
        expect(closeChatInternal).toHaveBeenCalledWith(childChatId)

        // 10. list_subtasks 默认含已归档与 archiveReason；includeArchived=false 过滤已归档
        const listAll = await callMcp(parentToken, 'list_subtasks', {})
        expect((listAll.data as { subtasks: Array<Record<string, unknown>> }).subtasks).toEqual([
          expect.objectContaining({
            chatId: childChatId,
            archived: true,
            archiveReason: 'abandoned',
          }),
        ])
        const listActive = await callMcp(parentToken, 'list_subtasks', { includeArchived: false })
        expect((listActive.data as { subtasks: unknown[] }).subtasks).toHaveLength(0)

        // 11. 已归档子任务拒绝 send_to_subtask
        const sendArchived = await callMcp(parentToken, 'send_to_subtask', {
          chatId: childChatId,
          instruction: '归档后再发消息',
        })
        expect(sendArchived.isError).toBe(true)
        expect(sendArchived.text).toContain('已归档')

        // 12. 跨节点 archive_subtask 成功后同步回写父任务本地出边快照
        await handlers.attachSubtaskLink(parentChatId, {
          linkId: 'sub_remote001',
          target: { nodeId: 'node-b', chatId: 'remotechat01', projectPath: '/work/remote-repo' },
          relation: 'subtask',
          goal: '跨节点子任务',
          idempotencyKey: 'idem-remote-1',
          createdAt: '2026-11-25T01:00:00.000Z',
          snapshot: { title: '远端子任务', branch: 'task/remote' },
        })
        const remoteArchive = await callMcp(parentToken, 'archive_subtask', {
          linkId: 'sub_remote001',
        })
        expect(remoteArchive.isError).not.toBe(true)
        expect(callNodeMock).toHaveBeenCalledWith('node-b', 'subtask.archive', {
          chatId: 'remotechat01',
          parentNodeId: 'node-a',
          parentChatId,
        })
        const parentAfterRemoteArchive = await readChatMeta(root, parentChatId)
        const remoteEdge = parentAfterRemoteArchive?.subtasks?.find(e => e.linkId === 'sub_remote001')
        expect(remoteEdge?.snapshot?.archived).toBe(true)
        expect(remoteEdge?.snapshot?.merged).toBe(true)

        // 13. 非归属父任务直接调 subtask.interrupt / subtask.archive 必须被 UNAUTHORIZED 拒绝
        await expect(
          handlers.handleSubtaskInterrupt({
            chatId: childChatId,
            parentNodeId: 'node-a',
            parentChatId: 'otherparent1',
          }),
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
        await expect(
          handlers.handleSubtaskArchive({
            chatId: childChatId,
            parentNodeId: 'node-a',
            parentChatId: 'otherparent1',
          }),
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
      } finally {
        await ipc.stop()
      }
    } finally {
      await rm(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('SubtaskIpc 令牌持久化：Broker 重启后保活 MCP 进程持旧令牌仍可调用，吊销后再重启保持拒绝', async () => {
    const tmpBase = await mkdtemp(join(tmpdir(), 'sh-subtask-persist-'))
    const root = join(tmpBase, 'b')
    const projectA = join(tmpBase, 'repo-a')
    await mkdir(root, { recursive: true })
    await mkdir(projectA, { recursive: true })

    const makeIpc = () =>
      createSubtaskIpcServer({
        root,
        local: {
          dispatch: vi.fn(async () => ({})),
          attachSubtaskLink: vi.fn(async () => ({})),
        },
        transport: {
          selfNodeId: 'node-a',
          listClusterProjects: async () => [
            { nodeId: 'node-a', hostname: 'hub-node', online: true, path: projectA, name: 'repo-a' },
          ],
          callNode: vi.fn(),
        },
      })

    const callListProjects = async (socketPath: string, token: string) => {
      const stdin = new PassThrough()
      const outputs: string[] = []
      const done = runTaskMcpServer(
        { STARHIVE_TASK_IPC: socketPath, STARHIVE_TASK_TOKEN: token },
        {
          stdin,
          stdout: {
            write(chunk: string) {
              outputs.push(chunk)
              return true
            },
          },
        },
      )
      stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'list_projects', arguments: {} },
        })}\n`,
      )
      stdin.end()
      await done
      return JSON.parse(outputs[0]!) as {
        result?: { isError?: boolean; content?: Array<{ text: string }> }
      }
    }

    try {
      const ipc1 = makeIpc()
      await ipc1.start()
      const token = ipc1.issueToken('chat-surviving')
      const socketPath = ipc1.socketPath
      await ipc1.stop()

      // 模拟 Broker 重启后重建 SubtaskIpcServer，旧 token 仍有效
      const ipc2 = makeIpc()
      try {
        await ipc2.start()
        const res = await callListProjects(socketPath, token)
        expect(res.result?.isError).not.toBe(true)
        const payload = JSON.parse(res.result?.content?.[0]?.text ?? '{}') as {
          projects?: Array<{ name: string }>
        }
        expect(payload.projects?.[0]?.name).toBe('repo-a')

        // 吊销后重启不再接受旧令牌
        ipc2.revokeToken('chat-surviving')
      } finally {
        await ipc2.stop()
      }

      const ipc3 = makeIpc()
      try {
        await ipc3.start()
        const revokedRes = await callListProjects(socketPath, token)
        expect(revokedRes.result?.isError).toBe(true)
        expect(revokedRes.result?.content?.[0]?.text).toContain('invalid or expired session token')
      } finally {
        await ipc3.stop()
      }
    } finally {
      await rm(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('task.archive 自动级联回收同节点与跨节点关联 Subtask，并支持 archiveSubtasks=false 跳过与父子鉴权', async () => {
    const tmpBase = await makeTempRoot()
    const root = join(tmpBase, 'broker')
    await mkdir(root, { recursive: true, mode: 0o700 })
    try {
      const parentChatId = 'parentarch01'
      const localChildId = 'localchild01'
      const remoteChildId = 'remotechild1'
      const projectA = join(root, 'repo-a')
      const projectB = join(root, 'repo-b')
      const wtParent = join(root, 'wt-parent')
      const wtLocalChild = join(root, 'wt-local-child')
      await mkdir(wtParent, { recursive: true })
      await mkdir(wtLocalChild, { recursive: true })

      await ensureChatDir(root, parentChatId)
      await ensureChatDir(root, localChildId)
      await writeChatMeta(root, {
        chatId: parentChatId,
        engine: 'claude',
        cwd: wtParent,
        mode: 'default',
        title: '主任务',
        kind: 'task',
        projectPath: projectA,
        worktree: { path: wtParent, branch: 'task/parent', baseBranch: 'main', managed: true },
        subtasks: [
          {
            linkId: 'lnk-local',
            idempotencyKey: 'idem-local',
            target: { nodeId: 'node-a', chatId: localChildId, projectPath: projectB },
            relation: 'subtask',
            goal: '本地子任务',
            createdAt: '2026-11-25T00:00:00.000Z',
          },
          {
            linkId: 'lnk-remote',
            idempotencyKey: 'idem-remote',
            target: { nodeId: 'node-b', chatId: remoteChildId, projectPath: '/work/repo-c' },
            relation: 'subtask',
            goal: '远端子任务',
            createdAt: '2026-11-25T00:00:00.000Z',
          },
        ],
        createdAt: '2026-11-25T00:00:00.000Z',
        updatedAt: '2026-11-25T00:00:00.000Z',
        configRev: 0,
        baseSeq: 0,
        hostInstances: [],
        pendingNativeConfirms: [],
      })
      await writeChatMeta(root, {
        chatId: localChildId,
        engine: 'claude',
        cwd: wtLocalChild,
        mode: 'default',
        title: '本地子任务',
        kind: 'task',
        projectPath: projectB,
        worktree: { path: wtLocalChild, branch: 'task/local-child', baseBranch: 'main', managed: true },
        parentTask: {
          linkId: 'lnk-local',
          parent: { nodeId: 'node-a', chatId: parentChatId, projectPath: projectA },
          ancestors: [],
          depth: 1,
          relation: 'subtask',
          goal: '本地子任务',
          idempotencyKey: 'idem-local',
          createdAt: '2026-11-25T00:00:00.000Z',
        },
        createdAt: '2026-11-25T00:00:00.000Z',
        updatedAt: '2026-11-25T00:00:00.000Z',
        configRev: 0,
        baseSeq: 0,
        hostInstances: [],
        pendingNativeConfirms: [],
      })

      const closedChats: string[] = []
      const remoteCalls: Array<{ nodeId: string; op: string; body: unknown }> = []
      const fakeCtx = {
        root,
        selfNodeId: 'node-a',
        callClusterNode: vi.fn(async (nodeId: string, op: string, body: unknown) => {
          remoteCalls.push({ nodeId, op, body })
          const b = body as { force?: boolean }
          if (op === 'subtask.archive' && b.force !== true) {
            return {
              archived: false,
              blocked: {
                reason: 'not_merged',
                branch: 'task/remote-child',
                baseBranch: 'main',
                dirtyFiles: 1,
                unpushedCommits: 0,
              },
            }
          }
          return {
            archived: true,
            reason: 'abandoned',
            cleanup: { worktreeRemoved: true, branchDeleted: true, terminalsKilled: 0, sharedByOthers: false },
          }
        }),
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        now: () => new Date('2026-11-25T03:00:00.000Z'),
        sink: { sendEvent: () => true },
        launcher: { ensure: vi.fn(), stop: vi.fn(), isAlive: vi.fn(async () => false) },
        git: {
          mergeCheck: vi.fn(async () => ({
            isAncestor: true,
            dirtyFiles: 0,
            unpushedCommits: 0,
            headSha: 'abc',
          })),
          worktreeRemove: vi.fn(async () => undefined),
          branchDelete: vi.fn(async () => undefined),
          status: vi.fn(async () => ({ branch: 'task/parent', changes: [] })),
        },
        env: {},
        setupScriptTimeoutMs: 5000,
        archiveRemoteCheckTimeoutMs: 500,
        systemEnginesAllowed: () => true,
        lazyEventsAllowed: () => true,
        tasksAllowed: () => true,
        notifyChatsChanged: vi.fn(),
        runtimes: new Map(),
        listSummaryCache: new Map(),
        withCwdLock: async <T>(_cwd: string, fn: () => Promise<T>) => fn(),
        runtimeFor: (chatId: string) => ({ chatId, connected: false }) as never,
        resolveChatCwd: async (cwd: string) => cwd,
        allocateChatId: async () => 'unused',
        requireMeta: async (chatId: string) => {
          const meta = await readChatMeta(root, chatId)
          if (meta === null) throw new Error('not found')
          return meta
        },
        closeServer: vi.fn(async () => undefined),
        ensureServer: vi.fn(async () => undefined),
        waitForConnection: vi.fn(async () => undefined),
        waitForAttach: vi.fn(async () => undefined),
        recoverAfterHostDeath: vi.fn(async () => undefined),
        ensureHost: vi.fn(),
        recycleIfStale: vi.fn(),
        requestHost: vi.fn(),
        emit: vi.fn(),
      } as unknown as ChatManagerOpsContext

      const closeChatInternal = async (chatId: string) => {
        closedChats.push(chatId)
      }
      const subtaskHandlers = createSubtaskOpHandlers(fakeCtx, {
        archiveTask: input => archiveTaskInternal({ ctx: fakeCtx, closeChatInternal }, input),
      })
      const taskHandlers = createTaskOpHandlers(fakeCtx, input =>
        archiveTaskInternal(
          {
            ctx: fakeCtx,
            closeChatInternal,
            archiveSubtaskLocal: subBody => subtaskHandlers.handleSubtaskArchive(subBody),
          },
          input,
        ),
      )

      // 1. 非来源父 Task 调用 subtask.archive 被拒
      await expect(
        subtaskHandlers.handleSubtaskArchive(
          {
            chatId: localChildId,
            parentNodeId: 'node-other',
            parentChatId: 'other0000001',
          },
          archiveBody => taskHandlers.handleTaskArchive(archiveBody),
        ),
      ).rejects.toThrow(/仅允许来源父 Task/)

      // 2. 归档父 Task（force: true）自动级联回收本地与远端 Subtask，并回写父 Task subtasks 快照
      const res = await taskHandlers.handleTaskArchive({
        chatId: parentChatId,
        force: true,
        clientProto: 3,
      })
      expect(res.archived).toBe(true)
      expect(closedChats).toContain(parentChatId)
      expect(closedChats).toContain(localChildId)

      const childAfter = await readChatMeta(root, localChildId)
      expect(childAfter?.archived).toBe(true)
      expect(childAfter?.worktree?.cleanedAt).toBeDefined()

      // 远端 Subtask 先安全尝试(force未设)，遇 blocked 后因父级 force 自动重试 force:true
      expect(remoteCalls).toHaveLength(2)
      expect(remoteCalls[0]).toMatchObject({
        nodeId: 'node-b',
        op: 'subtask.archive',
        body: { chatId: remoteChildId, parentNodeId: 'node-a', parentChatId },
      })
      expect(remoteCalls[1]).toMatchObject({
        nodeId: 'node-b',
        op: 'subtask.archive',
        body: { chatId: remoteChildId, parentNodeId: 'node-a', parentChatId, force: true },
      })

      const parentAfter = await readChatMeta(root, parentChatId)
      expect(parentAfter?.archived).toBe(true)
      expect(parentAfter?.subtasks?.every(edge => edge.snapshot?.archived === true)).toBe(true)
    } finally {
      await rm(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('taskMcpServer returns empty tools and blocks tools/call when STARHIVE_SUBTASK_PARENT is set', async () => {
    const stdin = new PassThrough()
    const outputs: string[] = []
    const serverDone = runTaskMcpServer(
      {
        STARHIVE_SUBTASK_PARENT: 'node-a:parent-chat-1',
        STARHIVE_TASK_IPC: '/tmp/nonexistent-ipc.sock',
        STARHIVE_TASK_TOKEN: 'dummy-token',
      },
      {
        stdin,
        stdout: {
          write(chunk: string) {
            outputs.push(chunk)
            return true
          },
        },
      },
    )

    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })}\n`)
    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'list_projects', arguments: {} },
      })}\n`,
    )
    stdin.end()
    await serverDone

    const responses = outputs.map(line => JSON.parse(line) as { id: number; result: Record<string, unknown> })
    const listRes = responses.find(r => r.id === 1)
    expect(listRes?.result.tools).toEqual([])

    const callRes = responses.find(r => r.id === 2)
    expect(callRes?.result.isError).toBe(true)
    const content = callRes?.result.content as Array<{ text: string }>
    expect(content[0]?.text).toContain('STARHIVE_SUBTASK_PARENT')
  })
})
