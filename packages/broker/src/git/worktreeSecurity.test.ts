import { execFile } from 'node:child_process'
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it } from 'vitest'

import { GitError } from './env.js'
import { createGitManager } from './runner.js'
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
      resolveRoot: p => p,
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
})
