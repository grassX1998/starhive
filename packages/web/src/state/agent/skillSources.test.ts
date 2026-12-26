import type { AgentConfig, Skill } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { emptyAgentConfig } from './index'
import {
  isDeviceExclusiveSkillSource,
  withNewSkillSource,
  withoutSkillSource,
} from './skillSources'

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

describe('withNewSkillSource & isDeviceExclusiveSkillSource', () => {
  it('prefills devices and syncDeviceId when deviceId is provided and detects exclusive sources', () => {
    const base = emptyAgentConfig('2026-04-01T00:00:00.000Z')
    const globalAdded = withNewSkillSource(base)
    const globalSource = globalAdded.config.skillSources?.[0]
    expect(globalSource?.devices).toBeUndefined()
    expect(globalSource?.syncDeviceId).toBeUndefined()
    expect(globalSource?.defaultEngines.agy?.enabled).toBe(true)
    expect(isDeviceExclusiveSkillSource(globalSource!, 'dev-a')).toBe(false)

    const deviceAdded = withNewSkillSource(globalAdded.config, { deviceId: 'dev-a' })
    const exclusiveSource = deviceAdded.config.skillSources?.[1]
    expect(exclusiveSource?.devices).toEqual(['dev-a'])
    expect(exclusiveSource?.syncDeviceId).toBe('dev-a')
    expect(exclusiveSource?.defaultEngines).toEqual({
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
      dsh: { enabled: true },
      agy: { enabled: true },
      omo: { enabled: true },
    })
    expect(isDeviceExclusiveSkillSource(exclusiveSource!, 'dev-a')).toBe(true)
    expect(isDeviceExclusiveSkillSource(exclusiveSource!, 'dev-b')).toBe(false)
    expect(isDeviceExclusiveSkillSource({ devices: ['dev-a', 'dev-b'] }, 'dev-a')).toBe(false)
    expect(isDeviceExclusiveSkillSource({ devices: [] }, 'dev-a')).toBe(false)
  })
})
