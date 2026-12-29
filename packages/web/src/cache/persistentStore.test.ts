import type {
  BotDefinition,
  ChatSummary,
  DeviceSummary,
  HostAgentSummary,
  HostAgentTranscriptEntry,
} from '@starhive/protocol'
import { describe, expect, it, vi } from 'vitest'

import type { ChatItem } from '../state/chat/types'
import { createInMemoryIdbFactory } from '../test/inMemoryIdb'
import { PersistentCacheStore } from './persistentStore'
import { MAX_CHAT_ITEMS, MAX_HOST_AGENT_ENTRIES } from './types'

function makeEntry(seq: number, text = `msg-${seq}`): HostAgentTranscriptEntry {
  return {
    seq,
    kind: 'assistant',
    text,
    at: '2026-12-28T00:00:00.000Z',
  } as HostAgentTranscriptEntry
}

function makeSummary(hostId: string, lastSeq: number, contextStartSeq = 0): HostAgentSummary {
  return {
    hostId,
    deviceId: 'dev-1',
    scope: { kind: 'device' },
    title: hostId,
    turnState: 'idle',
    lastSeq,
    contextStartSeq,
    updatedAt: '2026-12-28T00:00:00.000Z',
  } as unknown as HostAgentSummary
}

function makeChatItem(id: string, text = 'hello'): ChatItem {
  return {
    id,
    kind: 'assistant',
    text,
    seq: Number(id.replace(/\D/g, '')) || 1,
  } as unknown as ChatItem
}

describe('PersistentCacheStore (IndexedDB SWR 跨端缓存引擎)', () => {
  it('读写 meta / hostAgentSnapshots / chatSnapshots / deviceChatsIndex 并自动裁剪热窗口与剥离大 base64 附件', async () => {
    const idb = createInMemoryIdbFactory()
    let clock = 1_000
    const store = new PersistentCacheStore({ idbFactory: idb, now: () => ++clock })
    expect(store.isAvailable()).toBe(true)

    await store.setActiveWorkspaceId('ws-alpha')
    const device = { deviceId: 'dev-1', hostname: 'mac-mini', status: 'online' } as DeviceSummary
    const bot = { id: 'bot:ops', name: 'Ops Bot', hostDeviceId: 'dev-1', kind: 'scenario' } as BotDefinition
    const botSummary = makeSummary('bot:ops', 75)
    await store.patchMeta({
      devicesSnapshot: [device],
      botsSnapshot: [bot],
      botSummariesSnapshot: { 'bot:ops': botSummary },
      offlineBotIdsSnapshot: [],
    })

    const meta = await store.readMeta()
    expect(meta?.workspaceId).toBe('ws-alpha')
    expect(meta?.devicesSnapshot).toHaveLength(1)
    expect(meta?.botsSnapshot?.[0]?.id).toBe('bot:ops')

    // 写入 75 条条目 + 含 base64 dataUrl 附件，应仅保留最新 60 条且剥离 base64
    const entries: HostAgentTranscriptEntry[] = Array.from({ length: 75 }, (_, i) =>
      makeEntry(i + 1, `entry-${i + 1}`),
    )
    entries[74] = {
      ...entries[74]!,
      attachments: [
        {
          name: 'screenshot.png',
          mimeType: 'image/png',
          path: '/tmp/screenshot.png',
          dataUrl: `data:image/png;base64,${'A'.repeat(2048)}`,
        },
      ],
    } as unknown as HostAgentTranscriptEntry

    await store.writeHostAgentSnapshot('bot:ops', {
      summary: botSummary,
      board: null,
      crons: [],
      recentRuns: [],
      models: [],
      entries,
      hasMore: true,
    })

    const snap = await store.readHostAgentSnapshot('bot:ops')
    expect(snap).not.toBeNull()
    expect(snap!.entries).toHaveLength(MAX_HOST_AGENT_ENTRIES)
    expect(snap!.entries[0]?.seq).toBe(16)
    expect(snap!.entries[59]?.seq).toBe(75)
    expect(snap!.lastSeq).toBe(75)
    expect(snap!.hasMore).toBe(true)
    const lastAtt = (snap!.entries[59] as unknown as { attachments: Array<Record<string, unknown>> }).attachments[0]
    expect(lastAtt?.path).toBe('/tmp/screenshot.png')
    expect(lastAtt?.dataUrl).toBeUndefined()

    // chatSnapshots 仅保留最新 80 条
    const items = Array.from({ length: 95 }, (_, i) => makeChatItem(`m-${i + 1}`, `item-${i + 1}`))
    await store.writeChatSnapshot({
      deviceId: 'dev-1',
      chatId: 'chat-1',
      engine: 'codex',
      items,
      lastSeq: 95,
      turnState: 'idle',
    })
    const chatSnap = await store.readChatSnapshot('dev-1', 'chat-1', 'codex')
    expect(chatSnap?.items).toHaveLength(MAX_CHAT_ITEMS)
    expect(chatSnap?.lastSeq).toBe(95)
    // engine 不匹配时返回 null
    expect(await store.readChatSnapshot('dev-1', 'chat-1', 'agy')).toBeNull()

    // deviceChatsIndex
    const chatSummary = { chatId: 'chat-1', title: 'Test', updatedAt: '2026-12-28T00:00:00Z' } as ChatSummary
    await store.writeDeviceChatsIndex('dev-1', [chatSummary])
    const devIndex = await store.readDeviceChatsIndex('dev-1')
    expect(devIndex?.chats).toHaveLength(1)
    expect(devIndex?.chats[0]?.chatId).toBe('chat-1')
  })

  it('执行 LRU 配额淘汰（上限 24 HostAgent / 64 Chat）且保留最近访问项', async () => {
    const idb = createInMemoryIdbFactory()
    let clock = 1_000
    const store = new PersistentCacheStore({
      idbFactory: idb,
      now: () => (clock += 10),
    })
    await store.setActiveWorkspaceId('ws-lru')

    for (let i = 1; i <= 24; i += 1) {
      await store.writeHostAgentSnapshot(`bot:b${i}`, {
        summary: makeSummary(`bot:b${i}`, i),
        board: null,
        crons: [],
        recentRuns: [],
        models: [],
        entries: [makeEntry(i)],
        hasMore: false,
      })
    }
    // 访问最老的 b1，刷新其 accessedAt
    expect(await store.readHostAgentSnapshot('bot:b1')).not.toBeNull()
    // 等待异步 touchAccessedAt 完成
    await new Promise(r => setTimeout(r, 10))

    // 再写入 b25、b26，应淘汰未访问的 b2、b3，而保留刚访问的 b1
    for (const id of ['bot:b25', 'bot:b26']) {
      await store.writeHostAgentSnapshot(id, {
        summary: makeSummary(id, 30),
        board: null,
        crons: [],
        recentRuns: [],
        models: [],
        entries: [makeEntry(30)],
        hasMore: false,
      })
    }
    expect(await store.readHostAgentSnapshot('bot:b1')).not.toBeNull()
    expect(await store.readHostAgentSnapshot('bot:b2')).toBeNull()
    expect(await store.readHostAgentSnapshot('bot:b3')).toBeNull()
    expect(await store.readHostAgentSnapshot('bot:b26')).not.toBeNull()

    // Chat 快照上限 64：写入 66 条，淘汰最老的 c1、c2
    for (let i = 1; i <= 66; i += 1) {
      await store.writeChatSnapshot({
        deviceId: 'dev-1',
        chatId: `c${i}`,
        engine: 'codex',
        items: [makeChatItem(`i-${i}`)],
        lastSeq: i,
        turnState: 'idle',
      })
    }
    expect(await store.readChatSnapshot('dev-1', 'c1')).toBeNull()
    expect(await store.readChatSnapshot('dev-1', 'c2')).toBeNull()
    expect(await store.readChatSnapshot('dev-1', 'c3')).not.toBeNull()
    expect(await store.readChatSnapshot('dev-1', 'c66')).not.toBeNull()
  })

  it('Schema 版本升级时在 onupgradeneeded 删库重建，不留旧版本脏数据', async () => {
    const idb = createInMemoryIdbFactory()
    const v1 = new PersistentCacheStore({ idbFactory: idb, schemaVersion: 1 })
    await v1.setActiveWorkspaceId('ws-mig')
    await v1.writeHostAgentSnapshot('bot:starhive', {
      summary: makeSummary('bot:starhive', 5),
      board: null,
      crons: [],
      recentRuns: [],
      models: [],
      entries: [makeEntry(5)],
      hasMore: false,
    })
    expect(await v1.readHostAgentSnapshot('bot:starhive')).not.toBeNull()
    await v1.close()

    const v2 = new PersistentCacheStore({ idbFactory: idb, schemaVersion: 2 })
    expect(await v2.readMeta()).toBeNull()
    expect(await v2.readHostAgentSnapshot('bot:starhive')).toBeNull()
    await v2.setActiveWorkspaceId('ws-mig')
    expect((await v2.readMeta())?.schemaVersion).toBe(2)
  })

  it('切换 workspaceId 与 clearAll（登出/吊销）原子清空全库四个 ObjectStore', async () => {
    const idb = createInMemoryIdbFactory()
    const store = new PersistentCacheStore({ idbFactory: idb })
    const onCleared = vi.fn()
    store.onCacheCleared(onCleared)

    await store.setActiveWorkspaceId('ws-1')
    await store.writeHostAgentSnapshot('bot:ops', {
      summary: makeSummary('bot:ops', 3),
      board: null,
      crons: [],
      recentRuns: [],
      models: [],
      entries: [makeEntry(3)],
      hasMore: false,
    })
    await store.writeChatSnapshot({
      deviceId: 'dev-1',
      chatId: 'chat-1',
      engine: 'codex',
      items: [makeChatItem('m-1')],
      lastSeq: 1,
      turnState: 'idle',
    })
    await store.writeDeviceChatsIndex('dev-1', [{ chatId: 'chat-1' } as ChatSummary])

    // 切换工作区 -> 原子清库
    const switched = await store.setActiveWorkspaceId('ws-2')
    expect(switched.cleared).toBe(true)
    expect(onCleared).toHaveBeenCalledTimes(1)
    expect(await store.readHostAgentSnapshot('bot:ops')).toBeNull()
    expect(await store.readChatSnapshot('dev-1', 'chat-1')).toBeNull()
    expect(await store.readDeviceChatsIndex('dev-1')).toBeNull()
    expect((await store.readMeta())?.workspaceId).toBe('ws-2')

    // 再次写入后执行登出/吊销 clearAll
    await store.writeHostAgentSnapshot('bot:ops', {
      summary: makeSummary('bot:ops', 8),
      board: null,
      crons: [],
      recentRuns: [],
      models: [],
      entries: [makeEntry(8)],
      hasMore: false,
    })
    await store.clearAll()
    expect(onCleared).toHaveBeenCalledTimes(2)
    expect(await store.readMeta()).toBeNull()
    expect(await store.readHostAgentSnapshot('bot:ops')).toBeNull()
  })

  it('无 IndexedDB 环境时优雅降级不抛异常', async () => {
    const store = new PersistentCacheStore({ idbFactory: null })
    expect(store.isAvailable()).toBe(false)
    expect(await store.readMeta()).toBeNull()
    expect(await store.readHostAgentSnapshot('bot:x')).toBeNull()
    await expect(store.setActiveWorkspaceId('ws-none')).resolves.toEqual({ cleared: false })
    await expect(store.clearAll()).resolves.toBeUndefined()
  })

  it('持久化 queue/queueSupported、60 条裁剪自动置 hasMore=true，并支持防抖窗口内立即 flush', async () => {
    const idb = createInMemoryIdbFactory()
    const store = new PersistentCacheStore({ idbFactory: idb, writeDebounceMs: 5000 })
    await store.setActiveWorkspaceId('ws-flush')

    const entries = Array.from({ length: 65 }, (_, i) => makeEntry(i + 1))
    const queue = [
      {
        clientMessageId: 'cm-q1',
        preview: '排队消息 1',
        delivery: 'queue' as const,
        state: 'queued' as const,
        version: 1,
        actions: ['cancel' as const, 'steer' as const, 'replace' as const],
      },
    ]

    store.scheduleWriteHostAgentSnapshot('bot:ops', {
      summary: makeSummary('bot:ops', 65),
      board: null,
      crons: [],
      recentRuns: [],
      models: [],
      entries,
      hasMore: false,
      queue,
      queueSupported: true,
    })

    // 5000ms 防抖未到期前，立即 flushHostAgentWrite 应直接落盘
    await store.flushHostAgentWrite('bot:ops')
    const snap = await store.readHostAgentSnapshot('bot:ops')
    expect(snap).not.toBeNull()
    expect(snap!.entries).toHaveLength(MAX_HOST_AGENT_ENTRIES)
    expect(snap!.hasMore).toBe(true)
    expect(snap!.queueSupported).toBe(true)
    expect(snap!.queue).toEqual(queue)

    // flushAllPendingWrites 覆盖剩余挂起写入
    store.scheduleWriteHostAgentSnapshot('bot:other', {
      summary: makeSummary('bot:other', 2),
      board: null,
      crons: [],
      recentRuns: [],
      models: [],
      entries: [makeEntry(1), makeEntry(2)],
      hasMore: false,
    })
    await store.flushAllPendingWrites()
    expect((await store.readHostAgentSnapshot('bot:other'))?.entries).toHaveLength(2)
  })
})
