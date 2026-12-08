import type {
  ChatApprovalDecision,
  HostAgentScope,
  TaskLocalMergeStrategy,
} from '@starhive/protocol'

import type { ChatMeta } from '../chat/log.js'
import type { GitManager } from '../git/runner.js'
import { normalizeProjectPath } from './storeHelpers.js'

export function taskProjectOf(meta: ChatMeta): string {
  return normalizeProjectPath(meta.projectPath ?? meta.cwd)
}

export function matchesScope(
  meta: ChatMeta,
  scope: HostAgentScope,
  managedProjects: readonly string[] = [],
): boolean {
  const proj = taskProjectOf(meta)
  if (scope.kind === 'project') {
    return proj === normalizeProjectPath(scope.projectPath)
  }
  if (managedProjects.length === 0) return true
  return managedProjects.map(normalizeProjectPath).includes(proj)
}

export function normalizeApprovalDecision(raw?: string): ChatApprovalDecision {
  if (raw === 'once' || raw === 'session' || raw === 'reject') return raw
  throw new Error(
    `非法或缺失审批决策值 "${String(raw ?? '')}"，必须显式指定 once / session / reject`,
  )
}

export async function detectBaseRef(
  git: GitManager | undefined,
  projectPath: string,
): Promise<string> {
  if (git === undefined) return 'main'
  try {
    const info = await git.branches({ root: projectPath })
    if (info.current && info.current.trim().length > 0) return info.current.trim()
    const preferred = info.branches.find(b => b.name === 'main' || b.name === 'master')
    if (preferred !== undefined) return preferred.name
  } catch {
    // 非 git 或查询失败回退 HEAD
  }
  return 'HEAD'
}

export interface HostCreateTaskInput {
  projectPath: string
  title: string
  prompt: string
  engine?: import('@starhive/protocol').EngineName
  model?: string
  branch?: string
  baseRef?: string
  workspaceMode?: 'auto' | 'worktree' | 'inplace' | 'copy'
  allowSharedInplace?: boolean
  autoMergeLocal?: boolean
  autoMergeLocalStrategy?: TaskLocalMergeStrategy
}

export interface HostMergeTaskLocalInput {
  chatId: string
  scope: HostAgentScope
  strategy?: TaskLocalMergeStrategy
  autoArchive?: boolean
  origin?: 'user' | 'event'
}

export type LocalMergeGateResult =
  | { allowed: true; strategy?: TaskLocalMergeStrategy }
  | { allowed: false; reason: string }

/**
 * 后台事件 Turn 受控自动本地合并门禁：
 * - user Turn 直接放行（沿用底层 git.mergeLocal 的工作区干净与冲突保护）；
 * - event Turn 必须同时满足：Owner 归属校验、Worktree Task、纯本地 Git (`vcsKind === 'git-local'`)、
 *   任务显式开启 `autoMergeLocal === true`，且严格按配置的 `autoMergeLocalStrategy`（默认 `ff-only`）执行。
 */
export function formatDecisionAnswers(
  raw: Record<string, string | string[]> | undefined,
): Record<string, string[]> {
  if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('回答问题时 answers 必须为非空对象')
  }
  const entries = Object.entries(raw)
  if (entries.length === 0) {
    throw new Error('回答问题时 answers 不能为空对象')
  }
  const formatted: Record<string, string[]> = {}
  for (const [key, value] of entries) {
    if (typeof value === 'string') {
      formatted[key] = [value]
    } else if (
      Array.isArray(value) &&
      value.length > 0 &&
      value.every(item => typeof item === 'string')
    ) {
      formatted[key] = value
    } else {
      throw new Error(`问题答案 "${key}" 必须为字符串或非空字符串数组`)
    }
  }
  return formatted
}

export function evaluateEventTurnLocalMergeGate(input: {
  meta: ChatMeta
  origin: 'user' | 'event'
  requestedStrategy?: TaskLocalMergeStrategy
  ownerCheck?: { allowed: boolean; reason?: string }
}): LocalMergeGateResult {
  const { meta, origin, requestedStrategy, ownerCheck } = input
  if (origin !== 'event') {
    return requestedStrategy !== undefined
      ? { allowed: true, strategy: requestedStrategy }
      : { allowed: true }
  }
  if (ownerCheck !== undefined && !ownerCheck.allowed) {
    return {
      allowed: false,
      reason: ownerCheck.reason ?? '该任务由远端总控节点主控，后台事件禁止非 Owner 节点自动合并',
    }
  }
  if (meta.kind !== 'task' || meta.worktree === undefined) {
    return {
      allowed: false,
      reason: '权限拒绝：后台事件 Turn 仅允许自动合并隔离 Git Worktree Task',
    }
  }
  if (meta.workspace?.vcsKind !== 'git-local') {
    return {
      allowed: false,
      reason:
        '权限拒绝：后台事件 Turn 仅允许对纯本地 Git 仓库（vcsKind=git-local）任务执行本地自动合并；含远端仓库的任务请走 PR 交付闭环',
    }
  }
  if (meta.workspace.autoMergeLocal !== true) {
    return {
      allowed: false,
      reason:
        '权限拒绝：该任务未显式开启受控自动本地合并（autoMergeLocal=true），后台事件 Turn 不允许自动合入，请登记待确认交由用户确认',
    }
  }
  const configuredStrategy: TaskLocalMergeStrategy =
    meta.workspace.autoMergeLocalStrategy ?? 'ff-only'
  if (requestedStrategy !== undefined && requestedStrategy !== configuredStrategy) {
    return {
      allowed: false,
      reason: `权限拒绝：后台事件 Turn 必须严格按任务配置策略 ${configuredStrategy} 执行本地合并（拒绝覆写为 ${requestedStrategy}）`,
    }
  }
  return { allowed: true, strategy: configuredStrategy }
}
