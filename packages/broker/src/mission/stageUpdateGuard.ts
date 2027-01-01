import {
  MAX_MISSION_STAGES,
  missionAcceptanceCriterionSchema,
  resolveMissionStageAdvanceOn,
  resolveMissionStagePrompt,
  resolveMissionStageWorkspaceMode,
  validateMissionAcceptanceCriteria,
  validateMissionStagesDag,
  type MissionAcceptanceCriterion,
  type MissionAcceptanceCriterionInput,
  type MissionLedger,
  type MissionStage,
  type MissionStageInput,
  type MissionTimeGate,
  type TaskDeliveryOverride,
} from '@starhive/protocol'

import { BrokerRequestError } from '../shared/errors.js'
import { syncVerifyStageOnUpdate } from './verifyStageBuilder.js'

/** 判断阶段是否允许在 planning/paused 态被动态改图（仅 pending / failed 允许修改或移除）。 */
export function isMutableMissionStage(stage: Pick<MissionStage, 'status'>): boolean {
  return stage.status === 'pending' || stage.status === 'failed'
}

function sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = a ?? []
  const right = b ?? []
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function sameDeliveryOverride(
  a: TaskDeliveryOverride | undefined,
  b: TaskDeliveryOverride | undefined,
): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return (
    a.mode === b.mode &&
    a.autoMerge === b.autoMerge &&
    a.autoFixCi === b.autoFixCi &&
    a.autoFixConflict === b.autoFixConflict &&
    a.draft === b.draft
  )
}

function sameNumberArray(
  a: readonly number[] | undefined,
  b: readonly number[] | undefined,
): boolean {
  const left = a ?? []
  const right = b ?? []
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function sameTimeGate(a: MissionTimeGate | undefined, b: MissionTimeGate | undefined): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  const winA = a.allowedWindow
  const winB = b.allowedWindow
  const sameWin =
    winA === winB ||
    (winA !== undefined &&
      winB !== undefined &&
      winA.startHour === winB.startHour &&
      winA.endHour === winB.endHour &&
      winA.timezone === winB.timezone &&
      sameNumberArray(winA.daysOfWeek, winB.daysOfWeek))
  return a.notBefore === b.notBefore && a.reason === b.reason && sameWin
}

/** 比较已有阶段与新输入的核心执行定义是否完全一致。 */
export function isStageDefinitionEqual(
  existing: MissionStage,
  incoming: MissionStageInput,
): boolean {
  return (
    (existing.kind ?? 'execute') === (incoming.kind ?? 'execute') &&
    (existing.workspaceTarget ?? 'project') === (incoming.workspaceTarget ?? 'project') &&
    existing.title === incoming.title &&
    existing.description === incoming.description &&
    existing.prompt === resolveMissionStagePrompt(incoming) &&
    existing.projectPath === incoming.projectPath &&
    sameStringArray(existing.dependsOn, incoming.dependsOn ?? []) &&
    existing.allowParallelRoot === incoming.allowParallelRoot &&
    existing.advanceOn === resolveMissionStageAdvanceOn(incoming) &&
    sameTimeGate(existing.timeGate, incoming.timeGate) &&
    sameDeliveryOverride(existing.deliveryOverride, incoming.deliveryOverride) &&
    existing.baseRef === incoming.baseRef &&
    existing.branch === incoming.branch &&
    existing.engine === incoming.engine &&
    existing.model === incoming.model &&
    existing.workspaceMode === resolveMissionStageWorkspaceMode(incoming) &&
    existing.autoApplyCopy === incoming.autoApplyCopy &&
    existing.deviceId === incoming.deviceId
  )
}

function buildPendingStage(input: MissionStageInput, nowIso: string): MissionStage {
  if (input.projectPath === undefined || input.projectPath.trim().length === 0) {
    throw new BrokerRequestError('BAD_REQUEST', `阶段 ${input.id} 缺少已解析的 projectPath`)
  }
  const workspaceMode = resolveMissionStageWorkspaceMode(input)
  return {
    id: input.id,
    ...(input.kind !== undefined ? { kind: input.kind } : {}),
    title: input.title,
    ...(input.description !== undefined ? { description: input.description } : {}),
    prompt: resolveMissionStagePrompt(input),
    ...(input.workspaceTarget !== undefined ? { workspaceTarget: input.workspaceTarget } : {}),
    projectPath: input.projectPath,
    dependsOn: input.dependsOn ? [...input.dependsOn] : [],
    ...(input.allowParallelRoot !== undefined
      ? { allowParallelRoot: input.allowParallelRoot }
      : {}),
    status: 'pending',
    advanceOn: resolveMissionStageAdvanceOn(input),
    ...(input.timeGate !== undefined ? { timeGate: input.timeGate } : {}),
    ...(input.deliveryOverride !== undefined ? { deliveryOverride: input.deliveryOverride } : {}),
    ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
    ...(input.branch !== undefined ? { branch: input.branch } : {}),
    ...(input.engine !== undefined ? { engine: input.engine } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(workspaceMode !== undefined ? { workspaceMode } : {}),
    ...(input.autoApplyCopy !== undefined ? { autoApplyCopy: input.autoApplyCopy } : {}),
    ...(input.deviceId !== undefined ? { deviceId: input.deviceId } : {}),
    failureCount: 0,
    updatedAt: nowIso,
  }
}

export interface PlannedMissionStagesUpdate {
  nextStages: MissionStage[]
  nextAcceptanceCriteria?: MissionAcceptanceCriterion[]
  updatedStageIds: string[]
  addedStageIds: string[]
  removedStageIds: string[]
  unbindChatIds: string[]
  changedStagesForAuth: MissionStageInput[]
  dagWarnings?: string[]
}

function resolveNextAcceptanceCriteria(
  current: MissionLedger,
  nextStages: readonly MissionStage[],
  incomingAcceptanceCriteria?: readonly MissionAcceptanceCriterionInput[],
): MissionAcceptanceCriterion[] | undefined {
  if (incomingAcceptanceCriteria === undefined) {
    const preserved = current.acceptanceCriteria
    if (preserved !== undefined && preserved.length > 0) {
      const rtm = validateMissionAcceptanceCriteria(preserved, nextStages)
      if (!rtm.ok) {
        throw new BrokerRequestError(
          'BAD_REQUEST',
          `${rtm.error}；请同步传入修订后的 acceptanceCriteria 重新认领`,
        )
      }
    }
    return preserved
  }

  const normalized: MissionAcceptanceCriterion[] = incomingAcceptanceCriteria.map((ac, idx) => {
    const parsed = missionAcceptanceCriterionSchema.safeParse(ac)
    if (!parsed.success) {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        `acceptanceCriteria[${idx}] 参数不合法：${parsed.error.message}`,
      )
    }
    return parsed.data
  })

  if (
    current.phase === 'paused' &&
    current.acceptanceCriteria !== undefined &&
    current.acceptanceCriteria.length > 0
  ) {
    const incomingById = new Map<string, MissionAcceptanceCriterion>()
    for (const ac of normalized) incomingById.set(ac.id, ac)
    for (const existingAc of current.acceptanceCriteria) {
      if (!existingAc.mandatory) continue
      const nextAc = incomingById.get(existingAc.id)
      if (nextAc === undefined) {
        throw new BrokerRequestError(
          'CONFLICT',
          `paused 态禁止删除已有必达验收标准（mandatory=true）：${existingAc.id}；如需变更该标准，请通过 escalate 转人工决策`,
        )
      }
      if (!nextAc.mandatory) {
        throw new BrokerRequestError(
          'CONFLICT',
          `paused 态禁止将已有必达验收标准（mandatory=true）降级为可选：${existingAc.id}；如需豁免该标准，请通过 escalate 转人工决策`,
        )
      }
    }
  }

  const rtm = validateMissionAcceptanceCriteria(normalized, nextStages)
  if (!rtm.ok) {
    throw new BrokerRequestError('BAD_REQUEST', rtm.error)
  }
  return normalized.length > 0 ? normalized : undefined
}

/**
 * 校验并规划动态改图结果：
 * 1. 仅允许在 `planning` 或 `paused` 阶段执行；
 * 2. 严禁修改或删除任何非 `pending`/`failed` 阶段（如 `running`/`pr_open`/`merged`/`completed`/`paused`/`skipped`）；
 * 3. 修改 `failed` 阶段后自动重置为 `pending` 并解绑旧失败子任务；
 * 4. 完整新拓扑必须满足阶段上限、DAG 无环与 RTM 静态认领约束（`paused` 态禁止删除/降级已有 `mandatory` AC）。
 */
export function planMissionStageUpdates(
  current: MissionLedger,
  incomingStages: readonly MissionStageInput[],
  nowIso: string,
  incomingAcceptanceCriteria?: readonly MissionAcceptanceCriterionInput[],
): PlannedMissionStagesUpdate {
  if (current.phase !== 'planning' && current.phase !== 'paused') {
    throw new BrokerRequestError(
      'CONFLICT',
      `仅允许在 planning 或 paused 状态修改 Mission 阶段，当前状态为 ${current.phase}`,
    )
  }
  if (incomingStages.length === 0) {
    throw new BrokerRequestError('BAD_REQUEST', 'Mission 至少需要保留一个阶段 (stages)')
  }
  const syncedIncoming = syncVerifyStageOnUpdate({
    existingStages: current.stages ?? [],
    incomingStages,
    ...(current.verificationPolicy !== undefined
      ? { verificationPolicy: current.verificationPolicy }
      : {}),
  })
  if (syncedIncoming.length > MAX_MISSION_STAGES) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      `Mission 阶段数量超出上限（最多 ${MAX_MISSION_STAGES} 个，当前 ${syncedIncoming.length} 个）`,
    )
  }

  const dag = validateMissionStagesDag(
    syncedIncoming.map(stage => {
      const workspaceMode = resolveMissionStageWorkspaceMode(stage)
      return {
        id: stage.id,
        dependsOn: stage.dependsOn ?? [],
        ...(stage.kind !== undefined ? { kind: stage.kind } : {}),
        ...(stage.workspaceTarget !== undefined ? { workspaceTarget: stage.workspaceTarget } : {}),
        ...(stage.projectPath !== undefined ? { projectPath: stage.projectPath } : {}),
        ...(workspaceMode !== undefined ? { workspaceMode } : {}),
        ...(stage.allowParallelRoot !== undefined
          ? { allowParallelRoot: stage.allowParallelRoot }
          : {}),
        ...(stage.deliveryOverride !== undefined ? { deliveryOverride: stage.deliveryOverride } : {}),
      }
    }),
    current.deliveryOverride !== undefined
      ? { missionDeliveryOverride: current.deliveryOverride }
      : undefined,
  )
  if (!dag.ok) {
    throw new BrokerRequestError('BAD_REQUEST', dag.error)
  }

  const existingStages = current.stages ?? []
  const existingById = new Map<string, MissionStage>(existingStages.map(stage => [stage.id, stage]))
  const incomingById = new Map<string, MissionStageInput>(
    syncedIncoming.map(stage => [stage.id, stage]),
  )

  for (const existing of existingStages) {
    if (isMutableMissionStage(existing)) continue
    const incoming = incomingById.get(existing.id)
    if (incoming === undefined) {
      throw new BrokerRequestError(
        'CONFLICT',
        `严禁删除不可变阶段「${existing.title}」(${existing.id}，当前状态：${existing.status})`,
      )
    }
    if (!isStageDefinitionEqual(existing, incoming)) {
      throw new BrokerRequestError(
        'CONFLICT',
        `严禁修改不可变阶段「${existing.title}」(${existing.id}，当前状态：${existing.status})`,
      )
    }
  }

  const nextStages: MissionStage[] = []
  const updatedStageIds: string[] = []
  const addedStageIds: string[] = []
  const removedStageIds: string[] = []
  const unbindChatIds: string[] = []
  const changedStagesForAuth: MissionStageInput[] = []

  for (const incoming of syncedIncoming) {
    const existing = existingById.get(incoming.id)
    if (existing === undefined) {
      addedStageIds.push(incoming.id)
      changedStagesForAuth.push(incoming)
      nextStages.push(buildPendingStage(incoming, nowIso))
      continue
    }
    if (!isMutableMissionStage(existing)) {
      nextStages.push(existing)
      continue
    }
    if (isStageDefinitionEqual(existing, incoming)) {
      nextStages.push(existing)
      continue
    }
    updatedStageIds.push(incoming.id)
    changedStagesForAuth.push(incoming)
    if (existing.chatId !== undefined) unbindChatIds.push(existing.chatId)
    nextStages.push(buildPendingStage(incoming, nowIso))
  }

  for (const existing of existingStages) {
    if (!incomingById.has(existing.id)) {
      removedStageIds.push(existing.id)
      if (existing.chatId !== undefined) unbindChatIds.push(existing.chatId)
    }
  }

  const nextAcceptanceCriteria = resolveNextAcceptanceCriteria(
    current,
    nextStages,
    incomingAcceptanceCriteria,
  )

  return {
    nextStages,
    ...(nextAcceptanceCriteria !== undefined ? { nextAcceptanceCriteria } : {}),
    updatedStageIds,
    addedStageIds,
    removedStageIds,
    unbindChatIds,
    changedStagesForAuth,
    ...(dag.warnings !== undefined && dag.warnings.length > 0 ? { dagWarnings: dag.warnings } : {}),
  }
}
