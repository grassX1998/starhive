import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { LinkedSubtaskRef } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { silentLogger } from '../../log.js'
import type { EngineAdapter } from '../contracts.js'
import { ChatOpError } from '../errors.js'
import { HostSendAndControlOps } from '../host/sendAndControl.js'
import { appendChatEvents, ensureChatDir, readChatMeta, writeChatMeta, type ChatMeta, type ReconstructedChat } from '../log.js'
import { createSubtaskOpHandlers } from './subtasks.js'
import type { ChatManagerOpsContext } from './types.js'

describe('Subtask concurrency lock, idempotent deduplication, zombie interrupt recovery, and CHAT_BUSY mapping', () => {
  const dirs: string[] = []

  afterEach(async () => {
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('serializes concurrent attachSubtaskLink & updateSubtaskLinkSnapshot without lost updates and deduplicates concurrent subtask.create', async () => {
    const tmpBase = await mkdtemp(join(tmpdir(), 'starhive-subtask-conc-'))
    dirs.push(tmpBase)
    const root = join(tmpBase, 'broker')
    await mkdir(root, { recursive: true })
    const parentChatId = 'parentconc01'
    await ensureChatDir(root, parentChatId)
    await writeChatMeta(root, {
      chatId: parentChatId,
      engine: 'claude',
      cwd: tmpBase,
      mode: 'default',
      kind: 'task',
      projectPath: tmpBase,
      createdAt: '2026-11-25T00:00:00.000Z',
      updatedAt: '2026-11-25T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })

    let worktreeCreateCalls = 0
    let seq = 0
    const fakeCtx = {
      root,
      selfNodeId: 'node-a',
      logger: silentLogger,
      now: () => new Date('2026-11-25T01:00:00.000Z'),
      sink: { sendEvent: () => true },
      launcher: { ensure: vi.fn(), stop: vi.fn(), isAlive: vi.fn(async () => false) },
      git: {
        branches: vi.fn(async () => ({ branches: [{ name: 'main', current: true }] })),
        worktreeCreate: vi.fn(async () => {
          worktreeCreateCalls += 1
          await new Promise(r => setTimeout(r, 40))
          return {
            path: join(tmpBase, `wt-${worktreeCreateCalls}`),
            branch: `task/sub-${worktreeCreateCalls}`,
            baseBranch: 'main',
          }
        }),
        worktreeRemove: vi.fn(async () => undefined),
        branchDelete: vi.fn(async () => undefined),
      },
      env: {},
      setupScriptTimeoutMs: 5_000,
      archiveRemoteCheckTimeoutMs: 3_000,
      isStopping: () => false,
      systemEnginesAllowed: () => true,
      lazyEventsAllowed: () => true,
      tasksAllowed: () => true,
      notifyChatsChanged: vi.fn(),
      runtimes: new Map(),
      listSummaryCache: new Map(),
      withCwdLock: async <T>(_cwd: string, fn: () => Promise<T>) => fn(),
      runtimeFor: (chatId: string) => ({ chatId, connected: true }) as never,
      resolveChatCwd: async (cwd: string) => cwd,
      allocateChatId: async () => `subc${String(++seq).padStart(8, '0')}`,
      requireMeta: async (chatId: string) => {
        const meta = await readChatMeta(root, chatId)
        if (meta === null) throw new Error(`missing ${chatId}`)
        return meta
      },
      closeServer: vi.fn(async () => undefined),
      ensureServer: vi.fn(async () => undefined),
      waitForConnection: vi.fn(async () => undefined),
      waitForAttach: vi.fn(async () => undefined),
      recoverAfterHostDeath: vi.fn(async () => undefined),
      ensureHost: async (chatId: string) => {
        const meta = await readChatMeta(root, chatId)
        if (meta === null) throw new Error(`missing ${chatId}`)
        return meta
      },
      recycleIfStale: vi.fn(async () => undefined),
      requestHost: vi.fn(async () => ({})),
      emit: vi.fn(),
      handleLiveEvent: vi.fn(),
    } as unknown as ChatManagerOpsContext

    const handlers = createSubtaskOpHandlers(fakeCtx)

    // 1. 8 concurrent attachSubtaskLink calls must all persist without lost updates
    await Promise.all(
      Array.from({ length: 8 }, (_, idx) => {
        const link: LinkedSubtaskRef = {
          linkId: `sub_link_${idx}`,
          target: {
            nodeId: 'node-a',
            chatId: `child000000${idx}`,
            projectPath: join(tmpBase, `proj-${idx}`),
          },
          relation: 'subtask',
          goal: `goal ${idx}`,
          idempotencyKey: `idem-${idx}`,
          createdAt: '2026-11-25T01:00:00.000Z',
        }
        return handlers.attachSubtaskLink(parentChatId, link)
      }),
    )

    // 2. Concurrent snapshot updates across distinct links must all persist
    await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        handlers.updateSubtaskLinkSnapshot(parentChatId, `sub_link_${idx}`, {
          archived: true,
          merged: idx % 2 === 0,
        }),
      ),
    )

    const parentMeta = await readChatMeta(root, parentChatId)
    expect(parentMeta?.subtasks).toHaveLength(8)
    for (let idx = 0; idx < 8; idx += 1) {
      const edge = parentMeta?.subtasks?.find(e => e.linkId === `sub_link_${idx}`)
      expect(edge?.snapshot?.archived).toBe(true)
      expect(edge?.snapshot?.merged).toBe(idx % 2 === 0)
    }

    // 3. Concurrent identical idempotencyKey subtask.create requests coalesce into a single worktreeCreate
    const body = {
      linkId: 'sub_same_key',
      idempotencyKey: 'shared-idem-key-1',
      projectPath: join(tmpBase, 'repo-target'),
      engine: 'claude',
      title: 'Subtask A',
      goal: 'Goal A',
      prompt: 'Do A',
      parent: { nodeId: 'node-a', chatId: parentChatId, projectPath: tmpBase },
      ancestors: [],
      depth: 1,
    }
    const [res1, res2] = await Promise.all([
      handlers.handleSubtaskCreate(body),
      handlers.handleSubtaskCreate(body),
    ])
    expect(worktreeCreateCalls).toBe(1)
    expect(res1.chatId).toBe(res2.chatId)
    expect(res1.reused || res2.reused).toBe(true)
  })

  it('handleSubtaskInterrupt recovers zombie running state via recoverAfterHostDeath when host is dead', async () => {
    const tmpBase = await mkdtemp(join(tmpdir(), 'starhive-subtask-zombie-'))
    dirs.push(tmpBase)
    const root = join(tmpBase, 'broker')
    await mkdir(root, { recursive: true })
    const childId = 'zombie000001'
    await ensureChatDir(root, childId)
    await writeChatMeta(root, {
      chatId: childId,
      engine: 'claude',
      cwd: tmpBase,
      mode: 'default',
      kind: 'task',
      projectPath: tmpBase,
      parentTask: {
        linkId: 'sub_z1',
        parent: { nodeId: 'node-a', chatId: 'parent000001', projectPath: tmpBase },
        ancestors: [],
        depth: 1,
        relation: 'subtask',
        goal: 'goal',
        idempotencyKey: 'z1',
        createdAt: '2026-11-25T00:00:00.000Z',
      },
      createdAt: '2026-11-25T00:00:00.000Z',
      updatedAt: '2026-11-25T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })
    await appendChatEvents(root, childId, [
      { seq: 1, event: { type: 'turn_state', state: 'running', turnId: 't1' } },
    ])

    const recoverAfterHostDeath = vi.fn(async () => {
      await appendChatEvents(root, childId, [
        { seq: 2, event: { type: 'turn_state', state: 'interrupted', reason: 'host_restart' } },
      ])
    })
    const fakeCtx = {
      root,
      selfNodeId: 'node-a',
      logger: silentLogger,
      now: () => new Date(),
      sink: { sendEvent: () => true },
      launcher: { ensure: vi.fn(), stop: vi.fn(), isAlive: vi.fn(async () => false) },
      env: {},
      setupScriptTimeoutMs: 5_000,
      archiveRemoteCheckTimeoutMs: 3_000,
      isStopping: () => false,
      systemEnginesAllowed: () => true,
      lazyEventsAllowed: () => true,
      tasksAllowed: () => true,
      notifyChatsChanged: vi.fn(),
      runtimes: new Map(),
      listSummaryCache: new Map(),
      withCwdLock: async <T>(_cwd: string, fn: () => Promise<T>) => fn(),
      runtimeFor: (chatId: string) => ({ chatId, connected: false }) as never,
      resolveChatCwd: async (cwd: string) => cwd,
      allocateChatId: async () => 'unused000001',
      requireMeta: async (chatId: string) => (await readChatMeta(root, chatId))!,
      closeServer: vi.fn(async () => undefined),
      ensureServer: vi.fn(async () => undefined),
      waitForConnection: vi.fn(async () => undefined),
      waitForAttach: vi.fn(async () => undefined),
      recoverAfterHostDeath,
      ensureHost: vi.fn(),
      recycleIfStale: vi.fn(async () => undefined),
      requestHost: vi.fn(async () => ({})),
      emit: vi.fn(),
      handleLiveEvent: vi.fn(),
    } as unknown as ChatManagerOpsContext

    const handlers = createSubtaskOpHandlers(fakeCtx)
    const res = await handlers.handleSubtaskInterrupt({
      chatId: childId,
      parentNodeId: 'node-a',
      parentChatId: 'parent000001',
    })
    expect(recoverAfterHostDeath).toHaveBeenCalledTimes(1)
    expect(res).toEqual({ interrupted: true, wasRunning: true, turnState: 'interrupted' })
  })

  it('HostSendAndControlOps.opSend maps busy adapter errors to CHAT_BUSY and calls prepareUserAnchor when executing immediately', async () => {
    const tmpBase = await mkdtemp(join(tmpdir(), 'starhive-sendctrl-'))
    dirs.push(tmpBase)
    const root = join(tmpBase, 'broker')
    await ensureChatDir(root, 'chatbusy0001')

    const meta: ChatMeta = {
      chatId: 'chatbusy0001',
      engine: 'claude',
      cwd: tmpBase,
      mode: 'default',
      createdAt: '2026-11-25T00:00:00.000Z',
      updatedAt: '2026-11-25T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    }
    const state: ReconstructedChat = {
      lastSeq: 0,
      mode: 'default',
      turnState: 'idle',
      messages: [],
      draftText: '',
      draftTruncated: false,
      unknownFormat: false,
      pending: new Map(),
      questions: new Map(),
      runningTools: new Map(),
      approvalPrefixes: new Set(),
    }

    const prepareUserAnchor = vi.fn(() => ({ nativeSession: 'sess-1' }))
    let shouldThrowBusy = false
    const adapter = {
      engine: 'claude',
      prepareUserAnchor,
      send: vi.fn(async () => {
        if (shouldThrowBusy) throw new Error('Engine is busy: turn already running')
      }),
    } as unknown as EngineAdapter

    const recorded: unknown[] = []
    let seq = 0
    const ops = new HostSendAndControlOps({
      root,
      chatId: meta.chatId,
      logger: silentLogger,
      events: {
        ensureAdapterCatalog: async () => undefined,
        getCatalog: () => ({ features: ['queue'] }),
        getPendingQueuedMessage: () => undefined,
        registerPendingQueuedMessage: vi.fn(),
        deletePendingQueuedMessage: vi.fn(),
        bumpAnchorGeneration: async () => undefined,
        getGeneration: () => 1,
        setAnchor: vi.fn(),
        currentFeatures: () => new Set(['queue']),
      } as never,
      getMeta: () => meta,
      getState: () => state,
      getAdapter: () => adapter,
      persistMetaInBarrier: async () => undefined,
      record: async ev => {
        seq += 1
        recorded.push(typeof ev === 'function' ? ev(seq) : ev)
      },
    })

    // 1. Sending with delivery='queue' while idle executes immediately -> MUST still call prepareUserAnchor and report queued: false
    const immediateRes = await ops.opSend({
      chatId: meta.chatId,
      clientMessageId: 'cm-imm-1',
      input: { kind: 'prompt', text: 'hello' },
      delivery: 'queue',
      clientProto: 3,
    })
    expect(prepareUserAnchor).toHaveBeenCalledTimes(1)
    expect(immediateRes).toEqual({ delivery: 'queue', queued: false })

    // 2. Adapter throwing busy error maps to ChatOpError('CHAT_BUSY') instead of INTERNAL
    shouldThrowBusy = true
    let caught: unknown
    try {
      await ops.opSend({
        chatId: meta.chatId,
        clientMessageId: 'cm-busy-2',
        input: { kind: 'prompt', text: 'hello 2' },
        clientProto: 3,
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ChatOpError)
    expect((caught as ChatOpError).code).toBe('CHAT_BUSY')
  })
})
