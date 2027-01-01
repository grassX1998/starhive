import { randomUUID } from 'node:crypto'
import type { Socket } from 'node:net'

import {
  missionAcceptanceCriterionSchema,
  missionBudgetInputSchema,
  missionStageInputSchema,
  missionVerificationPolicySchema,
  taskDeliveryOverrideSchema,
  type ChatWorkspacePromotionRequestEvent,
  type MissionAcceptanceCriterion,
  type MissionBudgetInput,
  type MissionStageInput,
  type MissionVerificationPolicy,
  type TaskDeliveryOverride,
  type TaskIntent,
} from '@starhive/protocol'

import {
  assertEligibleOwnerPlanMeta,
  assertNoActiveManagedMission,
  assertPlanMissionBudgetGuard,
  consumeMissionStartAuthToken,
} from '../mission/ownerPlanBinding.js'
import type { MissionService } from '../mission/missionService.js'
import { ChatOpError } from './errors.js'
import { readChatMeta, type ChatMeta } from './log.js'
import { isReadonlyDetachedWorktree } from './managerParts/readonlyWorktree.js'
import { evaluateCopyEligibility } from './storage/copyWorkspace.js'

export function asNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ChatOpError('BAD_REQUEST', `缺少必填参数 ${field}`)
  }
  return value.trim()
}

export function asOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function parseOptionalAcceptanceCriteria(
  raw: unknown,
): MissionAcceptanceCriterion[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    throw new ChatOpError('BAD_REQUEST', 'acceptanceCriteria 必须为数组')
  }
  const criteria: MissionAcceptanceCriterion[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const parsed = missionAcceptanceCriterionSchema.safeParse(raw[i])
    if (!parsed.success) {
      throw new ChatOpError(
        'BAD_REQUEST',
        `acceptanceCriteria[${i}] 参数不合法：${parsed.error.message}`,
      )
    }
    criteria.push(parsed.data)
  }
  return criteria
}

/**
 * Plan Task 提议多阶段 Mission：
 * - 服务端硬防线：`meta.kind === 'task' && meta.taskIntent === 'plan' && !meta.parentTask && !meta.missionId && !meta.cronScout`；
 * - 严格继承项目白名单、Bot 领地校验与预算上限（`maxStages <= 32` / `maxChildTasks <= 12`）；
 * - 若存在有效未过期的一次性授权令牌 `pendingMissionStartAuth`：原子消费令牌并创建后直接启动（`phase: 'running'`）；
 * - 否则清理过期令牌并严格保持 Draft-First（`phase: 'planning'`）。
 */
export async function handleProposeMission(
  root: string,
  missionService: MissionService,
  parentChatId: string,
  parentMeta: ChatMeta,
  args: Record<string, unknown>,
): Promise<unknown> {
  assertEligibleOwnerPlanMeta(parentMeta, parentChatId)
  await assertNoActiveManagedMission(root, parentMeta)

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

  let verificationPolicy: MissionVerificationPolicy | undefined
  if (args.verificationPolicy !== undefined) {
    const parsed = missionVerificationPolicySchema.safeParse(args.verificationPolicy)
    if (!parsed.success) {
      throw new ChatOpError(
        'BAD_REQUEST',
        `verificationPolicy 不合法：${parsed.error.message}`,
      )
    }
    verificationPolicy = parsed.data
  }

  const title = asOptionalString(args.title)
  const hasProjectStage = stages.some(s => (s.workspaceTarget ?? 'project') === 'project')
  const projectPath = asOptionalString(args.projectPath) ?? (hasProjectStage ? parentMeta.projectPath : undefined)
  const maxStageFailures = asOptionalNumber(args.maxStageFailures)
  const acceptanceCriteria = parseOptionalAcceptanceCriteria(args.acceptanceCriteria)

  assertPlanMissionBudgetGuard({
    stages,
    ...(verificationPolicy !== undefined ? { verificationPolicy } : {}),
    ...(budget !== undefined ? { budget } : {}),
    ...(maxStageFailures !== undefined ? { maxStageFailures } : {}),
  })

  const authorizedByUserToken = await consumeMissionStartAuthToken({
    brokerRoot: root,
    planChatId: parentChatId,
    now: () => missionService.currentTime(),
  })

  const created = await missionService.createMission({
    goal,
    stages,
    ownerPlanChatId: parentChatId,
    autoStart: authorizedByUserToken,
    authorizedByUserToken,
    humanConfirmed: authorizedByUserToken,
    ...(title !== undefined ? { title } : {}),
    ...(projectPath !== undefined ? { projectPath } : {}),
    ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
    ...(deliveryOverride !== undefined ? { deliveryOverride } : {}),
    ...(verificationPolicy !== undefined ? { verificationPolicy } : {}),
    ...(maxStageFailures !== undefined ? { maxStageFailures } : {}),
    ...(budget !== undefined ? { budget } : {}),
    ...(parentMeta.orchestrator?.botId !== undefined
      ? { ownerBotId: parentMeta.orchestrator.botId }
      : {}),
    ...(parentMeta.orchestrator?.botName !== undefined
      ? { ownerBotName: parentMeta.orchestrator.botName }
      : {}),
  })

  const autoStarted = created.ledger.phase === 'running'
  return {
    ok: true,
    missionChatId: created.chatId,
    phase: created.ledger.phase,
    stageCount: created.ledger.stages?.length ?? 0,
    progress: created.progress,
    autoStarted,
    pendingUserApproval: !autoStarted,
    ...(created.warnings !== undefined && created.warnings.length > 0
      ? { warnings: created.warnings }
      : {}),
    message: autoStarted
      ? '已消费用户授权令牌，Mission 已创建并自动启动（phase=running）。'
      : 'Mission 草案已创建（phase=planning），尚未启动任何阶段。请等待用户在界面审阅并批准启动。',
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

function resolveOwnedMissionChatId(parentMeta: ChatMeta, args: Record<string, unknown>): string {
  const boundMissionId = parentMeta.managedMissionId
  const requestedId = asOptionalString(args.missionChatId) ?? asOptionalString(args.chatId)
  if (boundMissionId === undefined) {
    throw new ChatOpError('BAD_REQUEST', '当前 Plan Task 尚未绑定任何托管 Mission')
  }
  if (requestedId !== undefined && requestedId !== boundMissionId) {
    throw new ChatOpError(
      'UNAUTHORIZED',
      `越权拒绝：当前 Plan Task 仅绑定了 Mission ${boundMissionId}，无权操作 ${requestedId}`,
    )
  }
  return boundMissionId
}

/**
 * Owner Plan Task 动态改图：
 * - 仅允许操作自身绑定的 Mission（双向核验 `managedMissionId` 与 `ledger.ownerPlanChatId`）；
 * - 仅允许在 `planning` / `paused` 态修改 `pending` / `failed` 阶段，严禁篡改已运行/已合并阶段。
 */
export async function handleUpdateMissionStages(
  missionService: MissionService,
  parentChatId: string,
  parentMeta: ChatMeta,
  args: Record<string, unknown>,
): Promise<unknown> {
  assertEligibleOwnerPlanMeta(parentMeta, parentChatId)
  const missionChatId = resolveOwnedMissionChatId(parentMeta, args)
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
  const reason = asOptionalString(args.reason)
  const acceptanceCriteria = parseOptionalAcceptanceCriteria(args.acceptanceCriteria)
  const res = await missionService.updateMissionStages({
    chatId: missionChatId,
    stages,
    expectedOwnerPlanChatId: parentChatId,
    ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
    ...(reason !== undefined ? { reason } : {}),
  })
  return {
    ok: true,
    missionChatId,
    phase: res.ledger.phase,
    updatedStageIds: res.updatedStageIds,
    addedStageIds: res.addedStageIds,
    removedStageIds: res.removedStageIds,
    progress: res.progress,
    message:
      res.ledger.phase === 'paused'
        ? '已更新未完成阶段拓扑；可继续调用 control_mission(action="resume") 续跑，或上报用户确认。'
        : '已更新 Mission 草案阶段拓扑（phase=planning），等待用户审阅并批准启动。',
  }
}

const PLAN_ALLOWED_CONTROL_ACTIONS = new Set([
  'pause',
  'resume',
  'skip_stage',
  'rerun_verify',
  'escalate',
])

/**
 * Owner Plan Task 受控 Mission 控制能力：
 * - 允许：`pause`（安全止损）、`resume`（仅限 paused 态续跑，严禁绕过 planning 审批）、`skip_stage`（仅限 paused 态跳过未完成阶段）、`rerun_verify`（非 planning/终态原子跳过未完成 verify-fix-* 并重跑验收）、`escalate`（显式向 HostAgent / 用户上报需人工决策摘要）；
 * - 严禁：`start`（必须经用户审批或 HostAgent 发起）、`cancel`（总控权限保留在用户/HostAgent，Plan Task 须通过 `escalate` 建议取消）。
 */
export async function handleControlManagedMission(
  missionService: MissionService,
  parentChatId: string,
  parentMeta: ChatMeta,
  args: Record<string, unknown>,
): Promise<unknown> {
  assertEligibleOwnerPlanMeta(parentMeta, parentChatId)
  const missionChatId = resolveOwnedMissionChatId(parentMeta, args)
  const action = asNonEmptyString(args.action, 'action')
  if (action === 'start') {
    throw new ChatOpError(
      'UNAUTHORIZED',
      'Plan Task 禁止直接启动 Mission（Draft-First 门禁），请等待用户在界面批准启动或通过 HostAgent 启动',
    )
  }
  if (action === 'cancel') {
    throw new ChatOpError(
      'UNAUTHORIZED',
      'Plan Task 禁止直接取消 Mission（总控权归属用户与 HostAgent），如需取消请使用 action="escalate" 上报人工决策',
    )
  }
  if (!PLAN_ALLOWED_CONTROL_ACTIONS.has(action)) {
    throw new ChatOpError(
      'BAD_REQUEST',
      `不支持的受控 action：${action}（可选 pause | resume | skip_stage | rerun_verify | escalate）`,
    )
  }

  const mission = await missionService.getMission(missionChatId)
  if (mission === null) {
    throw new ChatOpError('NOT_FOUND', `关联 Mission 不存在：${missionChatId}`)
  }
  if (mission.ledger.ownerPlanChatId !== parentChatId) {
    throw new ChatOpError(
      'UNAUTHORIZED',
      `越权拒绝：Mission ${missionChatId} 的归属方案任务并非当前会话 (${parentChatId})`,
    )
  }

  const reason = asOptionalString(args.reason)
  const stageId = asOptionalString(args.stageId)
  let maxChildTasks: number | undefined
  if (args.maxChildTasks !== undefined) {
    const num = asOptionalNumber(args.maxChildTasks)
    if (num === undefined || !Number.isInteger(num) || num < 1 || num > 64) {
      throw new ChatOpError('BAD_REQUEST', 'maxChildTasks 必须为 1..64 之间的整数')
    }
    if (action !== 'resume' && action !== 'rerun_verify') {
      throw new ChatOpError('BAD_REQUEST', `仅允许在 resume 或 rerun_verify 操作时扩容 maxChildTasks（当前 action=${action}）`)
    }
    if (reason === undefined) {
      throw new ChatOpError('BAD_REQUEST', 'Plan Task 扩容 maxChildTasks 时必须提供非空 reason')
    }
    maxChildTasks = num
  }

  if (action === 'escalate') {
    const escalateReason = asNonEmptyString(args.reason, 'reason')
    const recommendation = asOptionalString(args.recommendation)
    const res = await missionService.escalateMissionDecision({
      chatId: missionChatId,
      planChatId: parentChatId,
      reason: escalateReason,
      ...(stageId !== undefined ? { stageId } : {}),
      ...(recommendation !== undefined ? { recommendation } : {}),
    })
    return {
      ok: true,
      action: 'escalate',
      missionChatId,
      summary: res.summary,
      progress: res.progress,
      message: '已向 HostAgent / Bot 上报「需人工决策」摘要，请等待人工拍板或进一步指令。',
    }
  }

  if (action === 'pause') {
    if (mission.ledger.phase === 'planning') {
      throw new ChatOpError('CONFLICT', 'Mission 尚处于 planning 草案态，无需暂停')
    }
    if (mission.ledger.phase === 'completed' || mission.ledger.phase === 'cancelled') {
      throw new ChatOpError('CONFLICT', `Mission 已处于终态 (${mission.ledger.phase})，无法暂停`)
    }
    const res = await missionService.controlMission({
      chatId: missionChatId,
      action: 'pause',
      reason: reason ?? 'Owner Plan Task 主动暂停 Mission',
    })
    return { ok: true, action: 'pause', missionChatId, phase: res.ledger.phase, progress: res.progress }
  }

  if (action === 'rerun_verify') {
    if (mission.ledger.phase === 'planning') {
      throw new ChatOpError('CONFLICT', 'Mission 尚处于 planning 草案态，禁止执行 rerun_verify')
    }
    if (mission.ledger.phase === 'completed' || mission.ledger.phase === 'cancelled') {
      throw new ChatOpError(
        'CONFLICT',
        `Mission 已处于终态 (${mission.ledger.phase})，无法执行 rerun_verify`,
      )
    }
    const res = await missionService.controlMission(
      {
        chatId: missionChatId,
        action: 'rerun_verify',
        ...(reason !== undefined ? { reason } : {}),
        ...(maxChildTasks !== undefined ? { maxChildTasks } : {}),
      },
      { budgetExpansionPolicy: 'plan_bounded' },
    )
    return {
      ok: true,
      action: 'rerun_verify',
      missionChatId,
      phase: res.ledger.phase,
      progress: res.progress,
    }
  }

  const allowedPhases = action === 'resume' ? ['paused', 'waiting_trigger'] : ['paused']
  if (!allowedPhases.includes(mission.ledger.phase)) {
    throw new ChatOpError(
      'CONFLICT',
      action === 'resume'
        ? `Plan Task 仅允许在 paused 或 waiting_trigger 态执行 resume（当前状态为 ${mission.ledger.phase}）`
        : `Plan Task 仅允许在 paused 态执行 ${action}（当前状态为 ${mission.ledger.phase}）`,
    )
  }

  if (action === 'skip_stage') {
    if (stageId === undefined) {
      throw new ChatOpError('BAD_REQUEST', 'action=skip_stage 时必须提供 stageId')
    }
    const stage = (mission.ledger.stages ?? []).find(s => s.id === stageId)
    if (stage === undefined) {
      throw new ChatOpError('NOT_FOUND', `未找到阶段：${stageId}`)
    }
    if (stage.status !== 'pending' && stage.status !== 'failed' && stage.status !== 'paused') {
      throw new ChatOpError(
        'CONFLICT',
        `阶段 ${stageId} 当前状态为 ${stage.status}，严禁跳过已运行或已完成阶段`,
      )
    }
    const res = await missionService.controlMission({
      chatId: missionChatId,
      action: 'skip_stage',
      stageId,
      reason: reason ?? 'Owner Plan Task 跳过阶段',
    })
    return {
      ok: true,
      action: 'skip_stage',
      missionChatId,
      stageId,
      phase: res.ledger.phase,
      progress: res.progress,
    }
  }

  // action === 'resume'
  const retryFailedStages =
    typeof args.retryFailedStages === 'boolean' ? args.retryFailedStages : true
  const res = await missionService.controlMission(
    {
      chatId: missionChatId,
      action: 'resume',
      retryFailedStages,
      ...(stageId !== undefined ? { stageId } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(maxChildTasks !== undefined ? { maxChildTasks } : {}),
    },
    { budgetExpansionPolicy: 'plan_bounded' },
  )
  return { ok: true, action: 'resume', missionChatId, phase: res.ledger.phase, progress: res.progress }
}

export type PlanMissionIpcTool =
  | 'propose_mission'
  | 'get_managed_mission'
  | 'update_mission_stages'
  | 'control_mission'

export function isPlanMissionIpcTool(tool: string): tool is PlanMissionIpcTool {
  return (
    tool === 'propose_mission' ||
    tool === 'get_managed_mission' ||
    tool === 'update_mission_stages' ||
    tool === 'control_mission'
  )
}

export async function handlePlanMissionTool(
  root: string,
  tool: PlanMissionIpcTool,
  missionService: MissionService,
  parentChatId: string,
  parentMeta: ChatMeta,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (tool) {
    case 'propose_mission':
      return handleProposeMission(root, missionService, parentChatId, parentMeta, args)
    case 'get_managed_mission':
      return handleGetManagedMission(missionService, parentChatId, parentMeta)
    case 'update_mission_stages':
      return handleUpdateMissionStages(missionService, parentChatId, parentMeta, args)
    case 'control_mission':
      return handleControlManagedMission(missionService, parentChatId, parentMeta, args)
  }
}

function assertEligiblePromotionRequestMeta(meta: ChatMeta, chatId: string): void {
  if (meta.archived === true || meta.closedAt !== undefined) {
    throw new ChatOpError('BAD_REQUEST', '已关闭或已归档的 Task 禁止申请工作区晋升')
  }
  if (meta.kind !== 'task' || meta.taskKind === 'orchestrator') {
    throw new ChatOpError('BAD_REQUEST', `会话 ${chatId} 不是普通 Task，禁止申请工作区晋升`)
  }
  if (meta.taskIntent !== 'plan' && meta.taskIntent !== 'explore') {
    throw new ChatOpError(
      'BAD_REQUEST',
      `当前任务意图为 ${meta.taskIntent ?? 'execute'}，仅 explore 或 plan 意图的顶层 Task 可调用 request_workspace_promotion`,
    )
  }
  if (meta.parentTask !== undefined) {
    throw new ChatOpError('BAD_REQUEST', '跨项目 Subtask 禁止申请工作区晋升')
  }
  if (meta.missionId !== undefined || meta.orchestrator?.parentTaskId !== undefined) {
    throw new ChatOpError('BAD_REQUEST', 'Mission 阶段子任务禁止申请工作区晋升')
  }
  if (meta.cronScout === true) {
    throw new ChatOpError('BAD_REQUEST', 'Cron Scout 巡检任务禁止申请工作区晋升')
  }
}

/**
 * Explore / Plan Task 申请晋升工作区：仅向对话流发送 `workspace_promotion_req` 确认卡事件，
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
  assertEligiblePromotionRequestMeta(parentMeta, parentChatId)
  await assertNoActiveManagedMission(root, parentMeta)

  const currentMode =
    parentMeta.workspace?.mode ?? (parentMeta.worktree !== undefined ? 'worktree' : 'inplace')
  const isDetachedReadonly =
    parentMeta.workspace?.detachedWorktree === true || isReadonlyDetachedWorktree(parentMeta)
  if (currentMode !== 'inplace' && !isDetachedReadonly) {
    throw new ChatOpError(
      'BAD_REQUEST',
      `当前工作区模式为 ${currentMode}，仅 inplace 态或只读 detached worktree 的 explore / plan Task 可申请晋升工作区`,
    )
  }

  let defaultTargetMode: 'worktree' | 'copy' | 'inplace-write' = 'worktree'
  if (parentMeta.workspace?.vcsKind === 'non-git') {
    const projectPath = parentMeta.projectPath ?? parentMeta.cwd
    const eligibility = await evaluateCopyEligibility(projectPath).catch(() => ({
      eligible: false,
      fileCount: 0,
      totalBytes: 0,
    }))
    defaultTargetMode = eligibility.eligible ? 'copy' : 'inplace-write'
  }
  const rawTargetMode = asOptionalString(args.targetMode) ?? defaultTargetMode
  if (
    rawTargetMode !== 'worktree' &&
    rawTargetMode !== 'copy' &&
    rawTargetMode !== 'inplace-write'
  ) {
    throw new ChatOpError(
      'BAD_REQUEST',
      `无效的 targetMode：${rawTargetMode}（可选 worktree | copy | inplace-write）`,
    )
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

export interface IntentSubscriberRegistry {
  subscribe(chatId: string, socket: Socket): Promise<void>
  notify(chatId: string, taskIntent: TaskIntent): void
  revoke(chatId: string): void
  clear(): void
}

/** 管理 `starhive-tasks` MCP 进程的实时任务意图订阅连接与推送。 */
export function createIntentSubscriberRegistry(root: string): IntentSubscriberRegistry {
  const subscribers = new Map<string, Set<Socket>>()
  return {
    async subscribe(chatId, socket) {
      let subs = subscribers.get(chatId)
      if (subs === undefined) {
        subs = new Set()
        subscribers.set(chatId, subs)
      }
      if (!subs.has(socket)) {
        subs.add(socket)
        socket.once('close', () => {
          const set = subscribers.get(chatId)
          if (set === undefined) return
          set.delete(socket)
          if (set.size === 0) subscribers.delete(chatId)
        })
      }
      const meta = await readChatMeta(root, chatId).catch(() => null)
      if (meta !== null && !socket.destroyed && socket.writable) {
        socket.write(`${JSON.stringify({ type: 'intent_changed', taskIntent: meta.taskIntent ?? 'execute' })}\n`)
      }
    },
    notify(chatId, taskIntent) {
      const subs = subscribers.get(chatId)
      if (subs === undefined || subs.size === 0) return
      const payload = `${JSON.stringify({ type: 'intent_changed', taskIntent })}\n`
      for (const sock of subs) {
        if (!sock.destroyed && sock.writable) sock.write(payload)
      }
    },
    revoke(chatId) {
      const subs = subscribers.get(chatId)
      if (subs === undefined) return
      subscribers.delete(chatId)
      for (const sock of subs) {
        if (!sock.destroyed) sock.destroy()
      }
    },
    clear() {
      subscribers.clear()
    },
  }
}
