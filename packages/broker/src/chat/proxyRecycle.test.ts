import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ProviderProxyMode } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { silentLogger } from '../log.js'
import { startAgentHost, type AgentHostHandle } from './agent-host.js'
import { AsyncQueue } from './async-queue.js'
import type {
  AdapterEvent,
  AgentRuntimeProvider,
  EngineAdapter,
  EngineStartOptions,
  SendPayload,
} from './contracts.js'
import type { AgentHostLaunchInput, AgentHostLauncher } from './launcher.js'
import { readChatMeta } from './log.js'
import { createChatManager, type ChatManager } from './manager.js'
import { waitForHostLockCleared } from './managerParts/hostRuntimeDelivery.js'

const roots: string[] = []
const managers: ChatManager[] = []
const hosts: AgentHostHandle[] = []

afterEach(async () => {
  while (managers.length > 0) {
    await managers.pop()?.stop()
  }
  while (hosts.length > 0) {
    await hosts.pop()?.hardStop()
  }
  while (roots.length > 0) {
    const dir = roots.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

class ControlledAdapter implements EngineAdapter {
  readonly engine = 'codex' as const
  private readonly queue = new AsyncQueue<AdapterEvent>()
  private closed = false
  private pendingTurnFinish: (() => void) | null = null

  constructor(
    private readonly onStart: (opts: EngineStartOptions) => void,
    private readonly holdTurns = false,
  ) {}

  async start(options: EngineStartOptions): Promise<void> {
    this.onStart(options)
    this.queue.push({ type: 'engine_session', resumeId: 'thr-1' })
  }

  events(): AsyncIterable<AdapterEvent> {
    return this.queue.iterator()
  }

  async send(_payload: SendPayload): Promise<void> {
    this.queue.push({ type: 'turn_started', turnId: 'turn-1' })
    const complete = (): void => {
      this.queue.push({ type: 'assistant_message', text: 'ok' })
      this.queue.push({ type: 'turn_finished', turnId: 'turn-1', state: 'completed' })
    }
    if (this.holdTurns) {
      this.pendingTurnFinish = complete
      return
    }
    complete()
  }

  finishHeldTurn(): void {
    const fn = this.pendingTurnFinish
    this.pendingTurnFinish = null
    fn?.()
  }

  async interrupt(): Promise<void> {}
  async setMode(): Promise<void> {}
  async answer(): Promise<void> {}

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.queue.push({ type: 'exited', code: 0 })
    this.queue.close()
  }
}

class InProcessLauncher implements AgentHostLauncher {
  private readonly running = new Map<string, AgentHostHandle>()
  readonly startedRuntimes: Array<{ proxyMode?: ProviderProxyMode; proxyUrl?: string }> = []
  readonly adapters: ControlledAdapter[] = []

  constructor(private readonly holdTurns = false) {}

  async isAlive(chatId: string): Promise<boolean> {
    return this.running.has(chatId)
  }

  async ensure(input: AgentHostLaunchInput): Promise<void> {
    if (this.running.has(input.chatId)) return
    const host = startAgentHost({
      root: input.root,
      chatId: input.chatId,
      checkLock: false,
      connectRetryMs: 20,
      adapterFactory: () => {
        const adapter = new ControlledAdapter(opts => {
          this.startedRuntimes.push({
            ...(opts.runtime.providerProxyMode !== undefined
              ? { proxyMode: opts.runtime.providerProxyMode }
              : {}),
            ...(opts.runtime.providerProxyUrl !== undefined
              ? { proxyUrl: opts.runtime.providerProxyUrl }
              : {}),
          })
        }, this.holdTurns)
        this.adapters.push(adapter)
        return adapter
      },
      logger: silentLogger,
    })
    hosts.push(host)
    this.running.set(input.chatId, host)
    void host.done.finally(() => {
      if (this.running.get(input.chatId) === host) this.running.delete(input.chatId)
    })
  }

  async stop(chatId: string): Promise<void> {
    const host = this.running.get(chatId)
    if (host === undefined) return
    this.running.delete(chatId)
    await host.hardStop()
    await host.done.catch(() => undefined)
  }
}

describe('ChatManager provider proxy hot-recycle', () => {
  it('Provider 代理策略变更后 onAgentConfigApplied 自动热重启空闲 host 并注入新代理配置', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-proxy-recycle-'))
    roots.push(root)

    let currentProxyMode: ProviderProxyMode = 'auto'
    let currentProxyUrl: string | undefined

    const runtimeProvider: AgentRuntimeProvider = {
      resolve: async engine => ({
        engine,
        version: '0.172.0',
        binPath: '/bin/true',
        configDir: root,
        configRev: 25,
        env: {},
        authMode: 'provider',
        providerId: 'magpie',
        providerBaseUrl: 'http://10.0.0.40:3425',
        providerProxyMode: currentProxyMode,
        ...(currentProxyUrl !== undefined ? { providerProxyUrl: currentProxyUrl } : {}),
      }),
    }

    const launcher = new InProcessLauncher()
    const manager = createChatManager({
      root,
      home: root,
      runtimeProvider,
      launcher,
      sink: { sendEvent: () => true },
      logger: silentLogger,
    })
    managers.push(manager)
    await manager.start()

    const created = (await manager.dispatch('chat.create', {
      engine: 'codex',
      cwd: root,
      mode: 'full-access',
    })) as { chatId: string }

    await vi.waitFor(() => expect(launcher.startedRuntimes).toHaveLength(1), { timeout: 3000 })
    expect(launcher.startedRuntimes[0]).toEqual({ proxyMode: 'auto' })

    // 代理策略未变时不应多余重启 host。
    manager.onAgentConfigApplied()
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(launcher.startedRuntimes).toHaveLength(1)

    // 用户切换为 proxy + proxyUrl 并下发新配置后，自动回收空闲 host 并以新代理策略启动。
    currentProxyMode = 'proxy'
    currentProxyUrl = 'http://100.64.0.2:10808'
    manager.onAgentConfigApplied()

    await vi.waitFor(() => expect(launcher.startedRuntimes).toHaveLength(2), { timeout: 3000 })
    expect(launcher.startedRuntimes[1]).toEqual({
      proxyMode: 'proxy',
      proxyUrl: 'http://100.64.0.2:10808',
    })
    const meta = await readChatMeta(root, created.chatId)
    expect(meta?.hostInstances).toHaveLength(2)
    expect(meta?.hostInstances[0]?.endedAt).toBeDefined()
    expect(meta?.hostInstances[0]?.exitReason).toBe('proxy_recycle')
  })

  it('对话正在生成中修改代理策略不打断当前轮，待进入 idle 后自动热重启 host', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-proxy-recycle-busy-'))
    roots.push(root)

    let currentProxyMode: ProviderProxyMode = 'auto'
    const runtimeProvider: AgentRuntimeProvider = {
      resolve: async engine => ({
        engine,
        version: '0.172.0',
        binPath: '/bin/true',
        configDir: root,
        configRev: 25,
        env: {},
        authMode: 'provider',
        providerId: 'magpie',
        providerBaseUrl: 'http://10.0.0.40:3425',
        providerProxyMode: currentProxyMode,
      }),
    }

    const launcher = new InProcessLauncher(true)
    const turnStates: string[] = []
    const manager = createChatManager({
      root,
      home: root,
      runtimeProvider,
      launcher,
      sink: {
        sendEvent: body => {
          if (body.event.type === 'turn_state') turnStates.push(body.event.state)
          return true
        },
      },
      logger: silentLogger,
    })
    managers.push(manager)
    await manager.start()

    const created = (await manager.dispatch('chat.create', {
      engine: 'codex',
      cwd: root,
      mode: 'full-access',
    })) as { chatId: string }
    await vi.waitFor(() => expect(launcher.startedRuntimes).toHaveLength(1), { timeout: 3000 })

    await manager.dispatch('chat.send', {
      chatId: created.chatId,
      clientMessageId: 'busy-1',
      input: { kind: 'prompt', text: 'working' },
      clientProto: 3,
    })
    await vi.waitFor(() => expect(turnStates).toContain('running'), { timeout: 3000 })

    // 本轮进行中切换代理模式：不能打断当前轮。
    currentProxyMode = 'direct'
    manager.onAgentConfigApplied()
    await new Promise(resolve => setTimeout(resolve, 120))
    expect(launcher.startedRuntimes).toHaveLength(1)

    // 当前轮结束后自动触发延迟热重启，下一轮即生效新代理模式。
    launcher.adapters[0]?.finishHeldTurn()
    await vi.waitFor(() => expect(launcher.startedRuntimes).toHaveLength(2), { timeout: 3000 })
    expect(launcher.startedRuntimes[1]).toEqual({ proxyMode: 'direct' })
  })

  it.each(['stop', 'close'] as const)(
    'restartIdleHost 异步停机期间并发 %s 不会复活调用 ensureHost',
    async mode => {
      const root = await mkdtemp(join(tmpdir(), `starhive-recycle-race-${mode}-`))
      roots.push(root)

      let currentProxyMode: ProviderProxyMode = 'auto'
      const runtimeProvider: AgentRuntimeProvider = {
        resolve: async engine => ({
          engine,
          version: '0.172.0',
          binPath: '/bin/true',
          configDir: root,
          configRev: 25,
          env: {},
          authMode: 'provider',
          providerId: 'magpie',
          providerBaseUrl: 'http://10.0.0.40:3425',
          providerProxyMode: currentProxyMode,
        }),
      }

      const launcher = new InProcessLauncher()
      let releaseStop!: () => void
      let stopStarted!: () => void
      const stopEntered = new Promise<void>(resolve => {
        stopStarted = resolve
      })
      const origStop = launcher.stop.bind(launcher)
      let interceptFirstStop = true
      launcher.stop = async (chatId: string) => {
        if (interceptFirstStop) {
          interceptFirstStop = false
          stopStarted()
          await new Promise<void>(resolve => {
            releaseStop = resolve
          })
        }
        return origStop(chatId)
      }

      const manager = createChatManager({
        root,
        home: root,
        runtimeProvider,
        launcher,
        sink: { sendEvent: () => true },
        logger: silentLogger,
      })
      managers.push(manager)
      await manager.start()

      const created = (await manager.dispatch('chat.create', {
        engine: 'codex',
        cwd: root,
        mode: 'full-access',
      })) as { chatId: string }
      await vi.waitFor(() => expect(launcher.startedRuntimes).toHaveLength(1), { timeout: 3000 })

      // 触发代理配置热重启，并卡在 launcher.stop 等待中
      currentProxyMode = 'proxy'
      manager.onAgentConfigApplied()
      await stopEntered

      // 并发触发 manager.stop() 或 chat.close，再放行旧 host 停止
      if (mode === 'stop') {
        await manager.stop()
        releaseStop()
      } else {
        await manager.dispatch('chat.close', { chatId: created.chatId })
        releaseStop()
      }
      await new Promise(resolve => setTimeout(resolve, 100))

      // 绝不再次拉起新 host
      expect(launcher.startedRuntimes).toHaveLength(1)
    },
  )

  it('waitForHostLockCleared 超时后向锁内确认 PID 补发信号，未释放时返回 false 避免新 host 撞锁', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-lock-clear-'))
    roots.push(root)
    const chatId = 'lockcheck001'
    const chatDir = join(root, 'state', 'chats', chatId)
    const lockPath = join(chatDir, 'host.lock')
    await mkdir(chatDir, { recursive: true })
    // 使用父进程 PID（存活且 !== process.pid）模拟尚未退出的旧 host
    const otherAlivePid = process.ppid
    await writeFile(
      lockPath,
      JSON.stringify({ pid: otherAlivePid, instance: 'old1', startedAt: new Date().toISOString() }),
    )

    const signaled: number[] = []
    const stillLocked = await waitForHostLockCleared(root, chatId, {
      timeoutMs: 40,
      sigtermGraceMs: 40,
      signalPid: pid => {
        signaled.push(pid)
      },
    })
    expect(stillLocked).toBe(false)
    expect(signaled).toEqual([otherAlivePid])

    // 收到信号后释放锁时应返回 true
    const clearedAfterSignal = await waitForHostLockCleared(root, chatId, {
      timeoutMs: 40,
      sigtermGraceMs: 120,
      signalPid: () => {
        void unlink(lockPath)
      },
    })
    expect(clearedAfterSignal).toBe(true)
  })
})
