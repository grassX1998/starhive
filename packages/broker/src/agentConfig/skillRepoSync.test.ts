import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it } from 'vitest'

import { isAllowedSkillRepoUrl, type SkillRepoSource } from '@starhive/protocol'

import { scanAgyDirectorySkills } from '../chat/adapters/agy/helpers.js'
import { redactUrlCredentials } from '../shared/redact.js'
import { createAgentConfigManager } from './manager.js'
import { syncSkillRepoFromGit } from './skillRepoSync.js'
import { WorkspaceAgentConfigService } from './workspaceSync.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'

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

describe('Broker skillRepoSync & Zero-Hub WorkspaceAgentConfigService integration', () => {
  it('syncs add/update/rename/delete from a bare git repo, preserves +x mode and renders to agy/.agents/skills', async () => {
    const sandbox = await makeTempDir('starhive-skill-repo-')
    const bareDir = join(sandbox, 'skills.git')
    const workDir = join(sandbox, 'work')
    const brokerRoot = join(sandbox, 'broker')
    const homeDir = join(sandbox, 'home')

    await mkdir(bareDir, { recursive: true })
    await mkdir(workDir, { recursive: true })
    await mkdir(homeDir, { recursive: true })

    await git(bareDir, ['init', '--bare', '--initial-branch=main'])
    await git(workDir, ['init', '--initial-branch=main'])
    await git(workDir, ['remote', 'add', 'origin', bareDir])

    // Commit 1: skills/cluster-ops (含多行 description: >-、可执行脚本 scripts/check.py、参考文档 references/guide.md)
    const skillDir = join(workDir, 'skills', 'cluster-ops')
    await mkdir(join(skillDir, 'scripts'), { recursive: true })
    await mkdir(join(skillDir, 'references'), { recursive: true })
    await writeFile(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: cluster-ops',
        'description: >-',
        '  Inspect cluster alerts: triage errors,',
        '  inspect nodes and collect logs.',
        '---',
        '',
        '# Cluster Ops',
        '',
        'Run `scripts/check.py` and consult `references/guide.md`.',
      ].join('\n'),
      'utf8',
    )
    const scriptPath = join(skillDir, 'scripts', 'check.py')
    await writeFile(scriptPath, '#!/usr/bin/env python3\nprint("ok")\n', 'utf8')
    await chmod(scriptPath, 0o755)
    await writeFile(join(skillDir, 'references', 'guide.md'), '# Guide\nDetails here.\n', 'utf8')

    await git(workDir, ['add', '.'])
    await git(workDir, ['commit', '-m', 'init cluster-ops'])
    await git(workDir, ['push', '-u', 'origin', 'main'])

    const source: SkillRepoSource = {
      id: 'ops-repo',
      name: 'Ops Skills',
      url: 'https://git.example.com/ops/skills.git',
      ref: 'main',
      subdir: 'skills',
      auth: { type: 'ssh' },
      defaultEngines: {
        claude: { enabled: true },
        codex: { enabled: true },
        opencode: { enabled: true },
        agy: { enabled: true },
      },
    }

    // 1. 直接验证 syncSkillRepoFromGit 扫描结果（通过测试专用选项放行本地 bare 仓库）
    const direct = await syncSkillRepoFromGit({
      cacheRoot: join(brokerRoot, 'state', 'skill-repos'),
      source: { ...source, url: bareDir },
      allowLocalFileProtocolForTest: true,
    })
    expect(direct.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(direct.skills).toHaveLength(1)
    expect(direct.skills[0]?.name).toBe('cluster-ops')
    expect(direct.skills[0]?.description).toBe(
      'Inspect cluster alerts: triage errors, inspect nodes and collect logs.',
    )
    const pyFile = direct.skills[0]?.files.find(f => f.path === 'scripts/check.py')
    const refFile = direct.skills[0]?.files.find(f => f.path === 'references/guide.md')
    expect(pyFile?.executable).toBe(true)
    expect(refFile?.executable).toBe(false)

    // 2. 通过 Zero-Hub WorkspaceAgentConfigService + AgentConfigManager 全链路同步与落盘
    const { runtime: workspace } = WorkspaceRuntime.initRoot({
      root: brokerRoot,
      label: 'root-host',
      deviceId: 'root-node',
      webPassphrase: 'test-passphrase-for-unit-test',
    })
    const fakeEngines = {
      statusOf: () => ({ status: 'missing' as const }),
      installed: () => null,
    }
    const agentConfigManager = createAgentConfigManager({
      root: brokerRoot,
      home: homeDir,
      engines: fakeEngines,
      requestBlob: async sha256 => {
        const buf = workspace.store.blobs.get(sha256)
        if (buf === undefined) throw new Error(`missing blob ${sha256}`)
        return { data: buf.toString('base64'), eof: true, totalSize: buf.byteLength }
      },
    })
    const wsAgentConfig = new WorkspaceAgentConfigService({
      workspace,
      agentConfigManager,
      skillRepoCacheRoot: join(brokerRoot, 'state', 'skill-repos'),
      syncSkillRepo: input =>
        syncSkillRepoFromGit({
          ...input,
          source: { ...input.source, url: bareDir },
          allowLocalFileProtocolForTest: true,
        }),
    })

    // 写入包含仓库源和手工 skill 的初始配置
    const initCfg = wsAgentConfig.getConfig()
    const putRes = await wsAgentConfig.put({
      rev: initCfg.rev,
      config: {
        ...initCfg,
        skills: [
          {
            id: 'manual-keep',
            name: 'manual-keep',
            description: 'Manual skill',
            body: 'keep me',
            files: [],
            engines: {
              claude: { enabled: true },
              codex: { enabled: true },
              opencode: { enabled: true },
            },
          },
        ],
        skillSources: [source],
      },
    })
    expect(putRes.ok).toBe(true)

    // 触发同步
    const syncRes1 = await wsAgentConfig.syncSkillSource('ops-repo')
    expect(syncRes1.ok).toBe(true)
    expect(syncRes1.changed).toBe(true)
    expect(syncRes1.added).toBe(1)

    // 验证 agy/.agents/skills 渲染结果与 +x 权限
    const rev1 = agentConfigManager.currentRev()!
    const agyDir1 = agentConfigManager.configDirFor(rev1, 'agy')
    const renderedSkillMd = await readFile(
      join(agyDir1, '.agents', 'skills', 'cluster-ops', 'SKILL.md'),
      'utf8',
    )
    expect(renderedSkillMd).toContain('name: "cluster-ops"')
    expect(renderedSkillMd).toContain(
      'description: "Inspect cluster alerts: triage errors, inspect nodes and collect logs."',
    )
    const renderedPyStat = await stat(
      join(agyDir1, '.agents', 'skills', 'cluster-ops', 'scripts', 'check.py'),
    )
    expect(renderedPyStat.mode & 0o111).toBe(0o111)
    const renderedGuide = await readFile(
      join(agyDir1, '.agents', 'skills', 'cluster-ops', 'references', 'guide.md'),
      'utf8',
    )
    expect(renderedGuide).toContain('Details here.')
    // 手工历史 skill 未开启 agy，不会静默下发给 agy
    await expect(
      stat(join(agyDir1, '.agents', 'skills', 'manual-keep', 'SKILL.md')),
    ).rejects.toThrow()

    // scanAgyDirectorySkills 能解析带冒号的双引号 frontmatter
    const scannedCatalog = await scanAgyDirectorySkills(agyDir1)
    const catalogEntry = scannedCatalog.find(s => s.name === 'cluster-ops')
    expect(catalogEntry?.description).toBe(
      'Inspect cluster alerts: triage errors, inspect nodes and collect logs.',
    )

    // 3. 再次同步无变更：rev 不递增
    const syncResNoop = await wsAgentConfig.syncSkillSource('ops-repo')
    expect(syncResNoop.ok).toBe(true)
    expect(syncResNoop.changed).toBe(false)
    expect(syncResNoop.rev).toBe(syncRes1.rev)

    // 4. 仓库中把 cluster-ops 重命名为 cluster-v2，验证自动清理旧 Skill 并保留手工 Skill
    await rm(skillDir, { recursive: true, force: true })
    const renamedDir = join(workDir, 'skills', 'cluster-v2')
    await mkdir(renamedDir, { recursive: true })
    await writeFile(
      join(renamedDir, 'SKILL.md'),
      '---\nname: cluster-v2\ndescription: Renamed skill\n---\n\n# V2\n',
      'utf8',
    )
    await git(workDir, ['add', '-A'])
    await git(workDir, ['commit', '-m', 'rename cluster-ops to cluster-v2'])
    await git(workDir, ['push', 'origin', 'main'])

    const syncRes2 = await wsAgentConfig.syncSkillSource('ops-repo')
    expect(syncRes2.ok).toBe(true)
    expect(syncRes2.changed).toBe(true)
    expect(syncRes2.added).toBe(1)
    expect(syncRes2.removed).toBe(1)

    const finalCfg = wsAgentConfig.getConfig()
    expect(finalCfg.skills.map(s => s.name).sort()).toEqual(['cluster-v2', 'manual-keep'])

    const rev2 = agentConfigManager.currentRev()!
    const agyDir2 = agentConfigManager.configDirFor(rev2, 'agy')
    await expect(
      stat(join(agyDir2, '.agents', 'skills', 'cluster-ops', 'SKILL.md')),
    ).rejects.toThrow()
    expect(
      await readFile(join(agyDir2, '.agents', 'skills', 'cluster-v2', 'SKILL.md'), 'utf8'),
    ).toContain('name: "cluster-v2"')
  })

  it('isAllowedSkillRepoUrl 拒绝 URL 内嵌明文凭据并保留 ssh://git@host', () => {
    expect(isAllowedSkillRepoUrl('https://github.com/org/skills.git')).toBe(true)
    expect(isAllowedSkillRepoUrl('ssh://git@github.com/org/skills.git')).toBe(true)
    expect(isAllowedSkillRepoUrl('https://user:token@github.com/org/skills.git')).toBe(false)
    expect(isAllowedSkillRepoUrl('https://ghp_secret@github.com/org/skills.git')).toBe(false)
    expect(isAllowedSkillRepoUrl('https://:@github.com/org/skills.git')).toBe(false)
    expect(isAllowedSkillRepoUrl('ssh://git:secret@github.com/org/skills.git')).toBe(false)
    expect(isAllowedSkillRepoUrl('ssh://git:@github.com/org/skills.git')).toBe(false)
    expect(
      redactUrlCredentials('fatal: unable to access https://alice:ghp_12345@github.com/org/repo.git'),
    ).toBe('fatal: unable to access https://***@github.com/org/repo.git')
  })
})
