import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { ChatEvent } from '@starhive/protocol'

import {
  appendChatEvent,
  buildChatSnapshot,
  chatPaths,
  compactChatLog,
  ensureChatDir,
  readChatLog,
  readChatSnapshot,
  reconstructChat,
  writeChatMeta,
  type ChatMeta,
} from './log.js'
import { chatSocketPath, ensureSocketDir, isFallbackSocketPath, socketFileUid } from './socket-path.js'

const CHAT_ID = 'abcdef012345'

function baseMeta(overrides: Partial<ChatMeta> = {}): ChatMeta {
  return {
    chatId: CHAT_ID,
    engine: 'claude',
    cwd: '/tmp',
    mode: 'bypassPermissions',
    createdAt: '2026-11-21T00:00:00.000Z',
    updatedAt: '2026-11-21T00:00:00.000Z',
    configRev: 1,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...overrides,
  }
}

async function newRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'starhive-chat-log-'))
}

describe('chat log', () => {
  it('坏尾行截断到最后一条合法记录', async () => {
    const root = await newRoot()
    try {
      await ensureChatDir(root, CHAT_ID)
      const event: ChatEvent = {
        type: 'message',
        message: { role: 'user', text: 'hi', at: '2026-11-21T00:00:00.000Z' },
      }
      await appendChatEvent(root, CHAT_ID, 1, event)
      const paths = chatPaths(root, CHAT_ID)
      const original = await readFile(paths.eventsPath, 'utf8')
      await writeFile(paths.eventsPath, `${original}{"seq":2,"event":{"type":"te`, 'utf8')

      const result = await readChatLog(root, CHAT_ID)
      expect(result.truncated).toBe(true)
      expect(result.lastSeq).toBe(1)
      expect(result.events).toHaveLength(1)

      const rewritten = await readFile(paths.eventsPath, 'utf8')
      expect(rewritten).toBe(original)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('压缩后 snapshot 保留 messages/pending/baseSeq，running 时带 draft', async () => {
    const root = await newRoot()
    try {
      const meta = baseMeta()
      await writeChatMeta(root, meta)
      const events: ChatEvent[] = [
        {
          type: 'message',
          message: { role: 'user', text: 'hello', at: '2026-11-21T00:00:01.000Z' },
        },
        {
          type: 'approval_req',
          requestId: 'abcd1234-1',
          kind: 'command',
          tool: 'bash',
          summary: '运行 ls',
          command: 'ls',
          choices: ['once', 'reject'],
        },
        {
          type: 'message',
          message: { role: 'assistant', text: 'done', at: '2026-11-21T00:00:02.000Z' },
        },
        { type: 'turn_state', state: 'running', turnId: 'turn-1' },
        { type: 'text_delta', text: '草稿' },
      ]
      for (const [index, event] of events.entries()) {
        await appendChatEvent(root, CHAT_ID, index + 1, event)
      }
      const log = await readChatLog(root, CHAT_ID)
      const state = reconstructChat(meta, log.events)
      expect(state.pending.size).toBe(1)
      expect(state.draftText).toBe('草稿')

      const runningSnapshot = buildChatSnapshot(meta, state)
      // 未压缩时 baseSeq 回退为当前 lastSeq（只有 fromSeq < baseSeq 才会下发 snapshot）。
      expect(runningSnapshot.baseSeq).toBe(5)
      expect(runningSnapshot.draft).toEqual({ turnId: 'turn-1', text: '草稿', truncated: false })
      expect(runningSnapshot.pending).toHaveLength(1)

      const compacted = await compactChatLog(root, meta, state)
      expect(compacted.baseSeq).toBe(5)
      const stored = await readChatSnapshot(root, CHAT_ID)
      expect(stored?.baseSeq).toBe(5)
      expect(stored?.messages.map(message => message.text)).toEqual(['hello', 'done'])
      expect(stored?.pending).toHaveLength(1)
      expect(await readChatLog(root, CHAT_ID)).toMatchObject({ lastSeq: 0, events: [] })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('snapshot messages 按字节预算截断并标记 truncated', async () => {
    const meta = baseMeta()
    const events: ChatEvent[] = []
    for (let index = 0; index < 30; index += 1) {
      events.push({
        type: 'message',
        message: {
          role: 'user',
          text: 'x'.repeat(1024),
          at: `2026-11-21T00:00:${String(index).padStart(2, '0')}.000Z`,
        },
      })
    }
    const state = reconstructChat(
      meta,
      events.map((event, index) => ({ seq: index + 1, event })),
    )
    const snapshot = buildChatSnapshot(meta, state, { budgetBytes: 8 * 1024, baseSeq: 30 })
    expect(snapshot.truncated).toBe(true)
    expect(snapshot.messages.length).toBeLessThan(30)
    expect(snapshot.messages.length).toBeGreaterThan(0)
  })
})

describe('chat socket path', () => {
  it('首选路径超 96 字节时回退到 tmpdir/sh-<uid>', async () => {
    const root = await newRoot()
    try {
      const deep = join(root, 'a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40))
      const socketPath = chatSocketPath(deep, CHAT_ID)
      expect(Buffer.byteLength(socketPath, 'utf8')).toBeLessThanOrEqual(104)
      expect(isFallbackSocketPath(socketPath)).toBe(true)
      ensureSocketDir(socketPath)
      expect(socketFileUid(socketPath)).toBeNull()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('短路径保留 <root>/state/c/<chatId>.sock', async () => {
    const root = await newRoot()
    try {
      const socketPath = chatSocketPath(root, CHAT_ID)
      expect(socketPath).toBe(join(root, 'state', 'c', `${CHAT_ID}.sock`))
      expect(isFallbackSocketPath(socketPath)).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
