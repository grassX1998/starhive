import type { AgentConfig, Skill } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { emptyAgentConfig } from './index'
import { withoutSkillSource } from './skillSources'

function makeSkill(id: string, sourceId?: string): Skill {
  return {
    id,
    name: id,
    description: `desc ${id}`,
    body: `body ${id}`,
    files: [],
    engines: {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
      agy: { enabled: true },
    },
    ...(sourceId !== undefined ? { source: { sourceId, relDir: id } } : {}),
  }
}

describe('withoutSkillSource', () => {
  it('removes source, owned skills, and their deviceOverrides while preserving manual and other-source skills', () => {
    const base: AgentConfig = {
      ...emptyAgentConfig('2026-01-01T00:00:00.000Z'),
      skillSources: [
        {
          id: 'repo-a',
          name: 'Repo A',
          url: 'https://git.example.com/a/skills.git',
          defaultEngines: {
            claude: { enabled: true },
            codex: { enabled: true },
            opencode: { enabled: true },
            agy: { enabled: true },
          },
        },
        {
          id: 'repo-b',
          name: 'Repo B',
          url: 'https://git.example.com/b/skills.git',
          defaultEngines: {
            claude: { enabled: true },
            codex: { enabled: true },
            opencode: { enabled: true },
            agy: { enabled: true },
          },
        },
      ],
      skills: [
        makeSkill('manual-1'),
        makeSkill('repo-a-skill-1', 'repo-a'),
        makeSkill('repo-a-skill-2', 'repo-a'),
        makeSkill('repo-b-skill-1', 'repo-b'),
      ],
      deviceOverrides: {
        'dev-1': {
          'skill:repo-a-skill-1': { mode: 'off' },
          'skill:manual-1': { mode: 'off' },
        },
        'dev-2': {
          'skill:repo-a-skill-2': { mode: 'off' },
        },
      },
    }

    const next = withoutSkillSource(base, 'repo-a')
    expect(next.skillSources?.map(s => s.id)).toEqual(['repo-b'])
    expect(next.skills.map(s => s.id)).toEqual(['manual-1', 'repo-b-skill-1'])
    expect(next.deviceOverrides['dev-1']).toEqual({ 'skill:manual-1': { mode: 'off' } })
    expect(next.deviceOverrides['dev-2']).toBeUndefined()

    const afterRemoveAll = withoutSkillSource(next, 'repo-b')
    expect(afterRemoveAll.skillSources).toBeUndefined()
    expect(afterRemoveAll.skills.map(s => s.id)).toEqual(['manual-1'])
  })
})
