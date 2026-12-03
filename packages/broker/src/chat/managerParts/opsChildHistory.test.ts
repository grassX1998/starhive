import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { appendChatEvents, writeChatMeta, type ChatMeta } from '../log.js'
import { createChatOpDispatcher } from './ops.js'
import type { ChatManagerOpsContext, ChatRuntime } from './types.js'
import { HostSessionOps } from '../host/sessionOps.js'

const PARENT_RESUME_ID = 'c197f71d-87cf-4d5d-9bb6-a31157d4c291'
const OWNED_CHILD_DISK = '3f86db8f-a5f3-4884-bb0f-97f5e0165b41'
const OWNED_CHILD_LOG = '4f86db8f-a5f3-4884-bb0f-97f5e0165b42'
const FOREIGN_CHILD = '5f86db8f-a5f3-4884-bb0f-97f5e0165b43'

const tempDirs: string[] = []
let savedBrainRoot: string | undefined
let brainRootOverridden = false

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  if (brainRootOverridden) {
    if (savedBrainRoot === undefined) delete process.env.STARHIVE_AGY_BRAIN_ROOT
    else process.env.STARHIVE_AGY_BRAIN_ROOT = savedBrainRoot
    brainRootOverridden = false
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function setupFixture() {
  const root = await makeTempDir('starhive-ops-ch-')
  const brainRoot = await makeTempDir('starhive-brain-ch-')
  if (!brainRootOverridden) {
    savedBrainRoot = process.env.STARHIVE_AGY_BRAIN_ROOT
    brainRootOverridden = true
  }
  process.env.STARHIVE_AGY_BRAIN_ROOT = brainRoot

  // 父会话仅在 subagents/ 中拥有 OWNED_CHILD_DISK
  await mkdir(join(brainRoot, PARENT_RESUME_ID, '.system_generated', 'subagents'), {
    recursive: true,
  })
  await writeFile(
    join(brainRoot, PARENT_RESUME_ID, '.system_generated', 'subagents', `${OWNED_CHILD_DISK}.json`),
    JSON.stringify({
      conversationId: OWNED_CHILD_DISK,
      subagentDescriptor: { role: 'Disk Owned' },
    }),
    'utf8',
  )

  // 三个子会话磁盘上都有 transcript.jsonl（包括不属于当前对话的 FOREIGN_CHILD）
  for (const [childId, label] of [
    [OWNED_CHILD_DISK, 'disk-owned-msg'],
    [OWNED_CHILD_LOG, 'log-owned-msg'],
    [FOREIGN_CHILD, 'foreign-secret-msg'],
  ] as const) {
    await mkdir(join(brainRoot, childId, '.system_generated', 'logs'), { recursive: true })
    await writeFile(
      join(brainRoot, childId, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 1,
        type: 'USER_INPUT',
        content: label,
        created_at: '2026-06-01T10:00:00Z',
      }) + '\n',
      'utf8',
    )
  }

  const chatId = 'agychildsec1'
  const meta: ChatMeta = {
    chatId,
    engine: 'agy',
    cwd: root,
    mode: 'default',
    resumeId: PARENT_RESUME_ID,
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
    closedAt: '2026-06-01T01:00:00.000Z',
    configRev: 1,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
  }
  await writeChatMeta(root, meta)
  await appendChatEvents(root, chatId, [
    {
      seq: 1,
      event: {
        type: 'tool_call',
        id: 'call_log_owned',
        name: 'invoke_subagent',
        status: 'succeeded',
        summary: '委派子任务 Log Owned',
        kind: 'task',
        childRef: OWNED_CHILD_LOG,
      },
    },
  ])

  return { root, chatId, meta }
}

describe('agy chat.childHistory ownership & path traversal enforcement', () => {
  it('handleChildHistory (ops.ts) enforces childRef ownership and rejects foreign or traversal refs', async () => {
    const { root, chatId, meta } = await setupFixture()
    const runtime = { connected: false, hostCaps: [] } as unknown as ChatRuntime
    const ctx = {
      root,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      now: () => new Date('2026-06-01T02:00:00.000Z'),
      launcher: { isAlive: vi.fn(), stop: vi.fn() },
      systemEnginesAllowed: () => true,
      lazyEventsAllowed: () => false,
      notifyChatsChanged: vi.fn(),
      runtimes: new Map([[chatId, runtime]]),
      listSummaryCache: new Map(),
      requireMeta: async () => meta,
      runtimeFor: () => runtime,
      ensureHost: async () => meta,
      requestHost: vi.fn(),
      withCwdLock: async (_cwd: string, fn: () => Promise<unknown>) => fn(),
      resolveChatCwd: async (cwd: string) => cwd,
      allocateChatId: async () => 'unused',
      emit: vi.fn(),
      handleLiveEvent: vi.fn(),
      isStopping: () => false,
      ensureServer: vi.fn(),
      waitForConnection: vi.fn(),
      recoverAfterHostDeath: vi.fn(),
      recycleIfStale: vi.fn(),
      closeServer: vi.fn(),
    } as unknown as ChatManagerOpsContext

    const { dispatch } = createChatOpDispatcher(ctx)

    // 1. 合法：父会话 subagents/<childRef>.json 中存在
    const diskRes = (await dispatch('chat.childHistory', {
      chatId,
      childRef: OWNED_CHILD_DISK,
      clientProto: 3,
    })) as { messages: Array<{ text: string }> }
    expect(diskRes.messages.map(m => m.text)).toEqual(['disk-owned-msg'])

    // 2. 合法：父会话事件日志中记录过 childRef
    const logRes = (await dispatch('chat.childHistory', {
      chatId,
      childRef: OWNED_CHILD_LOG,
      clientProto: 3,
    })) as { messages: Array<{ text: string }> }
    expect(logRes.messages.map(m => m.text)).toEqual(['log-owned-msg'])

    // 3. 越权：磁盘存在但既不在 subagents/ 也不在当前对话日志中 -> 拒绝 NOT_FOUND
    await expect(
      dispatch('chat.childHistory', {
        chatId,
        childRef: FOREIGN_CHILD,
        clientProto: 3,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })

    // 4. 路径穿越：拒绝 BAD_REQUEST
    await expect(
      dispatch('chat.childHistory', {
        chatId,
        childRef: '../etc/passwd',
        clientProto: 3,
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })

  it('HostSessionOps.opChildHistory enforces childRef ownership on live host path too', async () => {
    const { root, chatId, meta } = await setupFixture()
    const adapterChildHistory = vi.fn(async () => ({ messages: [] }))
    const sessionOps = new HostSessionOps({
      root,
      chatId,
      events: {
        ensureAdapterCatalog: async () => undefined,
        currentFeatures: () => new Set(['childHistory']),
      } as never,
      getMeta: () => meta,
      getState: () => ({ runningTools: new Map() } as never),
      getAdapter: () => ({ childHistory: adapterChildHistory } as never),
      touchMeta: vi.fn(),
      persistMetaInBarrier: async () => undefined,
      record: async () => undefined,
      putBlobToChat: vi.fn(),
    })

    await expect(
      sessionOps.opChildHistory({ chatId, childRef: FOREIGN_CHILD, clientProto: 3 }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(adapterChildHistory).not.toHaveBeenCalled()

    await expect(
      sessionOps.opChildHistory({ chatId, childRef: '../../etc', clientProto: 3 }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    await sessionOps.opChildHistory({ chatId, childRef: OWNED_CHILD_DISK, clientProto: 3 })
    expect(adapterChildHistory).toHaveBeenCalledWith({ childRef: OWNED_CHILD_DISK })
  })
})
