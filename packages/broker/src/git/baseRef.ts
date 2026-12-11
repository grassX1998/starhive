import type { BrokerResBody } from '@starhive/protocol'

import { classifyFailure } from './env.js'
import { isValidGitRefName } from './worktree.js'

export type GitExecWithStatus = (
  root: string,
  args: string[],
) => Promise<{ stdout: Buffer; stderr: string; exitCode: number | null }>

export interface BaseRefCandidate {
  ref: string
  sha: string
  remote: boolean
}

export async function resolveRefSha(
  execGitWithStatus: GitExecWithStatus,
  root: string,
  ref: string,
): Promise<string | null> {
  const check = await execGitWithStatus(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  if (check.exitCode !== 0) return null
  const sha = check.stdout.toString('utf8').trim()
  return sha.length > 0 ? sha : null
}

/**
 * 解析基线引用及其对应的远端跟踪引用（如 `main` -> `refs/remotes/origin/main`）。
 * 当本地基线长期未 pull 而远端基线已前移时，供 mergeCheck / diffBranch 正确识别最新基线。
 */
export async function resolveBaseRefCandidates(
  execGitWithStatus: GitExecWithStatus,
  root: string,
  baseRef: string,
): Promise<BaseRefCandidate[]> {
  const candidates: BaseRefCandidate[] = []
  const seenShas = new Set<string>()
  const addCandidate = (ref: string, sha: string | null, remote: boolean): void => {
    if (sha === null || seenShas.has(sha)) return
    seenShas.add(sha)
    candidates.push({ ref, sha, remote })
  }

  const explicitPromise = resolveRefSha(execGitWithStatus, root, baseRef)

  if (baseRef.startsWith('refs/')) {
    addCandidate(baseRef, await explicitPromise, baseRef.startsWith('refs/remotes/'))
    return candidates
  }

  const originRef = `refs/remotes/origin/${baseRef}`
  const [explicitSha, upstreamCheck, originSha] = await Promise.all([
    explicitPromise,
    execGitWithStatus(root, [
      'rev-parse',
      '--abbrev-ref',
      '--symbolic-full-name',
      `${baseRef}@{upstream}`,
    ]),
    resolveRefSha(execGitWithStatus, root, originRef),
  ])

  addCandidate(baseRef, explicitSha, false)

  if (upstreamCheck.exitCode === 0) {
    const upstreamRef = upstreamCheck.stdout.toString('utf8').trim()
    if (upstreamRef.length > 0 && isValidGitRefName(upstreamRef)) {
      const upstreamSha =
        upstreamRef === originRef
          ? originSha
          : await resolveRefSha(execGitWithStatus, root, upstreamRef)
      addCandidate(upstreamRef, upstreamSha, true)
    }
  }
  addCandidate(originRef, originSha, true)

  return candidates
}

/** 当本地基线严格落后于远端跟踪分支时，返回更新的远端引用，避免 diff 包含陈旧提交。 */
export async function resolveEffectiveBaseRef(
  execGitWithStatus: GitExecWithStatus,
  root: string,
  baseRef: string,
): Promise<string> {
  const candidates = await resolveBaseRefCandidates(execGitWithStatus, root, baseRef)
  const localCandidate = candidates.find(c => !c.remote)
  const remoteCandidate = candidates.find(c => c.remote)
  if (localCandidate === undefined) {
    return remoteCandidate?.ref ?? baseRef
  }
  if (remoteCandidate !== undefined) {
    const behindCheck = await execGitWithStatus(root, [
      'merge-base',
      '--is-ancestor',
      localCandidate.sha,
      remoteCandidate.sha,
    ])
    if (behindCheck.exitCode === 0) {
      return remoteCandidate.ref
    }
  }
  return baseRef
}

export async function runBranchMergeCheck(options: {
  execGitWithStatus: GitExecWithStatus
  root: string
  branch: string
  baseRef: string
  dirtyFiles: number
}): Promise<BrokerResBody<'git.mergeCheck'>> {
  const { execGitWithStatus, root, branch, baseRef, dirtyFiles } = options
  const [headSha, baseCandidates] = await Promise.all([
    resolveRefSha(execGitWithStatus, root, `refs/heads/${branch}`),
    resolveBaseRefCandidates(execGitWithStatus, root, baseRef),
  ])

  if (headSha === null) {
    return { isAncestor: false, hasCommits: false, dirtyFiles, unpushedCommits: 0, headSha }
  }

  const checkAncestor = async (): Promise<boolean> => {
    const targets = baseCandidates.length > 0 ? baseCandidates.map(c => c.ref) : [baseRef]
    for (const baseTarget of targets) {
      const ancestorCheck = await execGitWithStatus(root, [
        'merge-base',
        '--is-ancestor',
        `refs/heads/${branch}`,
        baseTarget,
      ])
      if (ancestorCheck.exitCode === 0) return true
      if (ancestorCheck.exitCode !== 1) {
        throw classifyFailure(ancestorCheck.stderr, ancestorCheck.exitCode)
      }
    }
    return false
  }

  const checkHasCommits = async (): Promise<boolean> => {
    let originBaseSha: string | null = null
    const baseCfgCheck = await execGitWithStatus(root, [
      'config',
      '--get',
      `branch.${branch}.starhiveBaseSha`,
    ])
    if (baseCfgCheck.exitCode === 0) {
      const raw = baseCfgCheck.stdout.toString('utf8').trim()
      if (raw.length > 0) originBaseSha = raw
    }
    if (originBaseSha === null) {
      const reflogCheck = await execGitWithStatus(root, [
        'reflog',
        'show',
        '--format=%H',
        `refs/heads/${branch}`,
      ])
      if (reflogCheck.exitCode === 0) {
        const lines = reflogCheck.stdout
          .toString('utf8')
          .split('\n')
          .map(line => line.trim())
          .filter(line => line.length > 0)
        const earliest = lines.at(-1)
        if (earliest !== undefined) originBaseSha = earliest
      }
    }
    if (originBaseSha === null || originBaseSha === headSha) return false
    const commitCountCheck = await execGitWithStatus(root, [
      'rev-list',
      '--count',
      `${originBaseSha}..refs/heads/${branch}`,
    ])
    if (commitCountCheck.exitCode !== 0) return false
    const parsedCount = Number.parseInt(commitCountCheck.stdout.toString('utf8').trim(), 10)
    return Number.isSafeInteger(parsedCount) && parsedCount > 0
  }

  const countUnpushedCommits = async (): Promise<number> => {
    const upstreamCheck = await execGitWithStatus(root, [
      'rev-parse',
      '--abbrev-ref',
      '--symbolic-full-name',
      `${branch}@{upstream}`,
    ])
    const rawUpstream =
      upstreamCheck.exitCode === 0 ? upstreamCheck.stdout.toString('utf8').trim() : ''
    const upstreamRef = rawUpstream.length > 0 && isValidGitRefName(rawUpstream) ? rawUpstream : ''
    const revListArgs =
      upstreamRef.length > 0
        ? ['rev-list', '--count', `${upstreamRef}..refs/heads/${branch}`]
        : [
            'rev-list',
            '--count',
            `refs/heads/${branch}`,
            '--not',
            ...(baseCandidates.length > 0 ? baseCandidates.map(c => c.ref) : [baseRef]),
          ]
    const countCheck = await execGitWithStatus(root, revListArgs)
    if (countCheck.exitCode !== 0) return 0
    const parsedCount = Number.parseInt(countCheck.stdout.toString('utf8').trim(), 10)
    return Number.isSafeInteger(parsedCount) && parsedCount >= 0 ? parsedCount : 0
  }

  const [isAncestor, hasCommits, unpushedCommits] = await Promise.all([
    checkAncestor(),
    checkHasCommits(),
    countUnpushedCommits(),
  ])

  return { isAncestor, hasCommits, dirtyFiles, unpushedCommits, headSha }
}
