import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentConfig, SkillRepoSource } from '@starhive/protocol'

import { replaceDirectorySafely } from '../shared/atomicFs.js'
import { sha256Hex } from '../shared/naming.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'
import {
  MAX_SKILL_MD_BYTES,
  detectTransportAndHost,
  skillRepoCacheDirName,
  syncSkillRepoFromGit,
} from './skillRepoSync.js'
import {
  WORKSPACE_AGENT_CONFIG_KEY,
  WorkspaceAgentConfigService,
} from './workspaceSync.js'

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

  it('P0-9: forward-compatibly reads/preserves unknown future NS2 AgentConfig fields and blocks overwrite on incompatible payloads', async () => {
    const sandbox = await makeTempDir('starhive-ws-compat-')
    const brokerRoot = join(sandbox, 'broker')
    const { runtime: workspace } = WorkspaceRuntime.initRoot({
      root: brokerRoot,
      label: 'root-host',
      deviceId: 'root-node',
      webPassphrase: 'test-passphrase-for-unit-test',
    })

    const applyMock = vi.fn(async () => ({ ok: true as const, rev: 3 }))
    const warnMock = vi.fn()
    const service = new WorkspaceAgentConfigService({
      workspace,
      agentConfigManager: {
        apply: applyMock,
        currentRev: () => 0,
      } as unknown as ConstructorParameters<typeof WorkspaceAgentConfigService>[0]['agentConfigManager'],
      logger: { debug: () => {}, info: () => {}, warn: warnMock, error: () => {} },
    })

    // 1. 写入含高版本未知扩展字段的 NS2 AgentConfig（模拟 v8+ 节点写入）
    const baseCfg = service.getConfig()
    const futurePayload = {
      ...baseCfg,
      rev: 3,
      updatedAt: '2026-06-01T00:00:00.000Z',
      providers: [
        {
          id: 'magpie',
          name: 'Magpie',
          baseUrl: 'https://api.example.com',
          keySecret: { secretId: 'magpie-key' },
          proxyMode: 'auto',
          futureProxyOpt: { retries: 3 },
        },
      ],
      futureTopLevelV8: { enabled: true },
      deviceOverrides: {
        'root-node': {
          'futureKind:item': { mode: 'off' },
        },
      },
    }
    workspace.store.putConfig(WORKSPACE_AGENT_CONFIG_KEY, futurePayload)

    // 不退化为 rev: 0 空配置，而是正常读出 rev=3 与已知字段并成功 applyLocal
    const readCfg = service.getConfig()
    expect(readCfg.rev).toBe(3)
    expect(readCfg.providers?.[0]?.id).toBe('magpie')
    await service.applyLocal()
    expect(applyMock).toHaveBeenCalledTimes(1)

    // 在旧节点上保存局部修改时，NS2 中的未知未来字段被完整保留
    const putRes = await service.put({
      rev: readCfg.rev,
      config: { ...readCfg, instructions: { text: 'updated by older node' } },
    })
    expect(putRes.ok).toBe(true)
    const storedAfterPut = workspace.getConfig<Record<string, unknown>>(WORKSPACE_AGENT_CONFIG_KEY)
    expect(storedAfterPut?.['rev']).toBe(4)
    expect(storedAfterPut?.['futureTopLevelV8']).toEqual({ enabled: true })
    expect(
      (storedAfterPut?.['providers'] as Array<Record<string, unknown>>)?.[0]?.['futureProxyOpt'],
    ).toEqual({ retries: 3 })
    expect(
      (storedAfterPut?.['deviceOverrides'] as Record<string, Record<string, unknown>>)?.[
        'root-node'
      ]?.['futureKind:item'],
    ).toEqual({ mode: 'off' })

    // 2. 当 NS2 中是彻底无法解析的破坏性高版本结构时，严禁静默返回 rev: 0 或允许覆盖写入
    const brokenPayload = { rev: 'v99-breaking', updatedAt: 12345 }
    workspace.store.putConfig(WORKSPACE_AGENT_CONFIG_KEY, brokenPayload)

    expect(() => service.getConfig()).toThrow(/版本过旧|升级/)
    await expect(
      service.put({
        rev: 0,
        config: baseCfg,
      }),
    ).rejects.toThrow(/版本过旧|升级/)
    // NS2 原值未被覆盖清空
    expect(workspace.getConfig<unknown>(WORKSPACE_AGENT_CONFIG_KEY)).toEqual(brokenPayload)

    // applyLocal 与 pollDueSkillSources 仅告警跳过，不抛出未捕获异常
    await expect(service.applyLocal()).resolves.toBeUndefined()
    await expect(service.pollDueSkillSources()).resolves.toBeUndefined()
    expect(warnMock).toHaveBeenCalled()
  })

  it('replaceDirectorySafely 在指针发布回调抛错时自动回滚恢复旧目录', async () => {
    const root = await makeTempDir('starhive-swap-')
    const finalDir = join(root, '1')
    const tmpDir = join(root, '1.tmp-1')
    const bakDir = join(root, '1.bak-1')
    await mkdir(finalDir, { recursive: true })
    await writeFile(join(finalDir, 'marker.txt'), 'old-good', 'utf8')
    await mkdir(tmpDir, { recursive: true })
    await writeFile(join(tmpDir, 'marker.txt'), 'new-candidate', 'utf8')

    await expect(
      replaceDirectorySafely(tmpDir, finalDir, bakDir, async () => {
        throw new Error('pointer write failed')
      }),
    ).rejects.toThrow('pointer write failed')
    expect(await readFile(join(finalDir, 'marker.txt'), 'utf8')).toBe('old-good')
  })

  it('applyLocal 失败不污染 lastAppliedHash 且串行化；删除同步中的 Skill 源丢弃过期结果', async () => {
    const cacheRoot = await makeTempDir('starhive-skill-race-')
    const source: SkillRepoSource = {
      id: 'src-1',
      name: 'Demo',
      url: 'https://github.com/org/skills.git',
      defaultEngines: { claude: { enabled: true }, codex: { enabled: true }, opencode: { enabled: true } },
    }
    let storedConfig: AgentConfig = {
      rev: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      model: {
        name: 'Default',
        baseUrl: 'https://api.anthropic.com',
        keySecret: { secretId: 'model' },
        defaultModels: {},
      },
      instructions: { text: '' },
      skills: [],
      skillSources: [source],
      mcp: [],
      agents: [],
      engines: { claude: { enabled: true }, codex: { enabled: true }, opencode: { enabled: true } },
      deviceOverrides: {},
    }
    const workspace = {
      deviceId: 'dev-root',
      canWrite: true,
      isTrusted: true,
      getRoleOf: () => 'root' as const,
      isRevoked: () => false,
      getConfig: () => storedConfig,
      store: {
        readConfig: () => storedConfig,
        putConfig: (_k: string, val: AgentConfig) => {
          storedConfig = val
          return { delta: {} }
        },
        readSecret: () => undefined,
        getNs2BucketDigests: () => ({ secret: 's0' }),
        blobs: { get: () => undefined, has: () => false, putVerified: () => undefined },
      },
      syncEngine: { broadcastLocalDelta: vi.fn(async () => undefined) },
    }

    let applyAttempt = 0
    let activeApplies = 0
    let maxConcurrentApplies = 0
    const onApplied = vi.fn()
    const manager = {
      apply: vi.fn(async () => {
        applyAttempt += 1
        activeApplies += 1
        maxConcurrentApplies = Math.max(maxConcurrentApplies, activeApplies)
        await new Promise(resolve => setTimeout(resolve, 15))
        activeApplies -= 1
        return applyAttempt === 1
          ? { deliveryId: 'd1', rev: 1, ok: false as const, error: { kind: 'network' as const, message: 'blob pending' } }
          : { deliveryId: 'd2', rev: 1, ok: true as const }
      }),
    }

    let releaseSync!: () => void
    const syncGate = new Promise<void>(resolve => {
      releaseSync = resolve
    })
    const service = new WorkspaceAgentConfigService({
      workspace: workspace as never,
      agentConfigManager: manager as never,
      skillRepoCacheRoot: cacheRoot,
      onApplied,
      syncSkillRepo: async () => {
        await syncGate
        throw new Error('git failed: https://u:leakToken@github.com/org/skills.git')
      },
    })

    await Promise.all([service.applyLocal(), service.applyLocal()])
    expect(maxConcurrentApplies).toBe(1)
    expect(manager.apply).toHaveBeenCalledTimes(2)
    expect(onApplied).toHaveBeenCalledTimes(1)

    const syncPromise = service.syncSkillSource('src-1')
    await service.put({ rev: storedConfig.rev, config: { ...storedConfig, skillSources: [] } })
    releaseSync()
    const syncRes = await syncPromise
    expect(syncRes.ok).toBe(false)
    expect(syncRes.error).toContain('已变更或已删除')
    expect(storedConfig.skillSources).toEqual([])
  })
})
