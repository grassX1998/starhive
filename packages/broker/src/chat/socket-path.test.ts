import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { startAgentHost, type AgentHostHandle } from './agent-host.js'
import { AsyncQueue } from './async-queue.js'
import type { AdapterEvent, EngineAdapter, EngineRuntime } from './contracts.js'
import { consumeAdapterEvents, executeHostEngineExit } from './host/ipcDispatch.js'
import type { AgentHostLaunchInput, AgentHostLauncher } from './launcher.js'
import { loadChatState, readChatMeta } from './log.js'
import { createChatManager } from './manager.js'
import {
  chatPipeEndpointFilePath,
  createRandomChatPipeDescriptor,
  readChatPipeEndpointFile,
  removeChatPipeEndpointFile,
  verifyPipeAuthToken,
  writeChatPipeEndpointFile,
} from './socket-path.js'

describe('chat Named Pipe random endpoint & token auth helpers', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.()
  })

  it('creates unpredictable random pipe names + 32B hex tokens and persists 0600 endpoint descriptors', () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-chat-pipe-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const chatId = 'abcdef123456'

    const d1 = createRandomChatPipeDescriptor(root, chatId)
    const d2 = createRandomChatPipeDescriptor(root, chatId)
    expect(d1.endpoint).toMatch(/^\\\\\.\\pipe\\starhive-chat-[0-9a-f]{12}-abcdef123456-[0-9a-f]{16}$/)
    expect(d1.token).toMatch(/^[0-9a-f]{64}$/)
    expect(d1.endpoint).not.toBe(d2.endpoint)
    expect(d1.token).not.toBe(d2.token)

    const filePath = writeChatPipeEndpointFile(root, chatId, d1)
    expect(filePath).toBe(chatPipeEndpointFilePath(root, chatId))
    expect(existsSync(filePath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    }

    expect(readChatPipeEndpointFile(root, chatId)).toEqual(d1)
    expect(verifyPipeAuthToken(d1.token, d1.token)).toBe(true)
    expect(verifyPipeAuthToken(d2.token, d1.token)).toBe(false)
    expect(verifyPipeAuthToken('', d1.token)).toBe(false)
    expect(verifyPipeAuthToken(null, d1.token)).toBe(false)

    removeChatPipeEndpointFile(root, chatId)
    expect(existsSync(filePath)).toBe(false)
    expect(readChatPipeEndpointFile(root, chatId)).toBeNull()
  })

  it('agent-host handleEngineExit marks all remaining runningTools as failed', async () => {
    const tmpBase = mkdtempSync(join(tmpdir(), 'starhive-host-exit-tools-'))
    const root = join(tmpBase, 'broker')
    const cwd = join(tmpBase, 'project')
    await mkdir(cwd, { recursive: true })

    const queue = new AsyncQueue<AdapterEvent>()
    const adapter: EngineAdapter = {
      engine: 'claude',
      start: async () => undefined,
      events: () => queue.iterator(),
      send: async () => {
        queue.push({ type: 'turn_started', turnId: 't1' })
        queue.push({
          type: 'tool_call',
          id: 'bg-exit-1',
          name: 'Agent',
          status: 'running',
          summary: '子代理运行中',
          kind: 'task',
          childRef: 'c-1',
        })
        queue.push({ type: 'exited', code: 1 })
        queue.close()
      },
      interrupt: async () => undefined,
      setMode: async () => undefined,
      answer: async () => undefined,
      close: async () => {
        queue.close()
      },
    }

    const hosts = new Map<string, AgentHostHandle>()
    const launcher: AgentHostLauncher = {
      async ensure(input: AgentHostLaunchInput) {
        if (hosts.has(input.chatId)) return
        hosts.set(
          input.chatId,
          startAgentHost({
            chatId: input.chatId,
            root: input.root,
            adapterFactory: () => adapter,
            checkLock: false,
          }),
        )
      },
      async stop(chatId: string) {
        const h = hosts.get(chatId)
        hosts.delete(chatId)
        h?.hardStop()
        await h?.done.catch(() => undefined)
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

    const events: Array<{ type: string; id?: string; status?: string; output?: string }> = []
    const manager = createChatManager({
      root,
      home: tmpBase,
      runtimeProvider: { resolve: async () => runtime },
      launcher,
      sink: {
        sendEvent: body => {
          events.push(body.event as { type: string; id?: string; status?: string; output?: string })
          return true
        },
      },
    })

    await manager.start()
    try {
      const created = (await manager.dispatch('chat.create', { engine: 'claude', cwd })) as {
        chatId: string
      }
      await manager.dispatch('chat.send', { chatId: created.chatId, text: 'run' })

      const deadline = Date.now() + 4_000
      while (Date.now() < deadline) {
        const meta = await readChatMeta(root, created.chatId)
        if (meta !== null) {
          const { state } = await loadChatState(root, meta)
          if (state.turnState === 'interrupted' && state.runningTools.size === 0) break
        }
        await new Promise(r => setTimeout(r, 25))
      }

      const meta = (await readChatMeta(root, created.chatId))!
      const { state } = await loadChatState(root, meta)
      expect(state.runningTools.size).toBe(0)
      expect(
        events.some(
          ev =>
            ev.type === 'tool_call' &&
            ev.id === 'bg-exit-1' &&
            ev.status === 'failed' &&
            ev.output === '引擎已退出，子代理未完成',
        ),
      ).toBe(true)
    } finally {
      await manager.stop()
      for (const h of hosts.values()) {
        h.hardStop()
        await h.done.catch(() => undefined)
      }
      await rm(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('consumeAdapterEvents 将事件处理异常与事件流异常隔离并记录错误详情', async () => {
    const errors: string[] = []
    const logger = {
      debug() {},
      info() {},
      warn() {},
      error(message: string) {
        errors.push(message)
      },
    }

    // 场景 1：handleAdapterEvent 抛磁盘 EPERM，不应触发 handleEngineExit，且后续事件继续消费
    const handled: string[] = []
    let exitCalls = 0
    const adapter1 = {
      events: async function* () {
        yield { type: 'turn_started', turnId: 't1' } as AdapterEvent
        yield { type: 'title', title: 'next-event' } as AdapterEvent
      },
    } as unknown as EngineAdapter

    await consumeAdapterEvents(
      {
        logger,
        isActiveAdapter: a => a === adapter1,
        handleAdapterEvent: async event => {
          if (event.type === 'turn_started') {
            throw Object.assign(new Error('rename meta.json failed'), { code: 'EPERM' })
          }
          handled.push(event.type)
        },
        handleEngineExit: async () => {
          exitCalls += 1
        },
      },
      adapter1,
    )

    expect(exitCalls).toBe(0)
    expect(handled).toEqual(['title'])
    expect(errors.some(msg => msg.includes('failed to handle adapter event (turn_started)') && msg.includes('[EPERM]'))).toBe(true)

    // 场景 2：adapter.events() 自身异常中断时记录堆栈并通过 executeHostEngineExit 写入错误原因
    errors.length = 0
    const recorded: Array<{ type: string; kind?: string; message?: string }> = []
    const adapter2 = {
      events: async function* () {
        throw Object.assign(new Error('broken pipe'), { code: 'EPIPE' })
      },
      close: async () => undefined,
    } as unknown as EngineAdapter

    await consumeAdapterEvents(
      {
        logger,
        isActiveAdapter: a => a === adapter2,
        handleAdapterEvent: async () => undefined,
        handleEngineExit: (code, error) =>
          executeHostEngineExit(
            {
              getState: () => null,
              takeAdapter: () => adapter2,
              interactions: { takePendingForEngineExit: () => [] } as never,
              record: async event => {
                recorded.push(event as { type: string; kind?: string; message?: string })
              },
            },
            code,
            error,
          ),
      },
      adapter2,
    )

    expect(errors.some(msg => msg.includes('adapter event stream failed') && msg.includes('[EPIPE]'))).toBe(true)
    expect(
      recorded.some(
        ev => ev.type === 'error' && ev.kind === 'engine' && ev.message?.includes('[EPIPE]') && ev.message.includes('broken pipe'),
      ),
    ).toBe(true)
  })
})
