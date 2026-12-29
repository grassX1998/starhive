import { existsSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  areProjectPathsEqual,
  isHiddenSystemWorkspacePath,
  isWindowsPath,
  resolveMissionStageAdvanceOn,
  resolveMissionStageWorkspaceMode,
  type MissionStageInput,
  type MissionStageWorkspaceTarget,
} from '@starhive/protocol'

import {
  botUiWorkspacePathFor,
  matchSafeBotUiWorkspacePath,
} from '../hostAgent/botUiWorkspaceAuth.js'
import {
  deviceWorkspacePathFor,
  matchSafeDeviceWorkspacePath,
} from '../hostAgent/deviceWorkspace.js'
import { normalizeProjectPath } from '../hostAgent/storeHelpers.js'
import { BrokerRequestError } from '../shared/errors.js'

export type ResolvedMissionStageInput = MissionStageInput & {
  projectPath: string
  workspaceTarget?: MissionStageWorkspaceTarget
}

export interface ResolveMissionStageTargetsOptions {
  brokerRoot: string
  selfDeviceId: string
  ownerBotId?: string
  /** 校验 ownerBotId 是否为本机有效且活跃的托管 Bot（未提供时仅校验非空）。 */
  isActiveHostedBot?: (botId: string) => boolean
  listManagedProjects?: () => string[]
  assertBotTargetAllowed?: (botId: string, targetDeviceId: string, projectPath: string) => void
  /** 是否执行项目托管白名单与 Bot 领地校验（默认 true）。 */
  checkManagedWhitelist?: boolean
}

function isPathWithinOrEqual(candidate: string, root: string): boolean {
  if (areProjectPathsEqual(candidate, root)) return true
  const normCand = normalizeProjectPath(candidate)
  const normRoot = normalizeProjectPath(root)
  if (isWindowsPath(normCand) && isWindowsPath(normRoot)) {
    const prefix = normRoot.endsWith('\\')
      ? normRoot.toLowerCase()
      : `${normRoot.toLowerCase()}\\`
    return normCand.toLowerCase().startsWith(prefix)
  }
  const prefix = normRoot === '/' ? '/' : `${normRoot}/`
  return normCand.startsWith(prefix)
}

/**
 * 沿路径向上定位最近存在的祖先并解析其真实路径（realpath），
 * 用于检测指向 `<brokerRoot>/state` 或 `<brokerRoot>/bot-workspaces` 的符号链接逃逸（含尚未创建的子路径）。
 */
function resolveRealPathWithAncestors(rawPath: string): string | null {
  let current = normalizeProjectPath(rawPath)
  const tailSegments: string[] = []
  while (true) {
    if (existsSync(current)) {
      try {
        const realBase = normalizeProjectPath(realpathSync(current))
        return tailSegments.length > 0
          ? normalizeProjectPath(join(realBase, ...tailSegments.reverse()))
          : realBase
      } catch {
        return null
      }
    }
    const parent = normalizeProjectPath(dirname(current))
    if (parent === current) return null
    const base = current.slice(parent.endsWith('/') || parent.endsWith('\\') ? parent.length : parent.length + 1)
    if (base.length > 0) tailSegments.push(base)
    current = parent
  }
}

/**
 * 4A 红线：硬拦截任何以 `project` 路径形式手传 `<brokerRoot>/state`（含 `device-workspace`）
 * 或 `<brokerRoot>/bot-workspaces` 的路径（含 NUL / `..` 路径穿越 / 符号链接逃逸）。
 */
export function assertProjectPathNotSensitive(brokerRoot: string, rawPath: string): void {
  if (rawPath.includes('\0') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rawPath)) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      `非法的 projectPath（禁止包含 NUL 字符或 .. 路径穿越）：${rawPath}`,
    )
  }

  const stateRoot = normalizeProjectPath(join(brokerRoot, 'state'))
  const botWorkspacesRoot = normalizeProjectPath(join(brokerRoot, 'bot-workspaces'))
  const normRaw = normalizeProjectPath(rawPath)

  const checkHit = (candidate: string, stateRef: string, botWsRef: string, rootRef: string): void => {
    if (isPathWithinOrEqual(candidate, botWsRef)) {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        '严禁在 project 阶段手传 bot-workspaces 物理路径，请改用 workspaceTarget: "bot_ui"（不传 projectPath）',
      )
    }
    if (isPathWithinOrEqual(candidate, stateRef)) {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        '严禁在 project 阶段手传 Broker state 目录物理路径（含 device-workspace），请改用 workspaceTarget: "device_workspace"（不传 projectPath）',
      )
    }
    if (isHiddenSystemWorkspacePath(candidate, rootRef)) {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        '严禁在 project 阶段手传内部系统工作区物理路径，请改用 workspaceTarget: "device_workspace" 或 "bot_ui"（不传 projectPath）',
      )
    }
  }

  checkHit(normRaw, stateRoot, botWorkspacesRoot, brokerRoot)

  const realCandidate = resolveRealPathWithAncestors(rawPath)
  if (realCandidate !== null) {
    const realBrokerRoot = resolveRealPathWithAncestors(brokerRoot) ?? brokerRoot
    const realStateRoot = resolveRealPathWithAncestors(stateRoot) ?? stateRoot
    const realBotWsRoot = resolveRealPathWithAncestors(botWorkspacesRoot) ?? botWorkspacesRoot
    checkHit(realCandidate, realStateRoot, realBotWsRoot, realBrokerRoot)
  }
}

/** 校验 `project` 阶段的托管白名单与 Bot 领地权限。 */
export function assertProjectStageWhitelisted(
  stage: Pick<ResolvedMissionStageInput, 'workspaceTarget' | 'projectPath' | 'deviceId'>,
  options: Pick<
    ResolveMissionStageTargetsOptions,
    'selfDeviceId' | 'ownerBotId' | 'listManagedProjects' | 'assertBotTargetAllowed'
  >,
): void {
  if ((stage.workspaceTarget ?? 'project') !== 'project') return
  if (stage.deviceId !== undefined && stage.deviceId !== options.selfDeviceId) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      '当前 Mission 暂仅支持本机托管项目阶段，不支持跨设备 stage.deviceId',
    )
  }
  const targetDev = stage.deviceId ?? options.selfDeviceId
  if (options.ownerBotId !== undefined && options.assertBotTargetAllowed !== undefined) {
    options.assertBotTargetAllowed(options.ownerBotId, targetDev, stage.projectPath)
  }
  const managed = options.listManagedProjects?.() ?? []
  if (
    targetDev === options.selfDeviceId &&
    managed.length > 0 &&
    !managed.some(item => areProjectPathsEqual(item, stage.projectPath))
  ) {
    throw new BrokerRequestError('BAD_REQUEST', `项目不在托管白名单内：${stage.projectPath}`)
  }
}

/** 批量校验已解析的 `project` 阶段是否符合本机托管白名单与 Bot 领地权限。 */
export function assertMissionStagesTargetsAllowed(
  stages: readonly MissionStageInput[],
  options: Pick<
    ResolveMissionStageTargetsOptions,
    'selfDeviceId' | 'ownerBotId' | 'listManagedProjects' | 'assertBotTargetAllowed'
  >,
): void {
  for (const stage of stages) {
    if ((stage.workspaceTarget ?? 'project') !== 'project') continue
    if (stage.projectPath === undefined) {
      throw new BrokerRequestError('BAD_REQUEST', `阶段 ${stage.id} 缺少 projectPath`)
    }
    assertProjectStageWhitelisted({ ...stage, projectPath: stage.projectPath }, options)
  }
}

/**
 * 统一解析并鉴权 Mission 阶段目标工作区（严守 4A 边界）：
 * - `project`（默认）：必填 `projectPath`，硬拦截 `<brokerRoot>/state` 与 `<brokerRoot>/bot-workspaces`（含符号链接逃逸），校验本机与白名单；
 * - `device_workspace`：严禁手传 `projectPath`，仅允许本机阶段，内部经 `matchSafeDeviceWorkspacePath` 安全解析并归一化 `completed` + `inplace`；
 * - `bot_ui`：严禁手传 `projectPath`，仅允许本机阶段且须具备活跃本机托管 `ownerBotId`，内部经 `matchSafeBotUiWorkspacePath` 严格锁定归属 Bot 目录并归一化 `completed` + `inplace`。
 */
export function resolveMissionStagesTargets(
  stages: readonly MissionStageInput[],
  options: ResolveMissionStageTargetsOptions,
): ResolvedMissionStageInput[] {
  const { brokerRoot, selfDeviceId, ownerBotId, isActiveHostedBot } = options
  const checkWhitelist = options.checkManagedWhitelist !== false

  return stages.map(stage => {
    const target: MissionStageWorkspaceTarget = stage.workspaceTarget ?? 'project'

    if (target === 'project') {
      if (stage.projectPath === undefined || stage.projectPath.trim().length === 0) {
        throw new BrokerRequestError(
          'BAD_REQUEST',
          `阶段 ${stage.id} 的 workspaceTarget 为 project（或缺省），必须提供 projectPath`,
        )
      }
      assertProjectPathNotSensitive(brokerRoot, stage.projectPath)
      const resolved: ResolvedMissionStageInput = {
        ...stage,
        projectPath: stage.projectPath,
      }
      if (checkWhitelist) {
        assertProjectStageWhitelisted(resolved, options)
      } else if (stage.deviceId !== undefined && stage.deviceId !== selfDeviceId) {
        throw new BrokerRequestError(
          'BAD_REQUEST',
          '当前 Mission 暂仅支持本机托管项目阶段，不支持跨设备 stage.deviceId',
        )
      }
      return resolved
    }

    // device_workspace / bot_ui 公共 4A 红线校验
    if (stage.projectPath !== undefined) {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        `阶段 ${stage.id} 的 workspaceTarget="${target}" 严禁手传 projectPath（由 Broker 内部安全解析）`,
      )
    }
    if (stage.advanceOn === 'pr_merged') {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        `阶段 ${stage.id} 的 workspaceTarget="${target}" 不支持 advanceOn="pr_merged"`,
      )
    }
    if (stage.workspaceMode === 'copy' || stage.workspaceMode === 'worktree') {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        `阶段 ${stage.id} 的 workspaceTarget="${target}" 不支持 workspaceMode="${stage.workspaceMode}"`,
      )
    }
    if (stage.deviceId !== undefined && stage.deviceId !== selfDeviceId) {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        `阶段 ${stage.id} 的 workspaceTarget="${target}" 仅允许本机阶段，不支持跨设备 stage.deviceId`,
      )
    }

    const normalizedAdvanceOn = resolveMissionStageAdvanceOn(stage)
    const normalizedWorkspaceMode = resolveMissionStageWorkspaceMode(stage)

    if (target === 'device_workspace') {
      const candidate = deviceWorkspacePathFor(brokerRoot)
      const safePath = matchSafeDeviceWorkspacePath(brokerRoot, candidate)
      if (safePath === null) {
        throw new BrokerRequestError(
          'BAD_REQUEST',
          `阶段 ${stage.id} 的设备工作区路径安全校验失败（疑似符号链接逃逸）`,
        )
      }
      return {
        ...stage,
        workspaceTarget: 'device_workspace',
        projectPath: safePath,
        advanceOn: normalizedAdvanceOn,
        ...(normalizedWorkspaceMode !== undefined
          ? { workspaceMode: normalizedWorkspaceMode }
          : {}),
      }
    }

    // target === 'bot_ui'
    const trimmedBotId = ownerBotId?.trim()
    if (trimmedBotId === undefined || trimmedBotId.length === 0) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `阶段 ${stage.id} 的 workspaceTarget="bot_ui" 必须具备有效的本机归属 ownerBotId`,
      )
    }
    if (isActiveHostedBot !== undefined && !isActiveHostedBot(trimmedBotId)) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `阶段 ${stage.id} 的 workspaceTarget="bot_ui" 归属 Bot 无效、已归档或非本机托管：${trimmedBotId}`,
      )
    }
    const candidate = botUiWorkspacePathFor(brokerRoot, trimmedBotId)
    const safeMatch = matchSafeBotUiWorkspacePath(brokerRoot, candidate, trimmedBotId)
    if (safeMatch === null) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `阶段 ${stage.id} 的 Bot UI 工作区路径安全校验失败（归属隔离或符号链接逃逸拦截）`,
      )
    }
    return {
      ...stage,
      workspaceTarget: 'bot_ui',
      projectPath: safeMatch.path,
      advanceOn: normalizedAdvanceOn,
      ...(normalizedWorkspaceMode !== undefined
        ? { workspaceMode: normalizedWorkspaceMode }
        : {}),
    }
  })
}
