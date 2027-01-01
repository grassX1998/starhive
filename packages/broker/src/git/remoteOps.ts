import { basename, dirname, isAbsolute, resolve } from 'node:path'

import type { BrokerReqBody, BrokerResBody, GitRemoteEntry } from '@starhive/protocol'

import { checkIsAncestorTriState, resolveRefSha } from './baseRef.js'
import { withGitAuth, type ResolvedGitAuth } from './gitAuth.js'
import { parseGitRemoteUrl } from './remoteUrl.js'
import { isValidGitRefName } from './worktree.js'

export interface GitRemoteExecOptions {
  write?: boolean
  timeoutMs?: number
  maxOutputBytes?: number
  envOverrides?: Record<string, string | undefined>
  redactSecretsList?: readonly string[]
}

export interface GitRemoteOpsDeps {
  resolveRoot(input: string, opts?: { forbidAncestors?: boolean }): Promise<string>
  resolveRepoTopLevel(root: string): Promise<string>
  resolveRepoLockKey(root: string): Promise<string>
  serialize<T>(root: string, task: () => Promise<T>): Promise<T>
  execGit(
    root: string,
    args: string[],
    exec?: GitRemoteExecOptions,
  ): Promise<{ stdout: Buffer; stderr: string }>
  execGitWithStatus(
    root: string,
    args: string[],
    exec?: GitRemoteExecOptions,
  ): Promise<{ stdout: Buffer; stderr: string; exitCode: number | null }>
  runRead(root: string, args: string[], maxOutputBytes?: number): Promise<string>
  getBaseEnv(): NodeJS.ProcessEnv
  fetchTimeoutMs: number
  resolveGitAuth?: (repoRoot: string, remoteName?: string) => Promise<ResolvedGitAuth | null>
  createError: (code: 'BAD_REQUEST' | 'NOT_FOUND' | 'CONFLICT' | 'INTERNAL', message: string) => Error
}

function assertSafeRemoteName(
  createError: GitRemoteOpsDeps['createError'],
  name: string,
): void {
  if (
    name.length === 0 ||
    name.length > 128 ||
    name.startsWith('-') ||
    /[\s\0-\x1f\x7f]/.test(name)
  ) {
    throw createError('BAD_REQUEST', `非法 remote 名称：${name}`)
  }
}

export function parseGitRemoteVerbose(raw: string): GitRemoteEntry[] {
  const byName = new Map<string, { fetchUrl?: string; pushUrl?: string }>()
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(trimmed)
    if (match === null) continue
    const name = match[1]!
    const url = match[2]!
    const kind = match[3]!
    let entry = byName.get(name)
    if (entry === undefined) {
      entry = {}
      byName.set(name, entry)
    }
    if (kind === 'push' && entry.pushUrl === undefined) entry.pushUrl = url
    if (kind === 'fetch' && entry.fetchUrl === undefined) entry.fetchUrl = url
  }
  const entries: GitRemoteEntry[] = []
  for (const [name, urls] of byName.entries()) {
    const url = urls.pushUrl ?? urls.fetchUrl
    if (url === undefined || url.length === 0) continue
    const parsed = parseGitRemoteUrl(url)
    entries.push({
      name,
      url,
      transport: parsed.transport,
      ...(parsed.host !== undefined ? { host: parsed.host } : {}),
      ...(parsed.ownerRepo !== undefined ? { ownerRepo: parsed.ownerRepo } : {}),
      ...(parsed.provider !== undefined ? { provider: parsed.provider } : {}),
    })
    if (entries.length >= 64) break
  }
  return entries
}

export interface GitInitRepoResult {
  initialized: boolean
  createdInitialCommit: boolean
  branch?: string
}

export interface GitVerifyRemoteBaseInput {
  root: string
  baseRef: string
  remote?: string
  requiredShas: readonly string[]
}

export interface GitVerifyRemoteBaseResult {
  aligned: boolean
  missingShas?: string[]
  errorShas?: string[]
  transientError?: string
  resolvedHeadSha?: string
  resolvedRef?: string
}

/**
 * 规范化单分支 fetch 目标：
 * - 剥离 `<remote>/`、`refs/remotes/<remote>/` 与 `refs/heads/` 前缀；
 * - 常规分支返回显式 refspec `+refs/heads/<branch>:refs/remotes/<remote>/<branch>`，确保强刷远端跟踪引用；
 * - 其他 `refs/...` 保留原 ref 原样拉取。
 */
export function buildRemoteFetchRefspec(
  remote: string,
  rawRef: string,
): { refspec: string; trackingRef?: string; branch?: string } {
  const trimmed = rawRef.trim()
  const remoteTrackingPrefix = `refs/remotes/${remote}/`
  const remoteShortPrefix = `${remote}/`
  const headsPrefix = 'refs/heads/'
  let branch: string | undefined
  if (trimmed.startsWith(remoteTrackingPrefix)) {
    branch = trimmed.slice(remoteTrackingPrefix.length)
  } else if (trimmed.startsWith(headsPrefix)) {
    branch = trimmed.slice(headsPrefix.length)
  } else if (trimmed.startsWith(remoteShortPrefix)) {
    branch = trimmed.slice(remoteShortPrefix.length)
  } else if (!trimmed.startsWith('refs/')) {
    branch = trimmed
  }
  if (branch !== undefined && branch.length > 0 && isValidGitRefName(branch)) {
    const trackingRef = `refs/remotes/${remote}/${branch}`
    return {
      refspec: `+refs/heads/${branch}:${trackingRef}`,
      trackingRef,
      branch,
    }
  }
  return { refspec: trimmed }
}

export function createGitRemoteOps(deps: GitRemoteOpsDeps): {
  remoteInfo(input: BrokerReqBody<'git.remoteInfo'>): Promise<BrokerResBody<'git.remoteInfo'>>
  fetchRemote(input: BrokerReqBody<'git.fetch'>): Promise<void>
  verifyRemoteBaseAlignment(input: GitVerifyRemoteBaseInput): Promise<GitVerifyRemoteBaseResult>
  pushRemote(input: BrokerReqBody<'git.push'>): Promise<BrokerResBody<'git.push'>>
  resolveMainRepoRoot(rootPath: string): Promise<string | null>
  initRepo(rootPath: string): Promise<GitInitRepoResult>
} {
  async function resolveMainRepoRoot(rootPath: string): Promise<string | null> {
    const resolved = await deps.resolveRoot(rootPath)
    const common = await deps
      .execGitWithStatus(resolved, ['rev-parse', '--git-common-dir'])
      .catch(() => null)
    if (common !== null && common.exitCode === 0) {
      const raw = common.stdout.toString('utf8').trim()
      if (raw.length > 0) {
        const abs = isAbsolute(raw) ? resolve(raw) : resolve(resolved, raw)
        if (basename(abs) === '.git') return dirname(abs)
      }
    }
    return deps.resolveRepoTopLevel(resolved).catch(() => null)
  }

  async function detectDefaultBranch(
    root: string,
    remotes: readonly GitRemoteEntry[],
  ): Promise<string | undefined> {
    const primary = remotes.find(item => item.name === 'origin')?.name ?? remotes[0]?.name
    if (primary !== undefined) {
      const headRef = await deps
        .execGitWithStatus(root, ['symbolic-ref', '--quiet', `refs/remotes/${primary}/HEAD`])
        .catch(() => null)
      if (headRef !== null && headRef.exitCode === 0) {
        const text = headRef.stdout.toString('utf8').trim()
        const prefix = `refs/remotes/${primary}/`
        if (text.startsWith(prefix)) {
          const branch = text.slice(prefix.length)
          if (isValidGitRefName(branch)) return branch
        }
      }
    }
    for (const candidate of ['main', 'master']) {
      const check = await deps
        .execGitWithStatus(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${candidate}`])
        .catch(() => null)
      if (check !== null && check.exitCode === 0) return candidate
    }
    if (primary !== undefined) {
      for (const candidate of ['main', 'master']) {
        const check = await deps
          .execGitWithStatus(root, [
            'rev-parse',
            '--verify',
            '--quiet',
            `refs/remotes/${primary}/${candidate}`,
          ])
          .catch(() => null)
        if (check !== null && check.exitCode === 0) return candidate
      }
    }
    const current = await deps
      .execGitWithStatus(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
      .catch(() => null)
    if (current !== null && current.exitCode === 0) {
      const branch = current.stdout.toString('utf8').trim()
      if (isValidGitRefName(branch)) return branch
    }
    return undefined
  }

  async function remoteInfo(
    input: BrokerReqBody<'git.remoteInfo'>,
  ): Promise<BrokerResBody<'git.remoteInfo'>> {
    const root = await deps.resolveRoot(input.root)
    const repoRoot = await deps.resolveRepoTopLevel(root)
    const raw = await deps.runRead(repoRoot, ['remote', '-v'])
    const remotes = parseGitRemoteVerbose(raw)
    const defaultBranch = await detectDefaultBranch(repoRoot, remotes)
    return {
      remotes,
      ...(defaultBranch !== undefined ? { defaultBranch } : {}),
    }
  }

  async function pickTargetRemote(repoRoot: string, requested?: string): Promise<string> {
    if (requested !== undefined) {
      assertSafeRemoteName(deps.createError, requested)
      return requested
    }
    const raw = await deps.runRead(repoRoot, ['remote'])
    const remotes = raw
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
    if (remotes.length === 0) {
      throw deps.createError('BAD_REQUEST', '当前仓库未配置远端（remote）')
    }
    const selected = remotes.includes('origin') ? 'origin' : remotes[0]!
    assertSafeRemoteName(deps.createError, selected)
    return selected
  }

  async function fetchRemote(input: BrokerReqBody<'git.fetch'>): Promise<void> {
    const root = await deps.resolveRoot(input.root)
    const repoRoot = await deps.resolveRepoTopLevel(root)
    const lockKey = await deps.resolveRepoLockKey(repoRoot)
    const remote = await pickTargetRemote(repoRoot, input.remote)
    if (input.ref !== undefined && !isValidGitRefName(input.ref)) {
      throw deps.createError('BAD_REQUEST', `非法引用名：${input.ref}`)
    }
    const auth = (await deps.resolveGitAuth?.(root, remote)) ?? null
    await deps.serialize(lockKey, async () => {
      await withGitAuth(auth, deps.getBaseEnv(), async gitAuth => {
        const args = [...gitAuth.extraArgs, 'fetch']
        if (input.ref === undefined) {
          args.push('--prune', '--no-tags', '--', remote)
        } else {
          const { refspec } = buildRemoteFetchRefspec(remote, input.ref)
          args.push('--no-tags', '--', remote, refspec)
        }
        await deps.execGit(repoRoot, args, {
          write: true,
          timeoutMs: deps.fetchTimeoutMs,
          envOverrides: gitAuth.envOverrides,
          redactSecretsList: gitAuth.secrets,
        })
      })
    })
  }

  async function verifyRemoteBaseAlignment(
    input: GitVerifyRemoteBaseInput,
  ): Promise<GitVerifyRemoteBaseResult> {
    const baseRef = input.baseRef.trim()
    if (baseRef.length === 0) return { aligned: true }
    if (!isValidGitRefName(baseRef)) {
      return { aligned: false, transientError: `非法远端基线引用名：${baseRef}` }
    }
    const root = await deps.resolveRoot(input.root)
    const repoRoot = await deps.resolveRepoTopLevel(root)
    const lockKey = await deps.resolveRepoLockKey(repoRoot)
    const remote = await pickTargetRemote(repoRoot, input.remote)
    const { refspec, trackingRef, branch } = buildRemoteFetchRefspec(remote, baseRef)
    const auth = (await deps.resolveGitAuth?.(root, remote)) ?? null

    return deps.serialize(lockKey, async () => {
      const fetchRes = await withGitAuth(auth, deps.getBaseEnv(), async gitAuth => {
        const args = [...gitAuth.extraArgs, 'fetch', '--no-tags', '--', remote, refspec]
        return deps.execGitWithStatus(repoRoot, args, {
          write: true,
          timeoutMs: deps.fetchTimeoutMs,
          envOverrides: gitAuth.envOverrides,
          redactSecretsList: gitAuth.secrets,
        })
      })
      if (fetchRes.exitCode !== 0) {
        const errText = fetchRes.stderr.trim().slice(0, 240)
        return {
          aligned: false,
          transientError: `git fetch ${remote} ${branch ?? baseRef} 失败（exit=${String(fetchRes.exitCode)}）：${errText || '未知错误'}`,
        }
      }

      const [trackingSha, fetchHeadSha] = await Promise.all([
        trackingRef !== undefined ? resolveRefSha(deps.execGitWithStatus, repoRoot, trackingRef) : Promise.resolve(null),
        resolveRefSha(deps.execGitWithStatus, repoRoot, 'FETCH_HEAD'),
      ])
      const resolvedRef =
        trackingRef !== undefined && trackingSha !== null && (fetchHeadSha === null || trackingSha === fetchHeadSha)
          ? trackingRef
          : fetchHeadSha !== null
            ? 'FETCH_HEAD'
            : trackingRef !== undefined && trackingSha !== null
              ? trackingRef
              : undefined
      const resolvedHeadSha =
        resolvedRef === 'FETCH_HEAD'
          ? (fetchHeadSha ?? undefined)
          : (trackingSha ?? fetchHeadSha ?? undefined)

      if (resolvedRef === undefined || resolvedHeadSha === undefined) {
        return {
          aligned: false,
          transientError: `无法解析远端基线提交（${trackingRef ?? baseRef} 与 FETCH_HEAD 均无效）`,
        }
      }

      if (input.requiredShas.length === 0) {
        return { aligned: true, resolvedHeadSha, resolvedRef }
      }

      const missingShas: string[] = []
      const errorShas: string[] = []
      const errorDetails: string[] = []
      for (const rawSha of input.requiredShas) {
        const sha = rawSha.trim()
        if (sha.length === 0) continue
        if (!isValidGitRefName(sha)) {
          errorShas.push(sha)
          errorDetails.push(`${sha.slice(0, 12)}: 非法提交引用名`)
          continue
        }
        const check = await checkIsAncestorTriState(deps.execGitWithStatus, repoRoot, sha, resolvedRef)
        if (check.status === 'ancestor') continue
        if (check.status === 'not_ancestor') {
          missingShas.push(sha)
          continue
        }
        errorShas.push(sha)
        const stderrHint = check.stderr && check.stderr.length > 0 ? check.stderr.slice(0, 160) : '未知 git 错误'
        errorDetails.push(`${sha.slice(0, 8)} (exit=${String(check.exitCode)}): ${stderrHint}`)
      }

      if (errorDetails.length > 0) {
        return {
          aligned: false,
          ...(missingShas.length > 0 ? { missingShas } : {}),
          errorShas,
          transientError: `git merge-base --is-ancestor 校验异常（${resolvedRef}=${resolvedHeadSha.slice(0, 8)}）：${errorDetails.join('; ')}`.slice(
            0,
            400,
          ),
          resolvedHeadSha,
          resolvedRef,
        }
      }
      return {
        aligned: missingShas.length === 0,
        ...(missingShas.length > 0 ? { missingShas } : {}),
        resolvedHeadSha,
        resolvedRef,
      }
    })
  }

  async function pushRemote(
    input: BrokerReqBody<'git.push'>,
  ): Promise<BrokerResBody<'git.push'>> {
    const root = await deps.resolveRoot(input.root)
    const repoRoot = await deps.resolveRepoTopLevel(root)
    const info = await remoteInfo({ root: repoRoot })
    const remote = await pickTargetRemote(repoRoot, input.remote)

    let branch = input.branch
    if (branch === undefined) {
      const current = await deps.execGitWithStatus(root, [
        'symbolic-ref',
        '--quiet',
        '--short',
        'HEAD',
      ])
      const text = current.exitCode === 0 ? current.stdout.toString('utf8').trim() : ''
      if (text.length === 0) {
        throw deps.createError('BAD_REQUEST', '当前处于游离 HEAD 状态，请指定目标分支后再推送')
      }
      branch = text
    }
    if (!isValidGitRefName(branch)) {
      throw deps.createError('BAD_REQUEST', `非法目标分支名：${branch}`)
    }

    if (input.forceWithLease === true) {
      const protectedBranches = new Set<string>(['main', 'master'])
      if (info.defaultBranch !== undefined) protectedBranches.add(info.defaultBranch)
      if (protectedBranches.has(branch)) {
        throw deps.createError('BAD_REQUEST', `受保护分支 ${branch} 禁止强制推送`)
      }
    }

    const headSha = (await deps.runRead(root, ['rev-parse', 'HEAD'])).trim()
    const auth = (await deps.resolveGitAuth?.(root, remote)) ?? null
    const lockKey = await deps.resolveRepoLockKey(repoRoot)

    await deps.serialize(lockKey, async () => {
      await withGitAuth(auth, deps.getBaseEnv(), async gitAuth => {
        const args = [...gitAuth.extraArgs, 'push']
        if (input.setUpstream === true) args.push('--set-upstream')
        if (input.forceWithLease === true) args.push('--force-with-lease')
        args.push('--', remote, branch)
        await deps.execGit(root, args, {
          write: true,
          timeoutMs: deps.fetchTimeoutMs,
          envOverrides: gitAuth.envOverrides,
          redactSecretsList: gitAuth.secrets,
        })
      })
    })

    return { remote, branch, headSha }
  }

  async function initRepo(rootPath: string): Promise<GitInitRepoResult> {
    const resolved = await deps.resolveRoot(rootPath, { forbidAncestors: true })
    return deps.serialize(resolved, async () => {
      const inTree = await deps.execGitWithStatus(resolved, ['rev-parse', '--is-inside-work-tree'])
      const alreadyRepo = inTree.exitCode === 0 && inTree.stdout.toString('utf8').trim() === 'true'
      let initialized = false
      if (!alreadyRepo) {
        const initWithBranch = await deps.execGitWithStatus(resolved, ['init', '-b', 'main'], {
          write: true,
        })
        if (initWithBranch.exitCode !== 0) {
          await deps.execGit(resolved, ['init'], { write: true })
        }
        initialized = true
      }

      const hasCommit = await deps.execGitWithStatus(resolved, [
        'rev-parse',
        '--verify',
        '--quiet',
        'HEAD^{commit}',
      ])
      let createdInitialCommit = false
      if (hasCommit.exitCode !== 0) {
        const nameCfg = await deps.execGitWithStatus(resolved, ['config', '--get', 'user.name'])
        const emailCfg = await deps.execGitWithStatus(resolved, ['config', '--get', 'user.email'])
        const commitArgs: string[] = ['-c', 'commit.gpgsign=false']
        if (nameCfg.exitCode !== 0 || nameCfg.stdout.toString('utf8').trim() === '') {
          commitArgs.push('-c', 'user.name=Starhive')
        }
        if (emailCfg.exitCode !== 0 || emailCfg.stdout.toString('utf8').trim() === '') {
          commitArgs.push('-c', 'user.email=starhive@local')
        }
        commitArgs.push('commit', '--allow-empty', '--no-gpg-sign', '-m', 'chore: initial commit')
        await deps.execGit(resolved, commitArgs, { write: true })
        createdInitialCommit = true
      }

      const branchRes = await deps.execGitWithStatus(resolved, [
        'symbolic-ref',
        '--quiet',
        '--short',
        'HEAD',
      ])
      const branch = branchRes.exitCode === 0 ? branchRes.stdout.toString('utf8').trim() : ''
      return {
        initialized,
        createdInitialCommit,
        ...(branch.length > 0 ? { branch } : {}),
      }
    })
  }

  return {
    remoteInfo,
    fetchRemote,
    verifyRemoteBaseAlignment,
    pushRemote,
    resolveMainRepoRoot,
    initRepo,
  }
}
