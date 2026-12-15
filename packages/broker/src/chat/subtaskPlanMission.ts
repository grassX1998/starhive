import { randomUUID } from 'node:crypto'

import {
  missionBudgetInputSchema,
  missionStageInputSchema,
  taskDeliveryOverrideSchema,
  type ChatWorkspacePromotionRequestEvent,
  type MissionBudgetInput,
  type MissionStageInput,
  type TaskDeliveryOverride,
} from '@starhive/protocol'

import {
  assertEligibleOwnerPlanMeta,
  assertNoActiveManagedMission,
  assertPlanMissionBudgetGuard,
} from '../mission/ownerPlanBinding.js'
import type { MissionService } from '../mission/missionService.js'
import { ChatOpError } from './errors.js'
import type { ChatMeta } from './log.js'

function asNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ChatOpError('BAD_REQUEST', `缺少必填参数 ${field}`)
  }
  return value.trim()
}

function asOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Plan Task 提议多阶段 Mission 草案（强制 Draft-First，`phase: 'planning'`，绝不直接启动 Stage）：
 * - 服务端硬防线：`meta.kind === 'task' && meta.taskIntent === 'plan' && !meta.parentTask && !meta.missionId && !meta.cronScout`；
 * - 严格继承项目白名单、Bot 领地校验与预算上限（`maxStages <= 32` / `maxChildTasks <= 12`）。
 */
export async function handleProposeMission(
  missionService: MissionService,
  parentChatId: string,
  parentMeta: ChatMeta,
  args: Record<string, unknown>,
): Promise<unknown> {
  assertEligibleOwnerPlanMeta(parentMeta, parentChatId)

  const goal = asNonEmptyString(args.goal, 'goal')
  if (!Array.isArray(args.stages) || args.stages.length === 0) {
    throw new ChatOpError('BAD_REQUEST', 'stages 必须为非空数组')
  }
  const stages: MissionStageInput[] = []
  for (let i = 0; i < args.stages.length; i += 1) {
    const parsed = missionStageInputSchema.safeParse(args.stages[i])
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', `stages[${i}] 参数不合法：${parsed.error.message}`)
    }
    stages.push(parsed.data)
  }

  let deliveryOverride: TaskDeliveryOverride | undefined
  if (args.deliveryOverride !== undefined) {
    const parsed = taskDeliveryOverrideSchema.safeParse(args.deliveryOverride)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', `deliveryOverride 不合法：${parsed.error.message}`)
    }
    deliveryOverride = parsed.data
  }

  let budget: MissionBudgetInput | undefined
  if (args.budget !== undefined) {
    const parsed = missionBudgetInputSchema.safeParse(args.budget)
    if (!parsed.success) {
      throw new ChatOpError('BAD_REQUEST', `budget 不合法：${parsed.error.message}`)
    }
    budget = parsed.data
  }

  const title = asOptionalString(args.title)
  const projectPath = asOptionalString(args.projectPath) ?? parentMeta.projectPath
  const maxStageFailures = asOptionalNumber(args.maxStageFailures)

  assertPlanMissionBudgetGuard({
    stages,
    ...(budget !== undefined ? { budget } : {}),
    ...(maxStageFailures !== undefined ? { maxStageFailures } : {}),
  })

  const created = await missionService.createMission({
    goal,
    stages,
    ownerPlanChatId: parentChatId,
    autoStart: false,
    ...(title !== undefined ? { title } : {}),
    ...(projectPath !== undefined ? { projectPath } : {}),
    ...(deliveryOverride !== undefined ? { deliveryOverride } : {}),
    ...(maxStageFailures !== undefined ? { maxStageFailures } : {}),
    ...(budget !== undefined ? { budget } : {}),
    ...(parentMeta.orchestrator?.botId !== undefined
      ? { ownerBotId: parentMeta.orchestrator.botId }
      : {}),
    ...(parentMeta.orchestrator?.botName !== undefined
      ? { ownerBotName: parentMeta.orchestrator.botName }
      : {}),
  })

  return {
    ok: true,
    missionChatId: created.chatId,
    phase: created.ledger.phase,
    stageCount: created.ledger.stages?.length ?? 0,
    progress: created.progress,
    pendingUserApproval: true,
    message:
      'Mission 草案已创建（phase=planning），尚未启动任何阶段。请等待用户在界面审阅并批准启动。',
  }
}

/** 查询当前 Plan Task 绑定的 Mission 账本与进度。 */
export async function handleGetManagedMission(
  missionService: MissionService,
  parentChatId: string,
  parentMeta: ChatMeta,
): Promise<unknown> {
  assertEligibleOwnerPlanMeta(parentMeta, parentChatId)
  if (parentMeta.managedMissionId === undefined) {
    return { mission: null }
  }
  const mission = await missionService.getMission(parentMeta.managedMissionId)
  return { mission }
}

/**
 * Plan Task 申请晋升工作区：仅向对话流发送 `workspace_promotion_req` 确认卡事件，
 * 绝不未授权创建分支、创建 Worktree 或解除只读状态。
 */
export async function handleRequestWorkspacePromotion(options: {
  root: string
  parentChatId: string
  parentMeta: ChatMeta
  args: Record<string, unknown>
  emitEvent: (chatId: string, event: ChatWorkspacePromotionRequestEvent) => Promise<number>
}): Promise<unknown> {
  const { root, parentChatId, parentMeta, args, emitEvent } = options
  assertEligibleOwnerPlanMeta(parentMeta, parentChatId)
  await assertNoActiveManagedMission(root, parentMeta)

  const currentMode =
    parentMeta.workspace?.mode ?? (parentMeta.worktree !== undefined ? 'worktree' : 'inplace')
  if (currentMode !== 'inplace') {
    throw new ChatOpError(
      'BAD_REQUEST',
      `当前工作区模式为 ${currentMode}，仅 inplace 态 Plan Task 可申请晋升工作区`,
    )
  }

  const rawTargetMode = asOptionalString(args.targetMode) ?? 'worktree'
  if (rawTargetMode !== 'worktree' && rawTargetMode !== 'copy') {
    throw new ChatOpError('BAD_REQUEST', `无效的 targetMode：${rawTargetMode}（可选 worktree | copy）`)
  }
  const reason = asNonEmptyString(args.reason, 'reason').slice(0, 2000)
  const baseRef = asOptionalString(args.baseRef)?.slice(0, 200)
  const branch = asOptionalString(args.branch)?.slice(0, 200)
  const suggestedMessage = asOptionalString(args.suggestedMessage)?.slice(0, 2000)

  const requestId = `prom_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const requestedAt = new Date().toISOString()
  const event: ChatWorkspacePromotionRequestEvent = {
    type: 'workspace_promotion_req',
    requestId,
    targetMode: rawTargetMode,
    reason,
    ...(baseRef !== undefined ? { baseRef } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(suggestedMessage !== undefined ? { suggestedMessage } : {}),
    requestedAt,
  }
  const seq = await emitEvent(parentChatId, event)
  return {
    ok: true,
    pendingUserConfirmation: true,
    requestId,
    seq,
    targetMode: rawTargetMode,
    message:
      '已向用户发送工作区晋升确认卡。当前工作区仍保持只读，等待用户显式确认后才会创建隔离工作区。',
  }
}
