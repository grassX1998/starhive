import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { readChatMeta, writeChatMeta, type ChatMeta } from '../chat/log.js'
import {
  evaluateAdoptedFindingEffects,
  telemetryWatermarkPath,
  writeTelemetryWatermark,
} from './clusterGate.js'
import {
  FindingDedupeStore,
  canonicalizeFindingFingerprint,
  cooldownFindingsPath,
  dismissedFindingsPath,
  scopeKeyForProjectPath,
} from './findingDedupeStore.js'
import { appendSessionDigest, digestsPath, emptyTelemetryMetrics } from './sessionDigest.js'

const tempDirs: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-finding-dedupe-'))
  tempDirs.push(dir)
  return dir
}

function makePlanMeta(overrides: Partial<ChatMeta> = {}): ChatMeta {
  return {
    chatId: 'plan00000001',
    engine: 'claude',
    cwd: '/repo/a',
    projectPath: '/repo/a',
    mode: 'default',
    kind: 'task',
    taskIntent: 'plan',
    title: '重试风暴修复方案',
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    findingMeta: {
      fingerprint: 'engine_adapter:retry_storm:repo-a',
      category: 'engine_adapter',
      severity: 'medium',
      occurrenceCount: 2,
      evidenceRefs: ['chat:c1'],
      affectedFiles: ['src/a.ts'],
    },
    ...overrides,
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('FindingDedupeStore & state/telemetry convergence', () => {
  it('converges digests, watermark, and dismissed-findings under <root>/state/telemetry/', () => {
    const root = makeTempRoot()
    expect(digestsPath(root)).toBe(join(root, 'state', 'telemetry', 'digests.jsonl'))
    expect(telemetryWatermarkPath(root)).toBe(join(root, 'state', 'telemetry', 'watermark.json'))
    expect(dismissedFindingsPath(root)).toBe(join(root, 'state', 'telemetry', 'dismissed-findings.json'))

    appendSessionDigest(root, {
      sourceKind: 'chat',
      refId: 'abc123456789',
      evidenceRef: 'chat:abc123456789',
      updatedAt: '2026-12-16T01:00:00.000Z',
      closed: true,
      metrics: emptyTelemetryMetrics(),
      snippets: [],
    })
    writeTelemetryWatermark(root, {
      version: 1,
      lastClusterAt: '2026-12-16T01:05:00.000Z',
      signalHistory: [],
    })
    const store = new FindingDedupeStore(root)
    store.recordDismissed({
      scopeKey: scopeKeyForProjectPath('/repo/a'),
      fingerprint: 'engine_adapter:retry_storm:repo-a',
      category: 'engine_adapter',
      title: '重试风暴',
    })
    expect(store.listDismissed()).toHaveLength(1)
  })

  it('normalizes three-part fingerprints and isolates dismissed records by scopeKey', () => {
    const root = makeTempRoot()
    const store = new FindingDedupeStore(root)
    const scopeA = scopeKeyForProjectPath('/repo/a')
    const scopeB = scopeKeyForProjectPath('/repo/b')

    expect(canonicalizeFindingFingerprint('engine_adapter:chat:abc123:retry_storm:seq-1-2:repo-a', 'engine_adapter')).toBe(
      'engine_adapter:retry_storm:repo-a',
    )

    store.recordDismissed({
      scopeKey: scopeA,
      fingerprint: 'engine_adapter:retry_storm:repo-a',
      category: 'engine_adapter',
      title: '忽略项目 A 重试风暴',
      reason: '已知外部限流噪音',
      sourceChatId: 'plan00000001',
    })

    expect(store.isDismissed(scopeA, 'engine_adapter:retry_storm:repo-a', 'engine_adapter')).toBe(true)
    expect(store.isDismissed(scopeB, 'engine_adapter:retry_storm:repo-a', 'engine_adapter')).toBe(false)
    expect(store.listDismissed(scopeA)[0]?.reason).toBe('已知外部限流噪音')
    expect(store.removeDismissed(scopeA, 'engine_adapter:retry_storm:repo-a', 'engine_adapter')).toBe(true)
    expect(store.isDismissed(scopeA, 'engine_adapter:retry_storm:repo-a', 'engine_adapter')).toBe(false)
  })

  it('caps dismissed-findings.json at 1000 records', () => {
    const root = makeTempRoot()
    const store = new FindingDedupeStore(root)
    const scope = scopeKeyForProjectPath('/repo/cap')
    for (let i = 0; i < 1005; i += 1) {
      store.recordDismissed({
        scopeKey: scope,
        fingerprint: `engine_adapter:err-${i}:repo-cap`,
        category: 'engine_adapter',
        title: `Finding ${i}`,
      })
    }
    const all = store.listDismissed(scope)
    expect(all).toHaveLength(1000)
    expect(all[0]?.fingerprint).toBe('engine_adapter:err-5:repo-cap')
    expect(all[all.length - 1]?.fingerprint).toBe('engine_adapter:err-1004:repo-cap')
  }, 20_000)

  it('finds active same-fingerprint Plan Task and merges occurrenceCount, severity, and evidence in place', async () => {
    const root = makeTempRoot()
    const store = new FindingDedupeStore(root)
    const scopeA = scopeKeyForProjectPath('/repo/a')

    const archivedMeta = makePlanMeta({ chatId: 'planarchived', archived: true })
    const executeMeta = makePlanMeta({ chatId: 'exec00000001', taskIntent: 'execute' })
    const activeMeta = makePlanMeta({ chatId: 'planactive01' })
    await writeChatMeta(root, activeMeta)

    const matched = store.findActivePlanTaskByFingerprint(
      [archivedMeta, executeMeta, activeMeta],
      scopeA,
      'engine_adapter:retry_storm:repo-a',
      'engine_adapter',
    )
    expect(matched?.chatId).toBe('planactive01')

    const merged = await store.mergeFindingIntoActivePlanTask(
      'planactive01',
      {
        occurrenceInc: 3,
        severity: 'high',
        evidenceRefs: ['chat:c1', 'chat:c2'],
        affectedFiles: ['src/a.ts', 'src/b.ts'],
        sourceScoutChatId: 'scout0000001',
      },
      '2026-12-16T02:00:00.000Z',
    )
    expect(merged?.findingMeta?.occurrenceCount).toBe(5)
    expect(merged?.findingMeta?.severity).toBe('high')
    expect(merged?.findingMeta?.evidenceRefs).toEqual(['chat:c1', 'chat:c2'])
    expect(merged?.findingMeta?.affectedFiles).toEqual(['src/a.ts', 'src/b.ts'])
    expect(merged?.findingMeta?.sourceScoutChatId).toBe('scout0000001')

    const disk = await readChatMeta(root, 'planactive01')
    expect(disk?.findingMeta?.occurrenceCount).toBe(5)
  })

  it('evaluates adopted finding effects before and after adoptedAt', () => {
    const reports = evaluateAdoptedFindingEffects(
      [
        {
          chatId: 'plan00000001',
          title: '修复重试风暴',
          findingMeta: {
            fingerprint: 'engine_adapter:retry_storm:repo-a',
            category: 'engine_adapter',
            severity: 'high',
            occurrenceCount: 4,
            adoptedAt: '2026-12-16T02:00:00.000Z',
          },
        },
      ],
      [
        { at: '2026-12-16T01:00:00.000Z', counts: { retry_storm: 5 }, scannedCount: 10 },
        { at: '2026-12-16T03:00:00.000Z', counts: { retry_storm: 1 }, scannedCount: 10 },
      ],
    )
    expect(reports).toHaveLength(1)
    expect(reports[0]?.status).toBe('improved')
    expect(reports[0]?.delta).toBe(-4)
  })

  it('persists TTL cooldowns, suppresses during cooldown window, and auto-expires after cooldownUntil', () => {
    const root = makeTempRoot()
    const store = new FindingDedupeStore(root)
    const scopeA = scopeKeyForProjectPath('/repo/a')
    const scopeB = scopeKeyForProjectPath('/repo/b')
    const t0Iso = '2026-12-17T00:00:00.000Z'
    const t0Ms = Date.parse(t0Iso)
    const dayMs = 24 * 60 * 60 * 1000

    expect(cooldownFindingsPath(root)).toBe(join(root, 'state', 'telemetry', 'cooldown-findings.json'))

    const rec = store.recordCooldown({
      scopeKey: scopeA,
      fingerprint: 'engine_adapter:zero_cache_hit:codex',
      category: 'engine_adapter',
      title: '短期误报冷却',
      reason: '上游中转暂不支持 cache',
      cooldownDays: 7,
      sourceChatId: 'plan00000099',
      nowIso: t0Iso,
    })
    expect(rec.cooldownUntil).toBe(new Date(t0Ms + 7 * dayMs).toISOString())

    // 冷却期内命中 isInCooldown & isSuppressed，且按 scopeKey 隔离
    expect(store.isInCooldown(scopeA, 'engine_adapter:zero_cache_hit:codex', 'engine_adapter', t0Ms + 3 * dayMs)).toBe(true)
    expect(store.isSuppressed(scopeA, 'engine_adapter:zero_cache_hit:codex', 'engine_adapter', t0Ms + 3 * dayMs)).toBe(true)
    expect(store.isSuppressed(scopeB, 'engine_adapter:zero_cache_hit:codex', 'engine_adapter', t0Ms + 3 * dayMs)).toBe(false)
    expect(store.listCooldowns(scopeA, t0Ms + 3 * dayMs)).toHaveLength(1)

    // 过期后自动失效恢复
    const afterExpiry = t0Ms + 7 * dayMs + 1000
    expect(store.isInCooldown(scopeA, 'engine_adapter:zero_cache_hit:codex', 'engine_adapter', afterExpiry)).toBe(false)
    expect(store.isSuppressed(scopeA, 'engine_adapter:zero_cache_hit:codex', 'engine_adapter', afterExpiry)).toBe(false)
    expect(store.listCooldowns(scopeA, afterExpiry)).toHaveLength(0)

    // 手动移除冷却
    store.recordCooldown({
      scopeKey: scopeA,
      fingerprint: 'engine_adapter:retry_storm:agy',
      category: 'engine_adapter',
      title: '手动解除测试',
      cooldownDays: 14,
      nowIso: t0Iso,
    })
    expect(store.removeCooldown(scopeA, 'engine_adapter:retry_storm:agy', 'engine_adapter', t0Ms + 1000)).toBe(true)
    expect(store.isInCooldown(scopeA, 'engine_adapter:retry_storm:agy', 'engine_adapter', t0Ms + 1000)).toBe(false)
  })
})
