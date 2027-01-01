import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { MAX_TEXT_FRAME_BYTES, type ChatEvent } from '@starhive/protocol'

import {
  appendChatEvent,
  applyChatStateEvent,
  buildChatSnapshot,
  buildChatSummary,
  chatPaths,
  compactChatLog,
  ensureChatDir,
  loadChatState,
  readChatLog,
  readChatLogPage,
  readChatMeta,
  readChatSnapshot,
  reconstructChat,
  writeChatMeta,
  writeChatSnapshot,
  type ChatMeta,
} from './log.js'
import { chatSocketPath, ensureSocketDir, isFallbackSocketPath, socketFileUid } from './socket-path.js'

const CHAT_ID = 'abcdef012345'

function baseMeta(overrides: Partial<ChatMeta> = {}): ChatMeta {
  return {
    chatId: CHAT_ID,
    engine: 'agy',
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
  it('默认只读 readChatLog 遇到坏尾不重写文件；显式 repairTail 才备份并原子截断', async () => {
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
      const withPartialTail = `${original}{"seq":2,"event":{"type":"te`
      await writeFile(paths.eventsPath, withPartialTail, 'utf8')

      // 默认只读模式：解析出合法前缀并标记 truncated，但绝不覆写磁盘或写备份
      const readOnly = await readChatLog(root, CHAT_ID)
      expect(readOnly.truncated).toBe(true)
      expect(readOnly.lastSeq).toBe(1)
      expect(readOnly.events).toHaveLength(1)
      expect(await readFile(paths.eventsPath, 'utf8')).toBe(withPartialTail)
      expect((await readdir(paths.dir)).some(name => name.startsWith('events.jsonl.corrupt-'))).toBe(false)

      // 显式 repairTail（仅持有 host.lock 的 AgentHost 启动恢复使用）：原子截断且不残留 .tmp-*
      const repaired = await readChatLog(root, CHAT_ID, { repairTail: true })
      expect(repaired.truncated).toBe(true)
      expect(repaired.lastSeq).toBe(1)
      expect(await readFile(paths.eventsPath, 'utf8')).toBe(original)
      expect((await readdir(paths.dir)).some(name => name.includes('.tmp-'))).toBe(false)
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
      const stored = (await readChatSnapshot(root, CHAT_ID)).snapshot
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

describe('chat log 兼容与 seq 不变量', () => {
  function messageEvent(text: string, at = '2026-11-21T00:00:00.000Z'): ChatEvent {
    return { type: 'message', message: { role: 'user', text, at } }
  }

  function line(seq: number, event: unknown): string {
    return `${JSON.stringify({ seq, event })}\n`
  }

  async function writeRawLog(root: string, text: string): Promise<string> {
    const paths = await ensureChatDir(root, CHAT_ID)
    await writeFile(paths.eventsPath, text, { mode: 0o600 })
    return paths.eventsPath
  }

  it('未知事件行原样保留、不应用但计入 lastSeq，文件字节不变', async () => {
    const root = await newRoot()
    try {
      const original =
        line(1, messageEvent('one')) +
        line(2, { type: 'future_event', payload: 'x' }) +
        // 已知 type + 未知字段也属于未来格式
        `${JSON.stringify({ seq: 3, event: { type: 'message', message: { role: 'user', text: 'three', at: '2026-11-21T00:00:00.000Z' }, futureField: true } })}\n` +
        line(4, messageEvent('four'))
      const path = await writeRawLog(root, original)

      const log = await readChatLog(root, CHAT_ID)
      expect(log.truncated).toBe(false)
      expect(log.lastSeq).toBe(4)
      expect(log.events.map(entry => entry.seq)).toEqual([1, 4])
      expect(log.unknownSeqs).toEqual([2, 3])
      expect(log.unknownCount).toBe(2)
      expect(await readFile(path, 'utf8')).toBe(original)

      const state = reconstructChat(
        baseMeta(),
        log.events,
        { unknownFormat: log.unknownCount > 0 },
      )
      expect(state.messages.map(message => message.text)).toEqual(['one', 'four'])
      expect(state.lastSeq).toBe(4)
      expect(state.unknownFormat).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('中间坏行跳过继续读，不重写文件', async () => {
    const root = await newRoot()
    try {
      const original =
        line(1, messageEvent('one')) + '{"seq":2,"event":\n' + line(3, messageEvent('three'))
      const path = await writeRawLog(root, original)

      const log = await readChatLog(root, CHAT_ID)
      expect(log.truncated).toBe(false)
      expect(log.events.map(entry => entry.seq)).toEqual([1, 3])
      expect(log.lastSeq).toBe(3)
      expect(await readFile(path, 'utf8')).toBe(original)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('repairTail 坏尾截断、备份原始文件为 events.jsonl.corrupt-*', async () => {
    const root = await newRoot()
    try {
      const valid = line(1, messageEvent('one'))
      const original = `${valid}{"seq":2,"event":{"type":"mess`
      const path = await writeRawLog(root, original)

      const log = await readChatLog(root, CHAT_ID, { repairTail: true })
      expect(log.truncated).toBe(true)
      expect(log.lastSeq).toBe(1)
      expect(log.events.map(entry => entry.seq)).toEqual([1])
      expect(await readFile(path, 'utf8')).toBe(valid)

      const files = await readdir(chatPaths(root, CHAT_ID).dir)
      const backup = files.find(name => name.startsWith('events.jsonl.corrupt-'))
      expect(backup).toBeDefined()
      expect(
        await readFile(join(chatPaths(root, CHAT_ID).dir, backup as string), 'utf8'),
      ).toBe(original)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('snapshot 严格解析失败时宽松解析：过滤非法条目、保留 baseSeq 并标 unknownFormat', async () => {
    const root = await newRoot()
    try {
      const paths = await ensureChatDir(root, CHAT_ID)
      const raw = {
        type: 'snapshot',
        baseSeq: 10,
        messages: [
          { role: 'user', text: 'kept', at: '2026-11-21T00:00:00.000Z' },
          { role: 'assistant', text: 42 },
        ],
        pending: [{ type: 'approval_req' }],
        turnState: 'running',
        mode: 'plan',
        truncated: false,
        draft: { turnId: 'turn-1', text: '草稿', truncated: false },
        futureField: { nested: true },
      }
      await writeFile(paths.snapshotPath, `${JSON.stringify(raw)}\n`, 'utf8')

      const read = await readChatSnapshot(root, CHAT_ID)
      expect(read.unknownFormat).toBe(true)
      expect(read.snapshot?.baseSeq).toBe(10)
      expect(read.snapshot?.messages.map(message => message.text)).toEqual(['kept'])
      expect(read.snapshot?.pending).toEqual([])
      expect(read.snapshot?.turnState).toBe('running')
      expect(read.snapshot?.draft?.text).toBe('草稿')
      // 读不出也不改写原文件。
      expect(JSON.parse(await readFile(paths.snapshotPath, 'utf8')).baseSeq).toBe(10)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('snapshot JSON 损坏时返回 null 且不删除/覆盖文件', async () => {
    const root = await newRoot()
    try {
      const paths = await ensureChatDir(root, CHAT_ID)
      const broken = '{"type":"snapshot","baseSeq":'
      await writeFile(paths.snapshotPath, broken, 'utf8')
      const read = await readChatSnapshot(root, CHAT_ID)
      expect(read.snapshot).toBeNull()
      expect(read.unknownFormat).toBe(true)
      expect(await readFile(paths.snapshotPath, 'utf8')).toBe(broken)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('meta 写回保留未来版本写入的未知字段', async () => {
    const root = await newRoot()
    try {
      const meta = baseMeta()
      await writeChatMeta(root, meta)
      const paths = chatPaths(root, CHAT_ID)
      const raw = JSON.parse(await readFile(paths.metaPath, 'utf8')) as Record<string, unknown>
      raw.futureField = { keep: true }
      raw.anotherFuture = 7
      await writeFile(paths.metaPath, `${JSON.stringify(raw)}\n`, 'utf8')

      const loaded = await readChatMeta(root, CHAT_ID)
      expect(loaded).not.toBeNull()
      await writeChatMeta(root, { ...(loaded as ChatMeta), baseSeq: 3 })

      const rewritten = JSON.parse(await readFile(paths.metaPath, 'utf8')) as Record<string, unknown>
      expect(rewritten.futureField).toEqual({ keep: true })
      expect(rewritten.anotherFuture).toBe(7)
      expect(rewritten.baseSeq).toBe(3)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('unknownFormat 的对话不压缩（不写快照、不动日志）', async () => {
    const root = await newRoot()
    try {
      const meta = baseMeta()
      await writeChatMeta(root, meta)
      const text = line(1, messageEvent('one'))
      const path = await writeRawLog(root, text)
      const state = reconstructChat(meta, [{ seq: 1, event: messageEvent('one') }], {
        unknownFormat: true,
      })
      const next = await compactChatLog(root, meta, state)
      expect(next.baseSeq).toBe(0)
      expect(await readFile(path, 'utf8')).toBe(text)
      const read = await readChatSnapshot(root, CHAT_ID)
      expect(read.snapshot).toBeNull()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('压缩崩溃窗口：快照已写但 meta/日志未动 → 以快照为基底且不丢不重', async () => {
    const root = await newRoot()
    try {
      const meta = baseMeta()
      await writeChatMeta(root, meta)
      for (const [index, text] of ['one', 'two', 'three'].entries()) {
        await appendChatEvent(root, CHAT_ID, index + 1, messageEvent(text))
      }
      const before = reconstructChat(meta, [
        { seq: 1, event: messageEvent('one') },
        { seq: 2, event: messageEvent('two') },
        { seq: 3, event: messageEvent('three') },
      ])
      await writeChatSnapshot(root, CHAT_ID, buildChatSnapshot(meta, before, { baseSeq: 3 }))

      const loaded = await loadChatState(root, meta)
      expect(loaded.baseSeq).toBe(3)
      expect(loaded.state.lastSeq).toBe(3)
      expect(loaded.state.messages.map(message => message.text)).toEqual(['one', 'two', 'three'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('压缩崩溃窗口：meta 已写但日志未截断 → 跳过 ≤ baseSeq 的旧事件', async () => {
    const root = await newRoot()
    try {
      const meta = baseMeta()
      await writeChatMeta(root, meta)
      for (const [index, text] of ['one', 'two', 'three'].entries()) {
        await appendChatEvent(root, CHAT_ID, index + 1, messageEvent(text))
      }
      const before = reconstructChat(meta, [
        { seq: 1, event: messageEvent('one') },
        { seq: 2, event: messageEvent('two') },
        { seq: 3, event: messageEvent('three') },
      ])
      await writeChatSnapshot(root, CHAT_ID, buildChatSnapshot(meta, before, { baseSeq: 3 }))
      await writeChatMeta(root, { ...meta, baseSeq: 3 })

      const loaded = await loadChatState(root, meta)
      expect(loaded.state.lastSeq).toBe(3)
      expect(loaded.state.messages.map(message => message.text)).toEqual(['one', 'two', 'three'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('压缩后立即重启：下一条 seq = baseSeq + 1（不重用）', async () => {
    const root = await newRoot()
    try {
      const meta = baseMeta()
      await writeChatMeta(root, meta)
      for (const [index, text] of ['one', 'two'].entries()) {
        await appendChatEvent(root, CHAT_ID, index + 1, messageEvent(text))
      }
      const state = reconstructChat(meta, [
        { seq: 1, event: messageEvent('one') },
        { seq: 2, event: messageEvent('two') },
      ])
      const compacted = await compactChatLog(root, meta, state)
      expect(compacted.baseSeq).toBe(2)

      const loaded = await loadChatState(root, compacted)
      expect(loaded.state.lastSeq).toBe(2)
      // host 的 record 用 lastSeq + 1 续写。
      const nextSeq = loaded.state.lastSeq + 1
      expect(nextSeq).toBe(3)
      await appendChatEvent(root, CHAT_ID, nextSeq, messageEvent('three'))
      const reloaded = await loadChatState(root, compacted)
      expect(reloaded.state.lastSeq).toBe(3)
      expect(reloaded.state.messages.map(message => message.text)).toEqual([
        'one',
        'two',
        'three',
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('并发写盘', () => {
  function userMessage(text: string): ChatEvent {
    return {
      type: 'message',
      message: { role: 'user', text, at: '2026-11-21T00:00:00.000Z' },
    }
  }

  it('固定同一毫秒并发写 meta：无 ENOENT，两次读改写都保留', async () => {
    const root = await newRoot()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    try {
      const meta = baseMeta()
      // 模拟 host 内两个并发 persistMeta：锁保证第二个写先读到第一个的结果，
      // 各自新增的可选字段不会互相覆盖。
      await Promise.all([
        writeChatMeta(root, { ...meta, title: '并发标题' }),
        writeChatMeta(root, { ...meta, resumeId: 'resume-concurrent' }),
      ])
      const stored = await readChatMeta(root, CHAT_ID)
      expect(stored?.title).toBe('并发标题')
      expect(stored?.resumeId).toBe('resume-concurrent')
      expect((await readdir(chatPaths(root, CHAT_ID).dir)).filter(name => name.includes('.tmp-'))).toEqual([])
    } finally {
      nowSpy.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('固定同一毫秒并发写 snapshot：临时名唯一，两个写都不失败', async () => {
    const root = await newRoot()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    try {
      const meta = baseMeta()
      const first = reconstructChat(meta, [{ seq: 1, event: userMessage('one') }])
      const second = reconstructChat(meta, [
        { seq: 1, event: userMessage('one') },
        { seq: 2, event: userMessage('two') },
      ])
      await expect(
        Promise.all([
          writeChatSnapshot(root, CHAT_ID, buildChatSnapshot(meta, first, { baseSeq: 1 })),
          writeChatSnapshot(root, CHAT_ID, buildChatSnapshot(meta, second, { baseSeq: 2 })),
        ]),
      ).resolves.toHaveLength(2)
      expect((await readChatSnapshot(root, CHAT_ID)).snapshot?.baseSeq).toBeGreaterThan(0)
    } finally {
      nowSpy.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('readChatLogPage：从尾部按轮次逆向分页，保留工具卡与精简 patch，连续翻页直到 seq=1 不丢不重', async () => {
    const root = await newRoot()
    try {
      let seq = 0
      const hugePatch = `${'a'.repeat(120)}\n`.repeat(120)
      for (let turn = 1; turn <= 5; turn += 1) {
        await appendChatEvent(root, CHAT_ID, ++seq, userMessage(`问题 ${turn}`))
        await appendChatEvent(root, CHAT_ID, ++seq, {
          type: 'tool_call',
          id: `tool-${turn}`,
          name: 'Edit',
          status: 'succeeded',
          summary: `修改 file-${turn}.ts`,
        })
        await appendChatEvent(root, CHAT_ID, ++seq, {
          type: 'file_diff',
          path: `file-${turn}.ts`,
          added: 10,
          removed: 2,
          patch: hugePatch,
        })
        await appendChatEvent(root, CHAT_ID, ++seq, {
          type: 'message',
          message: {
            id: `a-${turn}`,
            role: 'assistant',
            text: `回答 ${turn}`,
            at: '2026-11-21T00:00:01.000Z',
          },
        })
      }

      const page1 = await readChatLogPage(root, CHAT_ID, {
        beforeSeq: seq + 1,
        maxTurns: 2,
      })
      expect(page1.hasMore).toBe(true)
      expect(page1.oldestSeq).toBe(13) // 第 4 轮起点
      expect(page1.events.map(e => e.seq)).toEqual([13, 14, 15, 16, 17, 18, 19, 20])
      const diffEvent = page1.events.find(e => e.event.type === 'file_diff')
      expect(diffEvent?.event.type === 'file_diff' && (diffEvent.event.patch?.length ?? 0)).toBeLessThanOrEqual(8192)

      const page2 = await readChatLogPage(root, CHAT_ID, {
        beforeSeq: page1.oldestSeq,
        maxTurns: 2,
      })
      expect(page2.hasMore).toBe(true)
      expect(page2.oldestSeq).toBe(5)
      expect(page2.events.map(e => e.seq)).toEqual([5, 6, 7, 8, 9, 10, 11, 12])

      const page3 = await readChatLogPage(root, CHAT_ID, {
        beforeSeq: page2.oldestSeq,
        maxTurns: 2,
      })
      expect(page3.hasMore).toBe(false)
      expect(page3.oldestSeq).toBe(1)
      expect(page3.events.map(e => e.seq)).toEqual([1, 2, 3, 4])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('readChatLogPage：重复的同 id 用户消息不重复计入轮次上限，避免挤掉真实助手回复', async () => {
    const root = await newRoot()
    try {
      let seq = 0
      await appendChatEvent(root, CHAT_ID, ++seq, {
        type: 'message',
        message: { id: 'm1', role: 'user', text: '第一轮问题', at: '2026-11-24T00:00:00.000Z' },
      })
      await appendChatEvent(root, CHAT_ID, ++seq, {
        type: 'message',
        message: { id: 'a1', role: 'assistant', text: '第一轮回答', at: '2026-11-24T00:00:01.000Z' },
      })
      await appendChatEvent(root, CHAT_ID, ++seq, {
        type: 'message',
        message: { id: 'm2', role: 'user', text: '第二轮问题', at: '2026-11-24T00:00:02.000Z' },
      })
      await appendChatEvent(root, CHAT_ID, ++seq, {
        type: 'message',
        message: { id: 'a2', role: 'assistant', text: '第二轮回答', at: '2026-11-24T00:00:03.000Z' },
      })
      // 模拟旧版本重启时在日志尾部重复追加同一批历史用户消息（8 条重复事件）。
      for (let round = 0; round < 4; round += 1) {
        await appendChatEvent(root, CHAT_ID, ++seq, {
          type: 'message',
          message: { id: 'm1', role: 'user', text: '第一轮问题', at: '2026-11-24T00:00:00.000Z', actions: ['fork', 'revert'] },
        })
        await appendChatEvent(root, CHAT_ID, ++seq, {
          type: 'message',
          message: { id: 'm2', role: 'user', text: '第二轮问题', at: '2026-11-24T00:00:02.000Z', actions: ['fork', 'revert'] },
        })
      }

      const page = await readChatLogPage(root, CHAT_ID, {
        beforeSeq: seq + 1,
        maxTurns: 4,
      })
      expect(page.hasMore).toBe(false)
      expect(page.oldestSeq).toBe(1)
      expect(page.events.some(e => e.seq === 4 && e.event.type === 'message' && e.event.message.role === 'assistant')).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('readChatLogPage：单轮超大日志严格受单帧上限约束，按事件边界无损分多页返回', async () => {
    const root = await newRoot()
    try {
      let seq = 0
      await appendChatEvent(root, CHAT_ID, ++seq, {
        type: 'message',
        message: { id: 'u-big', role: 'user', text: '超大单轮', at: '2026-11-24T00:00:00.000Z' },
      })
      // 30 条各 ~50 KiB 的工具输出，单轮总计 ~1.5 MiB（超过 MAX_TEXT_FRAME_BYTES = 1 MiB）。
      const bigOutput = 'x'.repeat(50 * 1024)
      for (let i = 1; i <= 30; i += 1) {
        await appendChatEvent(root, CHAT_ID, ++seq, {
          type: 'tool_call',
          id: `t-${i}`,
          name: 'shell',
          status: 'succeeded',
          summary: `cmd ${i}`,
          output: bigOutput,
        })
      }

      const collected: number[] = []
      let beforeSeq: number | undefined = seq + 1
      let pages = 0
      while (beforeSeq !== undefined) {
        const page = await readChatLogPage(root, CHAT_ID, {
          beforeSeq,
          maxTurns: 8,
        })
        pages += 1
        const serializedBytes = Buffer.byteLength(JSON.stringify(page.events), 'utf8')
        expect(serializedBytes).toBeLessThan(MAX_TEXT_FRAME_BYTES)
        expect(page.events.length).toBeGreaterThan(0)
        collected.unshift(...page.events.map(e => e.seq))
        beforeSeq = page.hasMore ? page.oldestSeq : undefined
      }
      expect(pages).toBeGreaterThanOrEqual(2)
      expect(collected).toEqual(Array.from({ length: seq }, (_, idx) => idx + 1))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reconstructChat 跟踪未结束的 runningTools，完成后自动移除', () => {
    const meta = baseMeta()
    const state = reconstructChat(meta, [
      {
        seq: 1,
        event: {
          type: 'tool_call',
          id: 't1',
          name: 'Bash',
          status: 'running',
          summary: '运行命令 sleep 30',
        },
      },
      {
        seq: 2,
        event: {
          type: 'tool_call',
          id: 't2',
          name: 'Read',
          status: 'started',
          summary: '读取 a.ts',
        },
      },
      {
        seq: 3,
        event: {
          type: 'tool_call',
          id: 't2',
          name: 'Read',
          status: 'succeeded',
          summary: '读取 a.ts',
        },
      },
    ])
    expect([...state.runningTools.keys()]).toEqual(['t1'])
  })

  it('readChatLog 对非单调/撞号 seq 输出结构化告警，state-reducer 与 snapshot 保真 promotions 且不污染 pendingApprovals', async () => {
    const root = await newRoot()
    try {
      const meta = baseMeta()
      await writeChatMeta(root, meta)
      await appendChatEvent(root, CHAT_ID, 1, {
        type: 'workspace_promotion_req',
        requestId: 'prom_aaa111',
        targetMode: 'worktree',
        reason: '方案定稿申请晋升',
        branch: 'feat/demo',
        requestedAt: '2026-12-31T00:00:00.000Z',
      })
      // 模拟双写撞号写入重复 seq=1
      await appendChatEvent(root, CHAT_ID, 1, {
        type: 'tool_call',
        id: 't-dup',
        name: 'request_workspace_promotion',
        status: 'succeeded',
        summary: 'duplicate seq',
      })
      const warnings: string[] = []
      const log = await readChatLog(root, CHAT_ID, {
        logger: {
          debug: () => undefined,
          info: () => undefined,
          warn: msg => warnings.push(msg),
          error: () => undefined,
        },
      })
      expect(log.nonMonotonicSeqs).toEqual([1])
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('chat_log_non_monotonic_seq')

      const state = reconstructChat(meta, log.events)
      expect(state.promotions.size).toBe(1)
      expect(buildChatSummary(meta, state, { hostAlive: true }).pendingApprovals).toBe(0)

      const snap = buildChatSnapshot(meta, state, { baseSeq: 1 })
      expect(snap.promotions).toHaveLength(1)
      const fromSnap = reconstructChat(meta, [], { snapshot: snap })
      expect(fromSnap.promotions.get('prom_aaa111')?.branch).toBe('feat/demo')

      applyChatStateEvent(fromSnap, {
        type: 'workspace_promotion_res',
        requestId: 'prom_aaa111',
        action: 'dismiss',
        by: 'user',
        respondedAt: '2026-12-31T00:01:00.000Z',
      })
      expect(fromSnap.promotions.size).toBe(0)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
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
