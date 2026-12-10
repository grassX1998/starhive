import { lstat, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  AGY_GLOBAL_SKILLS_JSON,
  AGY_GLOBAL_SKILLS_OPT_IN_ENV,
  CURRENT_AGY_SKILLS_LINK,
  STARHIVE_AGY_SKILLS_JSON,
  isAgyGlobalSkillsOptInEnabled,
  syncAgyGlobalSkills,
} from './agyGlobalSkills.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-agy-global-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('isAgyGlobalSkillsOptInEnabled', () => {
  it.each([
    [undefined, false],
    ['', false],
    ['0', false],
    ['false', false],
    ['no', false],
    ['1', true],
    ['true', true],
    [' YES ', true],
    ['on', true],
  ])('parses %s -> %s', (value, expected) => {
    const env: NodeJS.ProcessEnv =
      value === undefined ? {} : { [AGY_GLOBAL_SKILLS_OPT_IN_ENV]: value }
    expect(isAgyGlobalSkillsOptInEnabled(env)).toBe(expected)
  })
})

describe('syncAgyGlobalSkills', () => {
  it('is disabled by default (opt-in): updates current-agy-skills symlink without touching ~/.gemini/config', async () => {
    const root = await makeTempDir()
    const stateDir = join(root, 'state', 'agent-config')
    const home = join(root, 'home')
    const rev1Skills = join(stateDir, '1', 'agy', '.agents', 'skills')
    await mkdir(rev1Skills, { recursive: true })

    await syncAgyGlobalSkills({ stateDir, rev: 1, home, agyEnabled: true })

    expect(await readlink(join(stateDir, CURRENT_AGY_SKILLS_LINK))).toBe(rev1Skills)
    await expect(lstat(join(home, '.gemini', 'config', STARHIVE_AGY_SKILLS_JSON))).rejects.toThrow()
    await expect(lstat(join(home, '.gemini', 'config', AGY_GLOBAL_SKILLS_JSON))).rejects.toThrow()
  })

  it('clears legacy starhive-skills.json entries and removes Starhive inherits when optIn is off', async () => {
    const root = await makeTempDir()
    const stateDir = join(root, 'state', 'agent-config')
    const home = join(root, 'home')
    const rev1Skills = join(stateDir, '1', 'agy', '.agents', 'skills')
    await mkdir(rev1Skills, { recursive: true })
    const geminiConfigDir = join(home, '.gemini', 'config')
    await mkdir(geminiConfigDir, { recursive: true })
    const userSkillsPath = join(geminiConfigDir, AGY_GLOBAL_SKILLS_JSON)
    const starhiveJsonPath = join(geminiConfigDir, STARHIVE_AGY_SKILLS_JSON)

    // 先以 optIn=true 模拟历史版本写入的全局配置
    await writeFile(
      userSkillsPath,
      JSON.stringify({
        inherits: [{ path: '/opt/shared/skills.json' }],
        entries: [{ path: '~/personal-skills' }],
        customFlag: true,
      }),
      'utf8',
    )
    await syncAgyGlobalSkills({ stateDir, rev: 1, home, agyEnabled: true, optIn: true })

    // 关闭 optIn：清空 starhive-skills.json 导出项并从 skills.json 中剔除 Starhive 继承，保留用户自有字段
    await syncAgyGlobalSkills({ stateDir, rev: 1, home, agyEnabled: true, optIn: false })

    expect(JSON.parse(await readFile(starhiveJsonPath, 'utf8'))).toEqual({ entries: [] })
    expect(JSON.parse(await readFile(userSkillsPath, 'utf8'))).toEqual({
      inherits: [{ path: '/opt/shared/skills.json' }],
      entries: [{ path: '~/personal-skills' }],
      customFlag: true,
    })

    // 若 skills.json 仅含 Starhive inherits，清理后移除空 inherits 字段且不破坏 JSON
    await writeFile(userSkillsPath, JSON.stringify({ inherits: [{ path: starhiveJsonPath }] }), 'utf8')
    await syncAgyGlobalSkills({ stateDir, rev: 1, home, agyEnabled: true })
    expect(JSON.parse(await readFile(userSkillsPath, 'utf8'))).toEqual({})
  })

  it('clears starhive-skills.json and preserves malformed skills.json when optIn is off', async () => {
    const root = await makeTempDir()
    const stateDir = join(root, 'state', 'agent-config')
    const home = join(root, 'home')
    await mkdir(join(stateDir, '1', 'agy', '.agents', 'skills'), { recursive: true })
    const geminiConfigDir = join(home, '.gemini', 'config')
    await mkdir(geminiConfigDir, { recursive: true })
    const starhiveJsonPath = join(geminiConfigDir, STARHIVE_AGY_SKILLS_JSON)
    const userSkillsPath = join(geminiConfigDir, AGY_GLOBAL_SKILLS_JSON)
    await writeFile(starhiveJsonPath, JSON.stringify({ entries: [{ path: '/old' }] }), 'utf8')
    const brokenContent = '{ "inherits": [ broken'
    await writeFile(userSkillsPath, brokenContent, 'utf8')

    const warn = vi.fn()
    await syncAgyGlobalSkills({
      stateDir,
      rev: 1,
      home,
      agyEnabled: true,
      optIn: false,
      logger: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() },
    })

    expect(JSON.parse(await readFile(starhiveJsonPath, 'utf8'))).toEqual({ entries: [] })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(await readFile(userSkillsPath, 'utf8')).toBe(brokenContent)
  })

  it('creates current-agy-skills symlink, writes starhive-skills.json with builtin excludes, and merges skills.json idempotently when optIn=true', async () => {
    const root = await makeTempDir()
    const stateDir = join(root, 'state', 'agent-config')
    const home = join(root, 'home')
    const rev1Skills = join(stateDir, '1', 'agy', '.agents', 'skills')
    await mkdir(rev1Skills, { recursive: true })

    await syncAgyGlobalSkills({ stateDir, rev: 1, home, agyEnabled: true, optIn: true })

    const linkTarget = await readlink(join(stateDir, CURRENT_AGY_SKILLS_LINK))
    expect(linkTarget).toBe(rev1Skills)

    const starhiveJsonPath = join(home, '.gemini', 'config', STARHIVE_AGY_SKILLS_JSON)
    const starhiveJson = JSON.parse(await readFile(starhiveJsonPath, 'utf8')) as {
      entries: Array<{ path: string; exclude: string[] }>
    }
    expect(starhiveJson.entries).toHaveLength(1)
    expect(starhiveJson.entries[0]?.path).toBe(join(stateDir, CURRENT_AGY_SKILLS_LINK))
    expect(starhiveJson.entries[0]?.exclude).toEqual(
      expect.arrayContaining([
        '^starhive-plan$',
        '^starhive-cross-task$',
        '^starhive-task-delivery$',
        '^starhive-prompt-slimming$',
        '^starhive-tailnet-ops$',
        '^starhive-node-governance$',
        '^starhive-agent-cron-config$',
        '^starhive-',
      ]),
    )

    const userSkillsPath = join(home, '.gemini', 'config', AGY_GLOBAL_SKILLS_JSON)
    const userJson1 = JSON.parse(await readFile(userSkillsPath, 'utf8')) as {
      inherits: Array<{ path: string }>
    }
    expect(userJson1).toEqual({ inherits: [{ path: starhiveJsonPath }] })

    // 切到 rev 2 再次调用：软链原子更新，skills.json 幂等不重复追加
    const rev2Skills = join(stateDir, '2', 'agy', '.agents', 'skills')
    await mkdir(rev2Skills, { recursive: true })
    await syncAgyGlobalSkills({ stateDir, rev: 2, home, agyEnabled: true, optIn: true })
    expect(await readlink(join(stateDir, CURRENT_AGY_SKILLS_LINK))).toBe(rev2Skills)
    const userJson2 = JSON.parse(await readFile(userSkillsPath, 'utf8')) as {
      inherits: Array<{ path: string }>
    }
    expect(userJson2.inherits).toHaveLength(1)
  })

  it('preserves existing user skills.json entries and inherits when optIn=true', async () => {
    const root = await makeTempDir()
    const stateDir = join(root, 'state', 'agent-config')
    const home = join(root, 'home')
    const revSkills = join(stateDir, '1', 'agy', '.agents', 'skills')
    await mkdir(revSkills, { recursive: true })
    const geminiConfigDir = join(home, '.gemini', 'config')
    await mkdir(geminiConfigDir, { recursive: true })

    const userSkillsPath = join(geminiConfigDir, AGY_GLOBAL_SKILLS_JSON)
    await writeFile(
      userSkillsPath,
      JSON.stringify(
        {
          inherits: [{ path: '/opt/shared/skills.json' }],
          entries: [{ path: '~/personal-skills' }],
          customFlag: true,
        },
        null,
        2,
      ),
      'utf8',
    )

    await syncAgyGlobalSkills({ stateDir, rev: 1, home, agyEnabled: true, optIn: true })

    const merged = JSON.parse(await readFile(userSkillsPath, 'utf8')) as {
      inherits: Array<{ path: string }>
      entries: Array<{ path: string }>
      customFlag: boolean
    }
    expect(merged.customFlag).toBe(true)
    expect(merged.entries).toEqual([{ path: '~/personal-skills' }])
    expect(merged.inherits).toEqual([
      { path: '/opt/shared/skills.json' },
      { path: join(geminiConfigDir, STARHIVE_AGY_SKILLS_JSON) },
    ])
  })

  it('writes empty entries when agy is disabled globally with optIn=true', async () => {
    const root = await makeTempDir()
    const stateDir = join(root, 'state', 'agent-config')
    const home = join(root, 'home')
    await mkdir(join(stateDir, '1', 'agy', '.agents', 'skills'), { recursive: true })

    await syncAgyGlobalSkills({ stateDir, rev: 1, home, agyEnabled: false, optIn: true })

    const starhiveJson = JSON.parse(
      await readFile(join(home, '.gemini', 'config', STARHIVE_AGY_SKILLS_JSON), 'utf8'),
    ) as { entries: unknown[] }
    expect(starhiveJson).toEqual({ entries: [] })
  })

  it('skips malformed user skills.json with warning and never overwrites it when optIn=true', async () => {
    const root = await makeTempDir()
    const stateDir = join(root, 'state', 'agent-config')
    const home = join(root, 'home')
    await mkdir(join(stateDir, '1', 'agy', '.agents', 'skills'), { recursive: true })
    const geminiConfigDir = join(home, '.gemini', 'config')
    await mkdir(geminiConfigDir, { recursive: true })

    const userSkillsPath = join(geminiConfigDir, AGY_GLOBAL_SKILLS_JSON)
    const brokenContent = '{ "entries": [ invalid json'
    await writeFile(userSkillsPath, brokenContent, 'utf8')

    const warn = vi.fn()
    await syncAgyGlobalSkills({
      stateDir,
      rev: 1,
      home,
      agyEnabled: true,
      optIn: true,
      logger: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() },
    })

    expect(warn).toHaveBeenCalledTimes(1)
    expect(await readFile(userSkillsPath, 'utf8')).toBe(brokenContent)
  })

  it('removes stale current-agy-skills symlink when target rev has no skills directory', async () => {
    const root = await makeTempDir()
    const stateDir = join(root, 'state', 'agent-config')
    const home = join(root, 'home')
    const rev1Skills = join(stateDir, '1', 'agy', '.agents', 'skills')
    await mkdir(rev1Skills, { recursive: true })

    await syncAgyGlobalSkills({ stateDir, rev: 1, home, agyEnabled: true, optIn: true })
    expect(await readlink(join(stateDir, CURRENT_AGY_SKILLS_LINK))).toBe(rev1Skills)

    // rev 2 未生成 .agents/skills 目录：应清理旧软链避免悬链，并清空 starhive-skills.json entries
    await syncAgyGlobalSkills({ stateDir, rev: 2, home, agyEnabled: true, optIn: true })
    await expect(lstat(join(stateDir, CURRENT_AGY_SKILLS_LINK))).rejects.toThrow()
    const starhiveJson = JSON.parse(
      await readFile(join(home, '.gemini', 'config', STARHIVE_AGY_SKILLS_JSON), 'utf8'),
    ) as { entries: unknown[] }
    expect(starhiveJson).toEqual({ entries: [] })
  })
})
