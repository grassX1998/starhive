import { PassThrough } from 'node:stream'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ChatSummary, LinkedSubtaskRef } from '@starhive/protocol'
import { describe, expect, it, vi } from 'vitest'

import { ensureChatDir, readChatMeta, writeChatMeta } from './log.js'
import { createSubtaskOpHandlers } from './managerParts/subtasks.js'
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
            { nodeId: 'node-a', hostname: 'glu-server', online: true, path: projectA, name: 'repo-a' },
            { nodeId: 'node-a', hostname: 'glu-server', online: true, path: projectB, name: 'repo-b' },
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
        const taskHandlers = createTaskOpHandlers(
          {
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
          } as unknown as ChatManagerOpsContext,
          vi.fn(async () => undefined),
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
            { nodeId: 'node-a', hostname: 'glu-server', online: true, path: projectA, name: 'repo-a' },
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
})
