import { execFile } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'
import { promisify } from 'node:util'

import {
  areProjectPathsEqual,
  isDelegationTaskGrantValid,
  type DelegationTaskGrant,
  type TaskOrchestratorRef,
} from '@starhive/protocol'

import { buildGitEnv, buildSafeGitArgs } from '../git/env.js'
import { locateGitBinary, mergePathIntoEnv, type LocatedGit } from '../git/locate.js'
import type { GitManager } from '../git/runner.js'
import type { Logger } from '../log.js'
import { normalizeProjectPath } from './storeHelpers.js'
import type { PeerEffectiveRole } from './types.js'

export interface RemoteDeviceWorkspaceAuthInput {
  peerDeviceId: string
  peerRole: PeerEffectiveRole
  callerBotId?: string
  op: string
  taskOrchestrator?: TaskOrchestratorRef
  delegationGrant?: DelegationTaskGrant
  taskArchived?: boolean
  taskClosedAt?: string
  nowMs?: number
}

/**
 * 跨节点访问受控 `<root>/state/device-workspace` 的唯一鉴权入口：
 * - `root` / `trusted` 调用方保留全局访问；
 * - `revoked` / `unknown` 一律拒绝；
 * - `untrusted` 调用方仅在命中有效任务级委托授权 `delegationGrant`（未归档/未关闭、设备与 Bot 身份精确匹配、未过 TTL、且 op 属于 V1 只读白名单）时对单任务放行。
 */
export function canAccessRemoteDeviceWorkspace(input: RemoteDeviceWorkspaceAuthInput): boolean {
  if (input.peerRole === 'root' || input.peerRole === 'trusted') return true
  if (input.peerRole !== 'untrusted') return false
  return isDelegationTaskGrantValid({
    ...(input.delegationGrant !== undefined ? { grant: input.delegationGrant } : {}),
    ...(input.taskArchived !== undefined ? { archived: input.taskArchived } : {}),
    ...(input.taskClosedAt !== undefined ? { closedAt: input.taskClosedAt } : {}),
    peerDeviceId: input.peerDeviceId,
    ...(input.callerBotId !== undefined ? { callerBotId: input.callerBotId } : {}),
    op: input.op,
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
  })
}

export async function collectGrantedChatIds(input: {
  chatIds: Iterable<string>
  readMeta: (chatId: string) => Promise<{
    delegationGrant?: DelegationTaskGrant
    archived?: boolean
    closedAt?: string
  } | null>
  peerDeviceId: string
  callerBotId?: string
  op: string
  nowMs: number
}): Promise<Set<string>> {
  const allowed = new Set<string>()
  for (const chatId of input.chatIds) {
    const meta = await input.readMeta(chatId)
    if (meta === null) continue
    if (
      isDelegationTaskGrantValid({
        ...(meta.delegationGrant !== undefined ? { grant: meta.delegationGrant } : {}),
        ...(meta.archived !== undefined ? { archived: meta.archived } : {}),
        ...(meta.closedAt !== undefined ? { closedAt: meta.closedAt } : {}),
        peerDeviceId: input.peerDeviceId,
        ...(input.callerBotId !== undefined ? { callerBotId: input.callerBotId } : {}),
        op: input.op,
        nowMs: input.nowMs,
      })
    ) {
      allowed.add(chatId)
    }
  }
  return allowed
}

const execFileAsync = promisify(execFile)
const GIT_EXEC_TIMEOUT_MS = 15_000
const DEVICE_WORKSPACE_DIR_NAME = 'device-workspace'

const inFlightInits = new Map<string, Promise<string>>()
const warmupTimers = new Map<string, ReturnType<typeof setTimeout>>()

/** 返回设备级隐藏系统工作区路径（`<brokerRoot>/state/device-workspace`，不写入常规项目列表）。 */
export function deviceWorkspacePathFor(brokerRoot: string): string {
  return normalizeProjectPath(join(brokerRoot, 'state', DEVICE_WORKSPACE_DIR_NAME))
}

/**
 * 校验路径是否精确命中受控 `<brokerRoot>/state/device-workspace`（兼容 Windows 路径大小写与分隔符），
 * 并阻断 `..` 路径穿越、NUL 字符与符号链接逃逸。命中则返回规范化设备工作区路径，否则返回 `null`。
 */
export function matchSafeDeviceWorkspacePath(brokerRoot: string, rawPath: string): string | null {
  if (rawPath.includes('\0') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rawPath)) {
    return null
  }
  const dw = deviceWorkspacePathFor(brokerRoot)
  const norm = normalizeProjectPath(rawPath)
  if (!areProjectPathsEqual(norm, dw)) return null
  const stateDir = join(brokerRoot, 'state')
  try {
    if (existsSync(stateDir) && lstatSync(stateDir).isSymbolicLink()) return null
    if (existsSync(dw)) {
      if (lstatSync(dw).isSymbolicLink()) return null
      const realDw = normalizeProjectPath(realpathSync(dw))
      if (existsSync(rawPath)) {
        const realCandidate = normalizeProjectPath(realpathSync(rawPath))
        if (!areProjectPathsEqual(realCandidate, realDw)) return null
      }
      const realState = normalizeProjectPath(realpathSync(stateDir))
      if (!areProjectPathsEqual(normalizeProjectPath(dirname(realDw)), realState)) return null
    } else if (existsSync(rawPath) && lstatSync(rawPath).isSymbolicLink()) {
      return null
    }
  } catch {
    return null
  }
  return dw
}

async function writeFileExclusive(filePath: string, content: string): Promise<boolean> {
  try {
    await writeFile(filePath, content, { encoding: 'utf8', flag: 'wx' })
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
}

/**
 * 仅在文件不存在时以 `O_EXCL` 写入基础 `README.md` 与 `.gitignore`，绝不覆盖已有文件。
 */
export async function writeBasicScaffold(
  dirPath: string,
  options: { title?: string; description?: string } = {},
): Promise<string[]> {
  const created: string[] = []
  const projectName = options.title?.trim() || basename(dirPath) || 'project'
  const desc = options.description?.trim()
  const readmeContent = desc
    ? `# ${projectName}\n\n${desc}\n`
    : `# ${projectName}\n\nCreated and managed with Starhive.\n`
  const gitignoreContent = `.DS_Store\n*.log\n.env\n.env.local\n`

  if (await writeFileExclusive(join(dirPath, 'README.md'), readmeContent)) {
    created.push('README.md')
  }
  if (await writeFileExclusive(join(dirPath, '.gitignore'), gitignoreContent)) {
    created.push('.gitignore')
  }
  return created
}

async function runGit(cwd: string, args: readonly string[], located: LocatedGit): Promise<void> {
  const baseEnv =
    located.extraPathDirs.length > 0
      ? mergePathIntoEnv(process.env, process.platform, located.extraPathDirs)
      : process.env
  await execFileAsync(located.binary, buildSafeGitArgs(args), {
    cwd,
    timeout: GIT_EXEC_TIMEOUT_MS,
    windowsHide: true,
    env: buildGitEnv(baseEnv, process.platform, false),
  })
}

async function fallbackInitGitRepo(dirPath: string, filesToStage: readonly string[]): Promise<void> {
  const located = await locateGitBinary({ env: process.env })
  if (!existsSync(join(dirPath, '.git'))) {
    try {
      await runGit(dirPath, ['init', '-b', 'main'], located)
    } catch {
      await runGit(dirPath, ['init'], located)
    }
  }
  let hasHead = false
  try {
    await runGit(dirPath, ['rev-parse', '--verify', 'HEAD'], located)
    hasHead = true
  } catch {
    hasHead = false
  }
  if (!hasHead) {
    const safeFiles = filesToStage.filter(
      f => f.length > 0 && !f.includes(sep) && !f.includes('/') && !f.includes('..'),
    )
    if (safeFiles.length > 0) {
      await runGit(dirPath, ['add', '--', ...safeFiles], located)
    }
    await runGit(
      dirPath,
      [
        '-c',
        'user.name=Starhive',
        '-c',
        'user.email=starhive@local',
        'commit',
        '--allow-empty',
        '-m',
        'chore: initial commit',
      ],
      located,
    )
  }
}

/**
 * 幂等初始化设备级隐藏系统工作区（按路径并发去重）：
 * - 创建 `<brokerRoot>/state/device-workspace`；
 * - 写入基础说明文件（绝不覆盖已有文件）；
 * - 初始化 Git 仓库与初始提交，确保 Device Host Agent 可直接派发隔离 Worktree Task。
 */
export async function ensureDeviceWorkspace(
  brokerRoot: string,
  git?: GitManager,
): Promise<string> {
  const workspacePath = deviceWorkspacePathFor(brokerRoot)
  const existing = inFlightInits.get(workspacePath)
  if (existing !== undefined) return existing

  const task = (async (): Promise<string> => {
    mkdirSync(workspacePath, { recursive: true })
    const createdFiles = await writeBasicScaffold(workspacePath, {
      title: 'Starhive Device Workspace',
      description:
        'Internal hidden system workspace maintained by Starhive Broker for device-level administration and maintenance tasks.',
    })
    if (git?.initRepo !== undefined) {
      await git.initRepo(workspacePath)
    } else {
      await fallbackInitGitRepo(workspacePath, createdFiles)
    }
    return workspacePath
  })()

  inFlightInits.set(workspacePath, task)
  try {
    return await task
  } finally {
    if (inFlightInits.get(workspacePath) === task) {
      inFlightInits.delete(workspacePath)
    }
  }
}

/** 延迟预热设备级隐藏系统工作区（可由 stop() 取消，避免短生命周期测试清理目录竞态）。 */
export function scheduleDeviceWorkspaceWarmup(
  brokerRoot: string,
  git: GitManager | undefined,
  logger: Logger,
  delayMs = 500,
): void {
  const key = deviceWorkspacePathFor(brokerRoot)
  if (warmupTimers.has(key)) return
  const timer = setTimeout(() => {
    warmupTimers.delete(key)
    void ensureDeviceWorkspace(brokerRoot, git).catch(error => {
      logger.warn(`init device workspace failed: ${String(error)}`)
    })
  }, delayMs)
  timer.unref?.()
  warmupTimers.set(key, timer)
}

/** 取消尚未触发的设备级隐藏工作区预热定时器。 */
export function cancelDeviceWorkspaceWarmup(brokerRoot: string): void {
  const key = deviceWorkspacePathFor(brokerRoot)
  const timer = warmupTimers.get(key)
  if (timer !== undefined) {
    clearTimeout(timer)
    warmupTimers.delete(key)
  }
}

/** 等待已在执行中的设备级隐藏工作区预热完成（避免 stop 后目录清理与后台 git init 竞态）。 */
export async function waitForDeviceWorkspaceWarmup(brokerRoot: string): Promise<void> {
  cancelDeviceWorkspaceWarmup(brokerRoot)
  const pending = inFlightInits.get(deviceWorkspacePathFor(brokerRoot))
  if (pending !== undefined) await pending.catch(() => undefined)
}
