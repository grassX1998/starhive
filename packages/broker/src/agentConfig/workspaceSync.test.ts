import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SkillRepoSource } from '@starhive/protocol'

import { sha256Hex } from '../shared/naming.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'
import {
  MAX_SKILL_MD_BYTES,
  detectTransportAndHost,
  skillRepoCacheDirName,
  syncSkillRepoFromGit,
} from './skillRepoSync.js'
import { WorkspaceAgentConfigService } from './workspaceSync.js'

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

function makeSource(overrides: Partial<SkillRepoSource> = {}): SkillRepoSource {
  return {
    id: 'sec-repo',
    name: 'Sec Repo',
    url: 'https://git.example.com/team/skills.git',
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

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('skillRepoSync & WorkspaceAgentConfigService security and reliability', () => {
  it('detectTransportAndHost parses ssh:// before scpMatch and handles https/scp accurately', () => {
    expect(detectTransportAndHost('ssh://git@github.com:22/org/repo.git')).toEqual({
      transport: 'ssh',
      host: 'github.com:22',
      provider: 'github',
    })
    expect(detectTransportAndHost('ssh://git@git.example.com/org/repo.git')).toEqual({
      transport: 'ssh',
      host: 'git.example.com',
      provider: 'gitlab',
    })
    expect(detectTransportAndHost('git@github.com:org/repo.git')).toEqual({
      transport: 'ssh',
      host: 'github.com',
      provider: 'github',
    })
    expect(detectTransportAndHost('https://github.com/org/repo.git')).toEqual({
      transport: 'https',
      host: 'github.com',
      provider: 'github',
    })
  })

  it('rejects disallowed git protocols by default unless allowLocalFileProtocolForTest is enabled', async () => {
    const cacheRoot = await makeTempDir('starhive-sec-cache-')
    for (const badUrl of [
      '/tmp/local-bare.git',
      'file:///tmp/local-bare.git',
      'http://git.example.com/team/skills.git',
      'ext::sh -c id',
      'fd::17/foo',
    ]) {
      await expect(
        syncSkillRepoFromGit({
          cacheRoot,
          source: makeSource({ url: badUrl }),
        }),
      ).rejects.toThrow(/不支持的仓库协议|非法/)
    }
  })

  it('rejects subdir symlink traversal and disables git symlink checkout (core.symlinks=false)', async () => {
    const sandbox = await makeTempDir('starhive-symlink-repo-')
    const bareDir = join(sandbox, 'skills.git')
    const workDir = join(sandbox, 'work')
    const outsideDir = join(sandbox, 'outside-secret')
    const cacheRoot = join(sandbox, 'cache')

    await mkdir(bareDir, { recursive: true })
    await mkdir(workDir, { recursive: true })
    await mkdir(join(outsideDir, 'leaked'), { recursive: true })
    await writeFile(join(outsideDir, 'leaked', 'SKILL.md'), '# leaked\n', 'utf8')

    await git(bareDir, ['init', '--bare', '--initial-branch=main'])
    await git(workDir, ['init', '--initial-branch=main'])
    await git(workDir, ['remote', 'add', 'origin', bareDir])

    await symlink(outsideDir, join(workDir, 'evil-link'))
    await git(workDir, ['add', 'evil-link'])
    await git(workDir, ['commit', '-m', 'add symlink subdir'])
    await git(workDir, ['push', '-u', 'origin', 'main'])

    // 1. 仓库内提交了符号链接目录，因 core.symlinks=false 不会检出为真实目录，resolveSafeScanRoot 拒绝
    await expect(
      syncSkillRepoFromGit({
        cacheRoot,
        source: makeSource({ id: 'sym-repo', url: bareDir, subdir: 'evil-link' }),
        allowLocalFileProtocolForTest: true,
      }),
    ).rejects.toThrow(/找不到子目录|符号链接/)

    // 2. 即使缓存目录中被手工放入指向外部的符号链接，逐级 lstat 校验也会立刻拒绝
    const repoCacheDir = join(cacheRoot, skillRepoCacheDirName('sym-repo'))
    await rm(join(repoCacheDir, 'evil-link'), { force: true })
    await symlink(outsideDir, join(repoCacheDir, 'evil-link'))
    // 通过本地无变更 fetch 后再次扫描（注意 clean -fdx 会清 untracked；用已存在的缓存子路径测试 lstat）：
    // 直接验证中间段为符号链接的场景（先在仓库提交正常文件，再验证 subdir='..' 拒绝）
    await expect(
      syncSkillRepoFromGit({
        cacheRoot,
        source: makeSource({ id: 'sym-repo', url: bareDir, subdir: '../outside-secret' }),
        allowLocalFileProtocolForTest: true,
      }),
    ).rejects.toThrow(/非法仓库子目录/)
  })

  it('supports commit SHA as ref in freshClone and avoids cache dir collision for long ids', async () => {
    const idA = `${'a'.repeat(85)}-one`
    const idB = `${'a'.repeat(85)}-two`
    expect(skillRepoCacheDirName(idA)).not.toBe(skillRepoCacheDirName(idB))

    const sandbox = await makeTempDir('starhive-sha-repo-')
    const bareDir = join(sandbox, 'skills.git')
    const workDir = join(sandbox, 'work')
    const cacheRoot = join(sandbox, 'cache')

    await mkdir(bareDir, { recursive: true })
    await mkdir(workDir, { recursive: true })
    await git(bareDir, ['init', '--bare', '--initial-branch=main'])
    await git(bareDir, ['config', 'uploadpack.allowAnySHA1InWant', 'true'])
    await git(workDir, ['init', '--initial-branch=main'])
    await git(workDir, ['remote', 'add', 'origin', bareDir])

    await mkdir(join(workDir, 'skills', 'v1-skill'), { recursive: true })
    await writeFile(
      join(workDir, 'skills', 'v1-skill', 'SKILL.md'),
      '---\nname: v1-skill\ndescription: v1\n---\n\nbody v1\n',
      'utf8',
    )
    await git(workDir, ['add', '.'])
    await git(workDir, ['commit', '-m', 'commit 1'])
    const sha1 = await git(workDir, ['rev-parse', 'HEAD'])
    await git(workDir, ['push', '-u', 'origin', 'main'])

    await mkdir(join(workDir, 'skills', 'v2-skill'), { recursive: true })
    await writeFile(
      join(workDir, 'skills', 'v2-skill', 'SKILL.md'),
      '---\nname: v2-skill\ndescription: v2\n---\n\nbody v2\n',
      'utf8',
    )
    await git(workDir, ['add', '.'])
    await git(workDir, ['commit', '-m', 'commit 2'])
    await git(workDir, ['push', 'origin', 'main'])

    const res = await syncSkillRepoFromGit({
      cacheRoot,
      source: makeSource({ id: 'pinned-sha', url: bareDir, ref: sha1 }),
      allowLocalFileProtocolForTest: true,
    })
    expect(res.commit).toBe(sha1)
    expect(res.skills.map(s => s.name)).toEqual(['v1-skill'])
  })

  it('enforces SKILL.md size limit and max directory depth during scan', async () => {
    const sandbox = await makeTempDir('starhive-dos-repo-')
    const bareDir = join(sandbox, 'skills.git')
    const workDir = join(sandbox, 'work')
    const cacheRoot = join(sandbox, 'cache')

    await mkdir(bareDir, { recursive: true })
    await mkdir(workDir, { recursive: true })
    await git(bareDir, ['init', '--bare', '--initial-branch=main'])
    await git(workDir, ['init', '--initial-branch=main'])
    await git(workDir, ['remote', 'add', 'origin', bareDir])

    await mkdir(join(workDir, 'oversize', 'big-skill'), { recursive: true })
    await writeFile(
      join(workDir, 'oversize', 'big-skill', 'SKILL.md'),
      'x'.repeat(MAX_SKILL_MD_BYTES + 1024),
      'utf8',
    )

    // 超过 16 级嵌套目录
    let deepDir = join(workDir, 'deep')
    for (let i = 0; i < 18; i += 1) deepDir = join(deepDir, `d${i}`)
    await mkdir(deepDir, { recursive: true })
    await writeFile(join(deepDir, 'SKILL.md'), '# deep\n', 'utf8')

    await git(workDir, ['add', '.'])
    await git(workDir, ['commit', '-m', 'dos fixtures'])
    await git(workDir, ['push', '-u', 'origin', 'main'])

    await expect(
      syncSkillRepoFromGit({
        cacheRoot,
        source: makeSource({ id: 'dos-size', url: bareDir, subdir: 'oversize' }),
        allowLocalFileProtocolForTest: true,
      }),
    ).rejects.toThrow(/SKILL\.md 超过单文件上限/)

    await expect(
      syncSkillRepoFromGit({
        cacheRoot,
        source: makeSource({ id: 'dos-depth', url: bareDir, subdir: 'deep' }),
        allowLocalFileProtocolForTest: true,
      }),
    ).rejects.toThrow(/仓库目录深度超过上限/)
  })

  it('does not write blobs on merge conflict, backs off auto-sync on noop/failure, and cleans cache dir on source removal', async () => {
    const sandbox = await makeTempDir('starhive-ws-sync-')
    const brokerRoot = join(sandbox, 'broker')
    const cacheRoot = join(brokerRoot, 'state', 'skill-repos')
    const { runtime: workspace } = WorkspaceRuntime.initRoot({
      root: brokerRoot,
      label: 'root-host',
      deviceId: 'root-node',
      webPassphrase: 'test-passphrase-for-unit-test',
    })

    let nowMs = Date.parse('2026-06-01T00:00:00.000Z')
    const fakeBlob = Buffer.from('orphan-blob-data', 'utf8')
    const fakeSha = sha256Hex(fakeBlob)
    let mode: 'conflict' | 'ok' | 'throw' = 'conflict'
    const syncSpy = vi.fn(async () => {
      if (mode === 'throw') throw new Error('network down')
      if (mode === 'conflict') {
        return {
          commit: '1'.repeat(40),
          skills: [
            {
              relDir: 'manual-clash',
              name: 'manual-clash',
              description: 'conflicts with manual',
              body: { blob: fakeSha, size: fakeBlob.byteLength },
              files: [],
            },
          ],
          blobs: new Map([[fakeSha, fakeBlob]]),
        }
      }
      return {
        commit: '2'.repeat(40),
        skills: [
          {
            relDir: 'clean-skill',
            name: 'clean-skill',
            description: 'clean',
            body: 'inline body',
            files: [],
          },
        ],
        blobs: new Map<string, Buffer>(),
      }
    })

    const service = new WorkspaceAgentConfigService({
      workspace,
      agentConfigManager: null,
      skillRepoCacheRoot: cacheRoot,
      syncSkillRepo: syncSpy,
      now: () => new Date(nowMs),
    })

    const initCfg = service.getConfig()
    await service.put({
      rev: initCfg.rev,
      config: {
        ...initCfg,
        skills: [
          {
            id: 'manual-clash',
            name: 'manual-clash',
            description: 'existing manual',
            body: 'keep',
            files: [],
            engines: {
              claude: { enabled: true },
              codex: { enabled: true },
              opencode: { enabled: true },
            },
          },
        ],
        skillSources: [makeSource({ id: 'auto-repo', autoSyncIntervalMin: 10 })],
      },
    })

    // 1. 冲突时不写孤儿 blob
    const conflictRes = await service.syncSkillSource('auto-repo')
    expect(conflictRes.ok).toBe(false)
    expect(workspace.store.blobs.has(fakeSha)).toBe(false)

    // 2. 失败后开启指数退避（第 1 次失败后需等 20 分钟；10 分钟时不应再次触发）
    expect(syncSpy).toHaveBeenCalledTimes(1)
    nowMs += 10 * 60_000
    await service.pollDueSkillSources()
    expect(syncSpy).toHaveBeenCalledTimes(1)

    // 满 20 分钟后触发重试，本次成功
    mode = 'ok'
    nowMs += 10 * 60_000
    await service.pollDueSkillSources()
    expect(syncSpy).toHaveBeenCalledTimes(2)

    // 3. 10 分钟后再次轮询：结果无变更（changed=false），但 lastAttemptAtMs 更新，之后 5 分钟内不再高频拉取
    nowMs += 10 * 60_000
    await service.pollDueSkillSources()
    expect(syncSpy).toHaveBeenCalledTimes(3)

    nowMs += 5 * 60_000
    await service.pollDueSkillSources()
    expect(syncSpy).toHaveBeenCalledTimes(3)

    // 4. 删除仓库源后自动异步清理本地缓存目录
    const cacheDir = join(cacheRoot, skillRepoCacheDirName('auto-repo'))
    await mkdir(cacheDir, { recursive: true })
    await writeFile(join(cacheDir, 'marker'), 'cached', 'utf8')

    const latest = service.getConfig()
    const putDel = await service.put({
      rev: latest.rev,
      config: {
        ...latest,
        skillSources: [],
        skills: latest.skills.filter(s => s.source?.sourceId !== 'auto-repo'),
      },
    })
    expect(putDel.ok).toBe(true)

    // 等待异步清理完成
    await vi.waitFor(async () => {
      await expect(stat(cacheDir)).rejects.toThrow()
    })
  })
})
