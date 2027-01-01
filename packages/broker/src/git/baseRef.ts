import type { BrokerResBody } from '@starhive/protocol'

import { classifyFailure, isMissingBase, isUnbornHead } from './env.js'
import { parseDiffBranchCommits, parseDiffBranchFiles } from './parser.js'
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

export type AncestorCheckStatus = 'ancestor' | 'not_ancestor' | 'error'

export interface AncestorCheckResult {
  status: AncestorCheckStatus
  stderr?: string
  exitCode?: number | null
}

/** 三态祖先校验：exitCode=0 -> ancestor，exitCode=1 -> not_ancestor，其余（含 128）-> error 并透出真实 stderr。 */
export async function checkIsAncestorTriState(
  execGitWithStatus: GitExecWithStatus,
  root: string,
  commitSha: string,
  targetRef: string,
): Promise<AncestorCheckResult> {
  const check = await execGitWithStatus(root, ['merge-base', '--is-ancestor', commitSha, targetRef])
  if (check.exitCode === 0) return { status: 'ancestor' }
  if (check.exitCode === 1) return { status: 'not_ancestor' }
  return {
    status: 'error',
    stderr: check.stderr.trim(),
    exitCode: check.exitCode,
  }
}

/** 校验 `commitSha` 是否为 `targetRef` 的祖先提交（`git merge-base --is-ancestor`）。 */
export async function checkIsAncestor(
  execGitWithStatus: GitExecWithStatus,
  root: string,
  commitSha: string,
  targetRef: string,
): Promise<boolean> {
  const check = await checkIsAncestorTriState(execGitWithStatus, root, commitSha, targetRef)
  return check.status === 'ancestor'
}

/**
 * 计算分支相对有效基线（优先较新的远端跟踪分支）的领先提交数及祖先关系。
 * 即使工作区曾通过 `git reset --hard origin/<base>` / `git merge` 对齐基线，
 * 也能准确识别 `aheadOfBase === 0 && isAncestorOfBase === true`。
 */
export async function countAheadOfBase(options: {
  execGitWithStatus: GitExecWithStatus
  root: string
  baseRef: string
  branch?: string
}): Promise<{ aheadOfBase: number; isAncestorOfBase: boolean; effectiveBaseRef: string }> {
  const { execGitWithStatus, root, baseRef } = options
  const targetHead =
    options.branch !== undefined && options.branch.length > 0 ? `refs/heads/${options.branch}` : 'HEAD'
  const effectiveBaseRef = await resolveEffectiveBaseRef(execGitWithStatus, root, baseRef)
  const isAncestorOfBase = await checkIsAncestor(execGitWithStatus, root, targetHead, effectiveBaseRef)
  if (isAncestorOfBase) {
    return { aheadOfBase: 0, isAncestorOfBase: true, effectiveBaseRef }
  }
  const revList = await execGitWithStatus(root, ['rev-list', '--count', `${effectiveBaseRef}..${targetHead}`])
  if (revList.exitCode !== 0) {
    return { aheadOfBase: 0, isAncestorOfBase: false, effectiveBaseRef }
  }
  const parsed = Number.parseInt(revList.stdout.toString('utf8').trim(), 10)
  return {
    aheadOfBase: Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0,
    isAncestorOfBase: false,
    effectiveBaseRef,
  }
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

const DEFAULT_DIFF_PATCH_MAX_CHARS = 120_000

/**
 * 收集工作区相对基线的 unified diff 补丁（同时覆盖已提交分支改动与未提交工作区改动）。
 */
export async function runDiffPatch(options: {
  execGitWithStatus: GitExecWithStatus
  root: string
  baseRef?: string
  maxChars?: number
}): Promise<{ patch: string; truncated: boolean; effectiveBaseRef?: string }> {
  const { execGitWithStatus, root, baseRef } = options
  const maxChars = Math.max(1024, Math.trunc(options.maxChars ?? DEFAULT_DIFF_PATCH_MAX_CHARS))

  let diffTarget = 'HEAD'
  let effectiveBaseRef: string | undefined
  if (baseRef !== undefined && baseRef.trim().length > 0 && isValidGitRefName(baseRef.trim())) {
    const resolved = await resolveEffectiveBaseRef(execGitWithStatus, root, baseRef.trim())
    const mergeBaseRes = await execGitWithStatus(root, ['merge-base', resolved, 'HEAD'])
    if (mergeBaseRes.exitCode === 0) {
      const mb = mergeBaseRes.stdout.toString('utf8').trim()
      if (mb.length > 0) {
        diffTarget = mb
        effectiveBaseRef = resolved
      }
    }
  }

  const diffRes = await execGitWithStatus(root, [
    'diff',
    '--no-ext-diff',
    '--no-color',
    '--unified=3',
    diffTarget,
  ])
  if (diffRes.exitCode !== 0) {
    throw classifyFailure(diffRes.stderr, diffRes.exitCode)
  }
  const raw = diffRes.stdout.toString('utf8')
  const truncated = raw.length > maxChars
  const patch = truncated ? raw.slice(0, maxChars) : raw
  return {
    patch,
    truncated,
    ...(effectiveBaseRef !== undefined ? { effectiveBaseRef } : {}),
  }
}

export async function runDiffBranch(options: {
  execGitWithStatus: GitExecWithStatus
  runRead: (root: string, args: string[]) => Promise<string>
  root: string
  baseRef: string
}): Promise<BrokerResBody<'git.diffBranch'>> {
  const { execGitWithStatus, runRead, root, baseRef } = options
  let mergeBase: string
  try {
    const effectiveBase = await resolveEffectiveBaseRef(execGitWithStatus, root, baseRef)
    mergeBase = (await runRead(root, ['merge-base', effectiveBase, 'HEAD'])).trim()
  } catch (error) {
    if (isMissingBase(error) || isUnbornHead(error)) {
      return { baseRef, aheadCommits: [], files: [] }
    }
    throw error
  }
  if (mergeBase.length === 0) {
    return { baseRef, aheadCommits: [], files: [] }
  }
  const range = `${mergeBase}..HEAD`
  const [logOut, nameStatusOut, numstatOut] = await Promise.all([
    runRead(root, ['log', '--format=%H%x00%s%x00%aI%x1e', range]),
    runRead(root, ['diff', '--name-status', '-z', range]),
    runRead(root, ['diff', '--numstat', '-z', range]),
  ])
  return {
    baseRef,
    aheadCommits: parseDiffBranchCommits(logOut),
    files: parseDiffBranchFiles(nameStatusOut, numstatOut),
  }
}
