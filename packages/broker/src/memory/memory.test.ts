import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BOT_MEMORY_BUNDLE_V2_MAX_BYTES,
  MEMORY_INDEX_MAX_BYTES,
  MEMORY_LAYER0_TOTAL_MAX_BYTES,
  MEMORY_TOPIC_MAX_BYTES,
  botMemorySnapshotSchema,
} from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import {
  HierarchicalMemoryStore,
  assertMemoryAccess,
  buildLayer0MemoryProjection,
  formatMemoryUri,
  isValidMemorySlug,
  mergeDeduplicatedLines,
  migrateLegacyMemoryOnce,
  parseMemoryUri,
  parseTopicDocument,
  projectMemoryHash,
  renderScopeIndexMd,
  safeBotMemoryDirName,
  serializeTopicDocument,
  type MemoryActor,
} from './index.js'

const tempRoots: string[] = []

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-memory-test-'))
  tempRoots.push(dir)
  return dir
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Memory paths, slug & permission matrix', () => {
  it.each([
    ['device-infra', true],
    ['ui-verify-2026', true],
    ['a1', true],
    ['../etc/passwd', false],
    ['foo/bar', false],
    ['foo\\bar', false],
    ['UpperCase', false],
    ['-leading-dash', false],
    ['a', false],
    ['', false],
  ])('validates memory slug "%s" -> %s', (slug, expected) => {
    expect(isValidMemorySlug(slug)).toBe(expected)
  })

  it('round-trips URIs across global, bot, and project scopes', () => {
    expect(parseMemoryUri(formatMemoryUri({ kind: 'global' }, 'device-infra'))).toEqual({
      scope: { kind: 'global' },
      slug: 'device-infra',
    })
    expect(parseMemoryUri(formatMemoryUri({ kind: 'bot', botId: 'bot:scn_a' }, 'ops-rules'), 'bot:scn_a')).toEqual({
      scope: { kind: 'bot', botId: 'bot:scn_a' },
      slug: 'ops-rules',
    })
    const projUri = formatMemoryUri({ kind: 'project', projectPath: '/workspace/starhive' }, 'architecture')
    expect(parseMemoryUri(projUri)).toEqual({
      scope: { kind: 'project', projectPath: '/workspace/starhive' },
      slug: 'architecture',
    })
    expect(() => parseMemoryUri('global/../secret')).toThrow()
    expect(() => parseMemoryUri('bot/rules')).toThrow()
  })

  it('enforces cross-scope read/write permission matrix', () => {
    const managed = ['/workspace/starhive', '/workspace/other']
    const deviceHost: MemoryActor = { kind: 'device_host', listManagedProjects: () => managed }
    const metaBot: MemoryActor = { kind: 'starhive', botId: 'bot:starhive', listManagedProjects: () => managed }
    const scenarioOpen: MemoryActor = {
      kind: 'scenario',
      botId: 'bot:scn_1',
      hostDeviceId: 'dev-1',
      botScope: { mode: 'scoped', projects: [{ deviceId: 'dev-1', projectPath: '/workspace/starhive' }] },
      listManagedProjects: () => managed,
    }
    const scenarioStrict: MemoryActor = {
      ...scenarioOpen,
      botScope: {
        mode: 'scoped',
        projects: [{ deviceId: 'dev-1', projectPath: '/workspace/starhive' }],
        enforceScope: true,
      },
    }

    // global: Device & Meta可读写，Scenario 仅只读
    expect(() => assertMemoryAccess(deviceHost, { kind: 'global' }, 'write')).not.toThrow()
    expect(() => assertMemoryAccess(metaBot, { kind: 'global' }, 'write')).not.toThrow()
    expect(() => assertMemoryAccess(scenarioOpen, { kind: 'global' }, 'read')).not.toThrow()
    expect(() => assertMemoryAccess(scenarioOpen, { kind: 'global' }, 'write')).toThrow(/只读/)

    // bot: 仅自身可访问，Device Host 禁止访问
    expect(() => assertMemoryAccess(deviceHost, { kind: 'bot', botId: 'bot:scn_1' }, 'read')).toThrow()
    expect(() => assertMemoryAccess(scenarioOpen, { kind: 'bot', botId: 'bot:scn_1' }, 'write')).not.toThrow()
    expect(() => assertMemoryAccess(scenarioOpen, { kind: 'bot', botId: 'bot:scn_2' }, 'read')).toThrow(/跨 Bot/)

    // project: 托管项目共享 + enforceScope 硬拦截
    expect(() => assertMemoryAccess(scenarioOpen, { kind: 'project', projectPath: '/workspace/other' }, 'write')).not.toThrow()
    expect(() => assertMemoryAccess(scenarioStrict, { kind: 'project', projectPath: '/workspace/starhive' }, 'write')).not.toThrow()
    expect(() => assertMemoryAccess(scenarioStrict, { kind: 'project', projectPath: '/workspace/other' }, 'read')).toThrow(/enforceScope/)
    expect(() => assertMemoryAccess(deviceHost, { kind: 'project', projectPath: '/not/managed' }, 'read')).toThrow(/白名单/)
  })
})

describe('Frontmatter & Index Renderer', () => {
  it('round-trips frontmatter with special YAML chars and enforces 4KB topic cap', () => {
    const serialized = serializeTopicDocument({
      title: 'UI 变更: Playwright "E2E" 规范',
      summary: '含冒号: 与 # 井号的摘要',
      origin: 'explicit',
      confidence: 0.95,
      updatedAt: '2026-12-15',
      ttlDays: 30,
      body: '- 第一条规则\n- 第二条规则',
    })
    const parsed = parseTopicDocument(serialized, 'ui-verify')
    expect(parsed.title).toBe('UI 变更: Playwright "E2E" 规范')
    expect(parsed.summary).toBe('含冒号: 与 # 井号的摘要')
    expect(parsed.origin).toBe('explicit')
    expect(parsed.confidence).toBe(0.95)
    expect(parsed.ttlDays).toBe(30)
    expect(parsed.body).toBe('- 第一条规则\n- 第二条规则')

    const oversized = serializeTopicDocument({
      title: '超长主题',
      summary: '摘要',
      origin: 'inferred',
      confidence: 0.8,
      updatedAt: '2026-12-15',
      ttlDays: null,
      body: '长文本内容。'.repeat(1000),
    })
    expect(Buffer.byteLength(oversized, 'utf8')).toBeLessThanOrEqual(MEMORY_TOPIC_MAX_BYTES)
  })

  it('renders deterministic INDEX.md within byte budget and folds overflow topics', () => {
    const topics = Array.from({ length: 18 }, (_, i) => ({
      slug: `topic-${String(i).padStart(2, '0')}`,
      title: `主题标题 ${i}`,
      summary: `这是第 ${i} 个架构与排障主题的一句话摘要，用于验证索引字节上限截断逻辑`,
      origin: i % 3 === 0 ? ('explicit' as const) : ('inferred' as const),
      confidence: 0.9,
      updatedAt: '2026-12-15',
      ttlDays: null,
      bytes: 512,
    }))

    const idxA = renderScopeIndexMd({ scopeKind: 'project', topics })
    const idxB = renderScopeIndexMd({ scopeKind: 'project', topics: [...topics].reverse() })
    expect(idxA).toBe(idxB)
    expect(Buffer.byteLength(idxA, 'utf8')).toBeLessThanOrEqual(MEMORY_INDEX_MAX_BYTES.project)
    expect(idxA).toContain('另有')

    const proj = buildLayer0MemoryProjection({
      globalIndexMd: '### 主题索引\n- `device-infra` — 设备环境: Linux + pnpm',
      botIndexMd: '### 主题索引\n- `release-runbook` — 发布手册: 先跑 verify',
      botKind: 'scenario',
      projects: [
        { projectPath: '/workspace/b', topicSlugs: ['z-rule', 'a-rule'], totalBytes: 2048 },
        { projectPath: '/workspace/a', topicSlugs: ['arch'], totalBytes: 512 },
      ],
    })
    expect(Buffer.byteLength(proj, 'utf8')).toBeLessThanOrEqual(MEMORY_LAYER0_TOTAL_MAX_BYTES)
    expect(proj.indexOf('project:/workspace/a')).toBeLessThan(proj.indexOf('project:/workspace/b'))
    expect(proj).toContain('a-rule, z-rule')
  })
})

describe('HierarchicalMemoryStore, BotMemoryBundleV2 & Legacy Migration', () => {
  it('shares project memory across device & bots, isolates bot memory, and keeps INDEX.md immutable on hits/notes', () => {
    const root = makeRoot()
    const now = () => new Date('2026-12-15T10:00:00.000Z')
    const store = new HierarchicalMemoryStore(root, { now })

    store.upsertTopic(
      { kind: 'project', projectPath: '/workspace/starhive' },
      {
        slug: 'build-test',
        title: '构建与验证',
        summary: '提交前必须运行 pnpm verify',
        origin: 'explicit',
        body: '- 使用 pnpm verify 全量验证',
      },
    )
    const indexBefore = store.readIndex({ kind: 'project', projectPath: '/workspace/starhive' })
    expect(indexBefore).toContain('build-test')

    // recordHit 与 appendInboxNote 绝不触碰 INDEX.md
    store.recordHit({ kind: 'project', projectPath: '/workspace/starhive' }, 'build-test', 'explicit')
    store.recordHit({ kind: 'project', projectPath: '/workspace/starhive' }, 'build-test', 'explicit')
    store.appendInboxNote(
      { kind: 'project', projectPath: '/workspace/starhive' },
      { content: '新的临时经验线索：CI 需要等待 3 分钟', explicit: true },
    )
    expect(store.readIndex({ kind: 'project', projectPath: '/workspace/starhive' })).toBe(indexBefore)
    expect(store.readStats({ kind: 'project', projectPath: '/workspace/starhive' })['build-test']?.hits).toBe(2)
    expect(store.readInboxEntries({ kind: 'project', projectPath: '/workspace/starhive' })).toHaveLength(1)

    // forgetByMatch 移入 .trash 并立即重建 INDEX.md
    const forgot = store.forgetByMatch(
      { kind: 'project', projectPath: '/workspace/starhive' },
      { keyword: 'pnpm verify' },
    )
    expect(forgot.trashedTopics).toEqual(['build-test'])
    expect(forgot.indexRebuilt).toBe(true)
    expect(store.readIndex({ kind: 'project', projectPath: '/workspace/starhive' })).toBe('')
    const trashDir = join(store.scopeDir({ kind: 'project', projectPath: '/workspace/starhive' }), '.dream', '.trash')
    expect(readdirSync(trashDir).some(f => f.startsWith('build-test.'))).toBe(true)
  })

  it('exports BotMemoryBundleV2 within 24KB and imports both v1 and v2 snapshots', () => {
    const root = makeRoot()
    const store = new HierarchicalMemoryStore(root)
    store.writeCoreRules({ kind: 'bot', botId: 'bot:scn_ops' }, ['永远先只读调研再改代码'])
    store.upsertTopic(
      { kind: 'bot', botId: 'bot:scn_ops' },
      {
        slug: 'runbook',
        title: '运维手册',
        summary: '发布与回滚步骤',
        origin: 'explicit',
        body: '- 先检查 health endpoint',
      },
    )
    const bundle = store.exportBotMemoryBundleV2('bot:scn_ops')
    expect(botMemorySnapshotSchema.parse(bundle).version).toBe(2)
    expect(Buffer.byteLength(JSON.stringify(bundle), 'utf8')).toBeLessThanOrEqual(BOT_MEMORY_BUNDLE_V2_MAX_BYTES)

    // 在新机器导入 v2
    const root2 = makeRoot()
    const store2 = new HierarchicalMemoryStore(root2)
    expect(store2.importBotMemorySnapshot('bot:scn_ops', bundle)).toBe(true)
    expect(store2.readCoreRules({ kind: 'bot', botId: 'bot:scn_ops' })).toEqual(['永远先只读调研再改代码'])
    expect(store2.readTopic({ kind: 'bot', botId: 'bot:scn_ops' }, 'runbook')?.body).toContain('health endpoint')
    // 已有本地记忆时不覆盖
    expect(store2.importBotMemorySnapshot('bot:scn_ops', bundle)).toBe(false)

    // 兼容导入 v1
    const v1 = botMemorySnapshotSchema.parse({
      version: 1,
      botId: 'bot:scn_legacy',
      memory: '- 旧版 Bot 偏好：优先中文汇报',
      updatedAt: 1700000000000,
    })
    expect(store2.importBotMemorySnapshot('bot:scn_legacy', v1)).toBe(true)
    expect(store2.readTopic({ kind: 'bot', botId: 'bot:scn_legacy' }, 'legacy-notes')?.body).toContain('优先中文汇报')
  })

  it('migrates legacy global, project, and dual-path bot memories idempotently with line deduplication', () => {
    const root = makeRoot()
    const projectPath = '/workspace/starhive'
    const botId = 'bot:scn_dual'
    const botDirName = safeBotMemoryDirName(botId)

    // 构造存量旧路径
    const legacyDeviceDir = join(root, 'state', 'host-agents', 'device-self')
    mkdirSync(join(legacyDeviceDir, 'projects'), { recursive: true })
    writeFileSync(join(legacyDeviceDir, 'memory.md'), '- 全局规则 1\n- 全局规则 2\n', 'utf8')
    writeFileSync(
      join(legacyDeviceDir, 'projects', `${projectMemoryHash(projectPath)}.memory.md`),
      '- 项目规则：单文件 <= 650 行\n',
      'utf8',
    )

    const legacyBotDir = join(root, 'state', 'bots', botDirName)
    mkdirSync(join(legacyBotDir, 'agent', 'device-self'), { recursive: true })
    writeFileSync(join(legacyBotDir, 'meta.json'), JSON.stringify({ botId, lastSeq: 1, lastInteractionAt: 1, updatedAt: 1 }))
    writeFileSync(join(legacyBotDir, 'memory.md'), '- 共享规则 A\n- 仅主路径规则 B\n', 'utf8')
    writeFileSync(join(legacyBotDir, 'agent', 'device-self', 'memory.md'), '- 共享规则 A\n- 仅运行态路径规则 C\n', 'utf8')

    const syncedBundles: string[] = []
    const first = migrateLegacyMemoryOnce({
      brokerRoot: root,
      managedProjects: [projectPath],
      readBotNs2Snapshot: id =>
        id === botId
          ? { version: 1, botId, memory: '- 共享规则 A\n- 仅 NS2 快照规则 D', updatedAt: 100 }
          : undefined,
      onBotMigrated: id => syncedBundles.push(id),
    })

    expect(first.skipped).toBe(false)
    expect(first.globalMigrated).toBe(true)
    expect(first.projectsMigrated).toBe(1)
    expect(first.botsMigrated).toBe(1)
    expect(syncedBundles).toEqual([botId])

    const store = new HierarchicalMemoryStore(root)
    expect(store.readTopic({ kind: 'global' }, 'legacy-notes')?.body).toContain('全局规则 1')
    expect(store.readTopic({ kind: 'project', projectPath }, 'legacy-notes')?.body).toContain('650 行')
    const botBody = store.readTopic({ kind: 'bot', botId }, 'legacy-notes')?.body ?? ''
    expect(botBody.match(/共享规则 A/g)).toHaveLength(1)
    expect(botBody).toContain('仅主路径规则 B')
    expect(botBody).toContain('仅运行态路径规则 C')
    expect(botBody).toContain('仅 NS2 快照规则 D')

    // 原文件已改名 .migrated.bak
    expect(existsSync(join(legacyDeviceDir, 'memory.md'))).toBe(false)
    expect(existsSync(join(legacyDeviceDir, 'memory.md.migrated.bak'))).toBe(true)
    expect(existsSync(join(legacyBotDir, 'memory.md.migrated.bak'))).toBe(true)
    expect(existsSync(join(legacyBotDir, 'agent', 'device-self', 'memory.md.migrated.bak'))).toBe(true)

    // 二次运行幂等跳过
    const second = migrateLegacyMemoryOnce({ brokerRoot: root, managedProjects: [projectPath] })
    expect(second.skipped).toBe(true)
    expect(mergeDeduplicatedLines(['a\nb', 'b\nc'])).toBe('a\nb\n\nc')
  })
})
