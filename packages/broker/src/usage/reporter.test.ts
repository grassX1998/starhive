import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { UsageLedgerRecord } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { writeChatMeta } from '../chat/storage/meta-store.js'
import { chatPaths, ensureChatDir } from '../chat/storage/paths.js'
import { silentLogger } from '../log.js'
import { createUsageReporter } from './reporter.js'

const temps: string[] = []

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-usage-'))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function sampleRecord(seq: number, overrides: Partial<UsageLedgerRecord> = {}): UsageLedgerRecord {
  return {
    chatId: 'chat00000001',
    seq,
    ts: '2026-11-23T10:00:00.000Z',
    cwd: '/workspace/app',
    engine: 'claude',
    authMode: 'provider',
    providerId: 'magpie',
    model: 'claude-sonnet-4-6',
    inputTokens: 100,
    outputTokens: 50,
    reasoningTokens: 10,
    cacheReadTokens: 20,
    cacheWriteTokens: 5,
    totalTokens: 185,
    ...overrides,
  }
}

describe('UsageReporter', () => {
  it('批量上报成功后清空本地 spool；上报失败保留在磁盘并在恢复后重传', async () => {
    const root = await tempRoot()
    const delivered: UsageLedgerRecord[] = []
    let fail = true

    const r1 = createUsageReporter({
      root,
      logger: silentLogger,
      canReport: () => true,
      flushDebounceMs: 20,
      sendBatch: async batch => {
        if (fail) throw new Error('offline')
        delivered.push(...batch)
        return { accepted: batch.length }
      },
    })

    r1.record(sampleRecord(1))
    r1.record(sampleRecord(2))
    await r1.flush()
    expect(delivered).toHaveLength(0)
    expect(r1.pendingCount()).toBe(2)
    await r1.stop()

    // 模拟 broker 重启后恢复上线
    fail = false
    const r2 = createUsageReporter({
      root,
      logger: silentLogger,
      canReport: () => true,
      flushDebounceMs: 20,
      sendBatch: async batch => {
        delivered.push(...batch)
        return { accepted: batch.length }
      },
    })
    await r2.flush()
    expect(delivered.map(item => item.seq)).toEqual([1, 2])
    expect(r2.pendingCount()).toBe(0)
    const spoolText = await readFile(join(root, 'state', 'usage-spool.jsonl'), 'utf8')
    expect(spoolText.trim()).toBe('')
    await r2.stop()
  })

  it('backfillOnce 扫描历史对话（含 agy engineExt），仅执行一次并写 .done 标记', async () => {
    const root = await tempRoot()
    await ensureChatDir(root, 'chat000000a1')
    await writeChatMeta(root, {
      chatId: 'chat000000a1',
      engine: 'codex',
      cwd: '/workspace/proj',
      mode: 'full-access',
      createdAt: '2026-11-20T01:00:00.000Z',
      updatedAt: '2026-11-20T02:00:00.000Z',
      configRev: 1,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })
    await writeFile(
      chatPaths(root, 'chat000000a1').eventsPath,
      [
        JSON.stringify({ seq: 1, event: { type: 'usage', context: { usedTokens: 100 } } }),
        JSON.stringify({
          seq: 2,
          event: {
            type: 'usage',
            turn: {
              inputTokens: 200,
              outputTokens: 40,
              thinkingTokens: 15,
              cacheReadTokens: 10,
              cacheWriteTokens: 0,
              totalTokens: 265,
            },
            model: 'gpt-5',
          },
        }),
        'corrupt-json-line',
      ].join('\n') + '\n',
    )

    await ensureChatDir(root, 'chat000000a2')
    await writeChatMeta(root, {
      chatId: 'chat000000a2',
      engine: 'agy',
      cwd: '/workspace/agy-proj',
      mode: 'auto',
      createdAt: '2026-11-21T03:00:00.000Z',
      updatedAt: '2026-11-21T04:00:00.000Z',
      configRev: 2,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })
    await mkdir(join(root, 'state', 'chats', 'empty-dir'), { recursive: true })
    await writeFile(
      chatPaths(root, 'chat000000a2').eventsPath,
      JSON.stringify({
        seq: 5,
        event: {
          type: 'usage',
          turn: {
            inputTokens: 50,
            outputTokens: 25,
            thinkingTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 75,
          },
          model: 'gemini-2.5-pro',
        },
      }) + '\n',
    )

    const batches: UsageLedgerRecord[][] = []
    const reporter = createUsageReporter({
      root,
      logger: silentLogger,
      canReport: () => true,
      sendBatch: async batch => {
        batches.push(batch)
        return { accepted: batch.length }
      },
    })

    await reporter.backfillOnce()
    await reporter.flush()
    const flat = batches.flat()
    expect(flat).toHaveLength(2)
    expect(flat.find(item => item.chatId === 'chat000000a1')).toMatchObject({
      seq: 2,
      engine: 'codex',
      authMode: 'unknown',
      reasoningTokens: 15,
      totalTokens: 265,
      ts: '2026-11-20T02:00:00.000Z',
    })
    expect(flat.find(item => item.chatId === 'chat000000a2')).toMatchObject({
      seq: 5,
      engine: 'agy',
      authMode: 'subscription',
      totalTokens: 75,
      ts: '2026-11-21T04:00:00.000Z',
    })

    // 再次调用 backfillOnce 不再重复扫描上报（.done 已落盘）
    batches.length = 0
    await reporter.backfillOnce()
    await reporter.flush()
    expect(batches).toHaveLength(0)
    await reporter.stop()
  })

  it('未连接错误（BROKER_DISCONNECTED / not connected）静默退避不刷 warn 日志，其他错误仍记录 warn', async () => {
    const root = await tempRoot()
    const warnings: string[] = []
    const spyLogger = {
      ...silentLogger,
      warn: (msg: string) => {
        warnings.push(msg)
      },
    }
    let mode: 'disconnected' | 'other' = 'disconnected'
    const reporter = createUsageReporter({
      root,
      logger: spyLogger,
      canReport: () => true,
      retryMinMs: 5_000,
      sendBatch: async () => {
        if (mode === 'disconnected') {
          const err = new Error('not connected') as Error & { code?: string }
          err.code = 'BROKER_DISCONNECTED'
          throw err
        }
        throw new Error('500 internal error')
      },
    })

    reporter.record(sampleRecord(10))
    await reporter.flush()
    expect(warnings).toHaveLength(0)
    expect(reporter.pendingCount()).toBe(1)

    mode = 'other'
    await reporter.flush()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('500 internal error')
    await reporter.stop()
  })
})
