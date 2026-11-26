import { createServer as createHttpServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, gzipSync } from 'node:zlib'

import { afterEach, describe, expect, it } from 'vitest'

import { BROKER_FEATURES, type ChatStreamEvent } from '@starhive/protocol'

import { enrollDevice } from '../enroll.js'
import { FakeGateway } from '../fake-gateway.js'
import { gatewayRequest } from '../http.js'
import { createBroker, type Broker } from '../index.js'
import { silentLogger } from '../log.js'
import { delay, disposeTmuxServer, uniqueTmuxSocket, waitFor } from '../test-helpers.js'
import { startAgentHost, type AgentHostHandle } from './agent-host.js'
import { AsyncQueue } from './async-queue.js'
import type {
  AdapterEvent,
  AgentRuntimeProvider,
  EngineAdapter,
  EngineAdapterFactory,
  EngineStartOptions,
} from './contracts.js'
import type { AgentHostLaunchInput, AgentHostLauncher } from './launcher.js'
import {
  appendChatEvent,
  compactLoggedEventsForLazy,
  readChatBlobChunk,
  readChatLogPage,
  writeChatMeta,
  type ChatMeta,
} from './log.js'
import { createChatManager, type ChatManager, type ChatManagerSink } from './manager.js'

const CHAT_ID = 'abcdef012345'
const AT = '2026-11-24T00:00:00.000Z'

const runtimeProvider: AgentRuntimeProvider = {
  async resolve(engine) {
    return {
      engine,
      version: 'test-1',
      binPath: '/bin/true',
      configDir: '/tmp',
      configRev: 1,
      env: {},
    }
  },
}

class LazyStubLauncher implements AgentHostLauncher {
  readonly hosts = new Map<string, AgentHostHandle>()

  constructor(private readonly adapterFactory: EngineAdapterFactory) {}

  async ensure(input: AgentHostLaunchInput): Promise<void> {
    if (this.hosts.has(input.chatId)) return
    const host = startAgentHost({
      chatId: input.chatId,
      root: input.root,
      adapterFactory: this.adapterFactory,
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

class RichLazyAdapter implements EngineAdapter {
  readonly engine = 'claude' as const
  private readonly queue = new AsyncQueue<AdapterEvent>()
  private turn = 0

  async start(_options: EngineStartOptions): Promise<void> {}

  events(): AsyncIterable<AdapterEvent> {
    return this.queue.iterator()
  }

  async send(): Promise<void> {
    const id = `turn-${++this.turn}`
    this.queue.push({ type: 'turn_started', turnId: id })
    // 1) 思考 delta 应缓冲为 1 条 reasoning_start + 1 条 reasoning_end{textRef}
    this.queue.push({ type: 'reasoning_delta', text: '第一步思考：', blockId: 'rb1' })
    this.queue.push({ type: 'reasoning_delta', text: '检查网络传输体积。', blockId: 'rb1' })
    this.queue.push({ type: 'reasoning_end', blockId: 'rb1', durationMs: 320 })

    // 2) 不显式发 reasoning_end 的思考块在下一个非 reasoning 事件前自动 flush
    this.queue.push({ type: 'reasoning_delta', text: '隐式结束的思考块正文' })

    // 3) file_diff 走 patchRef，不含内联 patch
    this.queue.push({
      type: 'file_diff',
      path: '/repo/src/app.ts',
      added: 2,
      removed: 1,
      patch: '@@ -1 +1 @@\n-old\n+new\n+line2\n',
    })

    // 4) edit 类 tool_call 走 inputRef；>2KiB output 走 outputRef
    const bigOutput = 'log-line\n'.repeat(400)
    this.queue.push({
      type: 'tool_call',
      id: 't-edit',
      name: 'Edit',
      kind: 'edit',
      status: 'started',
      summary: '修改 app.ts',
      detail: { path: '/repo/src/app.ts', added: 2, removed: 1 },
      input: JSON.stringify({ file_path: '/repo/src/app.ts', old_string: 'old', new_string: 'new' }),
    })
    this.queue.push({
      type: 'tool_call',
      id: 't-edit',
      name: 'Edit',
      kind: 'edit',
      status: 'succeeded',
      summary: '修改 app.ts',
      detail: { path: '/repo/src/app.ts', added: 2, removed: 1 },
      input: JSON.stringify({ file_path: '/repo/src/app.ts', old_string: 'old', new_string: 'new' }),
      output: bigOutput,
    })

    // 5) 前台小命令保留内联 input，且不触发 chats.changed
    this.queue.push({
      type: 'tool_call',
      id: 't-bash',
      name: 'Bash',
      kind: 'shell',
      status: 'started',
      summary: '检查版本',
      detail: { command: 'node -v' },
      input: JSON.stringify({ command: 'node -v' }),
    })
    this.queue.push({
      type: 'tool_call',
      id: 't-bash',
      name: 'Bash',
      kind: 'shell',
      status: 'succeeded',
      summary: '检查版本',
      detail: { command: 'node -v', exitCode: 0 },
      input: JSON.stringify({ command: 'node -v' }),
      output: 'v22.22.0',
    })

    // 6) exit_plan_mode 保留内联 input 供 extractAgentPlan 提取
    this.queue.push({
      type: 'tool_call',
      id: 't-plan',
      name: 'exit_plan_mode',
      kind: 'other',
      status: 'succeeded',
      summary: '提交执行计划',
      input: JSON.stringify({ plan: '# Plan\n## Step 1\nDone' }),
    })

    // 7) 子代理工具调用应正常触发一次 chats.changed
    this.queue.push({
      type: 'tool_call',
      id: 't-agent',
      name: 'Agent',
      kind: 'task',
      status: 'started',
      summary: '子代理调研',
    })
    this.queue.push({
      type: 'tool_call',
      id: 't-agent',
      name: 'Agent',
      kind: 'task',
      status: 'succeeded',
      summary: '子代理调研',
    })

    this.queue.push({ type: 'assistant_message', text: '优化完成' })
    this.queue.push({ type: 'turn_finished', turnId: id, state: 'completed' })
  }

  async interrupt(): Promise<void> {}
  async setMode(): Promise<void> {}
  async answer(): Promise<void> {}
  async close(): Promise<void> {
    this.queue.close()
  }
}

const dirs: string[] = []
const managers: ChatManager[] = []
const brokers: Broker[] = []
const gateways: FakeGateway[] = []
const tmuxSockets: string[] = []
const launchers: LazyStubLauncher[] = []

async function tempRoot(prefix = 'starhive-lazy-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const l of launchers.splice(0)) {
    for (const host of l.hosts.values()) host.hardStop()
    l.hosts.clear()
  }
  for (const b of brokers.splice(0)) await b.stop().catch(() => undefined)
  for (const m of managers.splice(0)) await m.stop().catch(() => undefined)
  for (const g of gateways.splice(0)) await g.stop().catch(() => undefined)
  for (const s of tmuxSockets.splice(0)) disposeTmuxServer(s)
  for (const d of dirs.splice(0)) {
    await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('chat.lazy.v1 host buffering, blob offloading & history compaction', () => {
  it('buffers reasoning, offloads diff/edit/output to blobs, keeps plan/small bash inline, and denoises chats.changed', async () => {
    const root = await tempRoot()
    const frames: Array<{ chatId: string; seq: number; event: ChatStreamEvent }> = []
    let chatsChangedCount = 0
    const launcher = new LazyStubLauncher(() => new RichLazyAdapter())
    launchers.push(launcher)

    const sink: ChatManagerSink = {
      sendEvent(body) {
        frames.push({ chatId: body.chatId, seq: body.seq, event: body.event })
        return true
      },
      onChatsChanged() {
        chatsChangedCount += 1
      },
    }
    const manager = createChatManager({
      root,
      home: root,
      runtimeProvider,
      launcher,
      sink,
      logger: silentLogger,
      hostConnectTimeoutMs: 2000,
      hostOpTimeoutMs: 5000,
    })
    managers.push(manager)

    const { chatId } = (await manager.dispatch('chat.create', {
      engine: 'claude',
      cwd: root,
      mode: 'default',
    })) as { chatId: string }

    // 等 debounce 清零基线后再发本轮请求
    await delay(140)
    const baselineChanges = chatsChangedCount

    await manager.dispatch('chat.send', { chatId, text: 'optimize transport' })
    await waitFor(
      () =>
        frames.some(
          f => f.chatId === chatId && f.event.type === 'turn_state' && f.event.state === 'idle',
        ) || undefined,
      3000,
      'turn idle',
    )
    // 等待 debounce 触发完成
    await delay(150)

    const events = frames.filter(f => f.chatId === chatId).map(f => f.event)
    // 无逐字 reasoning_delta 落盘/广播；取而代之是 reasoning_start + reasoning_end{textRef}
    expect(events.filter(e => e.type === 'reasoning_delta')).toHaveLength(0)
    const starts = events.filter(
      (e): e is Extract<ChatStreamEvent, { type: 'reasoning_start' }> => e.type === 'reasoning_start',
    )
    const ends = events.filter(
      (e): e is Extract<ChatStreamEvent, { type: 'reasoning_end' }> => e.type === 'reasoning_end',
    )
    expect(starts).toHaveLength(2)
    expect(ends).toHaveLength(2)
    expect(ends[0]!.textRef).toBeDefined()
    expect(ends[1]!.textRef).toBeDefined()

    const rb1Chunk = await readChatBlobChunk(root, chatId, ends[0]!.textRef!.blobId, 0, 4096)
    expect(rb1Chunk.data.toString('utf8')).toBe('第一步思考：检查网络传输体积。')
    const rb2Chunk = await readChatBlobChunk(root, chatId, ends[1]!.textRef!.blobId, 0, 4096)
    expect(rb2Chunk.data.toString('utf8')).toBe('隐式结束的思考块正文')

    // file_diff 走 patchRef，不含内联 patch
    const diff = events.find(
      (e): e is Extract<ChatStreamEvent, { type: 'file_diff' }> => e.type === 'file_diff',
    )
    expect(diff).toBeDefined()
    expect(diff!.patch).toBeUndefined()
    expect(diff!.patchRef).toBeDefined()
    const diffBlob = await readChatBlobChunk(root, chatId, diff!.patchRef!.blobId, 0, 4096)
    expect(diffBlob.data.toString('utf8')).toContain('+line2')

    // Edit 工具走 inputRef 且 >2KiB output 走 outputRef（不附带内联 output 预览）
    const editDone = events.find(
      (e): e is Extract<ChatStreamEvent, { type: 'tool_call' }> =>
        e.type === 'tool_call' && e.id === 't-edit' && e.status === 'succeeded',
    )
    expect(editDone).toBeDefined()
    expect(editDone!.input).toBeUndefined()
    expect(editDone!.inputRef).toBeDefined()
    expect(editDone!.output).toBeUndefined()
    expect(editDone!.outputRef).toBeDefined()
    const editInputBlob = await readChatBlobChunk(root, chatId, editDone!.inputRef!.blobId, 0, 4096)
    expect(JSON.parse(editInputBlob.data.toString('utf8'))).toMatchObject({ new_string: 'new' })

    // 小 Bash 命令保留内联 input 与 <2KiB 输出，且完成态不重复发送相同 input
    const bashStart = events.find(
      (e): e is Extract<ChatStreamEvent, { type: 'tool_call' }> =>
        e.type === 'tool_call' && e.id === 't-bash' && e.status === 'started',
    )
    const bashDone = events.find(
      (e): e is Extract<ChatStreamEvent, { type: 'tool_call' }> =>
        e.type === 'tool_call' && e.id === 't-bash' && e.status === 'succeeded',
    )
    expect(bashStart!.input).toBe('{"command":"node -v"}')
    expect(bashDone!.input).toBeUndefined()
    expect(bashDone!.output).toBe('v22.22.0')

    // exit_plan_mode 保留内联 input
    const planCall = events.find(
      (e): e is Extract<ChatStreamEvent, { type: 'tool_call' }> =>
        e.type === 'tool_call' && e.id === 't-plan',
    )
    expect(planCall!.input).toContain('# Plan')

    // 子代理/turn_state 合并防抖后 chats.changed 次数极少（不应随普通工具每步刷屏）
    const deltaChanges = chatsChangedCount - baselineChanges
    expect(deltaChanges).toBeGreaterThanOrEqual(1)
    expect(deltaChanges).toBeLessThanOrEqual(4)
  })

  it('compacts legacy inline events.jsonl into BlobRefs on replay & readChatLogPage({ lazyMode: true })', async () => {
    const root = await tempRoot()
    const meta: ChatMeta = {
      chatId: CHAT_ID,
      engine: 'claude',
      cwd: root,
      mode: 'default',
      createdAt: AT,
      updatedAt: AT,
      configRev: 1,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    }
    await writeChatMeta(root, meta)

    const bigPatch = '@@ -1,50 +1,50 @@\n' + '+added line content\n'.repeat(300)
    const bigInput = JSON.stringify({ file_path: '/repo/a.ts', content: 'x'.repeat(5000) })
    const bigOutput = 'ok\n'.repeat(1200)
    const entries = [
      {
        seq: 1,
        event: { type: 'message', message: { role: 'user', text: 'refactor', at: AT, id: 'm1' } },
      },
      { seq: 2, event: { type: 'reasoning_delta', text: 'part1-', blockId: 'r1' } },
      { seq: 3, event: { type: 'reasoning_delta', text: 'part2', blockId: 'r1' } },
      { seq: 4, event: { type: 'reasoning_end', blockId: 'r1', durationMs: 500 } },
      { seq: 5, event: { type: 'file_diff', path: '/repo/a.ts', added: 300, removed: 0, patch: bigPatch } },
      {
        seq: 6,
        event: {
          type: 'tool_call',
          id: 't1',
          name: 'Write',
          kind: 'edit',
          status: 'succeeded',
          summary: '写入 a.ts',
          input: bigInput,
          output: bigOutput,
        },
      },
      {
        seq: 7,
        event: { type: 'message', message: { role: 'assistant', text: 'done', at: AT, id: 'm7' } },
      },
    ] as const

    for (const entry of entries) {
      await appendChatEvent(root, CHAT_ID, entry.seq, entry.event as ChatStreamEvent)
    }

    const rawBytes = Buffer.byteLength(JSON.stringify(entries), 'utf8')
    const compacted = await compactLoggedEventsForLazy(root, CHAT_ID, [...entries])
    const compactBytes = Buffer.byteLength(JSON.stringify(compacted), 'utf8')
    expect(compactBytes).toBeLessThan(rawBytes / 5)

    const page = await readChatLogPage(root, CHAT_ID, {
      beforeSeq: 100,
      lazyMode: true,
    })
    expect(page.events.map(e => e.event.type)).toEqual([
      'message',
      'reasoning_end',
      'file_diff',
      'tool_call',
      'message',
    ])
    const rEnd = page.events[1]!.event
    if (rEnd.type !== 'reasoning_end' || rEnd.textRef === undefined) throw new Error('missing textRef')
    const rText = await readChatBlobChunk(root, CHAT_ID, rEnd.textRef.blobId, 0, 4096)
    expect(rText.data.toString('utf8')).toBe('part1-part2')

    const diff = page.events[2]!.event
    if (diff.type !== 'file_diff' || diff.patchRef === undefined) throw new Error('missing patchRef')
    expect(diff.patch).toBeUndefined()
    const dText = await readChatBlobChunk(root, CHAT_ID, diff.patchRef.blobId, 0, 65536)
    expect(dText.data.toString('utf8')).toBe(bigPatch)
  })

  it('projects lazy events safely for N-1 gateway without chat.lazy.v1 and supports HTTP br/gzip decompression', async () => {
    // 1) 非 lazy gateway 连接只应收到剥离 textRef/patchRef/inputRef 与同 seq gap 的帧
    const gw = new FakeGateway({ features: ['chat.v2', 'chat.v3', 'engines.v1'] })
    gateways.push(gw)
    const gwUrl = await gw.start()
    const root = await tempRoot('starhive-n1-root-')
    const home = await tempRoot('starhive-n1-home-')
    const tmux = uniqueTmuxSocket('sh2lazy')
    tmuxSockets.push(tmux)
    await enrollDevice({ gatewayUrl: gwUrl, token: gw.token, root })
    const launcher = new LazyStubLauncher(() => new RichLazyAdapter())
    launchers.push(launcher)
    const broker = createBroker({
      root,
      home,
      tmuxSocket: tmux,
      logger: silentLogger,
      toolsDetector: async () => ({ codex: false, claude: false, opencode: false }),
      tailnetDetector: async () => null,
      chatSupported: true,
      chat: { runtimeProvider, launcher },
    })
    brokers.push(broker)
    await broker.start()
    const conn = await waitFor(() => gw.connections[0], 3000, 'fake gateway connection')
    await waitFor(() => (conn.helloBodies.length > 0 ? true : undefined), 3000, 'broker hello')
    const created = (await conn.request('chat.create', {
      engine: 'claude',
      cwd: home,
    })) as { chatId: string }
    await conn.request('chat.send', { chatId: created.chatId, text: 'hello' })
    await waitFor(
      () =>
        conn.events.some(
          ev =>
            ev.op === 'chat.event' &&
            (ev.body as any)?.event?.type === 'turn_state' &&
            (ev.body as any)?.event?.state === 'idle',
        ) || undefined,
      3000,
      'n1 gateway turn idle',
    )
    const chatEvents = conn.events
      .filter(ev => ev.op === 'chat.event')
      .map(ev => (ev.body as { event: Record<string, unknown> }).event)
    expect(chatEvents.some(e => e.type === 'reasoning_start')).toBe(false)
    for (const e of chatEvents) {
      expect(e).not.toHaveProperty('textRef')
      expect(e).not.toHaveProperty('patchRef')
      expect(e).not.toHaveProperty('inputRef')
    }

    // 2) gatewayRequest 解压 br / gzip 并限制 maxBytes 防解压炸弹
    const payload = JSON.stringify({ hello: 'compressed-world-'.repeat(100) })
    const server = createHttpServer((req, res) => {
      if (req.url === '/br') {
        const out = brotliCompressSync(Buffer.from(payload))
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'br' })
        res.end(out)
        return
      }
      if (req.url === '/gz') {
        const out = gzipSync(Buffer.from(payload))
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
        res.end(out)
        return
      }
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'br' })
      res.end(brotliCompressSync(Buffer.alloc(64 * 1024, 0x41)))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    try {
      const brRes = await gatewayRequest(`http://127.0.0.1:${addr.port}/br`)
      expect(brRes.body.toString('utf8')).toBe(payload)
      const gzRes = await gatewayRequest(`http://127.0.0.1:${addr.port}/gz`)
      expect(gzRes.body.toString('utf8')).toBe(payload)
      await expect(
        gatewayRequest(`http://127.0.0.1:${addr.port}/bomb`, { maxBytes: 4096 }),
      ).rejects.toThrow(/response too large/)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
    expect(BROKER_FEATURES).toContain('chat.lazy.v1')
  })

  it('negotiates chat.lazy.v1 with gateway and delivers reasoning_start and blob refs without unsupported_event gap', async () => {
    const gw = new FakeGateway({ features: [...BROKER_FEATURES] })
    gateways.push(gw)
    const gwUrl = await gw.start()
    const root = await tempRoot('starhive-lazy-on-root-')
    const home = await tempRoot('starhive-lazy-on-home-')
    const tmux = uniqueTmuxSocket('sh2lazyon')
    tmuxSockets.push(tmux)
    await enrollDevice({ gatewayUrl: gwUrl, token: gw.token, root })
    const launcher = new LazyStubLauncher(() => new RichLazyAdapter())
    launchers.push(launcher)
    const broker = createBroker({
      root,
      home,
      tmuxSocket: tmux,
      logger: silentLogger,
      toolsDetector: async () => ({ codex: false, claude: false, opencode: false }),
      tailnetDetector: async () => null,
      chatSupported: true,
      chat: { runtimeProvider, launcher },
    })
    brokers.push(broker)
    await broker.start()
    const conn = await waitFor(() => gw.connections[0], 3000, 'fake gateway connection')
    await waitFor(() => (conn.helloBodies.length > 0 ? true : undefined), 3000, 'broker hello')
    expect(gw.featureRequests[0]).toContain('chat.lazy.v1')

    const created = (await conn.request('chat.create', {
      engine: 'claude',
      cwd: home,
    })) as { chatId: string }
    await conn.request('chat.send', { chatId: created.chatId, text: 'hello' })
    await waitFor(
      () =>
        conn.events.some(
          ev =>
            ev.op === 'chat.event' &&
            (ev.body as any)?.event?.type === 'turn_state' &&
            (ev.body as any)?.event?.state === 'idle',
        ) || undefined,
      3000,
      'lazy gateway turn idle',
    )
    const chatEvents = conn.events
      .filter(ev => ev.op === 'chat.event')
      .map(ev => (ev.body as { event: Record<string, unknown> }).event)
    expect(chatEvents.some(e => e.type === 'reasoning_start')).toBe(true)
    expect(chatEvents.some(e => e.type === 'reasoning_end' && e.textRef !== undefined)).toBe(true)
    expect(chatEvents.some(e => e.type === 'file_diff' && e.patchRef !== undefined)).toBe(true)
    expect(chatEvents.some(e => e.type === 'tool_call' && e.inputRef !== undefined)).toBe(true)
    expect(
      chatEvents.some(e => e.type === 'gap' && e.reason === 'unsupported_event'),
    ).toBe(false)
  })
})
