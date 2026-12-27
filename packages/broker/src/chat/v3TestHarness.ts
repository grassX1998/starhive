import { mkdtemp, rm } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach } from 'vitest'

import type { ChatEngine, ChatStreamEvent, ModelEntry } from '@starhive/protocol'

import { silentLogger } from '../log.js'
import { startAgentHost, type AgentHostHandle } from './agent-host.js'
import type { AgentRuntimeProvider, EngineAdapterFactory } from './contracts.js'
import type { AgentHostLaunchInput, AgentHostLauncher } from './launcher.js'
import type { ChatMeta } from './log.js'
import { createChatManager, type ChatManager, type ChatManagerSink } from './manager.js'
import { chatSocketPath } from './socket-path.js'

export const CHAT_ID = 'abcdef012345'
export const AT = '2026-11-22T00:00:00.000Z'

export interface ChatV3Frame {
  chatId: string
  seq: number
  event: ChatStreamEvent
  subscriptionId?: string
}

export function runtimeProvider(models?: ModelEntry[]): AgentRuntimeProvider {
  return {
    async resolve(engine) {
      return {
        engine,
        version: 'test-1',
        binPath: '/bin/true',
        configDir: '/tmp',
        configRev: 7,
        env: {},
        model: 'group/main',
        ...(models !== undefined ? { models } : {}),
      }
    },
  }
}

export function baseMeta(overrides: Partial<ChatMeta> = {}): ChatMeta {
  return {
    chatId: CHAT_ID,
    engine: 'codex',
    cwd: '/tmp',
    mode: 'full-access',
    createdAt: AT,
    updatedAt: AT,
    configRev: 7,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...overrides,
  }
}

export class NoopLauncher implements AgentHostLauncher {
  async ensure(_input: AgentHostLaunchInput): Promise<void> {}
  async stop(_chatId: string): Promise<void> {}
  async isAlive(_chatId: string): Promise<boolean> {
    return false
  }
}

export async function createChat(
  manager: ChatManager,
  root: string,
  engine: ChatEngine = 'codex',
): Promise<string> {
  const { chatId } = (await manager.dispatch('chat.create', {
    engine,
    cwd: root,
  })) as { chatId: string }
  return chatId
}

/** 借一次会超时的 chat.send 让 manager 起好 socket server（不启动真实 host）。 */
export async function startServerWithoutHost(manager: ChatManager, chatId: string): Promise<void> {
  await manager.dispatch('chat.send', { chatId, text: 'warmup' }).catch(() => undefined)
}

/** 创建带自动 afterEach 清理的 chat.v3 测试脚手架。 */
export function useChatV3Harness(rootPrefix = 'starhive-v3-') {
  const activeHosts: AgentHostHandle[] = []
  const managers: ChatManager[] = []
  const roots: string[] = []
  const sockets: Socket[] = []

  class RealLauncher implements AgentHostLauncher {
    readonly hosts = new Map<string, AgentHostHandle>()

    constructor(readonly factory: EngineAdapterFactory) {}

    async ensure(input: AgentHostLaunchInput): Promise<void> {
      if (this.hosts.has(input.chatId)) return
      const host = startAgentHost({
        chatId: input.chatId,
        root: input.root,
        adapterFactory: this.factory,
        logger: silentLogger,
        checkLock: false,
        connectRetryMs: 20,
      })
      this.hosts.set(input.chatId, host)
      activeHosts.push(host)
    }

    async stop(chatId: string): Promise<void> {
      this.hosts.get(chatId)?.hardStop()
      this.hosts.delete(chatId)
    }

    async isAlive(chatId: string): Promise<boolean> {
      return this.hosts.has(chatId)
    }
  }

  async function newRoot(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), rootPrefix))
    roots.push(root)
    return root
  }

  function makeManager(
    root: string,
    launcher: AgentHostLauncher,
    frames: ChatV3Frame[],
    provider: AgentRuntimeProvider = runtimeProvider(),
    extraSink: Partial<ChatManagerSink> = {},
  ): ChatManager {
    const sink: ChatManagerSink = {
      sendEvent(body) {
        frames.push(body as unknown as ChatV3Frame)
        return true
      },
      ...extraSink,
    }
    const manager = createChatManager({
      root,
      home: root,
      runtimeProvider: provider,
      launcher,
      sink,
      logger: silentLogger,
      hostConnectTimeoutMs: launcher instanceof NoopLauncher ? 500 : 5_000,
      hostOpTimeoutMs: 5_000,
    })
    managers.push(manager)
    return manager
  }

  async function connectFakeHost(
    root: string,
    chatId: string,
    hello: Record<string, unknown>,
  ): Promise<Socket> {
    const socket = connect(chatSocketPath(root, chatId))
    sockets.push(socket)
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    await new Promise<void>(resolve => {
      let buffer = ''
      socket.on('data', chunk => {
        buffer += chunk.toString('utf8')
        if (buffer.includes('"t":"welcome"')) resolve()
      })
      socket.write(`${JSON.stringify(hello)}\n`)
    })
    return socket
  }

  afterEach(async () => {
    for (const host of activeHosts.splice(0)) {
      host.hardStop()
      await host.done.catch(() => undefined)
    }
    for (const manager of managers.splice(0)) await manager.stop().catch(() => undefined)
    for (const socket of sockets.splice(0)) socket.destroy()
    for (const root of roots.splice(0)) {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  return { RealLauncher, newRoot, makeManager, connectFakeHost }
}
