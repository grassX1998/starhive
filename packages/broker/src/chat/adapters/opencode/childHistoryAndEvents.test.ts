import { createServer } from 'node:http'

import { describe, expect, it, vi } from 'vitest'

import type { AdapterEvent } from '../../contracts.js'
import { OpencodeEventRouter } from './events.js'
import { extractChildHistoryEntries, extractSessionMessages } from './messages.js'
import { OpencodeHttpClient } from './httpClient.js'
import { OpencodeInteractionManager } from './interactions.js'
import { OpencodeSessionOps } from './sessionOps.js'
import type { OpencodeShellPoller } from './shellPoller.js'
import { OpencodeSseController } from './sseReconcile.js'
import type { ActiveTurn } from './types.js'

describe('OpenCode subagent status, inbox filtering & childHistory', () => {
  it('extractSessionMessages(includeToolSummary, skipEmpty) summarizes OpenCode tool parts and drops empty steps', () => {
    const raw = {
      data: [
        {
          id: 'msg_u1',
          type: 'user',
          text: '调研 TankStore 存储层',
          time: { created: 1_795_343_238_147 },
        },
        {
          id: 'msg_a1_reasoning_only',
          type: 'assistant',
          content: [{ type: 'reasoning', text: 'internal thinking' }],
          time: { created: 1_795_343_239_000 },
        },
        {
          id: 'msg_a2_tool_only',
          type: 'assistant',
          content: [
            {
              type: 'tool',
              name: 'grep',
              state: { input: { pattern: 'TankStore', path: '/repo/src' } },
            },
          ],
          time: { created: 1_795_343_240_000 },
        },
        {
          id: 'msg_a3_final',
          type: 'assistant',
          content: [{ type: 'text', text: '调研完成：共 3 个核心模块。' }],
          time: { created: 1_795_343_241_000 },
        },
      ],
    }

    const childMsgs = extractSessionMessages(raw, { includeToolSummary: true, skipEmpty: true })
    expect(childMsgs.map(m => m.id)).toEqual(['msg_u1', 'msg_a2_tool_only', 'msg_a3_final'])
    expect(childMsgs[1]?.text).toBe('[grep] 搜索 TankStore')
    expect(childMsgs[2]?.text).toBe('调研完成：共 3 个核心模块。')

    // 结构化子会话条目保留思考块、工具调用（含 detail/status）与消息。
    const entries = extractChildHistoryEntries(raw, '2026-11-25T00:00:00.000Z')
    const allEvents = entries.flatMap(entry => entry.events)
    expect(allEvents.map(event => event.type)).toEqual([
      'message',
      'reasoning_delta',
      'tool_call',
      'message',
    ])
    expect(allEvents[1]).toMatchObject({ type: 'reasoning_delta', text: 'internal thinking' })
    expect(allEvents[2]).toMatchObject({
      type: 'tool_call',
      name: 'grep',
      status: 'succeeded',
      kind: 'search',
      detail: { pattern: 'TankStore' },
    })
  })

  it('extractChildHistoryEntries preserves tool output, durationMs, file_diff and nested childRef', () => {
    const raw = {
      data: [
        {
          id: 'msg_a_rich',
          type: 'assistant',
          time: { created: 1_795_343_240_000, completed: 1_795_343_245_000 },
          parts: [
            {
              type: 'reasoning',
              text: '先编辑文件再派孙子代理核验',
              time: { start: 1_795_343_240_000, end: 1_795_343_241_500 },
            },
            {
              type: 'tool',
              callID: 'call_edit_1',
              name: 'edit',
              state: {
                status: 'completed',
                input: { path: '/repo/src/a.ts' },
                output: 'edited ok',
                time: { start: 1_795_343_241_500, end: 1_795_343_242_000 },
                metadata: {
                  files: [{ file: '/repo/src/a.ts', additions: 3, deletions: 1, patch: '+const x = 1' }],
                },
              },
            },
            {
              type: 'tool',
              callID: 'call_sub_2',
              name: 'subagent',
              state: {
                status: 'completed',
                input: { agent: 'reviewer', description: '代码审查' },
                output: 'ok',
                metadata: { sessionID: 'ses_grandchild_1' },
              },
            },
            { type: 'text', text: '全部修改完成。' },
          ],
        },
      ],
    }

    const entries = extractChildHistoryEntries(raw, '2026-11-25T00:00:00.000Z')
    expect(entries).toHaveLength(1)
    const evs = entries[0]!.events
    expect(evs.map(e => e.type)).toEqual([
      'reasoning_delta',
      'reasoning_end',
      'tool_call',
      'file_diff',
      'tool_call',
      'message',
    ])
    expect(evs[1]).toMatchObject({ type: 'reasoning_end', durationMs: 1500 })
    expect(evs[2]).toMatchObject({
      type: 'tool_call',
      id: 'call_edit_1',
      kind: 'edit',
      status: 'succeeded',
      output: 'edited ok',
      durationMs: 500,
    })
    expect(evs[3]).toMatchObject({
      type: 'file_diff',
      path: '/repo/src/a.ts',
      added: 3,
      removed: 1,
    })
    expect(evs[4]).toMatchObject({
      type: 'tool_call',
      id: 'call_sub_2',
      kind: 'task',
      childRef: 'ses_grandchild_1',
    })
    expect(evs[5]).toMatchObject({
      type: 'message',
      message: { role: 'assistant', text: '全部修改完成。' },
    })
  })

  it('extractChildHistoryEntries supports OpenCode 2.4 created/ran/completed timestamps, streaming tool state and skips whitespace text', () => {
    const raw = {
      data: [
        {
          id: 'msg_a_v24',
          type: 'assistant',
          time: { created: 1_795_343_240_000, completed: 1_795_343_246_000 },
          content: [
            { type: 'text', text: '  \n\n ' },
            {
              type: 'reasoning',
              text: '核对 2.4 时间戳格式',
              time: { created: 1_795_343_240_000, completed: 1_795_343_242_200 },
            },
            {
              type: 'tool',
              id: 'call_done_1',
              name: 'read',
              time: { created: 1_795_343_242_200, ran: 1_795_343_242_500, completed: 1_795_343_243_800 },
              state: {
                status: 'completed',
                input: { path: '/repo/src/x.ts' },
                content: [{ type: 'text', text: 'export const x = 1' }],
              },
            },
            {
              type: 'tool',
              id: 'call_stream_2',
              name: 'bash',
              time: { created: 1_795_343_244_000 },
              state: {
                status: 'streaming',
                input: '{"command":"pnpm test',
              },
            },
          ],
        },
      ],
    }

    const entries = extractChildHistoryEntries(raw, '2026-11-26T00:00:00.000Z')
    expect(entries).toHaveLength(1)
    const evs = entries[0]!.events
    expect(evs.map(e => e.type)).toEqual(['reasoning_delta', 'reasoning_end', 'tool_call', 'tool_call'])
    expect(evs[1]).toMatchObject({ type: 'reasoning_end', durationMs: 2200 })
    expect(evs[2]).toMatchObject({
      type: 'tool_call',
      id: 'call_done_1',
      status: 'succeeded',
      durationMs: 1300,
      output: 'export const x = 1',
    })
    expect(evs[3]).toMatchObject({
      type: 'tool_call',
      id: 'call_stream_2',
      status: 'started',
    })
  })

  it('OpencodeSessionOps.childHistory reuses short-lived cache across paginated cursor calls', async () => {
    let httpCalls = 0
    const http = {
      request: vi.fn(async () => {
        httpCalls += 1
        const data = Array.from({ length: 6 }, (_, i) => ({
          id: `m_${i}`,
          type: i % 2 === 0 ? 'user' : 'assistant',
          text: 'x'.repeat(160_000),
          time: { created: 1_795_343_238_000 + i * 1000 },
        }))
        return { status: 200, body: JSON.stringify({ data, cursor: { next: null } }) }
      }),
      parseJson: (body: string) => JSON.parse(body) as unknown,
      redactError: (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
    } as unknown as OpencodeHttpClient

    const ops = new OpencodeSessionOps({
      http,
      isClosing: () => false,
      getSessionId: () => 'ses_root',
      getCwd: () => '/repo',
      getMode: () => 'build',
      getCurrentModel: () => null,
      getCurrentAgent: () => null,
      getPendingAgent: () => null,
      getRuntimeModel: () => undefined,
      noteCurrentModel: () => undefined,
      setCurrentAgent: () => undefined,
      scheduleCatalogRefresh: () => undefined,
      emit: () => undefined,
    })

    const page1 = await ops.childHistory({ childRef: 'ses_child_1' })
    expect(page1.messages.length).toBeGreaterThan(0)
    expect(page1.nextCursor).toBeDefined()
    expect(httpCalls).toBe(1)

    const page2 = await ops.childHistory({ childRef: 'ses_child_1', cursor: page1.nextCursor })
    expect(page2.messages.length).toBeGreaterThan(0)
    // 跟随游标翻页命中短缓存，不重复全量拉取。
    expect(httpCalls).toBe(1)
  })

  it('ignores synthetic inbox items (<background-result>), wakes root turn on status/step, separates multi-step text, and wakes child on step.started', () => {
    const events: AdapterEvent[] = []
    let activeTurn: ActiveTurn | null = null
    let turnSeq = 0
    const beginTurn = (): ActiveTurn => {
      turnSeq += 1
      const turn: ActiveTurn = {
        id: `turn-${turnSeq}`,
        text: '',
        partStart: 0,
        partText: '',
        rejected: false,
        errorEmitted: false,
      }
      activeTurn = turn
      return turn
    }
    const finishTurn = (): void => {
      activeTurn = null
    }

    const interactions = new OpencodeInteractionManager({
      http: {
        parseJson: (s: string) => JSON.parse(s) as unknown,
      } as unknown as OpencodeHttpClient,
      isClosing: () => false,
      getSessionId: () => 'ses_root',
      getActiveTurn: () => activeTurn,
      beginTurn,
      postPrompt: vi.fn(),
      syncLatestUserAnchor: vi.fn(async () => undefined),
      emitDiffs: () => undefined,
      emit: event => events.push(event),
    })

    // 1. synthetic inbox item 不进入 queue，也不发 user_message_delivered。
    interactions.handleInboxEvent('session.inbox.enqueued', {
      inboxID: 'inb_syn_1',
      item: {
        type: 'synthetic',
        delivery: 'queue',
        payload: { text: '<background-result kind="subagent">done</background-result>' },
      },
    })
    interactions.handleInboxEvent('session.inbox.delivered', { inboxID: 'inb_syn_1' })
    expect(events).toEqual([])

    const router = new OpencodeEventRouter({
      http: {} as unknown as OpencodeHttpClient,
      shellPoller: {
        startShellPoll: () => undefined,
        stopShellPoll: () => undefined,
        handleExplicitShellStarted: () => undefined,
        handleShellEnded: () => undefined,
      } as unknown as OpencodeShellPoller,
      interactions,
      getSessionId: () => 'ses_root',
      getActiveTurn: () => activeTurn,
      beginTurn,
      finishTurn,
      getCurrentModel: () => null,
      getCurrentAgent: () => null,
      getPendingAgent: () => null,
      setCurrentAgent: () => undefined,
      noteCurrentModel: () => undefined,
      noteSessionTitle: () => undefined,
      modelLimitFor: () => undefined,
      scheduleCatalogRefresh: () => undefined,
      loadModelLimits: async () => undefined,
      emit: event => events.push(event),
    })

    // 2. 根会话在 activeTurn === null 时收到 session.status(busy) 自动开轮，多段文本自动分段。
    router.handleEvent({
      type: 'session.status',
      data: { sessionID: 'ses_root', status: { type: 'busy' } },
    })
    expect(activeTurn).not.toBeNull()
    router.handleEvent({ type: 'session.text.started', data: { sessionID: 'ses_root' } })
    router.handleEvent({
      type: 'session.text.delta',
      data: { sessionID: 'ses_root', delta: '请你选一下。' },
    })
    router.handleEvent({
      type: 'session.text.ended',
      data: { sessionID: 'ses_root', text: '请你选一下。' },
    })
    router.handleEvent({ type: 'session.step.started', data: { sessionID: 'ses_root' } })
    router.handleEvent({
      type: 'session.text.delta',
      data: { sessionID: 'ses_root', delta: '调研结论我都记下了：' },
    })
    router.handleEvent({
      type: 'session.text.ended',
      data: { sessionID: 'ses_root', text: '调研结论我都记下了：' },
    })
    expect(activeTurn!.text).toBe('请你选一下。\n\n调研结论我都记下了：')

    // 3. 后台子代理完成后，后续若由 session.step.started 唤醒新一轮，状态重新回到 running。
    router.handleEvent({
      type: 'session.tool.input.started',
      data: { sessionID: 'ses_root', id: 'tool_sub_1', name: 'subagent' },
    })
    router.handleEvent({
      type: 'session.tool.called',
      data: {
        sessionID: 'ses_root',
        id: 'tool_sub_1',
        input: { agent: 'explorer', description: '调研存储' },
      },
    })
    router.handleEvent({
      type: 'session.tool.success',
      data: {
        sessionID: 'ses_root',
        id: 'tool_sub_1',
        metadata: { sessionID: 'ses_child_wake', status: 'running' },
        output: 'The subagent is working in the background (sessionID: ses_child_wake)',
      },
    })
    router.handleEvent({
      type: 'session.idle',
      data: { sessionID: 'ses_child_wake' },
    })
    router.handleEvent({
      type: 'session.step.started',
      data: { sessionID: 'ses_child_wake' },
    })

    const subToolEvents = events.filter(
      (e): e is Extract<AdapterEvent, { type: 'tool_call' }> =>
        e.type === 'tool_call' && e.id === 'tool_sub_1',
    )
    expect(subToolEvents.at(-2)?.status).toBe('succeeded')
    expect(subToolEvents.at(-1)?.status).toBe('running')
  })

  it('adopts untracked/resumed background child sessions via session.created or discoverRunningChildren and reconciles completion', () => {
    const events: AdapterEvent[] = []
    let bgChangedCount = 0
    const router = new OpencodeEventRouter({
      http: {} as unknown as OpencodeHttpClient,
      shellPoller: {
        startShellPoll: () => undefined,
        stopShellPoll: () => undefined,
        handleExplicitShellStarted: () => undefined,
        handleShellEnded: () => undefined,
      } as unknown as OpencodeShellPoller,
      interactions: {} as unknown as OpencodeInteractionManager,
      getSessionId: () => 'ses_root',
      getActiveTurn: () => null,
      beginTurn: () => ({
        id: 'turn-1',
        text: '',
        partStart: 0,
        partText: '',
        rejected: false,
        errorEmitted: false,
      }),
      finishTurn: () => undefined,
      getCurrentModel: () => null,
      getCurrentAgent: () => null,
      getPendingAgent: () => null,
      setCurrentAgent: () => undefined,
      noteCurrentModel: () => undefined,
      noteSessionTitle: () => undefined,
      modelLimitFor: () => undefined,
      scheduleCatalogRefresh: () => undefined,
      loadModelLimits: async () => undefined,
      onBackgroundSubagentsChanged: () => {
        bgChangedCount += 1
      },
      emit: event => events.push(event),
    })

    // 1. 插件或外部唤醒产生未绑定的子会话（session.created + subagent.session.created + session.tool.called）。
    router.handleEvent({
      type: 'session.created',
      data: {
        info: {
          id: 'ses_fixer_adopted',
          parentID: 'ses_root',
          title: '修复授权来源测试',
          agent: 'fixer',
        },
      },
    })
    router.handleEvent({
      type: 'session.tool.called',
      data: {
        sessionID: 'ses_fixer_adopted',
        id: 'child_edit_1',
        input: { path: '/repo/auth.test.ts' },
      },
    })
    expect(router.activeBackgroundSubagentChildIds()).toEqual(['ses_fixer_adopted'])
    expect(bgChangedCount).toBeGreaterThanOrEqual(1)
    const adoptedCard = events.find(
      (e): e is Extract<AdapterEvent, { type: 'tool_call' }> =>
        e.type === 'tool_call' && e.childRef === 'ses_fixer_adopted' && e.status === 'running',
    )
    expect(adoptedCard).toMatchObject({
      kind: 'task',
      childRef: 'ses_fixer_adopted',
      detail: { description: '修复授权来源测试', subagentType: 'fixer' },
    })
    const nestedChildTool = events.find(
      (e): e is Extract<AdapterEvent, { type: 'tool_call' }> =>
        e.type === 'tool_call' && e.id === 'child_edit_1',
    )
    expect(nestedChildTool?.parentId).toBe(adoptedCard?.id)

    // 2. 启动/恢复时通过 discoverRunningChildren 收养仍在运行的子会话，并收尾已 idle 的子会话。
    router.discoverRunningChildren({
      data: [
        {
          id: 'ses_fixer_adopted',
          parentID: 'ses_root',
          agent: 'fixer',
          title: '修复授权来源测试',
          status: { type: 'idle' },
        },
        {
          id: 'ses_explorer_resumed',
          parentID: 'ses_root',
          agent: 'explorer',
          title: '扫描 Mars 仓库改动',
          status: { type: 'busy' },
        },
        {
          id: 'ses_other_unrelated',
          parentID: 'ses_someone_else',
          agent: 'fixer',
          status: { type: 'busy' },
        },
      ],
    })

    expect(router.activeBackgroundSubagentChildIds()).toEqual(['ses_explorer_resumed'])
    const fixerFinished = events.find(
      (e): e is Extract<AdapterEvent, { type: 'tool_call' }> =>
        e.type === 'tool_call' && e.childRef === 'ses_fixer_adopted' && e.status === 'succeeded',
    )
    expect(fixerFinished).toBeDefined()
    const explorerAdopted = events.find(
      (e): e is Extract<AdapterEvent, { type: 'tool_call' }> =>
        e.type === 'tool_call' && e.childRef === 'ses_explorer_resumed' && e.status === 'running',
    )
    expect(explorerAdopted).toMatchObject({
      kind: 'task',
      detail: { description: '扫描 Mars 仓库改动', subagentType: 'explorer' },
    })
    expect(
      events.some(
        e => e.type === 'tool_call' && 'childRef' in e && e.childRef === 'ses_other_unrelated',
      ),
    ).toBe(false)
  })

  it('session.error 与 session.execution.failed 统一走 classifyAdapterError 准确区分 network / auth / engine', () => {
    const events: AdapterEvent[] = []
    let activeTurn: ActiveTurn | null = null
    const http = new OpencodeHttpClient()
    http.configure({ serverPassword: 'pw', cwd: '/tmp', secrets: [] })
    const router = new OpencodeEventRouter({
      http,
      shellPoller: {
        startShellPoll: () => undefined,
        stopShellPoll: () => undefined,
        handleExplicitShellStarted: () => undefined,
        handleShellEnded: () => undefined,
      } as unknown as OpencodeShellPoller,
      interactions: {} as unknown as OpencodeInteractionManager,
      getSessionId: () => 'ses_err',
      getActiveTurn: () => activeTurn,
      beginTurn: () => {
        activeTurn = { id: 't1', text: '', partStart: 0, partText: '', rejected: false, errorEmitted: false }
        return activeTurn
      },
      finishTurn: () => {
        activeTurn = null
      },
      getCurrentModel: () => null,
      getCurrentAgent: () => null,
      getPendingAgent: () => null,
      setCurrentAgent: () => undefined,
      noteCurrentModel: () => undefined,
      noteSessionTitle: () => undefined,
      modelLimitFor: () => undefined,
      scheduleCatalogRefresh: () => undefined,
      loadModelLimits: async () => undefined,
      emit: ev => events.push(ev),
    })

    // 1. session.error 遇到 429 / Bad Gateway 应归类为 network
    activeTurn = { id: 't1', text: '', partStart: 0, partText: '', rejected: false, errorEmitted: false }
    router.handleEvent({
      type: 'session.error',
      data: { sessionID: 'ses_err', error: { message: 'HTTP 502 Bad Gateway from upstream' } },
    })
    // 2. session.execution.failed 遇到 401 应归类为 auth
    activeTurn = { id: 't2', text: '', partStart: 0, partText: '', rejected: false, errorEmitted: false }
    router.handleEvent({
      type: 'session.execution.failed',
      data: { sessionID: 'ses_err', message: 'HTTP 401 Unauthorized: invalid api key' },
    })
    // 3. session.execution.failed 遇到 ECONNRESET 应归类为 network
    activeTurn = { id: 't3', text: '', partStart: 0, partText: '', rejected: false, errorEmitted: false }
    router.handleEvent({
      type: 'session.execution.failed',
      data: { sessionID: 'ses_err', message: 'socket hang up ECONNRESET' },
    })

    const errorKinds = events
      .filter((e): e is Extract<AdapterEvent, { type: 'error' }> => e.type === 'error')
      .map(e => e.kind)
    expect(errorKinds).toEqual(['network', 'auth', 'network'])
  })

  it('OpencodeSseController.openEventStream 在上游服务端挂起响应头时按握手超时快速失败', async () => {
    const server = createServer((_req, _res) => {
      // 刻意不写任何响应头，模拟死锁的 OpenCode 服务
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0

    try {
      const http = new OpencodeHttpClient()
      http.configure({ port, serverPassword: 'secret', cwd: '/tmp', secrets: [] })
      const sse = new OpencodeSseController({
        http,
        interactions: {} as unknown as OpencodeInteractionManager,
        handshakeTimeoutMs: 120,
        isClosing: () => false,
        isChildExited: () => false,
        getSessionId: () => 'ses_1',
        getActiveTurn: () => null,
        finishTurn: () => undefined,
        failNetwork: () => undefined,
        onEvent: () => undefined,
        noteSessionTitle: () => undefined,
        getActiveBackgroundChildIds: () => [],
        reconcileBackgroundChild: () => undefined,
        emit: () => undefined,
      })

      const started = Date.now()
      await expect(sse.openEventStream()).rejects.toThrow(/握手超时/)
      expect(Date.now() - started).toBeLessThan(2_000)
      sse.destroyEventStream()
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})
