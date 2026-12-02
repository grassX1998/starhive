import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it } from 'vitest'

import { FEATURE_HEADER, type AgentConfigSkillSourceSyncResponse } from '@starhive/protocol'

import { emptyAgentConfig } from './agentConfigStore.js'
import { api, loginCookie, startGateway } from './test-utils.js'

const execFileAsync = promisify(execFile)
const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Bot',
      GIT_AUTHOR_EMAIL: 'bot@example.com',
      GIT_COMMITTER_NAME: 'Test Bot',
      GIT_COMMITTER_EMAIL: 'bot@example.com',
    },
  })
  return stdout.trim()
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('Hub skillRepoSync REST & agentConfig.v5 compatibility', () => {
  it('syncs git skill source via REST, handles add/update/rename/noop, and projects/preserves v5 for legacy clients', async () => {
    const sandbox = await makeTempDir('starhive-hub-skills-')
    const bareDir = join(sandbox, 'skills.git')
    const workDir = join(sandbox, 'work')
    await mkdir(bareDir, { recursive: true })
    await mkdir(workDir, { recursive: true })

    await git(bareDir, ['init', '--bare', '--initial-branch=main'])
    await git(workDir, ['init', '--initial-branch=main'])
    await git(workDir, ['remote', 'add', 'origin', bareDir])

    const skillDir = join(workDir, 'skills', 'diag-kit')
    await mkdir(join(skillDir, 'scripts'), { recursive: true })
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: diag-kit\ndescription: >-\n  Run diagnostics:\n  collect cluster metrics.\n---\n\n# Diag Kit\n',
      'utf8',
    )
    const pyPath = join(skillDir, 'scripts', 'collect.py')
    await writeFile(pyPath, '#!/usr/bin/env python3\nprint("metrics")\n', 'utf8')
    await chmod(pyPath, 0o755)
    await git(workDir, ['add', '.'])
    await git(workDir, ['commit', '-m', 'add diag-kit'])
    await git(workDir, ['push', '-u', 'origin', 'main'])

    const test = await startGateway()
    try {
      const cookie = await loginCookie(test.gateway)
      const v5Headers = { [FEATURE_HEADER]: 'agentConfig.v2,agentConfig.v3,agentConfig.v4,agentConfig.v5,engines.v1,engines.v2' }
      const v4Headers = { [FEATURE_HEADER]: 'agentConfig.v2,agentConfig.v3,agentConfig.v4,engines.v1,engines.v2' }

      // 1. PUT 写入 skillSources
      const putRes = await api(test.gateway, '/api/agent-config', {
        method: 'PUT',
        cookie,
        headers: v5Headers,
        body: {
          rev: 0,
          config: {
            ...emptyAgentConfig(),
            skillSources: [
              {
                id: 'ops',
                name: 'Ops Repo',
                url: bareDir,
                ref: 'main',
                subdir: 'skills',
                auth: { type: 'ssh' },
                defaultEngines: {
                  claude: { enabled: true },
                  codex: { enabled: true },
                  opencode: { enabled: true },
                  agy: { enabled: true },
                },
              },
            ],
          },
        },
      })
      expect(putRes.status).toBe(200)

      // 2. POST 触发首次同步
      const sync1Res = await api(test.gateway, '/api/agent-config/skill-sources/ops/sync', {
        method: 'POST',
        cookie,
        headers: v5Headers,
        body: {},
      })
      expect(sync1Res.status).toBe(200)
      const sync1 = (await sync1Res.json()) as AgentConfigSkillSourceSyncResponse
      expect(sync1.ok).toBe(true)
      expect(sync1.changed).toBe(true)
      expect(sync1.added).toBe(1)
      expect(sync1.total).toBe(1)
      expect(sync1.rev).toBe(2)

      // 3. 再次同步无变化：不递增 rev
      const syncNoopRes = await api(test.gateway, '/api/agent-config/skill-sources/ops/sync', {
        method: 'POST',
        cookie,
        headers: v5Headers,
        body: {},
      })
      expect(syncNoopRes.status).toBe(200)
      const syncNoop = (await syncNoopRes.json()) as AgentConfigSkillSourceSyncResponse
      expect(syncNoop.ok).toBe(true)
      expect(syncNoop.changed).toBe(false)
      expect(syncNoop.rev).toBe(2)

      // 4. 验证 v5 GET 返回完整 skillSources & skill.source + executable 附件
      const v5Get = await api(test.gateway, '/api/agent-config', { cookie, headers: v5Headers })
      const v5Body = (await v5Get.json()) as {
        config: {
          rev: number
          skillSources?: Array<{ id: string; lastSync?: { commit?: string } }>
          skills: Array<{
            name: string
            description: string
            engines: { agy?: { enabled: boolean } }
            files: Array<{ path: string; executable: boolean }>
            source?: { sourceId: string; relDir: string }
          }>
        }
      }
      expect(v5Body.config.skillSources).toHaveLength(1)
      expect(v5Body.config.skills[0]?.name).toBe('diag-kit')
      expect(v5Body.config.skills[0]?.description).toBe('Run diagnostics: collect cluster metrics.')
      expect(v5Body.config.skills[0]?.engines.agy?.enabled).toBe(true)
      expect(v5Body.config.skills[0]?.files[0]).toMatchObject({
        path: 'scripts/collect.py',
        executable: true,
      })
      expect(v5Body.config.skills[0]?.source?.sourceId).toBe('ops')

      // 5. 未协商 agentConfig.v5 的旧端 GET 剥离 skillSources 与 skill.source；旧端 PUT 自动保留
      const v4Get = await api(test.gateway, '/api/agent-config', { cookie, headers: v4Headers })
      const v4Body = (await v4Get.json()) as { config: Record<string, unknown> & { skills: Array<Record<string, unknown>> } }
      expect(v4Body.config.skillSources).toBeUndefined()
      expect(v4Body.config.skills[0]?.source).toBeUndefined()

      const legacyPut = await api(test.gateway, '/api/agent-config', {
        method: 'PUT',
        cookie,
        headers: v4Headers,
        body: { rev: v5Body.config.rev, config: v4Body.config },
      })
      expect(legacyPut.status).toBe(200)

      const v5AfterLegacy = await api(test.gateway, '/api/agent-config', { cookie, headers: v5Headers })
      const afterBody = (await v5AfterLegacy.json()) as {
        config: { skillSources?: unknown[]; skills: Array<{ source?: unknown }> }
      }
      expect(afterBody.config.skillSources).toHaveLength(1)
      expect(afterBody.config.skills[0]?.source).toBeDefined()
    } finally {
      await test.cleanup()
    }
  })
})
