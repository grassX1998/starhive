/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See https://github.com/microsoft/vscode/blob/main/LICENSE.txt
 *  Portions adapted from microsoft/vscode `extensions/git/src/git.ts` (status/branch parsing).
 *--------------------------------------------------------------------------------------------*/

import type { BrokerResBody, GitStatus } from '@starhive/protocol'

export type GitChange = BrokerResBody<'git.status'>['changes'][number]
export type GitBranch = BrokerResBody<'git.branches'>['branches'][number]
export type GitWorktreeInfo = BrokerResBody<'git.worktreeList'>['worktrees'][number]
export type GitDiffBranchCommit = BrokerResBody<'git.diffBranch'>['aheadCommits'][number]
export type GitDiffBranchFile = BrokerResBody<'git.diffBranch'>['files'][number]

export interface ParsedStatus {
  /** detached HEAD 时为 null。 */
  branch: string | null
  ahead: number
  behind: number
  upstream?: string
  changes: GitChange[]
}

export interface ParsedBranches {
  current: string | null
  branches: GitBranch[]
}

/** porcelain v1 的 XY 字符；`-z` 输出中原样保留。 */
export type PorcelainStatusChar = ' ' | 'M' | 'A' | 'D' | 'R' | 'C' | 'T' | 'U' | '?' | '!'

/** VS Code 认定的七种冲突组合。 */
const CONFLICT_PAIRS = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])

/** 把 porcelain 状态字符映射到协议状态枚举；未知字符按 unmodified 处理（与 VS Code 一致）。 */
export function mapStatusChar(char: string): GitStatus {
  switch (char) {
    case 'M':
      return 'modified'
    case 'A':
      return 'added'
    case 'D':
      return 'deleted'
    case 'R':
      return 'renamed'
    case 'C':
      return 'copied'
    case 'T':
      return 'typeChanged'
    case 'U':
      return 'conflicted'
    case '?':
      return 'untracked'
    case '!':
      return 'ignored'
    default:
      return 'unmodified'
  }
}

/**
 * 把 index/workingTree 两个状态映射成面向 Web 的变更分类。
 * 返回 null 表示无需展示（unmodified / ignored）。
 */
export function toChangeKind(
  index: GitStatus,
  workingTree: GitStatus,
): GitChange['kind'] | null {
  if (index === 'conflicted' || workingTree === 'conflicted') return 'conflicted'
  // 重命名/复制信息只在 index 里，优先展示。
  if (index === 'renamed' || index === 'copied') return index
  const primary = workingTree !== 'unmodified' ? workingTree : index
  switch (primary) {
    case 'modified':
      return 'modified'
    case 'added':
      return 'added'
    case 'deleted':
      return 'deleted'
    case 'renamed':
      return 'renamed'
    case 'copied':
      return 'copied'
    case 'untracked':
      return 'untracked'
    case 'typeChanged':
      return 'typeChanged'
    case 'unmodified':
    case 'ignored':
      return null
  }
}

interface BranchLine {
  branch: string | null
  ahead: number
  behind: number
  upstream?: string
}

/** 解析 `git status --porcelain=v1 -z -b` 的 `## ...` 行（去掉前缀 `## `）。 */
export function parseBranchLine(line: string): BranchLine {
  if (line === 'HEAD (no branch)') return { branch: null, ahead: 0, behind: 0 }

  // 空仓库：`## No commits yet on main`（旧 git 为 `## Initial commit on main`）。
  const unborn = /^No commits yet on (.+)$/.exec(line) ?? /^Initial commit on (.+)$/.exec(line)
  if (unborn !== null) {
    const name = unborn[1]
    return { branch: name !== undefined && name.length > 0 ? name : null, ahead: 0, behind: 0 }
  }

  let rest = line
  let tracking: string | null = null
  if (rest.endsWith(']')) {
    const open = rest.indexOf(' [')
    if (open !== -1) {
      tracking = rest.slice(open + 2, -1)
      rest = rest.slice(0, open)
    }
  }

  // ref 名不能包含 `..`，所以 `...` 只可能是 branch 与 upstream 的分隔符。
  const separator = rest.indexOf('...')
  if (separator === -1) {
    return { branch: rest.length > 0 ? rest : null, ahead: 0, behind: 0 }
  }

  const branch = rest.slice(0, separator)
  const upstream = rest.slice(separator + 3)
  const ahead = parseTrackingNumber(tracking, 'ahead')
  const behind = parseTrackingNumber(tracking, 'behind')
  return {
    branch: branch.length > 0 ? branch : null,
    ahead,
    behind,
    ...(upstream.length > 0 ? { upstream } : {}),
  }
}

function parseTrackingNumber(tracking: string | null, key: 'ahead' | 'behind'): number {
  if (tracking === null) return 0
  const match = new RegExp(`${key} (\\d+)`).exec(tracking)
  if (match === null || match[1] === undefined) return 0
  const value = Number.parseInt(match[1], 10)
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

/**
 * 解析 `git status --porcelain=v1 -z -b -uall` 的输出。
 * 重命名/复制的原路径是紧跟其后的 NUL 字段（porcelain v1 -z 的约定）。
 */
export function parseStatus(output: string): ParsedStatus {
  const result: ParsedStatus = { branch: null, ahead: 0, behind: 0, changes: [] }
  const records = output.split('\0')

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    if (record === undefined || record.length === 0) continue

    if (record.startsWith('## ')) {
      const parsed = parseBranchLine(record.slice(3))
      result.branch = parsed.branch
      result.ahead = parsed.ahead
      result.behind = parsed.behind
      if (parsed.upstream !== undefined) result.upstream = parsed.upstream
      else delete result.upstream
      continue
    }

    if (record.length < 4) continue
    const x = record.charAt(0)
    const y = record.charAt(1)
    const path = record.slice(3)
    if (path.length === 0) continue

    let origPath: string | undefined
    if (x === 'R' || x === 'C') {
      const previousPath = records[index + 1]
      if (previousPath !== undefined && previousPath.length > 0) {
        origPath = previousPath
        index += 1
      }
    }

    let indexStatus: GitStatus
    let workingTreeStatus: GitStatus
    if (CONFLICT_PAIRS.has(`${x}${y}`)) {
      indexStatus = 'conflicted'
      workingTreeStatus = 'conflicted'
    } else {
      indexStatus = mapStatusChar(x)
      workingTreeStatus = mapStatusChar(y)
    }

    const kind = toChangeKind(indexStatus, workingTreeStatus)
    if (kind === null) continue

    result.changes.push({
      path,
      ...(origPath !== undefined ? { origPath } : {}),
      index: indexStatus,
      workingTree: workingTreeStatus,
      kind,
    })
  }

  return result
}

/**
 * 解析 `git for-each-ref --format=%(HEAD)%00%(refname:short)%00%(refname) refs/heads refs/remotes`。
 * `%(HEAD)` 对当前分支为 `*`，其余为空/空格。
 */
export function parseBranches(output: string): ParsedBranches {
  const branches: GitBranch[] = []
  let current: string | null = null

  for (const line of output.split('\n')) {
    if (line.length === 0) continue
    const [headRaw, name, ref] = line.split('\0')
    if (name === undefined || name.length === 0 || ref === undefined) continue
    const remote = ref.startsWith('refs/remotes/')
    const local = ref.startsWith('refs/heads/')
    if (!remote && !local) continue
    // refs/remotes/origin/HEAD 是符号引用，不作为可切换分支展示。
    if (remote && name.endsWith('/HEAD')) continue

    const isCurrent = local && headRaw === '*'
    if (isCurrent) current = name
    branches.push({ name, current: isCurrent, ...(remote ? { remote: true } : {}) })
  }

  return { current, branches }
}

/** 供 runner 复用：for-each-ref 的输出格式。 */
export const BRANCH_REF_FORMAT = '%(HEAD)%00%(refname:short)%00%(refname)'

/**
 * 解析 `git worktree list --porcelain`（兼容带 `-z` 的 NUL 分隔与 Git < 2.36 的换行分隔输出）。
 * 每个 worktree 块由若干字段行组成，并以空行 / 空 token 分隔。
 */
export function parseWorktrees(output: string): GitWorktreeInfo[] {
  const worktrees: GitWorktreeInfo[] = []
  let current: GitWorktreeInfo | null = null

  const flush = (): void => {
    if (current !== null && current.path.length > 0) {
      worktrees.push(current)
    }
    current = null
  }

  const tokens = output.includes('\0') ? output.split('\0') : output.split(/\r?\n/)
  for (const token of tokens) {
    if (token.length === 0) {
      flush()
      continue
    }
    if (token.startsWith('worktree ')) {
      flush()
      current = {
        path: token.slice('worktree '.length),
        branch: null,
        isMain: worktrees.length === 0,
        locked: false,
        prunable: false,
      }
      continue
    }
    if (current === null) continue
    if (token.startsWith('HEAD ')) {
      const sha = token.slice('HEAD '.length).trim()
      if (sha.length > 0) current.headSha = sha
      continue
    }
    if (token.startsWith('branch ')) {
      const ref = token.slice('branch '.length).trim()
      current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
      continue
    }
    if (token === 'detached') {
      current.branch = null
      continue
    }
    if (token === 'locked' || token.startsWith('locked ')) {
      current.locked = true
      continue
    }
    if (token === 'prunable' || token.startsWith('prunable ')) {
      current.prunable = true
    }
  }
  flush()
  return worktrees
}

/** 解析 `git log --format=%H%x00%s%x00%aI%x1e` 输出并统一时间格式为 UTC ISO 8601。 */
export function parseDiffBranchCommits(output: string): GitDiffBranchCommit[] {
  const commits: GitDiffBranchCommit[] = []
  for (const rawRecord of output.split('\x1e')) {
    const record = rawRecord.replace(/^[\r\n]+|[\r\n]+$/g, '')
    if (record.length === 0) continue
    const [sha, subject = '', rawAt = ''] = record.split('\0')
    if (sha === undefined || sha.length === 0) continue
    const parsedTime = Date.parse(rawAt)
    const at = Number.isFinite(parsedTime)
      ? new Date(parsedTime).toISOString()
      : new Date(0).toISOString()
    commits.push({ sha, subject, at })
  }
  return commits
}

function mapBranchFileStatus(code: string): GitDiffBranchFile['status'] {
  switch (code[0]) {
    case 'A':
      return 'added'
    case 'D':
      return 'deleted'
    case 'R':
      return 'renamed'
    case 'C':
      return 'copied'
    case 'T':
      return 'typeChanged'
    default:
      return 'modified'
  }
}

function parseNumstatInt(raw: string | undefined): number {
  if (raw === undefined || raw === '-' || raw.length === 0) return 0
  const parsed = Number.parseInt(raw, 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

/**
 * 合并解析 `git diff --name-status -z` 与 `git diff --numstat -z`。
 * `-z` 下 numstat 对 rename/copy 产出 `<add>\t<del>\t\0<origPath>\0<path>\0`。
 */
export function parseDiffBranchFiles(
  nameStatusOutput: string,
  numstatOutput: string,
): GitDiffBranchFile[] {
  const statsByPath = new Map<string, { additions: number; deletions: number }>()
  const statTokens = numstatOutput.split('\0')
  for (let index = 0; index < statTokens.length; index += 1) {
    const token = statTokens[index]
    if (token === undefined || token.length === 0) continue
    const firstTab = token.indexOf('\t')
    const secondTab = firstTab >= 0 ? token.indexOf('\t', firstTab + 1) : -1
    if (firstTab < 0 || secondTab < 0) continue
    const additions = parseNumstatInt(token.slice(0, firstTab))
    const deletions = parseNumstatInt(token.slice(firstTab + 1, secondTab))
    const restPath = token.slice(secondTab + 1)
    if (restPath.length > 0) {
      statsByPath.set(restPath, { additions, deletions })
      continue
    }
    const origPath = statTokens[index + 1]
    const nextPath = statTokens[index + 2]
    if (origPath !== undefined && nextPath !== undefined && nextPath.length > 0) {
      statsByPath.set(nextPath, { additions, deletions })
      index += 2
    }
  }

  const files: GitDiffBranchFile[] = []
  const statusTokens = nameStatusOutput.split('\0')
  for (let index = 0; index < statusTokens.length; index += 1) {
    const code = statusTokens[index]
    if (code === undefined || code.length === 0) continue
    const status = mapBranchFileStatus(code)
    let origPath: string | undefined
    let filePath: string | undefined
    if (status === 'renamed' || status === 'copied') {
      origPath = statusTokens[index + 1]
      filePath = statusTokens[index + 2]
      index += 2
    } else {
      filePath = statusTokens[index + 1]
      index += 1
    }
    if (filePath === undefined || filePath.length === 0) continue
    const stats = statsByPath.get(filePath)
    files.push({
      path: filePath,
      ...(origPath !== undefined && origPath.length > 0 ? { origPath } : {}),
      status,
      additions: stats?.additions ?? 0,
      deletions: stats?.deletions ?? 0,
    })
  }
  return files
}
