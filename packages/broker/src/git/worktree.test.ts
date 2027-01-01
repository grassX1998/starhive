import { execFile } from 'node:child_process'
import { chmod, lstat, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { silentLogger } from '../log.js'
import { parseDiffBranchCommits, parseDiffBranchFiles, parseWorktrees } from './parser.js'
import { createGitManager, type GitManager } from './runner.js'

const dirs: string[] = []

async function newDir(prefix = 'starhive-wt-test-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error !== null) reject(new Error(`${error.message}\n${stderr}`))
      else resolve(stdout)
    })
  })
}

async function createRepo(): Promise<string> {
  const dir = await newDir()
  await git(dir, ['init', '-q', '-b', 'main'])
  await git(dir, ['config', 'user.email', 'test@example.com'])
  await git(dir, ['config', 'user.name', 'Test User'])
  await writeFile(join(dir, 'README.md'), 'root\n')
  await git(dir, ['add', '--', 'README.md'])
  await git(dir, ['commit', '-q', '-m', 'init main'])
  return dir
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('git worktree parser helpers', () => {
  it('parses worktree porcelain -z list', () => {
    const output = [
      'worktree /repo',
      'HEAD 11111111',
      'branch refs/heads/main',
      '',
      'worktree /wt/feat-a',
      'HEAD 22222222',
      'branch refs/heads/feat/a',
      'locked reason',
      '',
      'worktree /wt/detached',
      'HEAD 33333333',
      'detached',
      'prunable gitdir file points to non-existent location',
      '',
      '',
    ].join('\0')
    expect(parseWorktrees(output)).toEqual([
      { path: '/repo', headSha: '11111111', branch: 'main', isMain: true, locked: false, prunable: false },
      { path: '/wt/feat-a', headSha: '22222222', branch: 'feat/a', isMain: false, locked: true, prunable: false },
      { path: '/wt/detached', headSha: '33333333', branch: null, isMain: false, locked: false, prunable: true },
    ])
  })

  it('parses newline-delimited worktree porcelain output for Git < 2.36', () => {
    const output = [
      'worktree /repo',
      'HEAD 11111111',
      'branch refs/heads/main',
      '',
      'worktree /wt/feat-a',
      'HEAD 22222222',
      'branch refs/heads/feat/a',
      'locked reason',
      '',
      'worktree /wt/detached',
      'HEAD 33333333',
      'detached',
      'prunable gitdir file points to non-existent location',
      '',
    ].join('\n')
    expect(parseWorktrees(output)).toEqual([
      { path: '/repo', headSha: '11111111', branch: 'main', isMain: true, locked: false, prunable: false },
      { path: '/wt/feat-a', headSha: '22222222', branch: 'feat/a', isMain: false, locked: true, prunable: false },
      { path: '/wt/detached', headSha: '33333333', branch: null, isMain: false, locked: false, prunable: true },
    ])
  })

  it('parses diffBranch commits and files including renames', () => {
    const commits = parseDiffBranchCommits(
      'aaaa\x00feat: add\x002026-11-25T10:00:00+08:00\x1e',
    )
    expect(commits).toEqual([
      { sha: 'aaaa', subject: 'feat: add', at: '2026-11-25T02:00:00.000Z' },
    ])
    const nameStatus = ['A', 'added.ts', 'R100', 'old.ts', 'new.ts', ''].join('\0')
    const numstat = ['12\t0\tadded.ts', '3\t1\t', 'old.ts', 'new.ts', ''].join('\0')
    expect(parseDiffBranchFiles(nameStatus, numstat)).toEqual([
      { path: 'added.ts', status: 'added', additions: 12, deletions: 0 },
      { path: 'new.ts', origPath: 'old.ts', status: 'renamed', additions: 3, deletions: 1 },
    ])
  })
})

describe('GitManager worktree lifecycle & guards', () => {
  it('creates isolated worktree, copies safe .worktreeinclude files, skips symlinks, and cleans up', async () => {
    const repo = await createRepo()
    const wtRoot = await newDir('starhive-wt-store-')
    const outsideDir = await newDir('starhive-outside-')
    await writeFile(join(outsideDir, 'secret.txt'), 'secret\n')

    await writeFile(join(repo, '.gitignore'), '.env*\nconfig/*.json\n')
    await writeFile(join(repo, '.worktreeinclude'), '# comment\n.env.local\nconfig/*.json\n')
    await git(repo, ['add', '--', '.gitignore', '.worktreeinclude'])
    await git(repo, ['commit', '-q', '-m', 'add gitignore'])
    await writeFile(join(repo, '.env.local'), 'PORT=3000\n')
    await mkdir(join(repo, 'config'), { recursive: true })
    await writeFile(join(repo, 'config', 'dev.json'), '{"ok":true}\n')
    await symlink(join(outsideDir, 'secret.txt'), join(repo, '.env.escape'))
    await symlink(join(outsideDir, 'secret.txt'), join(repo, 'config', 'escape.json'))

    const stages: Array<{ id: string; status: string }> = []
    const gitMgr: GitManager = createGitManager({
      home: repo,
      worktreesDir: wtRoot,
      logger: silentLogger,
    })

    const created = await gitMgr.worktreeCreate(
      { root: repo, baseRef: 'main', branch: 'feat/wt-one', copyPatterns: ['.env.escape'] },
      {
        onStage(id, status) {
          stages.push({ id, status })
        },
      },
    )

    expect(created.branch).toBe('feat/wt-one')
    expect(created.baseBranch).toBe('main')
    expect(created.path.startsWith(wtRoot)).toBe(true)
    expect(created.copiedFiles).toEqual(['.env.local', 'config/dev.json'])
    expect(await readFile(join(created.path, '.env.local'), 'utf8')).toBe('PORT=3000\n')
    expect(await readFile(join(created.path, 'config', 'dev.json'), 'utf8')).toBe('{"ok":true}\n')
    await expect(lstat(join(created.path, '.env.escape'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(lstat(join(created.path, 'config', 'escape.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(stages.some(s => s.id === 'fetch' && s.status === 'skipped')).toBe(true)
    expect(stages.some(s => s.id === 'checkout' && s.status === 'done')).toBe(true)
    expect(stages.some(s => s.id === 'files' && s.status === 'done')).toBe(true)

    const listed = await gitMgr.worktreeList({ root: repo })
    expect(listed.worktrees).toHaveLength(2)
    expect(listed.worktrees.find(wt => wt.branch === 'feat/wt-one')).toMatchObject({
      isMain: false,
      locked: false,
    })

    // Freshly created worktree branch with no commits yet is an ancestor of main,
    // but must report hasCommits=false so UI does not mislabel it as "merged".
    const freshCheck = await gitMgr.mergeCheck({
      root: created.path,
      branch: 'feat/wt-one',
      baseRef: 'main',
    })
    expect(freshCheck.isAncestor).toBe(true)
    expect(freshCheck.hasCommits).toBe(false)
    expect(freshCheck.dirtyFiles).toBe(0)

    // Rename & merge check & diffBranch & MERGE_BASE diffBase
    await writeFile(join(created.path, 'README.md'), 'from wt\n')
    await gitMgr.stage({ root: created.path, paths: ['README.md'] })
    await gitMgr.commit({ root: created.path, message: 'feat: wt commit' })

    const diffBranch = await gitMgr.diffBranch({ root: created.path, baseRef: 'main' })
    expect(diffBranch.aheadCommits).toHaveLength(1)
    expect(diffBranch.aheadCommits[0]?.subject).toBe('feat: wt commit')
    expect(diffBranch.files).toEqual([
      { path: 'README.md', status: 'modified', additions: 1, deletions: 1 },
    ])

    const mergeBaseChunk = await gitMgr.diffBase({
      root: created.path,
      path: 'README.md',
      ref: 'MERGE_BASE',
      baseRef: 'main',
    })
    expect(Buffer.from(mergeBaseChunk.data, 'base64').toString('utf8')).toBe('root\n')

    const beforeMerge = await gitMgr.mergeCheck({
      root: created.path,
      branch: 'feat/wt-one',
      baseRef: 'main',
    })
    expect(beforeMerge.isAncestor).toBe(false)
    expect(beforeMerge.hasCommits).toBe(true)
    expect(beforeMerge.dirtyFiles).toBe(0)

    const renamed = await gitMgr.branchRename({
      root: created.path,
      oldBranch: 'feat/wt-one',
      newBranch: 'feat/wt-renamed',
    })
    expect(renamed.branch).toBe('feat/wt-renamed')

    await git(repo, ['merge', '--ff-only', 'feat/wt-renamed'])
    const afterMerge = await gitMgr.mergeCheck({
      root: created.path,
      branch: 'feat/wt-renamed',
      baseRef: 'main',
    })
    expect(afterMerge.isAncestor).toBe(true)
    expect(afterMerge.hasCommits).toBe(true)

    await gitMgr.worktreeRemove({ root: repo, path: created.path, force: true })
    await gitMgr.branchDelete({ root: repo, branch: 'feat/wt-renamed' })
    expect((await gitMgr.worktreeList({ root: repo })).worktrees).toHaveLength(1)
  })

  it('fetches from local bare remote and branches off remote SHA without tracking origin/main', async () => {
    const remoteRepo = await newDir('starhive-remote-')
    await git(remoteRepo, ['init', '--bare', '-q', '-b', 'main'])
    const localRepo = await createRepo()
    await git(localRepo, ['remote', 'add', 'origin', remoteRepo])
    await git(localRepo, ['push', '-u', 'origin', 'main'])

    // Push a newer commit from a second clone
    const otherClone = await newDir('starhive-other-')
    await git(otherClone, ['clone', '-q', remoteRepo, '.'])
    await git(otherClone, ['config', 'user.email', 'other@example.com'])
    await git(otherClone, ['config', 'user.name', 'Other'])
    await writeFile(join(otherClone, 'upstream.txt'), 'new remote\n')
    await git(otherClone, ['add', '--', 'upstream.txt'])
    await git(otherClone, ['commit', '-q', '-m', 'upstream commit'])
    await git(otherClone, ['push', 'origin', 'main'])

    const wtRoot = await newDir('starhive-wt-fetch-')
    const gitMgr = createGitManager({ home: localRepo, worktreesDir: wtRoot, logger: silentLogger })
    const created = await gitMgr.worktreeCreate({
      root: localRepo,
      baseRef: 'main',
      branch: 'feat/from-remote',
      fetchRemote: true,
    })

    expect(await readFile(join(created.path, 'upstream.txt'), 'utf8')).toBe('new remote\n')
    const upstreamCheck = await git(created.path, ['branch', '--list', '--format=%(upstream:short)', 'feat/from-remote'])
    expect(upstreamCheck.trim()).toBe('')
  })

  it('uses FETCH_HEAD over stale remote-tracking ref when remote fetch refspec is restricted', async () => {
    const remoteRepo = await newDir('starhive-remote-refspec-')
    await git(remoteRepo, ['init', '--bare', '-q', '-b', 'main'])
    const localRepo = await createRepo()
    await git(localRepo, ['remote', 'add', 'origin', remoteRepo])
    await git(localRepo, ['push', '-u', 'origin', 'main'])
    await git(localRepo, ['checkout', '-q', '-b', 'release'])
    await git(localRepo, ['push', '-u', 'origin', 'release'])
    await git(localRepo, ['checkout', '-q', 'main'])
    // Simulate a single-branch refspec that only updates refs/remotes/origin/main
    await git(localRepo, [
      'config',
      'remote.origin.fetch',
      '+refs/heads/main:refs/remotes/origin/main',
    ])

    // Push a newer commit on release from another clone
    const otherClone = await newDir('starhive-other-refspec-')
    await git(otherClone, ['clone', '-q', '-b', 'release', remoteRepo, '.'])
    await git(otherClone, ['config', 'user.email', 'other@example.com'])
    await git(otherClone, ['config', 'user.name', 'Other'])
    await writeFile(join(otherClone, 'release-new.txt'), 'fresh release\n')
    await git(otherClone, ['add', '--', 'release-new.txt'])
    await git(otherClone, ['commit', '-q', '-m', 'release advance'])
    await git(otherClone, ['push', 'origin', 'release'])

    const wtRoot = await newDir('starhive-wt-refspec-')
    const gitMgr = createGitManager({ home: localRepo, worktreesDir: wtRoot, logger: silentLogger })
    const created = await gitMgr.worktreeCreate({
      root: localRepo,
      baseRef: 'release',
      branch: 'feat/from-fresh-release',
      fetchRemote: true,
    })

    expect(await readFile(join(created.path, 'release-new.txt'), 'utf8')).toBe('fresh release\n')
  })

  it('blocks git.checkout when beforeCheckout guard throws CONFLICT', async () => {
    const repo = await createRepo()
    await git(repo, ['branch', 'other'])
    const gitMgr = createGitManager({
      home: repo,
      logger: silentLogger,
      beforeCheckout: () => {
        const err = new Error('busy') as Error & { code: string }
        err.code = 'CONFLICT'
        throw err
      },
    })
    await expect(gitMgr.checkout({ root: repo, branch: 'other' })).rejects.toMatchObject({
      code: 'CONFLICT',
    })
  })

  it('distinguishes untouched worktree branches from merged branches even after base advances or without starhiveBaseSha config', async () => {
    const repo = await createRepo()
    const wtRoot = await newDir('starhive-wt-has-commits-')
    const gitMgr = createGitManager({ home: repo, worktreesDir: wtRoot, logger: silentLogger })

    const created = await gitMgr.worktreeCreate({
      root: repo,
      baseRef: 'main',
      branch: 'task/untouched',
    })
    // Simulate a legacy worktree branch created before starhiveBaseSha config existed
    await git(repo, ['config', '--local', '--unset', 'branch.task/untouched.starhiveBaseSha'])

    // Advance main while task/untouched stays untouched
    await writeFile(join(repo, 'other.txt'), 'main moved forward\n')
    await git(repo, ['add', '--', 'other.txt'])
    await git(repo, ['commit', '-q', '-m', 'main advance'])

    const untouchedCheck = await gitMgr.mergeCheck({
      root: created.path,
      branch: 'task/untouched',
      baseRef: 'main',
    })
    expect(untouchedCheck.isAncestor).toBe(true)
    expect(untouchedCheck.hasCommits).toBe(false)
    expect(untouchedCheck.dirtyFiles).toBe(0)

    // Make a commit on the legacy branch and 3-way merge it into main
    await writeFile(join(created.path, 'feature.txt'), 'new work\n')
    await gitMgr.stage({ root: created.path, paths: ['feature.txt'] })
    await gitMgr.commit({ root: created.path, message: 'feat: work on legacy branch' })
    await git(repo, ['merge', '--no-ff', '-m', 'merge task/untouched', 'task/untouched'])

    const mergedCheck = await gitMgr.mergeCheck({
      root: created.path,
      branch: 'task/untouched',
      baseRef: 'main',
    })
    expect(mergedCheck.isAncestor).toBe(true)
    expect(mergedCheck.hasCommits).toBe(true)

    // Resetting branch back to its base commit restores hasCommits=false
    await git(created.path, ['reset', '--hard', 'HEAD~1'])
    const resetCheck = await gitMgr.mergeCheck({
      root: created.path,
      branch: 'task/untouched',
      baseRef: 'main',
    })
    expect(resetCheck.isAncestor).toBe(true)
    expect(resetCheck.hasCommits).toBe(false)
  })

  it('uses remote tracking base ref when local base branch is stale behind origin/main', async () => {
    const remoteRepo = await newDir('starhive-remote-stale-')
    await git(remoteRepo, ['init', '--bare', '-q', '-b', 'main'])
    const localRepo = await createRepo()
    await git(localRepo, ['remote', 'add', 'origin', remoteRepo])
    await git(localRepo, ['push', '-u', 'origin', 'main'])

    // Advance origin/main by two commits in another clone while localRepo main stays stale
    const otherClone = await newDir('starhive-other-stale-')
    await git(otherClone, ['clone', '-q', remoteRepo, '.'])
    await git(otherClone, ['config', 'user.email', 'other@example.com'])
    await git(otherClone, ['config', 'user.name', 'Other'])
    await writeFile(join(otherClone, 'u1.txt'), 'one\n')
    await git(otherClone, ['add', '--', 'u1.txt'])
    await git(otherClone, ['commit', '-q', '-m', 'upstream 1'])
    await writeFile(join(otherClone, 'u2.txt'), 'two\n')
    await git(otherClone, ['add', '--', 'u2.txt'])
    await git(otherClone, ['commit', '-q', '-m', 'upstream 2'])
    await git(otherClone, ['push', 'origin', 'main'])

    const wtRoot = await newDir('starhive-wt-stale-')
    const gitMgr = createGitManager({ home: localRepo, worktreesDir: wtRoot, logger: silentLogger })
    const created = await gitMgr.worktreeCreate({
      root: localRepo,
      baseRef: 'main',
      branch: 'task/from-origin',
      fetchRemote: true,
    })

    // Fresh branch off origin/main must not report stale commits between local main and origin/main
    const freshCheck = await gitMgr.mergeCheck({
      root: created.path,
      branch: 'task/from-origin',
      baseRef: 'main',
    })
    expect(freshCheck.isAncestor).toBe(true)
    expect(freshCheck.hasCommits).toBe(false)
    expect(freshCheck.unpushedCommits).toBe(0)

    // Add 1 commit: unpushedCommits and diffBranch should only count this 1 commit
    await writeFile(join(created.path, 'feat.txt'), 'feature\n')
    await gitMgr.stage({ root: created.path, paths: ['feat.txt'] })
    await gitMgr.commit({ root: created.path, message: 'feat: one commit' })

    const beforeMerge = await gitMgr.mergeCheck({
      root: created.path,
      branch: 'task/from-origin',
      baseRef: 'main',
    })
    expect(beforeMerge.isAncestor).toBe(false)
    expect(beforeMerge.hasCommits).toBe(true)
    expect(beforeMerge.unpushedCommits).toBe(1)

    const diffBranch = await gitMgr.diffBranch({ root: created.path, baseRef: 'main' })
    expect(diffBranch.aheadCommits).toHaveLength(1)
    expect(diffBranch.aheadCommits[0]?.subject).toBe('feat: one commit')

    // Push branch, merge into origin/main from otherClone, fetch origin/main (local main still stale)
    await git(created.path, ['push', '-u', 'origin', 'task/from-origin'])
    await git(otherClone, ['fetch', 'origin'])
    await git(otherClone, ['merge', '--no-ff', '-m', 'merge feat', 'origin/task/from-origin'])
    await git(otherClone, ['push', 'origin', 'main'])
    await git(localRepo, ['fetch', 'origin', 'main'])

    const afterRemoteMerge = await gitMgr.mergeCheck({
      root: created.path,
      branch: 'task/from-origin',
      baseRef: 'main',
    })
    expect(afterRemoteMerge.isAncestor).toBe(true)
    expect(afterRemoteMerge.hasCommits).toBe(true)
    expect(afterRemoteMerge.unpushedCommits).toBe(0)
  })

  it('falls back to porcelain without -z on Git < 2.36 when listing and removing worktrees', async () => {
    const repo = await createRepo()
    const wtRoot = await newDir('starhive-wt-oldgit-')
    const fakeBinDir = await newDir('starhive-fakegit-')
    const realGit = (
      await new Promise<string>((resolve, reject) => {
        execFile('/bin/sh', ['-lc', 'command -v git'], { encoding: 'utf8' }, (err, out) => {
          if (err !== null) reject(err)
          else resolve(out.trim())
        })
      })
    ).trim()
    const fakeGitPath = join(fakeBinDir, 'git')
    await writeFile(
      fakeGitPath,
      [
        '#!/bin/sh',
        'for arg in "$@"; do',
        '  if [ "$arg" = "-z" ]; then has_z=1; fi',
        '  if [ "$arg" = "worktree" ]; then has_wt=1; fi',
        '  if [ "$arg" = "list" ]; then has_list=1; fi',
        'done',
        'if [ "$has_wt" = "1" ] && [ "$has_list" = "1" ] && [ "$has_z" = "1" ]; then',
        "  printf '%s\\n' \"error: unknown switch \\`z'\" >&2",
        '  printf "%s\\n" "usage: git worktree list [<options>]" >&2',
        '  exit 129',
        'fi',
        `exec "${realGit}" "$@"`,
        '',
      ].join('\n'),
    )
    await chmod(fakeGitPath, 0o755)

    const gitMgr = createGitManager({
      home: repo,
      worktreesDir: wtRoot,
      env: { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH ?? ''}` },
      logger: silentLogger,
    })

    const created = await gitMgr.worktreeCreate({
      root: repo,
      baseRef: 'main',
      branch: 'feat/git-234',
    })
    const listed = await gitMgr.worktreeList({ root: repo })
    expect(listed.worktrees).toHaveLength(2)
    expect(listed.worktrees.find(wt => wt.branch === 'feat/git-234')).toBeDefined()

    await gitMgr.worktreeRemove({ root: repo, path: created.path, force: true })
    await gitMgr.branchDelete({ root: repo, branch: 'feat/git-234', force: true })
    expect((await gitMgr.worktreeList({ root: repo })).worktrees).toHaveLength(1)
  })

  it('falls back to local branch with warning when fetchRemote is true and remote lacks baseRef', async () => {
    const remoteRepo = await newDir('starhive-remote-local-only-')
    await git(remoteRepo, ['init', '--bare', '-q', '-b', 'main'])
    const localRepo = await createRepo()
    await git(localRepo, ['remote', 'add', 'origin', remoteRepo])
    await git(localRepo, ['push', '-u', 'origin', 'main'])

    await git(localRepo, ['checkout', '-q', '-b', 'feat/local-wip'])
    await writeFile(join(localRepo, 'local-wip.txt'), 'unpushed local branch\n')
    await git(localRepo, ['add', '--', 'local-wip.txt'])
    await git(localRepo, ['commit', '-q', '-m', 'local wip commit'])

    const stages: Array<{ id: string; status: string; detail?: string }> = []
    const wtRoot = await newDir('starhive-wt-local-only-')
    const gitMgr = createGitManager({ home: localRepo, worktreesDir: wtRoot, logger: silentLogger })
    const created = await gitMgr.worktreeCreate(
      {
        root: localRepo,
        baseRef: 'feat/local-wip',
        branch: 'task/from-local-wip',
        fetchRemote: true,
      },
      {
        onStage: (id, status, detail) => {
          stages.push({ id, status, ...(detail !== undefined ? { detail } : {}) })
        },
      },
    )

    expect(created.baseBranch).toBe('feat/local-wip')
    expect(await readFile(join(created.path, 'local-wip.txt'), 'utf8')).toBe('unpushed local branch\n')
    expect(
      stages.find(s => s.id === 'fetch' && s.status === 'warning')?.detail,
    ).toContain('origin/feat/local-wip')

    // Missing both remotely and locally still fails
    await expect(
      gitMgr.worktreeCreate({
        root: localRepo,
        baseRef: 'feat/nowhere',
        branch: 'task/nowhere',
        fetchRemote: true,
      }),
    ).rejects.toThrow(/couldn't find remote ref|找不到该引用/i)

    // Non-missing-ref fetch failure (e.g. unreachable remote) still fails instead of using stale local main
    await git(localRepo, ['remote', 'set-url', 'origin', join(wtRoot, 'missing-remote.git')])
    await expect(
      gitMgr.worktreeCreate({
        root: localRepo,
        baseRef: 'main',
        branch: 'task/unreachable',
        fetchRemote: true,
      }),
    ).rejects.toThrow()
  })

  it('mergeCheck reports NOT_FOUND instead of missing git binary when worktree directory was removed', async () => {
    const repo = await createRepo()
    const wtRoot = await newDir('starhive-wt-missing-')
    const gitMgr = createGitManager({ home: repo, worktreesDir: wtRoot, logger: silentLogger })

    await expect(
      gitMgr.mergeCheck({
        root: join(wtRoot, 'does-not-exist'),
        branch: 'task/gone',
        baseRef: 'main',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('mergeCheck detects untracked directories via normal mode, syncBranch reports switched branch, and force worktreeRemove cleans nested git repo', async () => {
    const repo = await createRepo()
    const wtRoot = await newDir('starhive-wt-normal-mode-')
    const observed: Array<{ root: string; branch: string | null }> = []
    const gitMgr = createGitManager({
      home: repo,
      worktreesDir: wtRoot,
      logger: silentLogger,
      onBranchChanged: (rootPath, branch) => {
        observed.push({ root: rootPath, branch })
      },
    })

    const created = await gitMgr.worktreeCreate({
      root: repo,
      baseRef: 'main',
      branch: 'task/nested-dirty',
      fetchRemote: false,
    })

    // Create an untracked directory containing a nested git repository
    const nestedDir = join(created.path, 'nested-repo')
    await mkdir(nestedDir, { recursive: true })
    await git(nestedDir, ['init', '-q', '-b', 'main'])
    await git(nestedDir, ['config', 'user.email', 'test@starhive.local'])
    await git(nestedDir, ['config', 'user.name', 'Starhive Test'])
    await writeFile(join(nestedDir, 'file.txt'), 'nested\n')
    await git(nestedDir, ['add', 'file.txt'])
    await git(nestedDir, ['commit', '-q', '-m', 'nested init'])

    const dirtyCheck = await gitMgr.mergeCheck({
      root: created.path,
      branch: 'task/nested-dirty',
      baseRef: 'main',
    })
    expect(dirtyCheck.dirtyFiles).toBeGreaterThan(0)

    await git(created.path, ['checkout', '-q', '-b', 'feat/switched'])
    const synced = await gitMgr.syncBranch?.(created.path)
    expect(synced).toBe('feat/switched')
    expect(observed.at(-1)).toEqual({ root: created.path, branch: 'feat/switched' })

    // Force worktree removal should succeed even with a nested git repository inside
    await gitMgr.worktreeRemove({ root: repo, path: created.path, force: true })
    await expect(lstat(created.path)).rejects.toThrow()
  })

  it('aborts blocking git fetch within hundreds of ms when AbortSignal fires without leaving child process', async () => {
    const remoteRepo = await newDir('starhive-slow-remote-')
    await git(remoteRepo, ['init', '--bare', '-q', '-b', 'main'])
    const localRepo = await createRepo()
    await git(localRepo, ['remote', 'add', 'origin', remoteRepo])
    await git(localRepo, ['push', '-q', '-u', 'origin', 'main'])

    const scriptDir = await newDir('starhive-slow-uploadpack-')
    const pidFile = join(scriptDir, 'uploadpack.pid')
    const slowUploadPack = join(scriptDir, 'slow-upload-pack.sh')
    await writeFile(slowUploadPack, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`, 'utf8')
    await chmod(slowUploadPack, 0o755)
    await git(localRepo, ['config', 'remote.origin.uploadpack', slowUploadPack])

    const wtRoot = await newDir('starhive-wt-abort-fetch-')
    const gitMgr = createGitManager({ home: localRepo, worktreesDir: wtRoot, logger: silentLogger })
    const ctrl = new AbortController()

    const startedAt = Date.now()
    const promise = gitMgr.worktreeCreate(
      { root: localRepo, baseRef: 'main', branch: 'task/abort-fetch', fetchRemote: true },
      { signal: ctrl.signal },
    )

    // 等待 slow-upload-pack 启动并写入 PID
    let childPid = 0
    for (let i = 0; i < 100; i += 1) {
      const raw = await readFile(pidFile, 'utf8').catch(() => '')
      const parsed = Number.parseInt(raw.trim(), 10)
      if (Number.isInteger(parsed) && parsed > 0) {
        childPid = parsed
        break
      }
      await new Promise(r => setTimeout(r, 20))
    }
    expect(childPid).toBeGreaterThan(0)

    const abortAt = Date.now()
    ctrl.abort()
    await expect(promise).rejects.toMatchObject({ code: 'BAD_REQUEST', message: '已取消创建 Worktree' })
    expect(Date.now() - abortAt).toBeLessThan(1_000)
    expect(Date.now() - startedAt).toBeLessThan(5_000)

    // 等待内核回收子进程后确认无残留
    await new Promise(r => setTimeout(r, 100))
    const alive = (() => {
      try {
        process.kill(childPid, 0)
        return true
      } catch {
        return false
      }
    })()
    if (alive) {
      try { process.kill(childPid, 'SIGKILL') } catch { /* ignore */ }
    }
    expect(alive).toBe(false)
  })

  it('rolls back created worktree directory and branch when aborted after checkout', async () => {
    const repo = await createRepo()
    const wtRoot = await newDir('starhive-wt-rollback-')
    const gitMgr = createGitManager({ home: repo, worktreesDir: wtRoot, logger: silentLogger })
    const ctrl = new AbortController()

    await expect(
      gitMgr.worktreeCreate(
        {
          root: repo,
          baseRef: 'main',
          branch: 'task/rollback-me',
          fetchRemote: false,
        },
        {
          signal: ctrl.signal,
          onStage: (stage, status) => {
            if (stage === 'checkout' && status === 'done') {
              ctrl.abort()
            }
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: '已取消创建 Worktree' })

    // 确认 worktree 注册、目录与新分支均已回滚清理
    expect((await gitMgr.worktreeList({ root: repo })).worktrees).toHaveLength(1)
    const branchList = await git(repo, ['branch', '--list', 'task/rollback-me'])
    expect(branchList.trim()).toBe('')
    const repoSlugDir = join(wtRoot, repo.split('/').at(-1)!)
    const leftovers = await readdir(repoSlugDir).catch(() => [])
    expect(leftovers).toEqual([])
  })

  it('worktreeRemove cleans unregistered orphan directory within worktreesDir and prunes', async () => {
    const repo = await createRepo()
    const wtRoot = await newDir('starhive-wt-orphan-')
    const gitMgr = createGitManager({ home: repo, worktreesDir: wtRoot, logger: silentLogger })

    const orphanDir = join(wtRoot, 'orphan-repo', 'task-orphan-deadbeef')
    await mkdir(orphanDir, { recursive: true })
    await writeFile(join(orphanDir, 'leftover.txt'), 'orphan\n', 'utf8')

    await gitMgr.worktreeRemove({ root: repo, path: orphanDir, force: true })
    await expect(lstat(orphanDir)).rejects.toThrow()
    expect((await gitMgr.worktreeList({ root: repo })).worktrees).toHaveLength(1)
  })

  it('worktreeCreate(detached: true) checks out origin/<defaultBranch> without creating a branch, degrades offline, and cleans up cleanly', async () => {
    const repo = await createRepo()
    const bare = await newDir('starhive-wt-bare-ro-')
    const other = await newDir('starhive-wt-other-ro-')
    const wtRoot = await newDir('starhive-wt-detached-')

    await git(bare, ['init', '--bare', '-b', 'main'])
    await git(repo, ['remote', 'add', 'origin', bare])
    await git(repo, ['push', '-u', 'origin', 'main'])

    // Push a newer commit from another clone while main repo sits on a stale branch
    await git(other, ['clone', bare, '.'])
    await git(other, ['config', 'user.email', 'test@example.com'])
    await git(other, ['config', 'user.name', 'Test'])
    await writeFile(join(other, 'README.md'), '# latest-on-origin\n', 'utf8')
    await git(other, ['add', 'README.md'])
    await git(other, ['commit', '-m', 'remote advance'])
    await git(other, ['push', 'origin', 'main'])
    const latestOriginSha = (await git(other, ['rev-parse', 'HEAD'])).trim()

    await git(repo, ['checkout', '-b', 'feat/stale-local'])
    const branchesBefore = (await git(repo, ['branch', '--format=%(refname:short)'])).trim().split('\n').sort()

    const gitMgr = createGitManager({ home: repo, worktreesDir: wtRoot, logger: silentLogger })
    const created = await gitMgr.worktreeCreate({
      root: repo,
      baseRef: 'main',
      detached: true,
      fetchRemote: true,
      copyPatterns: ['.env'],
    })

    expect(created.detached).toBe(true)
    expect(created.headSha).toBe(latestOriginSha)
    expect(created.branch).toBe(`detached:${latestOriginSha.slice(0, 8)}`)
    expect(created.copiedFiles).toEqual([])
    expect(created.path).toMatch(/[/\\]ro-[0-9a-f]{12}$/)
    expect(await readFile(join(created.path, 'README.md'), 'utf8')).toBe('# latest-on-origin\n')

    // Zero new local branches created
    const branchesAfter = (await git(repo, ['branch', '--format=%(refname:short)'])).trim().split('\n').sort()
    expect(branchesAfter).toEqual(branchesBefore)

    // Remove detached worktree leaves no directory or registration
    await gitMgr.worktreeRemove({ root: repo, path: created.path, force: true })
    await expect(lstat(created.path)).rejects.toThrow()
    expect((await gitMgr.worktreeList({ root: repo })).worktrees).toHaveLength(1)

    // Offline / unreachable remote gracefully falls back to local origin/main with warning
    await git(repo, ['fetch', 'origin', 'main:refs/remotes/origin/main'])
    await git(repo, ['remote', 'set-url', 'origin', '/nonexistent/unreachable-remote.git'])
    const stages: Array<{ stage: string; status: string; detail?: string }> = []
    const degraded = await gitMgr.worktreeCreate(
      { root: repo, baseRef: 'main', detached: true, fetchRemote: true },
      { onStage: (stage, status, detail) => stages.push({ stage, status, ...(detail ? { detail } : {}) }) },
    )
    expect(degraded.detached).toBe(true)
    expect(degraded.headSha).toBe(latestOriginSha)
    expect(stages.some(s => s.stage === 'fetch' && s.status === 'warning')).toBe(true)

    await gitMgr.worktreeRemove({ root: repo, path: degraded.path, force: true })
    expect((await gitMgr.worktreeList({ root: repo })).worktrees).toHaveLength(1)

    // strictFetch: true 禁用静默降级，远端不可达时必须直接抛错
    await expect(
      gitMgr.worktreeCreate({ root: repo, baseRef: 'main', detached: true, fetchRemote: true, strictFetch: true }),
    ).rejects.toThrow()
  })

  it('isAncestor & aheadOfBase accurately recognize reset-to-origin no-op even when hasCommits is true', async () => {
    const repo = await createRepo()
    const bare = await newDir('starhive-wt-bare-noop-')
    const other = await newDir('starhive-wt-other-noop-')
    const wtRoot = await newDir('starhive-wt-noop-')

    await git(bare, ['init', '--bare', '-b', 'main'])
    await git(repo, ['remote', 'add', 'origin', bare])
    await git(repo, ['push', '-u', 'origin', 'main'])

    const gitMgr = createGitManager({ home: repo, worktreesDir: wtRoot, logger: silentLogger })
    const wt = await gitMgr.worktreeCreate({ root: repo, baseRef: 'main', branch: 'task/fix-noop' })

    // Remote advances by 1 commit
    await git(other, ['clone', bare, '.'])
    await git(other, ['config', 'user.email', 'test@example.com'])
    await git(other, ['config', 'user.name', 'Test'])
    await writeFile(join(other, 'README.md'), '# wave-merged\n', 'utf8')
    await git(other, ['add', 'README.md'])
    await git(other, ['commit', '-m', 'wave merged'])
    await git(other, ['push', 'origin', 'main'])
    const waveSha = (await git(other, ['rev-parse', 'HEAD'])).trim()

    await git(wt.path, ['fetch', 'origin', 'main'])
    await git(wt.path, ['reset', '--hard', 'origin/main'])

    expect(await gitMgr.isAncestor!(repo, waveSha, 'refs/remotes/origin/main')).toBe(true)
    const mc = await gitMgr.mergeCheck({ root: wt.path, branch: 'task/fix-noop', baseRef: 'main' })
    expect(mc.hasCommits).toBe(true)
    expect(mc.dirtyFiles).toBe(0)
    const ahead = await gitMgr.aheadOfBase!(wt.path, 'main', 'task/fix-noop')
    expect(ahead.aheadOfBase).toBe(0)
    expect(ahead.isAncestorOfBase).toBe(true)
  })
})
