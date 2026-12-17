import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import {
  areProjectPathsEqual,
  isBotUiWorkspacePath,
  type HostAgentScope,
} from '@starhive/protocol'

import { safeBotDirName } from '../bot/uiWorkspace.js'
import type { ChatMeta } from '../chat/log.js'
import { normalizeProjectPath } from './storeHelpers.js'

const BOT_WORKSPACES_DIR_NAME = 'bot-workspaces'

function projectPathOfMeta(meta: ChatMeta): string {
  return normalizeProjectPath(meta.projectPath ?? meta.cwd)
}

/** 返回指定 Bot 的私有自定义 UI 工作区规范化路径（`<brokerRoot>/bot-workspaces/<safeBotId>`）。 */
export function botUiWorkspacePathFor(brokerRoot: string, botId: string): string {
  return normalizeProjectPath(join(brokerRoot, BOT_WORKSPACES_DIR_NAME, safeBotDirName(botId)))
}

/**
 * 校验路径是否精确命中受控 `<brokerRoot>/bot-workspaces/<safeBotId>` 单级目录，
 * 并阻断 NUL 字符、`.` / `..` 路径穿越与符号链接逃逸；若传入 `expectedBotId` 则强制归属校验。
 */
export function matchSafeBotUiWorkspacePath(
  brokerRoot: string,
  rawPath: string,
  expectedBotId?: string,
): { path: string; dirName: string } | null {
  if (rawPath.includes('\0') || /(?:^|[\\/])\.\.?(?:[\\/]|$)/.test(rawPath)) {
    return null
  }
  const baseDir = normalizeProjectPath(join(brokerRoot, BOT_WORKSPACES_DIR_NAME))
  const norm = normalizeProjectPath(rawPath)
  const parent = normalizeProjectPath(dirname(norm))
  if (!areProjectPathsEqual(parent, baseDir)) return null

  const dirName = basename(norm)
  if (dirName.length === 0 || dirName === '.' || dirName === '..') return null
  if (expectedBotId !== undefined && dirName !== safeBotDirName(expectedBotId)) {
    return null
  }

  const targetPath = normalizeProjectPath(join(brokerRoot, BOT_WORKSPACES_DIR_NAME, dirName))
  try {
    if (existsSync(baseDir) && lstatSync(baseDir).isSymbolicLink()) return null
    if (existsSync(targetPath)) {
      if (lstatSync(targetPath).isSymbolicLink()) return null
      const realTarget = normalizeProjectPath(realpathSync(targetPath))
      if (existsSync(rawPath)) {
        const realCandidate = normalizeProjectPath(realpathSync(rawPath))
        if (!areProjectPathsEqual(realCandidate, realTarget)) return null
      }
      const realBase = normalizeProjectPath(realpathSync(baseDir))
      if (!areProjectPathsEqual(normalizeProjectPath(dirname(realTarget)), realBase)) return null
    } else if (existsSync(rawPath) && lstatSync(rawPath).isSymbolicLink()) {
      return null
    }
  } catch {
    return null
  }
  return { path: targetPath, dirName }
}

/** 判断某任务是否归属当前 Bot 的私有 Bot UI 工作区（严格按目录名 + orchestrator.botId 双重隔离）。 */
export function isOwnedBotUiTask(
  brokerRoot: string,
  meta: ChatMeta,
  selfBotId: string | undefined,
): boolean {
  if (selfBotId === undefined || selfBotId.trim().length === 0) return false
  const proj = projectPathOfMeta(meta)
  if (matchSafeBotUiWorkspacePath(brokerRoot, proj, selfBotId) === null) return false
  return meta.orchestrator?.botId?.trim() === selfBotId
}

/**
 * 统一 Host Agent 任务控制面访问校验：
 * - 普通托管项目与 `device-workspace` 沿用 `scope` 与托管项目白名单匹配；
 * - `bot-workspaces/*` 严格要求 `scope.kind === 'device'` 且命中当前 Bot 自身目录与 `orchestrator.botId`。
 */
export function canAccessHostTask(input: {
  brokerRoot: string
  deviceWorkspacePath: string
  listManagedProjects: () => string[]
  selfBotId?: string
  meta: ChatMeta
  scope: HostAgentScope
}): boolean {
  const proj = projectPathOfMeta(input.meta)
  if (isBotUiWorkspacePath(proj, input.brokerRoot)) {
    if (input.scope.kind !== 'device') return false
    return isOwnedBotUiTask(input.brokerRoot, input.meta, input.selfBotId)
  }
  if (input.scope.kind === 'project') {
    return areProjectPathsEqual(proj, normalizeProjectPath(input.scope.projectPath))
  }
  const managed = [...input.listManagedProjects(), input.deviceWorkspacePath]
  if (managed.length === 0) return true
  return managed.some(p => areProjectPathsEqual(normalizeProjectPath(p), proj))
}

/** 判断任务是否位于 Bot UI 工作区（不支持 Worktree 晋升 / 本地分支合并 / PR 交付恢复）。 */
export function isBotUiWorkspaceTask(brokerRoot: string, meta: ChatMeta): boolean {
  return isBotUiWorkspacePath(projectPathOfMeta(meta), brokerRoot)
}
