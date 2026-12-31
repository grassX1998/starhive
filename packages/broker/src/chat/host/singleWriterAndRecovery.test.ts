import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ChatStreamEvent } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { silentLogger } from '../../log.js'
import { startAgentHost, type AgentHostHandle } from '../agent-host.js'
import type { AdapterEvent, EngineAdapter } from '../contracts.js'
import { appendChatEvent, loadChatState, readChatLog, writeChatMeta } from '../log.js'
import type { AgentHostLauncher } from '../launcher.js'
import { createChatManager } from '../manager.js'
import { countRunningTasks } from '../storage/state-reducer.js'
import { HostAdapterEventHandler } from './adapterEvents.js'

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

async function waitUntil(pred: () => boolean, timeoutMs = 4_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error(`timed out waiting for ${label}`)
}

describe('module 1: events.jsonl single-writer, deferred recovery publish, and lingering sync tool guard', () => {
  it('routes appendAndEmitEvent through connected agent-host without seq collision and publishes recovery entries after welcome', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-single-writer-'))
    tempDirs.push(root)
    const chatId = 'swtest000001'
    const nowIso = '2026-12-31T00:00:00.000Z'
    await writeChatMeta(root, {
      chatId,
      engine: 'agy',
      cwd: root,
      projectPath: root,
      mode: 'plan',
      kind: 'task',
      taskIntent: 'plan',
      createdAt: nowIso,
      updatedAt: nowIso,
      configRev: 1,
      baseSeq: 0,
      hostInstances: [{ instance: 'oldhost1', startedAt: nowIso }],
      pendingNativeConfirms: [],
    })
    // 预设一条遗留 running tool（模拟旧 host 崩溃残留），验证新 host 启动恢复后在 welcome 后发布而非丢包
    await appendChatEvent(root, chatId, 1, {
      type: 'tool_call',
      id: 'stale-tool-1',
      name: 'request_workspace_promotion',
      status: 'running',
      summary: 'stale before crash',
    })

    const received: Array<{ chatId: string; seq: number; event: ChatStreamEvent }> = []
    const handles: AgentHostHandle[] = []
    let pushAdapterEvent: ((ev: AdapterEvent) => void) | null = null

    const adapterFactory = (): EngineAdapter => {
      const queue: AdapterEvent[] = []
      let wake: (() => void) | null = null
      let closed = false
      pushAdapterEvent = ev => {
        queue.push(ev)
        wake?.()
        wake = null
      }
      return {
        engine: 'agy',
        async start() {},
        async send() {},
        async interrupt() {},
        async setMode() {},
        async answer() {},
        async close() {
          closed = true
          wake?.()
          wake = null
        },
        async *events() {
          while (!closed) {
            if (queue.length === 0) {
              await new Promise<void>(resolve => {
                wake = resolve
              })
              continue
            }
            yield queue.shift()!
          }
        },
      }
    }

    const launcher: AgentHostLauncher = {
      async ensure({ chatId: id }) {
        const handle = startAgentHost({
          root,
          chatId: id,
          logger: silentLogger,
          adapterFactory,
        })
        handles.push(handle)
      },
      async stop() {
        for (const h of handles) await h.shutdown(1_000)
      },
      async isAlive() {
        return handles.length > 0
      },
    }

    const manager = createChatManager({
      root,
      home: root,
      launcher,
      logger: silentLogger,
      runtimeProvider: {
        async resolve(engine) {
          return {
            engine,
            binPath: '/bin/true',
            configDir: root,
            env: {},
            configRev: 1,
            version: '1.0.0',
          }
        },
      },
      sink: {
        sendEvent: body => {
          received.push({ chatId: body.chatId, seq: body.seq, event: body.event })
          return true
        },
      },
    })

    try {
      await manager.start()
      // 主动拉起 host（通过 subscribe 或发送系统事件），验证 recovery.entries 在 welcome 后真实推送到 sink
      await launcher.ensure({ chatId, root, cwd: root })
      await waitUntil(
        () =>
          received.some(
            e =>
              e.event.type === 'tool_call' &&
              e.event.id === 'stale-tool-1' &&
              e.event.status === 'failed',
          ),
        4_000,
        'deferred recovery event published after welcome',
      )
      expect(manager.isHostAlive?.(chatId)).toBe(true)

      // 模拟运行中工具调用期间，broker 经 appendAndEmitEvent 写 workspace_promotion_req，随后 adapter 写 succeeded
      await waitUntil(() => pushAdapterEvent !== null, 2_000, 'adapter started')
      pushAdapterEvent!({
        type: 'tool_call',
        id: 'call-promo-1',
        name: 'request_workspace_promotion',
        status: 'running',
        summary: '申请晋升',
      })
      await waitUntil(
        () => received.some(e => e.event.type === 'tool_call' && e.event.id === 'call-promo-1' && e.event.status === 'running'),
        2_000,
        'running tool_call emitted',
      )

      const promoSeq = await manager.appendAndEmitEvent!(chatId, {
        type: 'workspace_promotion_req',
        requestId: 'prom_singlewriter1',
        targetMode: 'worktree',
        reason: '单写者串行编号测试',
        requestedAt: nowIso,
      })

      pushAdapterEvent!({
        type: 'tool_call',
        id: 'call-promo-1',
        name: 'request_workspace_promotion',
        status: 'succeeded',
        summary: '申请晋升',
        output: '{"ok":true}',
      })

      await waitUntil(
        () =>
          received.some(
            e =>
              e.event.type === 'tool_call' &&
              e.event.id === 'call-promo-1' &&
              e.event.status === 'succeeded',
          ),
        2_000,
        'succeeded tool_call emitted',
      )

      const log = await readChatLog(root, chatId)
      expect(log.nonMonotonicSeqs).toBeUndefined()
      const promoEntry = log.events.find(e => e.event.type === 'workspace_promotion_req')
      const succEntry = log.events.find(
        e => e.event.type === 'tool_call' && e.event.id === 'call-promo-1' && e.event.status === 'succeeded',
      )
      expect(promoEntry?.seq).toBe(promoSeq)
      expect(succEntry).toBeDefined()
      expect(succEntry!.seq).toBeGreaterThan(promoEntry!.seq)
      // 确认无重复 emit 同一 promoSeq
      expect(received.filter(e => e.seq === promoSeq)).toHaveLength(1)
    } finally {
      await manager.stop()
      for (const h of handles) {
        h.hardStop()
        await h.done.catch(() => undefined)
      }
    }
  })

  it('closes lingering synchronous tools with structured warning before turn_state: idle while preserving subagents and explicit bg tools', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-linger-guard-'))
    tempDirs.push(root)
    const chatId = 'linger000001'
    const nowIso = '2026-12-31T00:00:00.000Z'
    const meta = {
      chatId,
      engine: 'agy' as const,
      cwd: root,
      mode: 'plan' as const,
      createdAt: nowIso,
      updatedAt: nowIso,
      configRev: 1,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    }
    await writeChatMeta(root, meta)
    const { state } = await loadChatState(root, meta)
    const recorded: ChatStreamEvent[] = []
    const warnings: string[] = []

    const handler = new HostAdapterEventHandler({
      root,
      chatId,
      logger: {
        debug: () => undefined,
        info: () => undefined,
        warn: msg => warnings.push(msg),
        error: () => undefined,
      },
      getMeta: () => meta,
      getState: () => state,
      getAdapter: () => null,
      getRuntime: () => null,
      touchMeta: () => undefined,
      persistMetaInBarrier: async () => undefined,
      record: async ev => {
        const resolved = typeof ev === 'function' ? ev(recorded.length + 1) : ev
        recorded.push(resolved)
        if (resolved.type === 'tool_call') {
          if (resolved.status === 'started' || resolved.status === 'running') {
            state.runningTools.set(resolved.id, resolved)
          } else {
            state.runningTools.delete(resolved.id)
          }
        } else if (resolved.type === 'turn_state') {
          state.turnState = resolved.state
        }
      },
      runInWriteBarrier: action => action(),
      maybeCompact: async () => undefined,
      putBlobToChat: async () => {
        throw new Error('unused')
      },
      handleAdapterApproval: async () => undefined,
      expireByNativeRef: async () => undefined,
      handleAdapterQuestion: async () => undefined,
      expireQuestionByNativeRef: async () => undefined,
      handleEngineExit: async () => undefined,
    })

    await handler.handleAdapterEvent({ type: 'turn_started', turnId: 'turn-1' })
    // 1 个同步残留工具 + 1 个子代理 + 1 个显式后台工具
    await handler.handleAdapterEvent({
      type: 'tool_call',
      id: 'sync-1',
      name: 'request_workspace_promotion',
      status: 'running',
      summary: 'sync stuck tool',
    })
    await handler.handleAdapterEvent({
      type: 'tool_call',
      id: 'sub-1',
      name: 'invoke_subagent',
      kind: 'agent',
      childRef: 'child-1',
      status: 'running',
      summary: 'background subagent',
    })
    await handler.handleAdapterEvent({
      type: 'tool_call',
      id: 'bg-1',
      name: 'schedule',
      status: 'running',
      summary: 'explicit bg timer',
    })

    await handler.handleAdapterEvent({ type: 'turn_finished', turnId: 'turn-1', state: 'completed' })

    expect(warnings.some(w => w.includes('sync_tool_lingering_at_turn_finish') && w.includes('sync-1'))).toBe(true)
    const syncFailedIdx = recorded.findIndex(
      e => e.type === 'tool_call' && e.id === 'sync-1' && e.status === 'failed',
    )
    const idleIdx = recorded.findIndex(e => e.type === 'turn_state' && e.state === 'idle')
    expect(syncFailedIdx).toBeGreaterThan(-1)
    expect(idleIdx).toBeGreaterThan(syncFailedIdx)
    // 子代理与显式后台工具不受影响
    expect(state.runningTools.has('sync-1')).toBe(false)
    expect(state.runningTools.has('sub-1')).toBe(true)
    expect(state.runningTools.has('bg-1')).toBe(true)
    const counts = countRunningTasks(state.runningTools, state.turnState)
    expect(counts).toEqual({ runningSubagents: 1, runningBgTasks: 1 })
  })
})
