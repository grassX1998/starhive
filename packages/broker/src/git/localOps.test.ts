import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createGitManager } from './runner.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

async function createRepoWithOrigin(): Promise<{ repo: string; bare: string }> {
  const repo = await mkdtemp(join(tmpdir(), 'starhive-localops-repo-'))
  const bare = await mkdtemp(join(tmpdir(), 'starhive-localops-bare-'))
  tempDirs.push(repo, bare)
  gitSync(bare, ['init', '--bare', '-b', 'main'])
  gitSync(repo, ['init', '-b', 'main'])
  await writeFile(join(repo, 'README.md'), 'v1\n', 'utf8')
  gitSync(repo, ['add', '.'])
  gitSync(repo, ['commit', '-m', 'init'])
  gitSync(repo, ['remote', 'add', 'origin', bare])
  gitSync(repo, ['push', '-u', 'origin', 'main'])
  gitSync(repo, ['remote', 'set-head', 'origin', 'main'])
  return { repo, bare }
}

describe('git/localOps inspectDirectory branch health', () => {
  it('detects healthy default branch, non-default branch behind origin, dirty state, and detached HEAD', async () => {
    const { repo } = await createRepoWithOrigin()
    const git = createGitManager({ allowedRoots: [tmpdir()] })

    // 1. Healthy on default branch
    const healthy = await git.inspectDirectory!(repo)
    expect(healthy.vcsKind).toBe('git-remote')
    expect(healthy.defaultBranch).toBe('main')
    expect(healthy.currentBranch).toBe('main')
    expect(healthy.isDetached).toBe(false)
    expect(healthy.behindDefaultBranch).toBe(0)
    expect(healthy.dirty).toBe(false)

    // 2. Create feature branch at v1, then advance main & origin/main by 2 commits
    gitSync(repo, ['checkout', '-b', 'feat/old-work'])
    gitSync(repo, ['checkout', 'main'])
    await writeFile(join(repo, 'a.txt'), 'a\n', 'utf8')
    gitSync(repo, ['add', 'a.txt'])
    gitSync(repo, ['commit', '-m', 'c2'])
    await writeFile(join(repo, 'b.txt'), 'b\n', 'utf8')
    gitSync(repo, ['add', 'b.txt'])
    gitSync(repo, ['commit', '-m', 'c3'])
    gitSync(repo, ['push', 'origin', 'main'])

    // Switch back to feat/old-work and leave a dirty file
    gitSync(repo, ['checkout', 'feat/old-work'])
    await writeFile(join(repo, 'README.md'), 'dirty\n', 'utf8')

    const drifted = await git.inspectDirectory!(repo)
    expect(drifted.currentBranch).toBe('feat/old-work')
    expect(drifted.defaultBranch).toBe('main')
    expect(drifted.isDetached).toBe(false)
    expect(drifted.behindDefaultBranch).toBe(2)
    expect(drifted.dirty).toBe(true)

    // 3. Clean up and switch to detached HEAD (1 commit behind main)
    gitSync(repo, ['checkout', '--', 'README.md'])
    const parentSha = gitSync(repo, ['rev-parse', 'main~1'])
    gitSync(repo, ['checkout', '--detach', parentSha])

    const detached = await git.inspectDirectory!(repo)
    expect(detached.currentBranch).toBeUndefined()
    expect(detached.isDetached).toBe(true)
    expect(detached.defaultBranch).toBe('main')
    expect(detached.behindDefaultBranch).toBe(1)
    expect(detached.dirty).toBe(false)
  })
})
