import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { silentLogger, type Logger } from '../../log.js'
import { waitFor } from '../../test-helpers.js'
import { createOpenCodeAdapter } from '../adapters/opencode.js'
import { waitOpencodeReady, type OpencodeLifecycleHost } from '../adapters/opencode/sessionLifecycle.js'
import { startAgentHost, type AgentHostHandle } from '../agent-host.js'
import { AsyncQueue } from '../async-queue.js'
import type { AdapterEvent, EngineAdapter, EngineRuntime, EngineStartOptions, SendPayload } from '../contracts.js'
import { readChatLog, reconstructChat, writeChatMeta, type ChatMeta } from '../log.js'
import { recycleStaleHost, type StaleHostRecycleDeps } from '../managerParts/hostRuntimeDelivery.js'
import type { ChatRuntime } from '../managerParts/types.js'
import { decodeHostLines, encodeHostLine } from '../wire.js'
import {
  MissingCwdStartError,
  isNonRetryableStartError,
  prepareAdapterStartOptions,
  startErrorKind,
} from './helpers.js'

const tempDirs: string[] = []
const handles: AgentHostHandle[] = []
const closeFns: Array<() => Promise<void>> = []

afterEach(async () => {
  while (handles.length > 0) {
    const host = handles.pop()!
    host.hardStop()
    await host.done.catch(() => undefined)
  }
  while (closeFns.length > 0) {
    await closeFns.pop()!().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

function makeMeta(chatId: string, cwd: string, engine: ChatMeta['engine'] = 'opencode'): ChatMeta {
  const now = new Date().toISOString()
  return {
    chatId,
    engine,
    cwd,
    mode: 'build',
    configRev: 1,
    createdAt: now,
    updatedAt: now,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
  }
}

function makeRuntime(engine: EngineRuntime['engine'] = 'opencode', binPath = '/bin/true'): EngineRuntime {
  return {
    engine,
    version: '1.0.0',
    binPath,
    configDir: tmpdir(),
    configRev: 1,
    env: {},
  }
}

describe('启动前 cwd 校验与重试风暴防护', () => {
  it('prepareAdapterStartOptions 在 cwd 缺失或非目录时抛出 MissingCwdStartError（归类为 engine 且不可自动重试）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-cwd-check-'))
    tempDirs.push(root)
    const missingDir = join(root, 'deleted-workspace')
    const filePath = join(root, 'not-a-dir.txt')
    await writeFile(filePath, 'hello')

    for (const [targetPath, expectedFragment] of [
      [missingDir, '工作目录不存在或已被删除'],
      [filePath, '工作目录不是有效目录'],
    ] as const) {
      const meta = makeMeta('cwdcheck0001', targetPath)
      const state = reconstructChat(meta, [])
      let caught: unknown
      try {
        await prepareAdapterStartOptions({
          root,
          meta,
          state,
          runtime: makeRuntime(),
          signal: new AbortController().signal,
          host: { putBlob: vi.fn() },
          persistMetaInBarrier: vi.fn().mockResolvedValue(undefined),
        })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(MissingCwdStartError)
      expect((caught as Error).message).toContain(expectedFragment)
      expect((caught as Error).message).toContain(targetPath)
      expect(startErrorKind(caught)).toBe('engine')
      expect(isNonRetryableStartError(caught)).toBe(true)
    }
  })

  it('prepareAdapterStartOptions 仅对外部污点会话（untrusted 或非空 taintSources）透传 tainted: true', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-taint-opt-'))
    tempDirs.push(root)
    const build = (patch: Partial<ChatMeta>) => {
      const meta: ChatMeta = { ...makeMeta('taintopt0001', root), ...patch }
      return prepareAdapterStartOptions({
        root,
        meta,
        state: reconstructChat(meta, []),
        runtime: makeRuntime(),
        signal: new AbortController().signal,
        host: { putBlob: vi.fn() },
        persistMetaInBarrier: vi.fn().mockResolvedValue(undefined),
      })
    }
    expect((await build({})).tainted).toBeUndefined()
    expect((await build({ sourceTrust: 'trusted' })).tainted).toBeUndefined()
    expect((await build({ sourceTrust: 'untrusted' })).tainted).toBe(true)
    expect((await build({ taintSources: ['issue:#42'] })).tainted).toBe(true)
  })

  it('OpenCode spawn ENOENT 错误在 waitOpencodeReady 与 adapter.start() 中透出而非笼统的“进程已退出”', async () => {
    const spawnErr = Object.assign(new Error('spawn /nonexistent/opencode ENOENT'), { code: 'ENOENT' })
    const fakeHost = {
      getRuntime: () => makeRuntime('opencode'),
      isClosing: () => false,
      isChildExited: () => true,
      getSpawnError: () => spawnErr,
      getStderrTail: () => '',
    } as unknown as OpencodeLifecycleHost

    await expect(waitOpencodeReady(fakeHost)).rejects.toThrow(/ENOENT/)

    const workDir = await mkdtemp(join(tmpdir(), 'starhive-oc-enoent-'))
    tempDirs.push(workDir)
    const adapter = createOpenCodeAdapter()
    const abort = new AbortController()
    await expect(
      adapter.start({
        chatId: 'ocenoent0001',
        cwd: workDir,
        mode: 'build',
        runtime: makeRuntime('opencode', join(workDir, 'missing-opencode-bin')),
        planDir: join(workDir, 'plan'),
        signal: abort.signal,
        host: { putBlob: vi.fn() },
      }),
    ).rejects.toThrow(/ENOENT/)
  })

  it('agent-host 重复收到 runtime 推送时不重复触发启动/写错，目录恢复后显式 send 可自愈', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-host-storm-'))
    tempDirs.push(root)
    const chatId = 'stormguard01'
    const missingCwd = join(root, 'ephemeral-cwd')
    await writeChatMeta(root, makeMeta(chatId, missingCwd, 'codex'))

    const socketPath = join(root, 'broker.sock')
    let hostSocket: Socket | null = null
    const responses = new Map<string, { ok: boolean; body?: unknown; error?: { code: string; message: string } }>()
    const server = createServer(socket => {
      hostSocket = socket
      let buf: Buffer = Buffer.alloc(0)
      socket.on('data', chunk => {
        buf = Buffer.concat([buf, chunk])
        const decoded = decodeHostLines(buf, msg => {
          const rec = msg as Record<string, unknown>
          if (rec.t === 'hello') {
            socket.write(encodeHostLine({ t: 'welcome', hostProto: 1, lastSeq: 0 }))
          } else if (rec.t === 'res' && typeof rec.id === 'string') {
            responses.set(rec.id, rec as { ok: boolean; body?: unknown; error?: { code: string; message: string } })
          }
        })
        buf = decoded.rest
      })
    })
    await new Promise<void>(resolve => server.listen(socketPath, resolve))
    closeFns.push(() => new Promise(resolve => server.close(() => resolve())))

    let startAttempts = 0
    const receivedTexts: string[] = []
    const warnMessages: string[] = []
    const logger: Logger = {
      ...silentLogger,
      warn: msg => warnMessages.push(msg),
    }

    const host = startAgentHost({
      root,
      chatId,
      socketPath,
      checkLock: false,
      connectRetryMs: 20,
      logger,
      adapterFactory: (): EngineAdapter => {
        const queue = new AsyncQueue<AdapterEvent>()
        return {
          engine: 'codex',
          async start(_options: EngineStartOptions) {
            startAttempts += 1
            queue.push({ type: 'engine_session', resumeId: 'ses-recovered' })
          },
          events: () => queue.iterator(),
          async send(payload: SendPayload) {
            receivedTexts.push(payload.text)
            queue.push({ type: 'turn_started', turnId: 'turn-1' })
            queue.push({ type: 'assistant_message', text: `ok:${payload.text}` })
            queue.push({ type: 'turn_finished', turnId: 'turn-1', state: 'completed' })
          },
          async interrupt() {},
          async setMode() {},
          async answer() {},
          async close() {
            queue.close()
          },
        }
      },
    })
    handles.push(host)

    await waitFor(() => hostSocket !== null, 3_000)
    const rt = makeRuntime('codex')

    // 首次 runtime 推送：因 cwd 缺失，prepareAdapterStartOptions 失败并写入 1 条 error 事件。
    hostSocket!.write(encodeHostLine({ t: 'runtime', runtime: rt }))
    await waitFor(
      async () => (await readChatLog(root, chatId)).events.filter(e => e.event.type === 'error').length === 1,
      3_000,
    )

    // 连续重复推送相同/新版 runtime：不可自动重试错误应跳过被动启动，不新增错误事件。
    hostSocket!.write(encodeHostLine({ t: 'runtime', runtime: rt }))
    hostSocket!.write(encodeHostLine({ t: 'runtime', runtime: { ...rt, version: '2.0.0' } }))
    await new Promise(resolve => setTimeout(resolve, 120))
    expect((await readChatLog(root, chatId)).events.filter(e => e.event.type === 'error')).toHaveLength(1)
    expect(startAttempts).toBe(0)

    // cwd 仍缺失时用户显式 send：允许重试，但相同错误签名仅 warn 去重，不重复刷屏写盘。
    hostSocket!.write(encodeHostLine({ t: 'op', id: 'op-fail', op: 'send', body: { text: 'retry while missing' } }))
    await waitFor(() => responses.has('op-fail'), 3_000)
    expect(responses.get('op-fail')?.ok).toBe(false)
    expect((await readChatLog(root, chatId)).events.filter(e => e.event.type === 'error')).toHaveLength(1)
    expect(warnMessages.some(msg => msg.includes('skip duplicate adapter start error'))).toBe(true)

    // 恢复 cwd 后用户再次显式 send：成功启动 adapter 并完成回复。
    await mkdir(missingCwd, { recursive: true })
    hostSocket!.write(encodeHostLine({ t: 'op', id: 'op-ok', op: 'send', body: { text: 'hello again' } }))
    await waitFor(() => responses.has('op-ok'), 3_000)
    expect(responses.get('op-ok')?.ok).toBe(true)
    expect(startAttempts).toBe(1)
    expect(receivedTexts).toEqual(['hello again'])
  })

  it('recycleStaleHost 在 cwd 缺失时停止旧 host 且不调用 ensureHost，cwd 存在时正常重启', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-recycle-cwd-'))
    tempDirs.push(root)
    const missingCwd = join(root, 'gone-dir')
    const validCwd = join(root, 'valid-dir')
    await mkdir(validCwd, { recursive: true })

    for (const [chatId, cwd, shouldRestart] of [
      ['recyclemiss1', missingCwd, false],
      ['recycleok001', validCwd, true],
    ] as const) {
      await writeChatMeta(root, makeMeta(chatId, cwd))
      const stop = vi.fn().mockResolvedValue(undefined)
      const ensureHost = vi.fn().mockResolvedValue(makeMeta(chatId, cwd))
      const notifyChatsChanged = vi.fn()
      const warn = vi.fn()

      const deps: StaleHostRecycleDeps = {
        options: {
          root,
          home: root,
          runtimeProvider: { resolve: vi.fn() },
          launcher: { ensure: vi.fn(), stop, isAlive: vi.fn().mockResolvedValue(false) },
          sink: { sendEvent: () => true },
          logger: silentLogger,
        },
        logger: { ...silentLogger, warn },
        brokerVersion: '0.2.0',
        isStopping: () => false,
        requestHost: vi.fn().mockResolvedValue({
          summary: { turnState: 'idle', pendingApprovals: 0 },
          runningTools: 0,
        }),
        ensureHost,
        notifyChatsChanged,
      }

      const runtime = {
        chatId,
        socket: null,
        connected: true,
        hostVersion: '0.1.0',
        runtime: null,
        runtimeSending: null,
        recycling: null,
        recycleAttempted: false,
        configRecyclePending: false,
        pendingOps: new Map(),
        stopping: false,
        connectWaiters: [],
      } as unknown as ChatRuntime

      await recycleStaleHost(deps, runtime)

      expect(stop).toHaveBeenCalledWith(chatId)
      expect(notifyChatsChanged).toHaveBeenCalledTimes(1)
      expect(runtime.stopping).toBe(false)
      if (shouldRestart) {
        expect(ensureHost).toHaveBeenCalledWith(chatId)
        expect(warn).not.toHaveBeenCalled()
      } else {
        expect(ensureHost).not.toHaveBeenCalled()
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('cwd missing'))
      }
    }
  })
})
