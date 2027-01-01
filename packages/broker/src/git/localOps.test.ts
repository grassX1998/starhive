import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createGitManager } from './runner.js'
import { buildRemoteFetchRefspec } from './remoteOps.js'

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

  it.each([
    ['main', '+refs/heads/main:refs/remotes/origin/main', 'refs/remotes/origin/main'],
    ['origin/main', '+refs/heads/main:refs/remotes/origin/main', 'refs/remotes/origin/main'],
    ['refs/remotes/origin/release/v2', '+refs/heads/release/v2:refs/remotes/origin/release/v2', 'refs/remotes/origin/release/v2'],
    ['refs/heads/master', '+refs/heads/master:refs/remotes/origin/master', 'refs/remotes/origin/master'],
    ['refs/tags/v1.0.0', 'refs/tags/v1.0.0', undefined],
  ])('buildRemoteFetchRefspec normalizes %s -> %s', (rawRef, expectedRefspec, expectedTracking) => {
    const out = buildRemoteFetchRefspec('origin', rawRef)
    expect(out.refspec).toBe(expectedRefspec)
    expect(out.trackingRef).toBe(expectedTracking)
  })

  it('verifyRemoteBaseAlignment atomically updates origin/<base> via explicit refspec and separates not_ancestor vs exitCode=128 error', async () => {
    const { repo, bare } = await createRepoWithOrigin()
    const peer = await mkdtemp(join(tmpdir(), 'starhive-localops-peer-'))
    tempDirs.push(peer)
    gitSync(peer, ['clone', '-b', 'main', bare, '.'])

    // peer 推送新提交到 bare/main，此时 repo 本地 refs/remotes/origin/main 仍停留在旧提交
    await writeFile(join(peer, 'peer.txt'), 'from peer\n', 'utf8')
    gitSync(peer, ['add', 'peer.txt'])
    gitSync(peer, ['commit', '-m', 'peer merge'])
    const peerMergedSha = gitSync(peer, ['rev-parse', 'HEAD'])
    gitSync(peer, ['push', 'origin', 'main'])

    // repo 本地构造一个未合入 main 的分支提交
    gitSync(repo, ['checkout', '-b', 'feat/unmerged'])
    await writeFile(join(repo, 'local.txt'), 'unmerged\n', 'utf8')
    gitSync(repo, ['add', 'local.txt'])
    gitSync(repo, ['commit', '-m', 'unmerged commit'])
    const unmergedSha = gitSync(repo, ['rev-parse', 'HEAD'])

    const git = createGitManager({ allowedRoots: [tmpdir()] })

    // 1) 锁内原子显式 refspec fetch 后，refs/remotes/origin/main 刷新为 peerMergedSha，判 aligned=true
    const aligned = await git.verifyRemoteBaseAlignment!({
      root: repo,
      baseRef: 'origin/main',
      requiredShas: [peerMergedSha],
    })
    expect(aligned.aligned).toBe(true)
    expect(aligned.resolvedHeadSha).toBe(peerMergedSha)
    expect(gitSync(repo, ['rev-parse', 'refs/remotes/origin/main'])).toBe(peerMergedSha)

    // 2) 未合入分支提交（exitCode=1）-> missingShas，无 transientError
    const notAncestor = await git.verifyRemoteBaseAlignment!({
      root: repo,
      baseRef: 'main',
      requiredShas: [unmergedSha],
    })
    expect(notAncestor.aligned).toBe(false)
    expect(notAncestor.missingShas).toEqual([unmergedSha])
    expect(notAncestor.transientError).toBeUndefined()
    expect(notAncestor.resolvedHeadSha).toBe(peerMergedSha)

    // 3) 不存在的提交对象（exitCode=128）-> transientError + errorShas + resolvedHeadSha，绝不吞错为 missingShas
    const fakeSha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'
    const errored = await git.verifyRemoteBaseAlignment!({
      root: repo,
      baseRef: 'main',
      requiredShas: [fakeSha],
    })
    expect(errored.aligned).toBe(false)
    expect(errored.missingShas).toBeUndefined()
    expect(errored.errorShas).toEqual([fakeSha])
    expect(errored.transientError).toContain(peerMergedSha.slice(0, 8))
    expect(errored.transientError).toMatch(/exit=128/)
    expect(errored.resolvedHeadSha).toBe(peerMergedSha)
  })
})
