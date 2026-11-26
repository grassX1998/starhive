import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  bumpSemver,
  classifyCommitBump,
  findLatestStableTag,
  hasSkipReleaseMarker,
  parseStableSemver,
  resolveAutoReleasePlan,
  resolveExplicitReleasePlan,
  resolvePlanFromGit,
} from './resolve-next-version.mjs'

describe('resolve-next-version', () => {
  const tempDirs = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('finds latest stable SemVer tag numerically rather than lexicographically', () => {
    expect(findLatestStableTag(['v0.2.3', 'v0.10.0', 'v0.9.9', 'v0.11.0-rc.1', 'notes'])).toBe('v0.10.0')
    expect(findLatestStableTag(['v0.2.0-rc.1'])).toBeUndefined()
    expect(parseStableSemver('v1.2.3')).toEqual({ major: 1, minor: 2, patch: 3 })
    expect(parseStableSemver('v1.2.3-rc.1')).toBeUndefined()
  })

  it('classifies conventional commits and breaking changes', () => {
    expect(classifyCommitBump('feat(web): 新增自动发版图标', '', 0)).toBe('minor')
    expect(classifyCommitBump('fix(broker): 修复归档卡死', '', 0)).toBe('patch')
    expect(classifyCommitBump('perf(gateway): 降低推送延迟', '', 0)).toBe('patch')
    expect(classifyCommitBump('refactor(web): 精简状态订阅', '', 0)).toBe('patch')
    expect(classifyCommitBump('docs: 更新 README', '', 0)).toBe('none')
    expect(classifyCommitBump('chore(ci): 调整缓存参数', '', 0)).toBe('none')
    expect(classifyCommitBump('test(broker): 补充用例', '', 0)).toBe('none')
    expect(classifyCommitBump('Merge pull request #12 from foo/bar', '', 0)).toBe('none')
    expect(classifyCommitBump('misc non-conventional fix', '', 0)).toBe('patch')

    // 0.x.y 阶段 breaking 升 minor，1.x.y 以上升 major
    expect(classifyCommitBump('feat(protocol)!: 变更事件结构', '', 0)).toBe('minor')
    expect(classifyCommitBump('feat(protocol)!: 变更事件结构', '', 1)).toBe('major')
    expect(classifyCommitBump('chore: drop legacy api', 'BREAKING CHANGE: old endpoint removed', 1)).toBe('major')
    expect(classifyCommitBump('chore: drop legacy api', 'BREAKING-CHANGE: old endpoint removed', 0)).toBe('minor')
  })

  it('bumps SemVer versions correctly', () => {
    expect(bumpSemver(undefined, 'patch')).toEqual({ major: 0, minor: 1, patch: 0 })
    expect(bumpSemver({ major: 0, minor: 2, patch: 3 }, 'patch')).toEqual({ major: 0, minor: 2, patch: 4 })
    expect(bumpSemver({ major: 0, minor: 2, patch: 3 }, 'minor')).toEqual({ major: 0, minor: 3, patch: 0 })
    expect(bumpSemver({ major: 1, minor: 2, patch: 3 }, 'major')).toEqual({ major: 2, minor: 0, patch: 0 })
  })

  it('skips release when HEAD is already tagged or carries skip marker', () => {
    expect(hasSkipReleaseMarker('chore: update docs [skip release]')).toBe(true)
    expect(hasSkipReleaseMarker('docs: tweak\n[no release]')).toBe(true)
    expect(hasSkipReleaseMarker('feat: normal')).toBe(false)

    const tagged = resolveAutoReleasePlan({
      mergedTags: ['v0.2.3'],
      headTags: ['v0.2.3'],
      commits: [{ subject: 'feat: anything', body: '' }],
    })
    expect(tagged.shouldRelease).toBe(false)
    expect(tagged.reason).toBe('already-tagged')

    const skipped = resolveAutoReleasePlan({
      mergedTags: ['v0.2.3'],
      commits: [{ subject: 'feat(web): something [skip release]', body: '' }],
      headCommit: { subject: 'feat(web): something [skip release]', body: '' },
    })
    expect(skipped.shouldRelease).toBe(false)
    expect(skipped.reason).toBe('skip-release-marker')
  })

  it('skips when only non-releasable commits exist unless forced', () => {
    const skipped = resolveAutoReleasePlan({
      mergedTags: ['v0.2.3'],
      commits: [
        { subject: 'docs: 补充说明', body: '' },
        { subject: 'ci: 优化流程', body: '' },
      ],
    })
    expect(skipped.shouldRelease).toBe(false)
    expect(skipped.reason).toBe('no-releasable-commits')

    const forced = resolveAutoReleasePlan({
      mergedTags: ['v0.2.3'],
      commits: [{ subject: 'ci: 优化流程', body: '' }],
      force: true,
    })
    expect(forced).toMatchObject({
      shouldRelease: true,
      tag: 'v0.2.4',
      version: '0.2.4',
      bump: 'patch',
      previousTag: 'v0.2.3',
    })
  })

  it('calculates next minor/patch and avoids colliding with existing global tags', () => {
    const minorPlan = resolveAutoReleasePlan({
      mergedTags: ['v0.2.3'],
      commits: [
        { subject: 'fix(broker): 修复归档', body: '' },
        { subject: 'feat(web): 支持 HTML 预览', body: '' },
      ],
    })
    expect(minorPlan).toMatchObject({
      shouldRelease: true,
      tag: 'v0.3.0',
      version: '0.3.0',
      bump: 'minor',
      previousTag: 'v0.2.3',
      prerelease: false,
    })

    const avoidCollision = resolveAutoReleasePlan({
      mergedTags: ['v0.2.3'],
      allTags: ['v0.2.3', 'v0.2.4'],
      commits: [{ subject: 'fix(web): 小修复', body: '' }],
    })
    expect(avoidCollision).toMatchObject({
      shouldRelease: true,
      tag: 'v0.2.5',
      version: '0.2.5',
      previousTag: 'v0.2.3',
    })
  })

  it('validates explicit release tags and prerelease detection', () => {
    expect(resolveExplicitReleasePlan({ explicitTag: 'v0.2.4', mergedTags: ['v0.2.3'] })).toMatchObject({
      shouldRelease: true,
      mode: 'explicit',
      tag: 'v0.2.4',
      version: '0.2.4',
      prerelease: false,
      previousTag: 'v0.2.3',
    })
    expect(resolveExplicitReleasePlan({ explicitTag: 'v0.3.0-rc.1', mergedTags: ['v0.2.3'] })).toMatchObject({
      shouldRelease: true,
      tag: 'v0.3.0-rc.1',
      version: '0.3.0-rc.1',
      prerelease: true,
    })
    expect(() => resolveExplicitReleasePlan({ explicitTag: 'master' })).toThrow(/Invalid release tag/)
  })

  it('resolves plan from a real git repository', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-next-ver-'))
    tempDirs.push(dir)
    const git = (...args) =>
      execFileSync('git', args, {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        },
      })

    git('init', '-b', 'master')
    writeFileSync(join(dir, 'a.txt'), 'v1\n')
    git('add', 'a.txt')
    git('commit', '-m', 'feat: initial')
    git('tag', 'v0.2.3')

    expect(resolvePlanFromGit({ cwd: dir }).shouldRelease).toBe(false)

    writeFileSync(join(dir, 'a.txt'), 'v2\n')
    git('add', 'a.txt')
    git('commit', '-m', 'docs: update guide')
    expect(resolvePlanFromGit({ cwd: dir })).toMatchObject({
      shouldRelease: false,
      reason: 'no-releasable-commits',
      previousTag: 'v0.2.3',
    })

    writeFileSync(join(dir, 'a.txt'), 'v3\n')
    git('add', 'a.txt')
    git('commit', '-m', 'fix(web): repair button')
    expect(resolvePlanFromGit({ cwd: dir })).toMatchObject({
      shouldRelease: true,
      tag: 'v0.2.4',
      version: '0.2.4',
      bump: 'patch',
      previousTag: 'v0.2.3',
    })

    writeFileSync(join(dir, 'a.txt'), 'v4\n')
    git('add', 'a.txt')
    git('commit', '-m', 'feat(web): new panel')
    expect(resolvePlanFromGit({ cwd: dir })).toMatchObject({
      shouldRelease: true,
      tag: 'v0.3.0',
      version: '0.3.0',
      bump: 'minor',
      previousTag: 'v0.2.3',
    })
  })
})
