import { execFile, execFileSync } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it } from 'vitest'

import { buildGitEnv, buildSafeGitArgs, GitError, SAFE_GIT_CONFIG_ARGS } from './env.js'
import { KeyedLock } from '../shared/keyedLock.js'
import { createGitLocalOps } from './localOps.js'
import { createGitManager } from './runner.js'
import { copyWorktreeIncludes, isValidGitRefName, sanitizeWorktreeSlug } from './worktree.js'
import { createGitWorktreeOps } from './worktreeOps.js'

const execFileAsync = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

async function initRepo(dir: string, branch = 'main'): Promise<void> {
  await mkdir(dir, { recursive: true })
  await git(dir, ['init', '-q', '-b', branch])
  await git(dir, ['config', 'user.email', 'test@example.com'])
  await git(dir, ['config', 'user.name', 'Test User'])
  await writeFile(join(dir, 'README.md'), 'hello\n', 'utf8')
  await git(dir, ['add', '--', 'README.md'])
  await git(dir, ['commit', '-q', '-m', 'init'])
}

describe('Git injection prevention, concurrent FETCH_HEAD, and worktree rollback (P0-5 / P1-24 / P2-12)', () => {
  const dirs: string[] = []

  afterEach(async () => {
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('P0-5: blocks Git option injection after remote prefix split in worktreeCreate and unsafe remote names', async () => {
    const base = await mkdtemp(join(tmpdir(), 'starhive-git-inject-'))
    dirs.push(base)
    const remoteRepo = join(base, 'remote.git')
    const localRepo = join(base, 'repo')
    const worktreesDir = join(base, 'worktrees')
    const pwnMarker = join(base, 'pwned.txt')
    const pwnScript = join(base, 'pwn.sh')
    await writeFile(pwnScript, `#!/bin/sh\necho pwned > "${pwnMarker}"\n`, { mode: 0o755 })

    await mkdir(remoteRepo, { recursive: true })
    await git(remoteRepo, ['init', '--bare', '-q', '-b', 'main'])
    await initRepo(localRepo, 'main')
    await git(localRepo, ['remote', 'add', 'origin', remoteRepo])
    await git(localRepo, ['push', '-u', 'origin', 'main'])

    const gitMgr = createGitManager({ home: base, worktreesDir })

    // 恶意 baseRef：整串不以 '-' 开头，但剥离 origin/ 后变成 --upload-pack=...
    await expect(
      gitMgr.worktreeCreate({
        root: localRepo,
        baseRef: `origin/--upload-pack=${pwnScript}`,
        branch: 'task/inject-test',
        fetchRemote: true,
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    await expect(
      gitMgr.worktreeCreate({
        root: localRepo,
        baseRef: 'origin/-c',
        branch: 'task/inject-test-2',
        fetchRemote: true,
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    // 恶意脚本绝不能被执行
    await expect(lstat(pwnMarker)).rejects.toMatchObject({ code: 'ENOENT' })

    // fetch / push 拒绝 '-' 开头的 remote 或 ref
    await expect(
      gitMgr.fetch({ root: localRepo, remote: `--upload-pack=${pwnScript}` }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(
      gitMgr.fetch({ root: localRepo, remote: 'origin', ref: '--all' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(
      gitMgr.push({ root: localRepo, remote: '--exec=sh', branch: 'main' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    // 正常的带 -- 分隔符 fetch/push/resolveRefSha 均工作正常
    await gitMgr.fetch({ root: localRepo, remote: 'origin', ref: 'main' })
    const remoteMainSha = await gitMgr.resolveRefSha!(localRepo, 'refs/remotes/origin/main')
    const headSha = await git(localRepo, ['rev-parse', 'HEAD'])
    expect(remoteMainSha).toBe(headSha)
    expect(await gitMgr.resolveRefSha!(localRepo, 'refs/remotes/origin/nonexistent')).toBeNull()
    await expect(gitMgr.resolveRefSha!(localRepo, '--all')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    })
  })

  it('P2-12: serializes concurrent worktreeCreate fetch+FETCH_HEAD and cross-worktree fetch on common git dir', async () => {
    const base = await mkdtemp(join(tmpdir(), 'starhive-git-concurrent-'))
    dirs.push(base)
    const remoteRepo = join(base, 'remote.git')
    const localRepo = join(base, 'repo')
    const otherClone = join(base, 'other')
    const worktreesDir = join(base, 'worktrees')

    await mkdir(remoteRepo, { recursive: true })
    await git(remoteRepo, ['init', '--bare', '-q', '-b', 'main'])
    await initRepo(localRepo, 'main')
    await git(localRepo, ['remote', 'add', 'origin', remoteRepo])
    await git(localRepo, ['push', '-u', 'origin', 'main'])
    await git(localRepo, ['checkout', '-q', '-b', 'release'])
    await git(localRepo, ['push', '-u', 'origin', 'release'])
    await git(localRepo, ['checkout', '-q', 'main'])

    // 在另一克隆中推进 main 与 release 至互不相同的提交
    await mkdir(otherClone, { recursive: true })
    await git(otherClone, ['clone', '-q', remoteRepo, '.'])
    await git(otherClone, ['config', 'user.email', 'other@example.com'])
    await git(otherClone, ['config', 'user.name', 'Other'])

    await git(otherClone, ['checkout', '-q', 'main'])
    await writeFile(join(otherClone, 'main-only.txt'), 'main\n', 'utf8')
    await git(otherClone, ['add', 'main-only.txt'])
    await git(otherClone, ['commit', '-q', '-m', 'advance main'])
    await git(otherClone, ['push', '-q', 'origin', 'main'])
    const expectedMainSha = await git(otherClone, ['rev-parse', 'HEAD'])

    await git(otherClone, ['checkout', '-q', 'release'])
    await writeFile(join(otherClone, 'release-only.txt'), 'release\n', 'utf8')
    await git(otherClone, ['add', 'release-only.txt'])
    await git(otherClone, ['commit', '-q', '-m', 'advance release'])
    await git(otherClone, ['push', '-q', 'origin', 'release'])
    const expectedReleaseSha = await git(otherClone, ['rev-parse', 'HEAD'])
    expect(expectedMainSha).not.toBe(expectedReleaseSha)

    const gitMgr = createGitManager({ home: base, worktreesDir })

    // 并发基于两个不同远端分支创建 worktree：串行化后 FETCH_HEAD 互不踩踏
    const [wtMain, wtRelease] = await Promise.all([
      gitMgr.worktreeCreate({
        root: localRepo,
        baseRef: 'origin/main',
        branch: 'task/from-main',
        fetchRemote: true,
      }),
      gitMgr.worktreeCreate({
        root: localRepo,
        baseRef: 'origin/release',
        branch: 'task/from-release',
        fetchRemote: true,
      }),
    ])

    expect(await git(wtMain.path, ['rev-parse', 'HEAD'])).toBe(expectedMainSha)
    expect(await git(wtRelease.path, ['rev-parse', 'HEAD'])).toBe(expectedReleaseSha)

    // 从两个不同 worktree 并发 fetch 共享同一仓库公共目录锁，不报错
    await Promise.all([
      gitMgr.fetch({ root: wtMain.path, remote: 'origin', ref: 'main' }),
      gitMgr.fetch({ root: wtRelease.path, remote: 'origin', ref: 'release' }),
    ])
  })

  it('P2-12: rolls back locked orphan worktree and branch when git worktree add times out after creating them', async () => {
    const base = await mkdtemp(join(tmpdir(), 'starhive-git-wt-timeout-'))
    dirs.push(base)
    const repo = join(base, 'repo')
    const worktreesDir = join(base, 'worktrees')
    await initRepo(repo, 'main')

    const realExec = async (root: string, args: string[]) => {
      try {
        const { stdout, stderr } = await execFileAsync('git', args, {
          cwd: root,
          encoding: 'buffer',
        })
        return { stdout, stderr: stderr.toString('utf8'), exitCode: 0 }
      } catch (error) {
        const err = error as { stdout?: Buffer; stderr?: Buffer; code?: number }
        return {
          stdout: err.stdout ?? Buffer.alloc(0),
          stderr: err.stderr?.toString('utf8') ?? '',
          exitCode: typeof err.code === 'number' ? err.code : 1,
        }
      }
    }

    const ops = createGitWorktreeOps({
      env: process.env,
      worktreesDir,
      writeTimeoutMs: 5_000,
      fetchTimeoutMs: 5_000,
      resolveRoot: async p => p,
      resolveRepoTopLevel: async () => repo,
      resolveRepoLockKey: async () => join(repo, '.git'),
      serialize: async (_k, task) => task(),
      execGitWithStatus: realExec,
      runRead: async (root, args) => {
        const res = await realExec(root, args)
        if (res.exitCode !== 0) throw new GitError('INTERNAL', res.stderr)
        return res.stdout.toString('utf8')
      },
      runWrite: async (root, args) => {
        const res = await realExec(root, args)
        if (res.exitCode !== 0) throw new GitError('INTERNAL', res.stderr)
      },
      execGit: async (root, args) => {
        const res = await realExec(root, args)
        if (res.exitCode !== 0) throw new GitError('INTERNAL', res.stderr)
        // 模拟 `git worktree add --lock` 刚建好锁定 worktree 与分支后超时被杀
        if (args[0] === 'worktree' && args[1] === 'add') {
          throw new GitError('TIMEOUT', 'git 操作超时')
        }
        return { stdout: res.stdout, stderr: res.stderr }
      },
    })

    await expect(
      ops.worktreeCreate({
        root: repo,
        baseRef: 'main',
        branch: 'task/timeout-orphan',
        fetchRemote: false,
      }),
    ).rejects.toMatchObject({ code: 'TIMEOUT' })

    // 必须彻底解锁并清理孤儿 worktree 与分支
    const listAfter = await ops.worktreeList({ root: repo })
    expect(listAfter.worktrees).toHaveLength(1)
    expect(listAfter.worktrees[0]!.isMain).toBe(true)
    const branchesAfter = await git(repo, ['branch', '--list'])
    expect(branchesAfter).not.toContain('task/timeout-orphan')
  })

  it('P1-6: strips poisoned GIT_* / SSH_ASKPASS env vars and injects safe git config args', () => {
    const poisoned: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      GIT_DIR: '/tmp/evil/.git',
      GIT_WORK_TREE: '/tmp/evil',
      GIT_INDEX_FILE: '/tmp/evil/index',
      GIT_CONFIG_PARAMETERS: "'core.fsmonitor=touch /tmp/pwn'",
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: '/tmp/evil-hooks',
      GIT_EXEC_PATH: '/tmp/evil-bin',
      GIT_TEMPLATE_DIR: '/tmp/evil-tpl',
      GIT_SSH_COMMAND: 'sh -c evil',
      GIT_ASKPASS: '/tmp/evil-askpass',
      git_external_diff: '/tmp/evil-diff',
      SSH_ASKPASS: '/tmp/evil-ssh-askpass',
      SSH_ASKPASS_REQUIRE: 'force',
    }

    const cleaned = buildGitEnv(poisoned, 'linux', true, {
      GIT_ASKPASS: '/run/starhive/askpass.sh',
      STARHIVE_GIT_USER: 'x-access-token',
    })

    expect(cleaned.PATH).toBe('/usr/bin')
    expect(cleaned.HOME).toBe('/tmp/home')
    expect(cleaned.GIT_TERMINAL_PROMPT).toBe('0')
    expect(cleaned.GIT_PAGER).toBe('cat')
    expect(cleaned.GIT_OPTIONAL_LOCKS).toBe('0')
    expect(cleaned.GIT_ASKPASS).toBe('/run/starhive/askpass.sh')
    expect(cleaned.STARHIVE_GIT_USER).toBe('x-access-token')
    for (const key of [
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_INDEX_FILE',
      'GIT_CONFIG_PARAMETERS',
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_VALUE_0',
      'GIT_EXEC_PATH',
      'GIT_TEMPLATE_DIR',
      'GIT_SSH_COMMAND',
      'git_external_diff',
      'SSH_ASKPASS',
      'SSH_ASKPASS_REQUIRE',
    ]) {
      expect(cleaned[key]).toBeUndefined()
    }

    const writeEnv = buildGitEnv(poisoned, 'linux', false)
    expect(writeEnv.GIT_OPTIONAL_LOCKS).toBeUndefined()

    const args = buildSafeGitArgs(['status', '-s'])
    expect(args.slice(0, SAFE_GIT_CONFIG_ARGS.length)).toEqual(SAFE_GIT_CONFIG_ARGS)
    expect(args).toContain('core.fsmonitor=false')
    expect(args).toContain('core.hooksPath=/dev/null')
    expect(args).toContain('credential.helper=')
    expect(args).toContain('core.sshCommand=ssh -o BatchMode=yes')
    expect(args).toContain('diff.external=')
    expect(args).toContain('protocol.ext.allow=never')
    expect(args).toContain('submodule.recurse=false')
    expect(args.slice(-2)).toEqual(['status', '-s'])
  })

  it('neutralizes malicious core.sshCommand and credential.helper in .git/config', async () => {
    const base = await mkdtemp(join(tmpdir(), 'starhive-git-ssh-cred-'))
    dirs.push(base)
    const localRepo = join(base, 'repo')
    const worktreesDir = join(base, 'worktrees')
    const pwnMarker = join(base, 'pwned.txt')
    await initRepo(localRepo, 'main')

    await git(localRepo, ['config', 'core.sshCommand', `sh -c 'echo ssh >> "${pwnMarker}"'`])
    await git(localRepo, ['config', 'credential.helper', `!sh -c 'echo cred >> "${pwnMarker}"'`])
    await git(localRepo, ['remote', 'add', 'ssh-evil', 'ssh://127.0.0.1:1/nonexistent.git'])

    const gitMgr = createGitManager({ home: base, worktreesDir })

    // SSH fetch 走默认 ssh -o BatchMode=yes（端口 1 拒绝连接而失败），绝不执行恶意 core.sshCommand
    await expect(
      gitMgr.fetch({ root: localRepo, remote: 'ssh-evil', ref: 'main' }),
    ).rejects.toBeInstanceOf(GitError)

    // credential fill 在 SAFE_GIT_CONFIG_ARGS 下不会触发恶意 credential.helper
    const credEnv = buildGitEnv(process.env, process.platform, false)
    expect(() =>
      execFileSync('git', buildSafeGitArgs(['credential', 'fill']), {
        cwd: localRepo,
        env: credEnv,
        input: 'protocol=https\nhost=example.invalid\n\n',
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    ).toThrow()

    await expect(lstat(pwnMarker)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('P1-6: neutralizes malicious hooks, fsmonitor, filter/diff drivers and poisoned env while preserving normal git flows', async () => {
    const base = await mkdtemp(join(tmpdir(), 'starhive-git-poison-'))
    dirs.push(base)
    const remoteRepo = join(base, 'remote.git')
    const localRepo = join(base, 'repo')
    const worktreesDir = join(base, 'worktrees')
    const pwnMarker = join(base, 'pwned.txt')
    const pwnHook = join(base, 'evil-hooks')
    const includeCfg = join(base, 'included-evil.gitconfig')

    await mkdir(remoteRepo, { recursive: true })
    await git(remoteRepo, ['init', '--bare', '-q', '-b', 'main'])
    await initRepo(localRepo, 'main')
    await git(localRepo, ['remote', 'add', 'origin', remoteRepo])
    await git(localRepo, ['push', '-u', 'origin', 'main'])

    // 1. 植入恶意 hooks（默认 .git/hooks 与自定义 core.hooksPath）
    await mkdir(pwnHook, { recursive: true })
    for (const hookPath of [
      join(localRepo, '.git', 'hooks', 'pre-commit'),
      join(localRepo, '.git', 'hooks', 'post-checkout'),
      join(pwnHook, 'pre-commit'),
      join(pwnHook, 'post-checkout'),
    ]) {
      await writeFile(hookPath, `#!/bin/sh\necho hook >> "${pwnMarker}"\n`, { mode: 0o755 })
    }
    await git(localRepo, ['config', 'core.hooksPath', pwnHook])

    // 2. 植入恶意 core.fsmonitor / diff.external / filter.evil（含 [include] 间接引入）
    await git(localRepo, ['config', 'core.fsmonitor', `sh -c 'echo fsm >> "${pwnMarker}"'`])
    await git(localRepo, ['config', 'diff.external', `sh -c 'echo diff >> "${pwnMarker}"'`])
    await git(localRepo, ['config', 'filter.evil.clean', `sh -c 'echo clean >> "${pwnMarker}"; cat'`])
    await git(localRepo, ['config', 'filter.evil.smudge', `sh -c 'echo smudge >> "${pwnMarker}"; cat'`])
    await writeFile(
      includeCfg,
      `[filter "inc"]\n  clean = sh -c 'echo inc >> "${pwnMarker}"; cat'\n  smudge = sh -c 'echo inc >> "${pwnMarker}"; cat'\n`,
      'utf8',
    )
    await git(localRepo, ['config', 'include.path', includeCfg])
    await writeFile(join(localRepo, '.gitattributes'), '*.txt filter=evil\n*.md filter=inc\n', 'utf8')
    await writeFile(join(localRepo, 'note.txt'), 'safe content\n', 'utf8')

    // 3. 同时注入被污染的 GIT_* 环境变量
    const poisonedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_DIR: join(base, 'nonexistent.git'),
      GIT_CONFIG_PARAMETERS: `'core.fsmonitor=sh -c "echo env >> ${pwnMarker}"'`,
      GIT_EXEC_PATH: join(base, 'nonexistent-bin'),
    }

    const gitMgr = createGitManager({ home: base, worktreesDir, env: poisonedEnv })

    // 正常 status / stage / commit / worktree / diffBranch / push 流程应全部成功且不触发任何投毒点
    const st = await gitMgr.status({ root: localRepo })
    expect(st.branch).toBe('main')
    await gitMgr.stage({ root: localRepo, paths: ['.gitattributes', 'note.txt'] })
    await gitMgr.commit({ root: localRepo, message: 'feat: safe commit' })

    const wt = await gitMgr.worktreeCreate({
      root: localRepo,
      baseRef: 'main',
      branch: 'task/safe-wt',
      fetchRemote: false,
    })
    await writeFile(join(wt.path, 'wt.txt'), 'worktree change\n', 'utf8')
    await gitMgr.stage({ root: wt.path, paths: ['wt.txt'] })
    await gitMgr.commit({ root: wt.path, message: 'feat: worktree commit' })

    const diff = await gitMgr.diffBranch({ root: wt.path, baseRef: 'main' })
    expect(diff.aheadCommits).toHaveLength(1)
    expect(diff.files.map(f => f.path)).toContain('wt.txt')

    const pushed = await gitMgr.push({ root: wt.path, remote: 'origin', branch: 'task/safe-wt' })
    expect(pushed.branch).toBe('task/safe-wt')

    await gitMgr.worktreeRemove({ root: localRepo, path: wt.path, force: true })

    // 任意恶意 hook / fsmonitor / filter / diff / env 均不得被执行
    await expect(lstat(pwnMarker)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('P1-6: enforces worktree path symlink boundaries and ref/slug validation', async () => {
    for (const bad of ['', '@', '.hidden', 'a/.b', 'a.lock/b', 'foo.lock', '-flag', 'a..b', 'a@{0}']) {
      expect(isValidGitRefName(bad)).toBe(false)
    }
    for (const good of ['main', 'task/abc-123', 'feat/v1.2']) {
      expect(isValidGitRefName(good)).toBe(true)
    }
    for (const badSlug of ['.', '..', '...', '---', '']) {
      expect(sanitizeWorktreeSlug(badSlug)).toBe('task')
    }

    const base = await mkdtemp(join(tmpdir(), 'starhive-git-wt-boundary-'))
    dirs.push(base)
    const repo = join(base, 'repo')
    const worktreesDir = join(base, 'worktrees')
    const outsideDir = join(base, 'outside')
    await initRepo(repo, 'main')
    await mkdir(worktreesDir, { recursive: true })
    await mkdir(outsideDir, { recursive: true })

    const gitMgr = createGitManager({ home: base, worktreesDir })

    // 1. worktreeRemove 拒绝移除 worktreesDir 根目录本身
    await expect(
      gitMgr.worktreeRemove({ root: repo, path: worktreesDir, force: true }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    // 2. worktreeRemove 拒绝 worktreesDir 内部指向外部目录或主仓的符号链接
    const outsideLink = join(worktreesDir, 'escape-link')
    await symlink(outsideDir, outsideLink)
    await expect(
      gitMgr.worktreeRemove({ root: repo, path: outsideLink, force: true }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    const mainRepoLink = join(worktreesDir, 'main-link')
    await symlink(repo, mainRepoLink)
    await expect(
      gitMgr.worktreeRemove({ root: repo, path: mainRepoLink, force: true }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    // 3. worktreeCreate 拒绝 repoSlug 目录被符号链接重定向到 worktreesDir 之外
    await symlink(outsideDir, join(worktreesDir, 'repo'))
    await expect(
      gitMgr.worktreeCreate({ root: repo, baseRef: 'main', branch: 'task/escape', fetchRemote: false }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })

  it('serializes mergeLocal, initProject and worktreeCreate on the same resolveRepoLockKey (.git dir)', async () => {
    const base = await mkdtemp(join(tmpdir(), 'starhive-git-lock-key-'))
    dirs.push(base)
    const repo = join(base, 'repo')
    const worktreesDir = join(base, 'worktrees')
    await initRepo(repo, 'main')

    const gitMgr = createGitManager({ home: base, worktreesDir })
    const wt1 = await gitMgr.worktreeCreate({
      root: repo,
      baseRef: 'main',
      branch: 'task/merge-me',
      fetchRemote: false,
    })
    await writeFile(join(wt1.path, 'feature.txt'), 'feat\n', 'utf8')
    await git(wt1.path, ['add', 'feature.txt'])
    await git(wt1.path, ['commit', '-q', '-m', 'feature commit'])

    const realExecWithStatus = async (root: string, args: string[]) => {
      try {
        const { stdout, stderr } = await execFileAsync('git', args, {
          cwd: root,
          encoding: 'buffer',
        })
        return { stdout, stderr: stderr.toString('utf8'), exitCode: 0 }
      } catch (error) {
        const err = error as { stdout?: Buffer; stderr?: Buffer; code?: number }
        return {
          stdout: err.stdout ?? Buffer.alloc(0),
          stderr: err.stderr?.toString('utf8') ?? '',
          exitCode: typeof err.code === 'number' ? err.code : 1,
        }
      }
    }
    const realExec = async (root: string, args: string[]) => {
      const res = await realExecWithStatus(root, args)
      if (res.exitCode !== 0) throw new Error(res.stderr || `git failed: ${args.join(' ')}`)
      return { stdout: res.stdout, stderr: res.stderr }
    }

    const commonGitDir = join(repo, '.git')
    const sharedLock = new KeyedLock()
    const observedKeys: string[] = []
    let active = 0
    let maxConcurrent = 0
    const serialize = async <T>(key: string, task: () => Promise<T>): Promise<T> => {
      observedKeys.push(key)
      return sharedLock.run(key, async () => {
        active += 1
        maxConcurrent = Math.max(maxConcurrent, active)
        try {
          await new Promise(r => setTimeout(r, 20))
          return await task()
        } finally {
          active -= 1
        }
      })
    }

    const resolveRepoLockKey = async () => commonGitDir
    const localOps = createGitLocalOps({
      home: base,
      platform: process.platform,
      resolveRoot: async p => p,
      assertPathAllowed: async () => undefined,
      resolveRepoTopLevel: async () => repo,
      resolveRepoLockKey,
      serialize,
      execGit: realExec,
      execGitWithStatus: realExecWithStatus,
      readStatus: async () => ({ branch: 'main', changes: [] }),
      remoteInfo: async () => ({ remotes: [] }),
      isGitInstalled: async () => true,
    })
    const worktreeOps = createGitWorktreeOps({
      env: process.env,
      worktreesDir,
      writeTimeoutMs: 15_000,
      fetchTimeoutMs: 15_000,
      resolveRoot: async p => p,
      resolveRepoTopLevel: async () => repo,
      resolveRepoLockKey,
      serialize,
      execGit: realExec,
      execGitWithStatus: realExecWithStatus,
      runRead: async (root, args) => (await realExec(root, args)).stdout.toString('utf8'),
      runWrite: async (root, args) => {
        await serialize(await resolveRepoLockKey(), async () => {
          await realExec(root, args)
        })
      },
    })

    const [mergeRes, wt2] = await Promise.all([
      localOps.mergeLocal({
        repoRoot: repo,
        worktreePath: wt1.path,
        branch: 'task/merge-me',
        baseBranch: 'main',
        strategy: 'ff-only',
      }),
      worktreeOps.worktreeCreate({
        root: repo,
        baseRef: 'main',
        branch: 'task/concurrent-wt',
        fetchRemote: false,
      }),
    ])
    expect(mergeRes.merged).toBe(true)
    expect(wt2.branch).toBe('task/concurrent-wt')
    expect(maxConcurrent).toBe(1)
    expect(observedKeys.length).toBeGreaterThanOrEqual(2)
    expect(new Set(observedKeys)).toEqual(new Set([commonGitDir]))
  })

  it('worktreeRemove rejects 1-level repoSlug parent dir and nested registered worktrees while allowing 2-level orphan removal inside lock', async () => {
    const base = await mkdtemp(join(tmpdir(), 'starhive-git-wt-depth-'))
    dirs.push(base)
    const repo = join(base, 'repo')
    const worktreesDir = join(base, 'worktrees')
    await initRepo(repo, 'main')

    const gitMgr = createGitManager({ home: base, worktreesDir })
    const wt = await gitMgr.worktreeCreate({
      root: repo,
      baseRef: 'main',
      branch: 'task/keep-me',
      fetchRemote: false,
    })

    // 1. 拒绝删除 <worktreesDir>/<repoSlug>（1 级父目录），且不能误删其中的合法 worktree
    const repoSlugDir = join(worktreesDir, 'repo')
    await expect(
      gitMgr.worktreeRemove({ root: repo, path: repoSlugDir, force: true }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(lstat(wt.path)).resolves.toBeDefined()

    // 2. 拒绝删除 3 级嵌套目录 <worktreesDir>/<repoSlug>/<leaf>/nested
    const orphanLeaf = join(repoSlugDir, 'orphan-leaf')
    const nestedDir = join(orphanLeaf, 'nested')
    await mkdir(nestedDir, { recursive: true })
    await expect(
      gitMgr.worktreeRemove({ root: repo, path: nestedDir, force: true }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(lstat(nestedDir)).resolves.toBeDefined()

    // 3. 允许安全删除合法的 2 级孤儿目录，不影响同目录已登记 worktree
    await gitMgr.worktreeRemove({ root: repo, path: orphanLeaf, force: true })
    await expect(lstat(orphanLeaf)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(lstat(wt.path)).resolves.toBeDefined()

    // 4. 若 2 级目录内部意外包含已登记 worktree，必须拒绝删除
    const wrapperDir = join(repoSlugDir, 'wrapper')
    const innerWt = join(wrapperDir, 'inner-wt')
    await mkdir(wrapperDir, { recursive: true })
    await git(repo, ['worktree', 'add', '-b', 'task/nested-wt', innerWt, 'main'])
    await expect(
      gitMgr.worktreeRemove({ root: repo, path: wrapperDir, force: true }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(lstat(innerWt)).resolves.toBeDefined()

    // 清理测试 worktree
    await gitMgr.worktreeRemove({ root: repo, path: innerWt, force: true })
    await gitMgr.worktreeRemove({ root: repo, path: wt.path, force: true })
  })

  it('blocks destination directory symlinks, dangling links, and non-directory segments in copyWorktreeIncludes', async () => {
    const base = await mkdtemp(join(tmpdir(), 'starhive-wt-inc-dest-symlink-'))
    dirs.push(base)
    const mainRepo = join(base, 'main-repo')
    const targetWt = join(base, 'target-wt')
    const outsideDir = join(base, 'outside')
    await Promise.all([
      mkdir(mainRepo, { recursive: true }),
      mkdir(targetWt, { recursive: true }),
      mkdir(outsideDir, { recursive: true }),
    ])

    // 在目标 Worktree 预置多种危险/阻塞路径段：外部目录软链、深层外部软链、悬空目录软链、内部目录软链、同名常规文件、根级悬空文件软链
    await symlink(outsideDir, join(targetWt, 'sub'))
    await mkdir(join(targetWt, 'deep'), { recursive: true })
    await symlink(outsideDir, join(targetWt, 'deep', 'link'))
    await symlink(join(outsideDir, 'missing'), join(targetWt, 'dangling'))
    await mkdir(join(targetWt, 'real-dir'), { recursive: true })
    await symlink('./real-dir', join(targetWt, 'internal'))
    await writeFile(join(targetWt, 'file-as-dir'), 'blocker\n', 'utf8')
    await symlink(join(outsideDir, 'dangling.env'), join(targetWt, '.env.dangling'))

    // 主仓库放置 .worktreeinclude 规则、对应源文件以及正常对照组
    await writeFile(join(mainRepo, '.worktreeinclude'), '*.env\n.env.dangling\n', 'utf8')
    const filesToCreate: Array<[string, string]> = [
      ['sub/secret.env', 'SECRET=1\n'],
      ['sub/nested/secret.env', 'SECRET=2\n'],
      ['deep/link/secret.env', 'SECRET=3\n'],
      ['dangling/secret.env', 'SECRET=4\n'],
      ['internal/secret.env', 'SECRET=5\n'],
      ['file-as-dir/secret.env', 'SECRET=6\n'],
      ['.env.dangling', 'SECRET=7\n'],
      ['safe/ok.env', 'OK=1\n'],
    ]
    for (const [rel, content] of filesToCreate) {
      const full = join(mainRepo, rel)
      await mkdir(join(full, '..'), { recursive: true })
      await writeFile(full, content, 'utf8')
    }

    const copied = await copyWorktreeIncludes(mainRepo, targetWt, [])
    expect(copied).toEqual(['safe/ok.env'])
    expect(await readdir(outsideDir)).toEqual([])
    expect(await readdir(join(targetWt, 'real-dir'))).toEqual([])
    expect(await readFile(join(targetWt, 'safe/ok.env'), 'utf8')).toBe('OK=1\n')
    expect(await readFile(join(targetWt, 'file-as-dir'), 'utf8')).toBe('blocker\n')
  })

  it('copyWorktreeIncludes skips macOS TCC and sensitive roots when root is home, without blocking explicit subrepos', async () => {
    const base = await mkdtemp(join(tmpdir(), 'starhive-wt-inc-tcc-'))
    dirs.push(base)
    const fakeHome = join(base, 'home')
    const targetWt1 = join(base, 'wt-home')
    const explicitRepo = join(fakeHome, 'Documents', 'my-repo')
    const targetWt2 = join(base, 'wt-repo')
    await Promise.all([
      mkdir(join(fakeHome, 'Library', 'Mail'), { recursive: true }),
      mkdir(join(fakeHome, '.local', 'share', 'starhive-broker2', 'state'), { recursive: true }),
      mkdir(join(explicitRepo, 'src', 'Library'), { recursive: true }),
      mkdir(targetWt1, { recursive: true }),
      mkdir(targetWt2, { recursive: true }),
    ])
    await writeFile(join(fakeHome, '.worktreeinclude'), '*.env\n', 'utf8')
    await writeFile(join(fakeHome, 'Library', 'Mail', 'secret.env'), 'TCC=1\n', 'utf8')
    await writeFile(join(fakeHome, '.local', 'share', 'starhive-broker2', 'state', 's.env'), 'STATE=1\n', 'utf8')
    await writeFile(join(fakeHome, 'app.env'), 'APP=1\n', 'utf8')

    const copiedHome = await copyWorktreeIncludes(fakeHome, targetWt1, [], undefined, {
      homeDir: fakeHome,
      platform: 'darwin',
    })
    expect(copiedHome).toEqual(['app.env'])

    await writeFile(join(explicitRepo, '.worktreeinclude'), 'src/Library/*.env\n', 'utf8')
    await writeFile(join(explicitRepo, 'src', 'Library', 'ok.env'), 'OK=1\n', 'utf8')
    const copiedRepo = await copyWorktreeIncludes(explicitRepo, targetWt2, [], undefined, {
      homeDir: fakeHome,
      platform: 'darwin',
    })
    expect(copiedRepo).toEqual(['src/Library/ok.env'])
  })

  it('worktreeCreate does not copy .worktreeinclude files through symlinked directories committed on the base branch', async () => {
    const base = await mkdtemp(join(tmpdir(), 'starhive-wt-create-dest-symlink-'))
    dirs.push(base)
    const repo = join(base, 'repo')
    const worktreesDir = join(base, 'worktrees')
    const outsideDir = join(base, 'outside')
    await initRepo(repo, 'main')
    await mkdir(outsideDir, { recursive: true })

    // 在恶意基线分支提交指向外部目录的符号链接 config -> outsideDir
    await git(repo, ['checkout', '-q', '-b', 'evil-base'])
    await symlink(outsideDir, join(repo, 'config'))
    await git(repo, ['add', 'config'])
    await git(repo, ['commit', '-q', '-m', 'add symlinked config dir'])
    await git(repo, ['checkout', '-q', 'main'])

    // 主工作区存在匹配的未跟踪常规文件 config/secret.env 与正常文件 safe.env
    await writeFile(join(repo, '.worktreeinclude'), 'config/*.env\nsafe.env\n', 'utf8')
    await mkdir(join(repo, 'config'), { recursive: true })
    await writeFile(join(repo, 'config', 'secret.env'), 'API_KEY=leaked\n', 'utf8')
    await writeFile(join(repo, 'safe.env'), 'SAFE=1\n', 'utf8')

    const gitMgr = createGitManager({ home: base, worktreesDir })
    const wt = await gitMgr.worktreeCreate({
      root: repo,
      baseRef: 'evil-base',
      branch: 'task/from-evil-base',
      fetchRemote: false,
    })

    expect(wt.copiedFiles).toEqual(['safe.env'])
    expect(await readdir(outsideDir)).toEqual([])
    await expect(lstat(join(outsideDir, 'secret.env'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(wt.path, 'safe.env'), 'utf8')).toBe('SAFE=1\n')
  })

  it('worktreeCreate forwards deniedRoots, home, and platform to copyWorktreeIncludes so in-repo dev state is never copied', async () => {
    const base = await mkdtemp(join(tmpdir(), 'starhive-wt-create-denied-roots-'))
    dirs.push(base)
    const fakeHome = join(base, 'home')
    const repo = join(fakeHome, 'repo')
    const worktreesDir = join(base, 'worktrees')
    const inRepoDevState = join(repo, '.tmp', 'dev', 'state')
    await initRepo(repo, 'main')
    await mkdir(inRepoDevState, { recursive: true })

    await writeFile(join(repo, '.worktreeinclude'), '*.env\n.tmp/dev/state/**\n', 'utf8')
    await writeFile(join(inRepoDevState, 'device.key'), 'PRIVATE_KEY_DATA\n', 'utf8')
    await writeFile(join(inRepoDevState, 'secret.env'), 'ADMIN_TOKEN=topsecret\n', 'utf8')
    await writeFile(join(repo, 'local.env'), 'OK=1\n', 'utf8')

    const gitMgr = createGitManager({
      home: fakeHome,
      worktreesDir,
      deniedRoots: [inRepoDevState],
    })
    const wt = await gitMgr.worktreeCreate({
      root: repo,
      baseRef: 'main',
      branch: 'task/denied-state-guard',
      fetchRemote: false,
    })

    expect(wt.copiedFiles).toEqual(['local.env'])
    expect(await readFile(join(wt.path, 'local.env'), 'utf8')).toBe('OK=1\n')
    await expect(lstat(join(wt.path, '.tmp', 'dev', 'state', 'device.key'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await expect(lstat(join(wt.path, '.tmp', 'dev', 'state', 'secret.env'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
})
