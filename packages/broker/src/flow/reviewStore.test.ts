import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import type { SessionReviewSuggestion } from '@starhive/protocol'

import { SessionReviewStore, resolveBotReviewSuggestion } from './reviewStore.js'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-review-store-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('SessionReviewStore 持久化与采纳/忽略闭环', () => {
  it('持久化 pending/applied/dismissed 状态、采纳自动写入 memory.md，且已忽略建议不再重新弹出', async () => {
    const dir = makeTempDir()
    const store = new SessionReviewStore(() => dir)
    const botId = 'bot:starhive'

    const s1: SessionReviewSuggestion = {
      kind: 'memory_update',
      title: '沉淀发布前检查规范',
      rationale: '用户多次强调发布前必须跑 verify',
      memoryAddition: '- 发布前必须运行 pnpm verify',
      fingerprint: 'fp-mem-1',
    }
    const s2: SessionReviewSuggestion = {
      kind: 'memory_update',
      title: '沉淀端口约定',
      rationale: '用户交代端口隔离规则',
      memoryAddition: '- 测试使用随机端口',
      fingerprint: 'fp-mem-2',
    }

    const r1 = store.recordRun(botId, 42, [s1, s2], '2026-12-12T01:00:00.000Z', 'idle')
    expect(r1.reviewedUpToSeq).toBe(42)
    expect(r1.newCount).toBe(2)
    expect(r1.suggestions.every(s => s.status === 'pending')).toBe(true)

    // 采纳 s1 → 写入 memory.md 并标记 applied
    let memory = '# 已有记忆\n'
    const applied = await resolveBotReviewSuggestion({
      reviewStore: store,
      botId,
      fingerprint: 'fp-mem-1',
      decision: 'apply',
      nowIso: '2026-12-12T01:05:00.000Z',
      readMemory: () => memory,
      saveMemory: async next => {
        memory = next
      },
    })
    expect(applied.suggestion.status).toBe('applied')
    expect(memory).toContain('- 发布前必须运行 pnpm verify')

    // 忽略 s2 → 标记 dismissed
    const dismissed = await resolveBotReviewSuggestion({
      reviewStore: store,
      botId,
      fingerprint: 'fp-mem-2',
      decision: 'dismiss',
      nowIso: '2026-12-12T01:06:00.000Z',
      readMemory: () => memory,
      saveMemory: async next => {
        memory = next
      },
    })
    expect(dismissed.suggestion.status).toBe('dismissed')

    // 重建 store（模拟重启）并再次运行复盘传入相同 fingerprint → 不重复弹出且保持原状态
    const reloaded = new SessionReviewStore(() => dir)
    expect(reloaded.readState(botId).lastReviewedSeq).toBe(42)
    const r2 = reloaded.recordRun(botId, 50, [s1, s2], '2026-12-12T02:00:00.000Z', 'manual')
    expect(r2.newCount).toBe(0)
    expect(r2.suggestions.find(s => s.fingerprint === 'fp-mem-1')?.status).toBe('applied')
    expect(r2.suggestions.find(s => s.fingerprint === 'fp-mem-2')?.status).toBe('dismissed')
  })
})
