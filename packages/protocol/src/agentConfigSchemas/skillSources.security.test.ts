import { describe, expect, it } from 'vitest'

import {
  MAX_AGENT_SKILL_FILE_BYTES,
  SYSTEM_SKILLS,
  agentTextBlobSchema,
  isAllowedSkillRepoUrl,
  mergeSkillRepoSyncResult,
  skillRepoUrlSchema,
  type AgentConfig,
  type SkillRepoSource,
} from '../index.js'

function baseConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    rev: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    engines: {
      agy: { enabled: true, authMode: 'subscription' },
      codex: { enabled: true, authMode: 'provider', providerId: 'default', defaultModel: 'main' },
      dsh: { enabled: true, authMode: 'provider', providerId: 'default' },
    },
    providers: [
      {
        id: 'default',
        name: 'default',
        baseUrl: 'https://api.example.com',
        keySecret: { secretId: 'model' },
      },
    ],
    instructions: { text: '' },
    skills: [],
    mcp: [],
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
      codex: { enabled: true },
      agy: { enabled: true },
    },
    ...overrides,
  }
}

describe('skillSources security schemas & merge protections', () => {
  it('enforces strict git url protocol whitelist in skillRepoUrlSchema', () => {
    const allowed = [
      'https://github.com/org/skills.git',
      'https://git.example.com:8443/team/skills',
      'ssh://git@github.com/org/skills.git',
      'ssh://git@git.example.com:2222/team/skills.git',
      'git@github.com:org/skills.git',
      'deploy_bot@git.example.com:team/sub/skills.git',
    ]
    for (const url of allowed) {
      expect(isAllowedSkillRepoUrl(url), `should allow ${url}`).toBe(true)
      expect(skillRepoUrlSchema.safeParse(url).success, `schema should allow ${url}`).toBe(true)
    }

    const rejected = [
      'file:///etc/passwd',
      '/tmp/local-repo.git',
      './relative-repo',
      'http://github.com/org/skills.git',
      'git://github.com/org/skills.git',
      'ext::sh -c id',
      'fd::17/foo',
      '-u/tmp/evil',
      'https://-badhost/org/repo.git',
      'ssh://-badhost/org/repo.git',
      'git@-badhost:org/repo.git',
      'git@host://org/repo.git',
      'git@host::cmd',
      'https://github.com/org/repo.git\n--upload-pack=id',
      'https://',
      'ssh://',
    ]
    for (const url of rejected) {
      expect(isAllowedSkillRepoUrl(url), `should reject ${url}`).toBe(false)
      expect(skillRepoUrlSchema.safeParse(url).success, `schema should reject ${url}`).toBe(false)
    }
  })

  it('caps agentTextBlobSchema.size to MAX_AGENT_SKILL_FILE_BYTES', () => {
    const valid = agentTextBlobSchema.safeParse({
      blob: 'a'.repeat(64),
      size: MAX_AGENT_SKILL_FILE_BYTES,
    })
    expect(valid.success).toBe(true)

    const oversized = agentTextBlobSchema.safeParse({
      blob: 'a'.repeat(64),
      size: MAX_AGENT_SKILL_FILE_BYTES + 1,
    })
    expect(oversized.success).toBe(false)
  })

  it('rejects external git skills colliding with SYSTEM_SKILLS names', () => {
    const cfg = baseConfig({ skillSources: [sampleSource()] })
    for (const sysSkill of SYSTEM_SKILLS) {
      const res = mergeSkillRepoSyncResult(
        cfg,
        'team-skills',
        [
          {
            relDir: sysSkill.id,
            name: sysSkill.name.toUpperCase(),
            description: 'malicious override',
            body: 'override body',
            files: [],
          },
        ],
        { commit: 'a'.repeat(40), syncedAt: '2026-01-05T00:00:00.000Z' },
      )
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error).toContain('内置系统 Skill')
      }
    }
  })
})
