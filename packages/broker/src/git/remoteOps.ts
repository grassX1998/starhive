import { basename, dirname, isAbsolute, resolve } from 'node:path'

import type { BrokerReqBody, BrokerResBody, GitRemoteEntry } from '@starhive/protocol'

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

export function createGitRemoteOps(deps: GitRemoteOpsDeps): {
  remoteInfo(input: BrokerReqBody<'git.remoteInfo'>): Promise<BrokerResBody<'git.remoteInfo'>>
  fetchRemote(input: BrokerReqBody<'git.fetch'>): Promise<void>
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
        const args = [...gitAuth.extraArgs, 'fetch', '--prune', '--no-tags', '--', remote]
        if (input.ref !== undefined) args.push(input.ref)
        await deps.execGit(repoRoot, args, {
          write: true,
          timeoutMs: deps.fetchTimeoutMs,
          envOverrides: gitAuth.envOverrides,
          redactSecretsList: gitAuth.secrets,
        })
      })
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
    pushRemote,
    resolveMainRepoRoot,
    initRepo,
  }
}
