import { describe, expect, it } from 'vitest'

import {
  BROKER_FEATURES,
  agentConfigSchema,
  collectSkillSourceSecretRefs,
  hasAgentConfigV5,
  mergeSkillRepoSyncResult,
  metaString,
  parseFrontmatter,
  preserveAgentConfigV5OnLegacyPut,
  projectAgentConfigWithoutV5,
  projectEffectiveAgentConfigWithoutV5,
  recordSkillRepoSyncError,
  resolveAgentConfig,
  yamlQuotedString,
  type AgentConfig,
  type SkillRepoSource,
} from './index.js'

function baseConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    rev: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    model: {
      name: 'default',
      baseUrl: 'https://api.example.com',
      keySecret: { secretId: 'model' },
      defaultModels: { claude: 'main' },
    },
    instructions: { text: '' },
    skills: [],
    mcp: [],
    agents: [],
    engines: {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
    },
    deviceOverrides: {},
    ...overrides,
  }
}

function sampleSource(overrides: Partial<SkillRepoSource> = {}): SkillRepoSource {
  return {
    id: 'team-skills',
    name: 'Team Skills',
    url: 'git@git.example.com:team/skills.git',
    ref: 'main',
    subdir: 'skills',
    auth: { type: 'ssh' },
    defaultEngines: {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
      agy: { enabled: true },
    },
    ...overrides,
  }
}

describe('frontmatter parser & yaml quoting', () => {
  it('parses folded and literal multi-line YAML block scalars', () => {
    const markdown = [
      '---',
      'name: cluster-diag',
      'description: >-',
      '  Diagnose cluster health: inspect pods,',
      '  logs and alerts.',
      'notes: |-',
      '  line one',
      '  line two',
      '---',
      '',
      '# Body',
    ].join('\n')

    const parsed = parseFrontmatter(markdown)
    expect(metaString(parsed.meta, 'name')).toBe('cluster-diag')
    expect(metaString(parsed.meta, 'description')).toBe(
      'Diagnose cluster health: inspect pods, logs and alerts.',
    )
    expect(metaString(parsed.meta, 'notes')).toBe('line one\nline two')
    expect(parsed.body).toBe('\n# Body')
  })

  it('round-trips special characters with yamlQuotedString', () => {
    const raw = 'Use when: analyzing "prod" #alerts\nwith multi-line details'
    const doc = `---\nname: ${yamlQuotedString('my-skill')}\ndescription: ${yamlQuotedString(raw)}\n---\n\nbody\n`
    const parsed = parseFrontmatter(doc)
    expect(metaString(parsed.meta, 'name')).toBe('my-skill')
    expect(metaString(parsed.meta, 'description')).toBe(raw)
  })
})

describe('agentConfig.v5 skill sources & merge logic', () => {
  it('negotiates agentConfig.v5 and validates skillSources schema', () => {
    expect(BROKER_FEATURES).toContain('agentConfig.v5')
    expect(hasAgentConfigV5(['agentConfig.v5'])).toBe(true)
    expect(hasAgentConfigV5(['agentConfig.v4'])).toBe(false)

    const cfg = baseConfig({
      skillSources: [
        sampleSource({
          auth: { type: 'token', secret: { secretId: 'skill-source.team-skills.token' } },
          autoSyncIntervalMin: 30,
        }),
      ],
    })
    expect(agentConfigSchema.safeParse(cfg).success).toBe(true)
    expect(collectSkillSourceSecretRefs(cfg)).toEqual(['skill-source.team-skills.token'])
  })

  it('adds, updates (preserving engines), renames, removes, and avoids no-op rev bumps', () => {
    const manualSkill = {
      id: 'manual-1',
      name: 'commit-zh',
      description: 'Manual commit helper',
      body: 'manual body',
      files: [],
      engines: {
        claude: { enabled: true },
        codex: { enabled: true },
        opencode: { enabled: true },
      },
    }
    const cfg0 = baseConfig({
      skills: [manualSkill],
      skillSources: [sampleSource()],
    })

    // 1. 首次同步：新增 2 个 Skill
    const sync1 = mergeSkillRepoSyncResult(
      cfg0,
      'team-skills',
      [
        {
          relDir: 'cluster-old',
          name: 'cluster-old',
          description: 'Old cluster helper',
          body: 'v1 body',
          files: [
            {
              path: 'scripts/run.py',
              size: 100,
              sha256: 'a'.repeat(64),
              executable: true,
            },
          ],
        },
        {
          relDir: 'doc-lint',
          name: 'doc-lint',
          description: 'Doc linter',
          body: 'lint body',
          files: [],
        },
      ],
      { commit: '1111111111111111111111111111111111111111', syncedAt: '2026-01-02T00:00:00.000Z' },
    )
    expect(sync1.ok).toBe(true)
    if (!sync1.ok) throw new Error('expected ok')
    expect(sync1.changed).toBe(true)
    expect(sync1.added).toBe(2)
    expect(sync1.updated).toBe(0)
    expect(sync1.removed).toBe(0)
    expect(sync1.nextConfig.skills).toHaveLength(3)
    const oldSkill = sync1.nextConfig.skills.find(s => s.name === 'cluster-old')!
    expect(oldSkill.engines.agy?.enabled).toBe(true)
    expect(oldSkill.source).toEqual({
      sourceId: 'team-skills',
      relDir: 'cluster-old',
      commit: '1111111111111111111111111111111111111111',
    })

    // 2. 相同 commit 相同内容再同步：changed=false（避免无意义的空 rev 递增）
    const syncNoop = mergeSkillRepoSyncResult(
      sync1.nextConfig,
      'team-skills',
      [
        {
          relDir: 'cluster-old',
          name: 'cluster-old',
          description: 'Old cluster helper',
          body: 'v1 body',
          files: [
            {
              path: 'scripts/run.py',
              size: 100,
              sha256: 'a'.repeat(64),
              executable: true,
            },
          ],
        },
        {
          relDir: 'doc-lint',
          name: 'doc-lint',
          description: 'Doc linter',
          body: 'lint body',
          files: [],
        },
      ],
      { commit: '1111111111111111111111111111111111111111', syncedAt: '2026-01-02T01:00:00.000Z' },
    )
    expect(syncNoop.ok).toBe(true)
    if (!syncNoop.ok) throw new Error('expected ok')
    expect(syncNoop.changed).toBe(false)

    // 3. 用户关闭了 doc-lint 在 codex 的开关，并给 cluster-old 添加设备覆盖
    const docSkill = sync1.nextConfig.skills.find(s => s.name === 'doc-lint')!
    const customized: AgentConfig = {
      ...sync1.nextConfig,
      skills: sync1.nextConfig.skills.map(s =>
        s.id === docSkill.id
          ? {
              ...s,
              engines: { ...s.engines, codex: { enabled: false }, agy: { enabled: true } },
            }
          : s,
      ),
      deviceOverrides: {
        'dev-1': {
          [`skill:${oldSkill.id}`]: { mode: 'off' },
          [`skill:${docSkill.id}`]: { mode: 'off' },
        },
      },
    }

    // 4. 仓库更新：doc-lint 修改正文，cluster-old 重命名为 cluster-new（旧目录移除）
    const sync2 = mergeSkillRepoSyncResult(
      customized,
      'team-skills',
      [
        {
          relDir: 'cluster-new',
          name: 'cluster-new',
          description: 'Renamed cluster helper',
          body: 'v2 renamed',
          files: [],
        },
        {
          relDir: 'doc-lint',
          name: 'doc-lint',
          description: 'Doc linter v2',
          body: 'lint body v2',
          files: [],
        },
      ],
      { commit: '2222222222222222222222222222222222222222', syncedAt: '2026-01-03T00:00:00.000Z' },
    )
    expect(sync2.ok).toBe(true)
    if (!sync2.ok) throw new Error('expected ok')
    expect(sync2.changed).toBe(true)
    expect(sync2.added).toBe(1)
    expect(sync2.updated).toBe(1)
    expect(sync2.removed).toBe(1)

    // 手工 skill 完整保留
    expect(sync2.nextConfig.skills.some(s => s.id === 'manual-1')).toBe(true)
    // 旧的 cluster-old 已被清理且其设备覆盖也已清理
    expect(sync2.nextConfig.skills.some(s => s.name === 'cluster-old')).toBe(false)
    expect(sync2.nextConfig.deviceOverrides['dev-1']?.[`skill:${oldSkill.id}`]).toBeUndefined()
    // 保留 doc-lint 的设备覆盖与用户自定义 engines 开关
    expect(sync2.nextConfig.deviceOverrides['dev-1']?.[`skill:${docSkill.id}`]).toEqual({
      mode: 'off',
    })
    const updatedDoc = sync2.nextConfig.skills.find(s => s.id === docSkill.id)!
    expect(updatedDoc.body).toBe('lint body v2')
    expect(updatedDoc.engines.codex.enabled).toBe(false)
    expect(updatedDoc.engines.agy?.enabled).toBe(true)
  })

  it('rejects overwriting an existing manual skill with the same name', () => {
    const cfg = baseConfig({
      skills: [
        {
          id: 'manual-commit',
          name: 'commit-zh',
          description: 'Manual',
          body: 'manual',
          files: [],
          engines: {
            claude: { enabled: true },
            codex: { enabled: true },
            opencode: { enabled: true },
          },
        },
      ],
      skillSources: [sampleSource()],
    })
    const res = mergeSkillRepoSyncResult(
      cfg,
      'team-skills',
      [{ relDir: 'commit-zh', name: 'commit-zh', description: 'From repo', body: 'x', files: [] }],
      { commit: '3333333333333333333333333333333333333333', syncedAt: '2026-01-03T00:00:00.000Z' },
    )
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toContain('commit-zh')
  })

  it('records sync error idempotently without bumping when error message is unchanged', () => {
    const cfg = baseConfig({ skillSources: [sampleSource()] })
    const r1 = recordSkillRepoSyncError(cfg, 'team-skills', 'auth failed', '2026-01-04T00:00:00.000Z')
    expect(r1.changed).toBe(true)
    expect(r1.nextConfig.skillSources?.[0]?.lastSync?.error).toBe('auth failed')

    const r2 = recordSkillRepoSyncError(
      r1.nextConfig,
      'team-skills',
      'auth failed',
      '2026-01-04T01:00:00.000Z',
    )
    expect(r2.changed).toBe(false)
  })

  it('projects and preserves agentConfig.v5 fields for legacy clients and brokers', () => {
    const full = baseConfig({
      skillSources: [sampleSource()],
      skills: [
        {
          id: 'repo-team-skills-demo',
          name: 'demo',
          description: 'desc',
          body: 'body',
          files: [],
          engines: {
            claude: { enabled: true },
            codex: { enabled: true },
            opencode: { enabled: true },
            agy: { enabled: true },
          },
          source: { sourceId: 'team-skills', relDir: 'demo', commit: 'abc12345' },
        },
      ],
    })

    const projectedWeb = projectAgentConfigWithoutV5(full)
    expect(projectedWeb.skillSources).toBeUndefined()
    expect(projectedWeb.skills[0]?.source).toBeUndefined()

    const preserved = preserveAgentConfigV5OnLegacyPut(projectedWeb, full)
    expect(preserved.skillSources).toEqual(full.skillSources)
    expect(preserved.skills[0]?.source).toEqual(full.skills[0]?.source)

    const effective = resolveAgentConfig(full, 'dev-1')
    expect(effective.skills[0]?.source).toEqual(full.skills[0]?.source)
    const projectedBroker = projectEffectiveAgentConfigWithoutV5(effective)
    expect(projectedBroker.skills[0]?.source).toBeUndefined()
  })
})
