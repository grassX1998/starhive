import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import type { ChatSummary, LinkedSubtaskRef } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { silentLogger } from '../log.js'
import { startAgentHost, type AgentHostHandle } from './agent-host.js'
import type { AgentRuntimeProvider } from './contracts.js'
import type { AgentHostLaunchInput, AgentHostLauncher } from './launcher.js'
import { ensureChatDir, readChatMeta, writeChatMeta } from './log.js'
import { createChatManager, type ChatManager } from './manager.js'
import { createStubAdapter } from './stub-adapter.js'
import { createSubtaskIpcServer } from './subtaskIpc.js'
import { runTaskMcpServer } from './taskMcpServer.js'

class InProcessHostLauncher implements AgentHostLauncher {
  readonly hosts = new Map<string, AgentHostHandle>()

  async ensure(input: AgentHostLaunchInput): Promise<void> {
    if (this.hosts.has(input.chatId)) return
    const host = startAgentHost({
      chatId: input.chatId,
      root: input.root,
      adapterFactory: createStubAdapter,
      logger: silentLogger,
      checkLock: false,
      connectRetryMs: 20,
    })
    this.hosts.set(input.chatId, host)
  }

  async stop(chatId: string): Promise<void> {
    this.hosts.get(chatId)?.hardStop()
    this.hosts.delete(chatId)
  }

  async isAlive(chatId: string): Promise<boolean> {
    return this.hosts.has(chatId)
  }
}

const runtimeProvider: AgentRuntimeProvider = {
  async resolve(engine) {
    return {
      engine,
      version: 'test-1.5.18',
      binPath: '/bin/true',
      configDir: '/tmp',
      configRev: 25,
      authMode: 'subscription',
      env: {},
    }
  },
}

const dirs: string[] = []
const managers: ChatManager[] = []
const launchers: InProcessHostLauncher[] = []

afterEach(async () => {
  await Promise.all(managers.splice(0).map(m => m.stop().catch(() => undefined)))
  for (const l of launchers.splice(0)) {
    for (const host of l.hosts.values()) host.hardStop()
    l.hosts.clear()
  }
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('AgentHost 持久化与跨项目 Subtask 出边一致性回归', () => {
  it('父任务重启时已缓存旧 subtasks，运行期新增子任务后触发 AgentHost.persistMeta 不得抹掉新子任务', async () => {
    const tmpBase = await mkdtemp(join(tmpdir(), 'starhive-subtask-hostmeta-'))
    dirs.push(tmpBase)
    const root = join(tmpBase, 'broker')
    const cwd = join(tmpBase, 'repo-parent')
    await mkdir(cwd, { recursive: true })

    const parentChatId = 'parent000001'
    const oldSubtask: LinkedSubtaskRef = {
      linkId: 'sub_old0000001',
      target: { nodeId: 'node-b', chatId: 'childold0001', projectPath: '/repo/target' },
      relation: 'subtask',
      goal: '旧调研子任务（已归档）',
      idempotencyKey: 'idem-old-1',
      createdAt: '2026-12-02T08:04:45.025Z',
      snapshot: {
        title: '旧调研',
        branch: 'task/old00001',
        baseBranch: 'master',
        archived: true,
        merged: true,
        updatedAt: '2026-12-03T01:26:07.597Z',
      },
    }
    const newSubtask: LinkedSubtaskRef = {
      linkId: 'sub_new0000002',
      target: { nodeId: 'node-b', chatId: 'childnew0002', projectPath: '/repo/target' },
      relation: 'subtask',
      goal: '新调研子任务',
      idempotencyKey: 'idem-new-2',
      createdAt: '2026-12-03T05:56:35.157Z',
      snapshot: {
        title: '新调研子任务',
        branch: 'task/new00002',
        baseBranch: 'master',
        updatedAt: '2026-12-03T05:56:35.157Z',
      },
    }

    // 1. 磁盘已有旧子任务；启动 ChatManager 与 AgentHost 后，Host 内存会缓存旧 subtasks=[sub_old0000001]
    await ensureChatDir(root, parentChatId)
    await writeChatMeta(root, {
      chatId: parentChatId,
      engine: 'claude',
      cwd,
      mode: 'bypassPermissions',
      kind: 'task',
      projectPath: cwd,
      subtasks: [oldSubtask],
      createdAt: '2026-12-02T08:00:00.000Z',
      updatedAt: '2026-12-03T01:26:07.597Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })

    const events: unknown[] = []
    const launcher = new InProcessHostLauncher()
    launchers.push(launcher)
    const manager = createChatManager({
      root,
      home: tmpBase,
      launcher,
      runtimeProvider,
      logger: silentLogger,
      sink: {
        sendEvent: frame => {
          events.push(frame)
          return true
        },
      },
    })
    managers.push(manager)
    await manager.start()

    async function waitForIdleAfter(minSeq: number): Promise<ChatSummary> {
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        const snap = (await manager.dispatch('chat.subscribe', {
          chatId: parentChatId,
          fromSeq: 0,
          clientProto: 3,
        })) as { summary: ChatSummary }
        if (snap.summary.turnState === 'idle' && snap.summary.lastSeq > minSeq) {
          return snap.summary
        }
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      throw new Error(`timed out waiting for idle turn > seq ${minSeq}`)
    }

    // 先发首轮对话拉起父任务 AgentHost，使其内存中缓存旧 subtasks=[sub_old0000001]
    await manager.dispatch('chat.send', {
      chatId: parentChatId,
      clientMessageId: 'msg-warmup-1',
      input: { kind: 'shell', command: 'echo warmup' },
      clientProto: 3,
    })
    const afterWarmup = await waitForIdleAfter(0)
    expect(afterWarmup.subtasks?.map(s => s.linkId)).toEqual(['sub_old0000001'])

    // 2. 运行期由 Broker 挂载第 2 个子任务出边（模拟 create_subtask -> attachSubtaskLink）
    await manager.attachSubtaskLink!(parentChatId, newSubtask)

    // 3. 在父任务再发一轮真实对话，强制 AgentHost.record 多次触发 persistMeta()
    await manager.dispatch('chat.send', {
      chatId: parentChatId,
      clientMessageId: 'msg-after-subtask-1',
      input: { kind: 'shell', command: 'echo confirm' },
      clientProto: 3,
    })
    const afterSecondTurn = await waitForIdleAfter(afterWarmup.lastSeq)
    expect(afterSecondTurn.subtasks?.map(s => s.linkId)).toEqual([
      'sub_old0000001',
      'sub_new0000002',
    ])
    expect(events.length).toBeGreaterThan(0)

    // 4. 磁盘 meta.json 必须同时保留两个子任务以及 bindRuntimeMeta 写入的 configRev
    const diskMeta = await readChatMeta(root, parentChatId)
    expect(diskMeta?.subtasks?.map(s => s.linkId)).toEqual([
      'sub_old0000001',
      'sub_new0000002',
    ])
    expect(diskMeta?.configRev).toBe(25)

    // 5. 通过真实 SubtaskIpcServer + MCP 调用 send_to_subtask(linkId='sub_new0000002') 必须命中
    const dispatchedCalls: Array<{ targetNodeId: string; op: string; body: unknown }> = []
    const ipc = createSubtaskIpcServer({
      root,
      local: {
        dispatch: async () => ({}),
        attachSubtaskLink: (pId, link) => manager.attachSubtaskLink!(pId, link),
      },
      transport: {
        selfNodeId: 'node-a',
        listClusterProjects: async () => [],
        callNode: async (targetNodeId, op, body) => {
          dispatchedCalls.push({ targetNodeId, op, body })
          return { accepted: true, delivered: 'immediate', turnState: 'running' }
        },
      },
      logger: silentLogger,
    })
    await ipc.start()
    try {
      const token = ipc.issueToken(parentChatId)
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
          params: {
            name: 'send_to_subtask',
            arguments: {
              linkId: 'sub_new0000002',
              instruction: '请开始完整实现与验证',
            },
          },
        })}\n`,
      )
      stdin.end()
      await done

      const reply = JSON.parse(outputs[0]!) as {
        result?: { isError?: boolean; content: Array<{ text: string }> }
      }
      expect(reply.result?.isError).not.toBe(true)
      expect(dispatchedCalls).toHaveLength(1)
      expect(dispatchedCalls[0]).toMatchObject({
        targetNodeId: 'node-b',
        op: 'subtask.dispatch',
        body: {
          chatId: 'childnew0002',
          parentChatId,
          instruction: '请开始完整实现与验证',
        },
      })
    } finally {
      await ipc.stop()
    }
  })
})
