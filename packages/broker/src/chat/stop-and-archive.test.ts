import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { startAgentHost, type AgentHostHandle } from './agent-host.js'
import { AsyncQueue } from './async-queue.js'
import type { AdapterEvent, EngineAdapter, EngineRuntime, EngineStartOptions } from './contracts.js'
import type { AgentHostLaunchInput, AgentHostLauncher } from './launcher.js'
import { loadChatState, readChatMeta } from './log.js'
import { createChatManager } from './manager.js'

class BgTaskTestAdapter implements EngineAdapter {
  readonly engine = 'claude' as const
  private readonly queue = new AsyncQueue<AdapterEvent>()
  readonly stoppedRequests: Array<{ toolId: string; childRef?: string }> = []
  stopResult = true
  emitFailedOnStop = true
  closed = false

  async start(_options: EngineStartOptions): Promise<void> {
    this.queue.push({
      type: 'catalog',
      catalog: {
        features: ['subagents', 'stopTask'],
      },
    })
  }

  events(): AsyncIterable<AdapterEvent> {
    return this.queue.iterator()
  }

  async send(payload: { text: string }): Promise<void> {
    const turnId = 'turn-1'
    this.queue.push({ type: 'turn_started', turnId })
    if (payload.text === 'spawn-bg') {
      this.queue.push({
        type: 'tool_call',
        id: 'bg-tool-1',
        name: 'Bash',
        status: 'running',
        summary: '运行命令 sleep 60',
        kind: 'shell',
        input: JSON.stringify({ command: 'sleep 60', run_in_background: true }),
      })
      this.queue.push({
        type: 'tool_call',
        id: 'sub-tool-1',
        name: 'Agent',
        status: 'running',
        summary: '子代理 代码扫描',
        kind: 'task',
        childRef: 'sess-1:a1111111111111111',
      })
    }
    this.queue.push({ type: 'turn_finished', turnId, state: 'completed' })
  }

  async interrupt(): Promise<void> {
    // noop
  }

  async setMode(): Promise<void> {
    // noop
  }

  async answer(): Promise<void> {
    // noop
  }

  async stopTask(req: { toolId: string; childRef?: string }): Promise<boolean> {
    this.stoppedRequests.push(req)
    if (this.stopResult && this.emitFailedOnStop) {
      this.queue.push({
        type: 'tool_call',
        id: req.toolId,
        name: req.childRef !== undefined ? 'Agent' : 'Bash',
        status: 'failed',
        summary: req.childRef !== undefined ? '子代理 代码扫描' : '运行命令 sleep 60',
        output: req.childRef !== undefined ? '子代理已停止' : '后台任务已停止',
        ...(req.childRef !== undefined ? { childRef: req.childRef, kind: 'task' } : { kind: 'shell' }),
      })
    }
    return this.stopResult
  }

  async close(): Promise<void> {
    this.closed = true
    this.queue.close()
  }
}

async function waitFor(fn: () => Promise<boolean> | boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('waitFor timed out')
}

describe('手动停止后台任务与归档/关闭自动回收运行中后台任务', () => {
  it('chat.stopTask 转发给 adapter 停止后台任务，引擎返回 false 时由 host 兜底解卡，且 close 自动回收残余后台任务', async () => {
    const tmpBase = await mkdtemp(join(tmpdir(), 'starhive-stop-bg-'))
    const root = join(tmpBase, 'broker')
    const cwd = join(tmpBase, 'project')
    await mkdir(cwd, { recursive: true })
    const hosts = new Map<string, AgentHostHandle>()
    const adapters = new Map<string, BgTaskTestAdapter>()

    const launcher: AgentHostLauncher = {
      async ensure(input: AgentHostLaunchInput) {
        if (hosts.has(input.chatId)) return
        const adapter = new BgTaskTestAdapter()
        adapters.set(input.chatId, adapter)
        const handle = startAgentHost({
          chatId: input.chatId,
          root: input.root,
          adapterFactory: () => adapter,
          checkLock: false,
        })
        hosts.set(input.chatId, handle)
      },
      async stop(chatId: string) {
        const handle = hosts.get(chatId)
        hosts.delete(chatId)
        handle?.hardStop()
        await handle?.done.catch(() => undefined)
      },
      async isAlive(chatId: string) {
        return hosts.has(chatId)
      },
    }

    const runtime: EngineRuntime = {
      engine: 'claude',
      version: '1.0.0',
      binPath: '/bin/true',
      configDir: tmpBase,
      configRev: 1,
      env: {},
    }

    const events: Array<{ chatId: string; event: { type: string; id?: string; status?: string } }> = []
    const manager = createChatManager({
      root,
      home: tmpBase,
      runtimeProvider: {
        resolve: async () => runtime,
      },
      launcher,
      sink: {
        sendEvent: body => {
          events.push({
            chatId: body.chatId,
            event: body.event as { type: string; id?: string; status?: string },
          })
          return true
        },
        onChatsChanged: vi.fn(),
      },
    })

    await manager.start()
    try {
      const created = (await manager.dispatch('chat.create', {
        engine: 'claude',
        cwd,
      })) as { chatId: string }

      await manager.dispatch('chat.send', {
        chatId: created.chatId,
        text: 'spawn-bg',
      })

      await waitFor(async () => {
        const meta = await readChatMeta(root, created.chatId)
        if (meta === null) return false
        const { state } = await loadChatState(root, meta)
        return state.runningTools.has('bg-tool-1') && state.runningTools.has('sub-tool-1')
      })

      // 1. 正常通过 chat.stopTask 停止后台命令
      const res1 = (await manager.dispatch('chat.stopTask', {
        chatId: created.chatId,
        toolId: 'bg-tool-1',
        clientProto: 3,
      })) as { stopped: boolean }
      expect(res1).toEqual({ stopped: true })
      const adapter = adapters.get(created.chatId)!
      expect(adapter.stoppedRequests).toEqual([{ toolId: 'bg-tool-1' }])

      await waitFor(async () => {
        const meta = await readChatMeta(root, created.chatId)
        if (meta === null) return false
        const { state } = await loadChatState(root, meta)
        return !state.runningTools.has('bg-tool-1') && state.runningTools.has('sub-tool-1')
      })

      // 2. 当 adapter 返回 false 但子代理仍卡在 runningTools 时，host 兜底解卡
      adapter.stopResult = false
      const res2 = (await manager.dispatch('chat.stopTask', {
        chatId: created.chatId,
        toolId: 'sub-tool-1',
        childRef: 'sess-1:a1111111111111111',
        clientProto: 3,
      })) as { stopped: boolean }
      expect(res2).toEqual({ stopped: true })

      const metaAfterStop = (await readChatMeta(root, created.chatId))!
      const { state: stateAfterStop } = await loadChatState(root, metaAfterStop)
      expect(stateAfterStop.runningTools.size).toBe(0)

      // 3. 再次拉起后台任务，直接执行 chat.close + chat.archive → opClose 自动收尾所有 runningTools
      await manager.dispatch('chat.send', {
        chatId: created.chatId,
        text: 'spawn-bg',
      })
      await waitFor(async () => {
        const meta = await readChatMeta(root, created.chatId)
        if (meta === null) return false
        const { state } = await loadChatState(root, meta)
        return state.runningTools.size === 2
      })

      await manager.dispatch('chat.close', { chatId: created.chatId })
      await manager.dispatch('chat.archive', {
        chatId: created.chatId,
        archived: true,
        clientProto: 3,
      })

      const metaClosed = (await readChatMeta(root, created.chatId))!
      expect(metaClosed.archived).toBe(true)
      const { state: stateClosed } = await loadChatState(root, metaClosed)
      expect(stateClosed.runningTools.size).toBe(0)
      expect(
        events.some(
          entry =>
            entry.chatId === created.chatId &&
            entry.event.type === 'tool_call' &&
            entry.event.id === 'bg-tool-1' &&
            entry.event.status === 'failed',
        ),
      ).toBe(true)
    } finally {
      await manager.stop()
      for (const handle of hosts.values()) {
        handle.hardStop()
        await handle.done.catch(() => undefined)
      }
      await rm(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })
})
