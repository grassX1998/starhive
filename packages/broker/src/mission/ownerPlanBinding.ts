import {
  DEFAULT_MISSION_MAX_AUTO_TURNS,
  DEFAULT_MISSION_MAX_CHILD_TASKS,
  DEFAULT_MISSION_MAX_STAGE_FAILURES,
  MAX_ACTIVE_MISSIONS_PER_PLAN,
  MAX_MISSION_STAGES,
  deriveDefaultRecyclePolicy,
  type MissionBudgetInput,
  type MissionStageInput,
  type MissionVerificationPolicy,
  type TaskIntent,
  type TaskRecyclePolicy,
} from '@starhive/protocol'

import {
  listChatMetas,
  loadChatState,
  patchChatMeta,
  readChatMeta,
  withChatMetaLock,
  type ChatMeta,
  type PendingMissionStartAuth,
} from '../chat/log.js'
import { markFindingAdopted } from '../chat/managerParts/taskGovernance.js'
import { computeCopyWorkspaceDiff } from '../chat/storage/copyWorkspace.js'
import { readMissionLedger } from '../chat/storage/missionStore.js'
import { countRunningTasks } from '../chat/storage/state-reducer.js'
import { BrokerRequestError } from '../shared/errors.js'

/** 一次性 Mission 启动授权令牌 TTL（10 分钟）。 */
export const MISSION_START_AUTH_TTL_MS = 10 * 60_000

export type OwnerPlanMetaUsage = 'task_tool' | 'mission_auth'

/** 校验 ChatMeta 是否具备作为 Mission Owner Plan Task 的硬防线资格。 */
export function assertEligibleOwnerPlanMeta(
  meta: ChatMeta | null,
  planChatId: string,
  options?: { usage?: OwnerPlanMetaUsage },
): asserts meta is ChatMeta {
  const usage = options?.usage ?? 'task_tool'
  if (meta === null) {
    throw new BrokerRequestError(
      'NOT_FOUND',
      usage === 'mission_auth' ? `目标任务不存在：${planChatId}` : `来源 Plan Task 不存在：${planChatId}`,
    )
  }
  if (meta.archived === true || meta.closedAt !== undefined) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      usage === 'mission_auth'
        ? '已关闭或已归档的任务不支持签发 authorizeMissionStart 授权令牌'
        : '已关闭或已归档的 Plan Task 禁止提议 Mission',
    )
  }
  if (meta.kind !== 'task' || meta.taskKind === 'orchestrator') {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      usage === 'mission_auth'
        ? '仅 plan 意图的顶层 Task 支持签发 authorizeMissionStart 授权令牌'
        : '仅 taskIntent === "plan" 的普通 Task 允许提议并绑定 Mission',
    )
  }
  if (meta.taskIntent !== 'plan') {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      usage === 'mission_auth'
        ? `目标任务 ${planChatId} 当前意图为 ${meta.taskIntent ?? 'execute'}，仅 plan 意图的顶层 Task 支持签发 authorizeMissionStart 授权令牌（可同轮传入 taskIntent="plan" 一并切换）`
        : `当前任务意图为 ${meta.taskIntent ?? 'execute'}，仅 plan 意图（taskIntent === "plan"）的顶层 Task 可调用此工具`,
    )
  }
  if (meta.parentTask !== undefined) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      usage === 'mission_auth'
        ? '跨项目 Subtask 不支持签发 authorizeMissionStart 授权令牌'
        : '跨项目 Subtask 禁止提议 Mission',
    )
  }
  if (meta.missionId !== undefined || meta.orchestrator?.parentTaskId !== undefined) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      usage === 'mission_auth'
        ? 'Mission 阶段子任务不支持签发 authorizeMissionStart 授权令牌'
        : 'Mission 阶段子任务物理禁止嵌套提议 Mission',
    )
  }
  if (meta.cronScout === true) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      usage === 'mission_auth'
        ? 'Cron Scout 巡检任务不支持签发 authorizeMissionStart 授权令牌'
        : 'Cron Scout 巡检任务禁止提议 Mission',
    )
  }
}

/** 为顶层 Plan Task 签发一次性 10 分钟 TTL 的 Mission 启动授权令牌（写入 ChatMeta）。 */
export async function issueMissionStartAuthToken(options: {
  brokerRoot: string
  planChatId: string
  now?: () => Date
  issuedByBotId?: string
  /** 同轮即将通过 task.setIntent 切换的目标意图（如 explore → plan 一步签发）。 */
  expectedNextIntent?: TaskIntent
}): Promise<PendingMissionStartAuth> {
  const nowDate = (options.now ?? (() => new Date()))()
  const nowIso = nowDate.toISOString()
  const expiresAt = new Date(nowDate.getTime() + MISSION_START_AUTH_TTL_MS).toISOString()
  const token: PendingMissionStartAuth = {
    issuedAt: nowIso,
    expiresAt,
    ...(options.issuedByBotId !== undefined && options.issuedByBotId.trim().length > 0
      ? { issuedByBotId: options.issuedByBotId.trim() }
      : {}),
  }
  await withChatMetaLock(options.brokerRoot, options.planChatId, async () => {
    const meta = await readChatMeta(options.brokerRoot, options.planChatId)
    const effectiveMeta =
      meta !== null && options.expectedNextIntent !== undefined
        ? { ...meta, taskIntent: options.expectedNextIntent }
        : meta
    assertEligibleOwnerPlanMeta(effectiveMeta, options.planChatId, { usage: 'mission_auth' })
    await patchChatMeta(options.brokerRoot, options.planChatId, {
      pendingMissionStartAuth: token,
      updatedAt: nowIso,
    })
  })
  return token
}

/** 回滚清理指定 issuedAt 的未消费 Mission 启动授权令牌（用于后序派发失败时避免悬挂令牌）。 */
export async function clearPendingMissionStartAuth(options: {
  brokerRoot: string
  planChatId: string
  issuedAt: string
  now?: () => Date
}): Promise<void> {
  const nowIso = (options.now ?? (() => new Date()))().toISOString()
  await withChatMetaLock(options.brokerRoot, options.planChatId, async () => {
    const meta = await readChatMeta(options.brokerRoot, options.planChatId)
    if (meta?.pendingMissionStartAuth?.issuedAt !== options.issuedAt) return
    await patchChatMeta(
      options.brokerRoot,
      options.planChatId,
      { updatedAt: nowIso },
      { unset: ['pendingMissionStartAuth'] },
    )
  })
}

/**
 * 原子检查并消费 Plan Task 的一次性 Mission 启动授权令牌：
 * - 若存在且未过期（`Date.parse(expiresAt) > now()`）：清除令牌并返回 `true`；
 * - 若已过期：顺手清除过期标记并返回 `false`；
 * - 若不存在：返回 `false`。
 */
export async function consumeMissionStartAuthToken(options: {
  brokerRoot: string
  planChatId: string
  now?: () => Date
}): Promise<boolean> {
  const nowMs = (options.now ?? (() => new Date()))().getTime()
  const nowIso = new Date(nowMs).toISOString()
  return withChatMetaLock(options.brokerRoot, options.planChatId, async () => {
    const meta = await readChatMeta(options.brokerRoot, options.planChatId)
    const auth = meta?.pendingMissionStartAuth
    if (auth === undefined) return false
    const expiresAtMs = Date.parse(auth.expiresAt)
    const valid = Number.isFinite(expiresAtMs) && expiresAtMs > nowMs
    await patchChatMeta(
      options.brokerRoot,
      options.planChatId,
      { updatedAt: nowIso },
      { unset: ['pendingMissionStartAuth'] },
    )
    return valid
  })
}

/** 校验单个 Plan Task 最多绑定 MAX_ACTIVE_MISSIONS_PER_PLAN (=1) 个活跃 Mission。 */
export async function assertNoActiveManagedMission(
  brokerRoot: string,
  meta: ChatMeta,
): Promise<void> {
  if (meta.managedMissionId === undefined) return
  const existing = await readMissionLedger(brokerRoot, meta.managedMissionId)
  if (existing !== null && existing.phase !== 'completed' && existing.phase !== 'cancelled') {
    throw new BrokerRequestError(
      'CONFLICT',
      `单个 Plan Task 最多绑定 ${MAX_ACTIVE_MISSIONS_PER_PLAN} 个活跃 Mission，当前已绑定 ${meta.managedMissionId}（${existing.phase}）`,
    )
  }
}

/** 按阶段数与自动验收修复策略动态计算 Plan Mission 的 maxChildTasks 上限（单阶段仍为 12，上限封顶 64）。 */
export function computePlanMissionMaxChildTasks(input: {
  stages: ReadonlyArray<Pick<MissionStageInput, 'kind'>>
  verificationPolicy?: MissionVerificationPolicy
}): number {
  const hasExplicitVerify = input.stages.some(s => s.kind === 'verify')
  const stageCount =
    input.verificationPolicy?.mode === 'skip' || hasExplicitVerify
      ? input.stages.length
      : input.stages.length + 1
  const onFail = input.verificationPolicy?.onFail
  const effectiveMaxFixRounds = Math.max(
    0,
    Math.min(input.verificationPolicy?.maxFixRounds ?? 2, 2),
  )
  const extra = onFail === 'auto_fix' ? effectiveMaxFixRounds * 2 : 2
  return Math.min(64, Math.max(DEFAULT_MISSION_MAX_CHILD_TASKS, stageCount + extra))
}

/** 校验 Plan Task 提议 Mission 的预算与阶段硬上限。 */
export function assertPlanMissionBudgetGuard(input: {
  stages: readonly MissionStageInput[]
  verificationPolicy?: MissionVerificationPolicy
  budget?: MissionBudgetInput
  maxStageFailures?: number
}): void {
  if (input.stages.length === 0) {
    throw new BrokerRequestError('BAD_REQUEST', 'Mission 至少需要定义一个阶段 (stages)')
  }
  if (input.stages.length > MAX_MISSION_STAGES) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      `Mission 阶段数量超出上限（最多 ${MAX_MISSION_STAGES} 个，当前 ${input.stages.length} 个）`,
    )
  }
  const maxAllowedChildTasks = computePlanMissionMaxChildTasks({
    stages: input.stages,
    ...(input.verificationPolicy !== undefined ? { verificationPolicy: input.verificationPolicy } : {}),
  })
  if (
    input.budget?.maxChildTasks !== undefined &&
    input.budget.maxChildTasks > maxAllowedChildTasks
  ) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      `Plan Task 提议 Mission 的 maxChildTasks 超出上限（最多 ${maxAllowedChildTasks}）`,
    )
  }
  if (
    input.budget?.maxAutoTurns !== undefined &&
    input.budget.maxAutoTurns > DEFAULT_MISSION_MAX_AUTO_TURNS
  ) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      `Plan Task 提议 Mission 的 maxAutoTurns 超出上限（最多 ${DEFAULT_MISSION_MAX_AUTO_TURNS}）`,
    )
  }
  if (
    input.maxStageFailures !== undefined &&
    input.maxStageFailures > DEFAULT_MISSION_MAX_STAGE_FAILURES
  ) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      `Plan Task 提议 Mission 的 maxStageFailures 超出上限（最多 ${DEFAULT_MISSION_MAX_STAGE_FAILURES}）`,
    )
  }
}

/** 原子绑定 Plan Task -> Mission，并锁定 recyclePolicy = 'manual' 防止误回收。 */
export async function bindPlanTaskToMission(options: {
  brokerRoot: string
  planChatId: string
  missionChatId: string
  nowIso: string
  onRecyclePolicyChanged?: (chatId: string, policy: TaskRecyclePolicy) => void
  invalidateChatSummary?: (chatId: string) => void
}): Promise<void> {
  await withChatMetaLock(options.brokerRoot, options.planChatId, async () => {
    const meta = await readChatMeta(options.brokerRoot, options.planChatId)
    assertEligibleOwnerPlanMeta(meta, options.planChatId)
    await assertNoActiveManagedMission(options.brokerRoot, meta)
    const adoptedFindingMeta = markFindingAdopted(meta.findingMeta, options.nowIso)
    await patchChatMeta(options.brokerRoot, options.planChatId, {
      managedMissionId: options.missionChatId,
      recyclePolicy: 'manual',
      ...(adoptedFindingMeta !== undefined ? { findingMeta: adoptedFindingMeta } : {}),
      updatedAt: options.nowIso,
    })
  })
  options.onRecyclePolicyChanged?.(options.planChatId, 'manual')
  options.invalidateChatSummary?.(options.planChatId)
}

/** Mission 到达 completed/cancelled 终态后，释放归属 Plan Task 的 manual 回收锁。 */
export async function releasePlanTaskMissionLock(options: {
  brokerRoot: string
  planChatId: string
  missionChatId: string
  nowIso: string
  onRecyclePolicyChanged?: (chatId: string, policy: TaskRecyclePolicy) => void
  invalidateChatSummary?: (chatId: string) => void
}): Promise<boolean> {
  let restoredPolicy: TaskRecyclePolicy | null = null
  await withChatMetaLock(options.brokerRoot, options.planChatId, async () => {
    const meta = await readChatMeta(options.brokerRoot, options.planChatId)
    if (meta === null || meta.archived === true || meta.closedAt !== undefined) return
    if (meta.managedMissionId !== options.missionChatId) return
    if (meta.recyclePolicy !== 'manual') return
    const nextPolicy = deriveDefaultRecyclePolicy(meta.taskIntent ?? 'plan')
    await patchChatMeta(options.brokerRoot, options.planChatId, {
      recyclePolicy: nextPolicy,
      updatedAt: options.nowIso,
    })
    restoredPolicy = nextPolicy
  })
  if (restoredPolicy !== null) {
    options.onRecyclePolicyChanged?.(options.planChatId, restoredPolicy)
    options.invalidateChatSummary?.(options.planChatId)
    return true
  }
  return false
}

export type MissionAutoRecycleEligibilityReason =
  | 'not_eligible'
  | 'verification_skipped'
  | 'not_all_merged'
  | 'verify_stage_skipped'
  | 'verify_not_passed'
  | 'all_stages_skipped'
  | 'has_skipped_stage'

export interface MissionAutoRecycleEligibility {
  eligible: boolean
  reason?: MissionAutoRecycleEligibilityReason
}

/**
 * 0-Token Mission 自动安全回收资格唯一真相源：
 * 1. `phase === 'completed'` 且至少有 1 个阶段；
 * 2. 禁止绕过验收（`verificationPolicy?.mode !== 'skip'`）；
 * 3. 全部阶段均处于 `merged`/`completed`/`skipped`；
 * 4. 存在 `kind === 'verify'` 阶段时，验收阶段不可跳过且必须 `completed` + `verdict === 'pass'`；
 * 5. 若存在非 verify 实施阶段，至少有 1 个 `merged`/`completed`（禁止全员 `skipped` 空壳）；
 * 6. 若包含任意 `skipped` 阶段，必须存在终态 `verify` 阶段（已由第 4 条保证全部 PASS）兜底。
 */
export function evaluateMissionAutoRecycleEligibility(
  ledger: {
    phase?: string
    verificationPolicy?: { mode?: string }
    stages?: ReadonlyArray<{
      kind?: string
      status?: string
      artifacts?: { verifyResult?: { verdict?: string } }
    }>
  } | null,
): MissionAutoRecycleEligibility {
  if (ledger === null || ledger.phase !== 'completed') {
    return { eligible: false, reason: 'not_eligible' }
  }
  if (ledger.verificationPolicy?.mode === 'skip') {
    return { eligible: false, reason: 'verification_skipped' }
  }
  const stages = ledger.stages
  if (stages === undefined || stages.length === 0) {
    return { eligible: false, reason: 'not_eligible' }
  }
  if (
    !stages.every(
      stage => stage.status === 'merged' || stage.status === 'completed' || stage.status === 'skipped',
    )
  ) {
    return { eligible: false, reason: 'not_all_merged' }
  }
  const verifyStages = stages.filter(stage => stage.kind === 'verify')
  if (verifyStages.some(stage => stage.status === 'skipped')) {
    return { eligible: false, reason: 'verify_stage_skipped' }
  }
  if (
    verifyStages.some(
      stage => stage.status !== 'completed' || stage.artifacts?.verifyResult?.verdict !== 'pass',
    )
  ) {
    return { eligible: false, reason: 'verify_not_passed' }
  }
  const executeStages = stages.filter(stage => stage.kind !== 'verify')
  if (
    executeStages.length > 0 &&
    !executeStages.some(stage => stage.status === 'merged' || stage.status === 'completed')
  ) {
    return { eligible: false, reason: 'all_stages_skipped' }
  }
  if (stages.some(stage => stage.status === 'skipped') && verifyStages.length === 0) {
    return { eligible: false, reason: 'has_skipped_stage' }
  }
  return { eligible: true }
}

/** 判定 Mission 账本是否满足全量完结与 0-Token 自动安全回收资格（委托单一真相源）。 */
export function isFullyCompletedMissionLedger(
  ledger: Parameters<typeof evaluateMissionAutoRecycleEligibility>[0],
): boolean {
  return evaluateMissionAutoRecycleEligibility(ledger).eligible
}

const INTERNAL_SYSTEM_CLIENT_MSG_PREFIXES = [
  'mission-notice-',
  'mission-verdict-repair-',
  'autopilot-',
  'trigger-',
  'intent-',
  'mission-msg-',
] as const

const INTERNAL_SYSTEM_TEXT_PREFIXES = [
  '[Starhive Mission',
  '[Starhive 任务意图热切换',
] as const

/** 判断一条 `role === 'user'` 的消息是否属于内部系统注入通知（非真实用户发言）。 */
export function isInternalSystemUserMessage(message: {
  text?: string
  clientMessageId?: string
}): boolean {
  const cid = message.clientMessageId?.trim() ?? ''
  if (cid.length > 0 && INTERNAL_SYSTEM_CLIENT_MSG_PREFIXES.some(prefix => cid.startsWith(prefix))) {
    return true
  }
  const text = message.text?.trimStart() ?? ''
  return INTERNAL_SYSTEM_TEXT_PREFIXES.some(prefix => text.startsWith(prefix))
}

/** 检查消息列表中是否存在晚于 `afterMs` 的真实用户消息（自动过滤内部系统注入消息）。 */
export function hasRealUserMessageAfter(
  messages: ReadonlyArray<{
    role?: string
    text?: string
    at?: string
    clientMessageId?: string
  }>,
  afterMs: number,
): boolean {
  if (!Number.isFinite(afterMs)) return false
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (msg === undefined || msg.role !== 'user') continue
    if (isInternalSystemUserMessage(msg)) continue
    const msgMs = typeof msg.at === 'string' ? Date.parse(msg.at) : Number.NaN
    if (Number.isFinite(msgMs) && msgMs > afterMs) return true
  }
  return false
}

/** 持久化检查指定对话磁盘状态中是否存在晚于 `afterIso` 的真实用户消息。 */
export async function hasChatRealUserMessageAfter(
  brokerRoot: string,
  chatId: string,
  afterIso: string | undefined,
): Promise<boolean> {
  if (afterIso === undefined) return false
  const afterMs = Date.parse(afterIso)
  if (!Number.isFinite(afterMs)) return false
  const meta = await readChatMeta(brokerRoot, chatId).catch(() => null)
  if (meta === null) return false
  const loaded = await loadChatState(brokerRoot, meta).catch(() => null)
  if (loaded === null) return false
  return hasRealUserMessageAfter(loaded.state.messages, afterMs)
}

async function hasUnappliedCopyWorkspaceChanges(brokerRoot: string, meta: ChatMeta): Promise<boolean> {
  if (meta.workspace?.mode !== 'copy' || meta.workspace.readonly === true || meta.workspace.cleanedAt !== undefined) {
    return false
  }
  const diff = await computeCopyWorkspaceDiff(brokerRoot, meta.chatId, meta.workspace.rootPath, {
    maxFiles: 1,
  }).catch(() => null)
  return diff === null || diff.files.length > 0 || diff.truncated === true
}

/**
 * 门禁辅助：判定非 Worktree 任务是否为「已绑定合格完结 Mission 的监护 Plan Task」，
 * 供 `evaluateEventArchiveNonWorktreeGate` 放行 0-Token 联动归档（绕过 `manual` 锁与交互型 `plan` 拦截）。
 * 纯交互未孵化 Mission、或孵化 Mission 被取消/未通过自动回收资格判定的 Plan Task 一律返回 `false`。
 */
export async function isCompletedMissionOwnerPlan(
  brokerRoot: string,
  meta: ChatMeta,
): Promise<boolean> {
  if (meta.kind !== 'task' || meta.taskKind === 'orchestrator' || meta.taskIntent !== 'plan') {
    return false
  }
  const missionId = meta.managedMissionId?.trim()
  if (missionId === undefined || missionId.length === 0) return false
  const ledger = await readMissionLedger(brokerRoot, missionId).catch(() => null)
  if (ledger === null || ledger.ownerPlanChatId !== meta.chatId) return false
  if (!evaluateMissionAutoRecycleEligibility(ledger).eligible) return false
  if (await hasUnappliedCopyWorkspaceChanges(brokerRoot, meta)) return false
  return true
}

export type OwnerPlanAutoArchiveSkipReason =
  | 'not_eligible'
  | 'binding_mismatch'
  | 'actively_running'
  | 'not_idle'
  | 'pending_decision'
  | 'has_active_subtasks'
  | 'has_active_triggers'
  | 'unapplied_copy_changes'
  | 'user_activity_after_completion'

export interface OwnerPlanAutoArchiveEligibility {
  eligible: boolean
  reason?: OwnerPlanAutoArchiveSkipReason
  meta?: ChatMeta
}

/**
 * 合格完结 Mission 归档后，复核其绑定监护 Plan Task 的联动安全归档资格与全部守卫：
 * - 仍绑定当前 `missionChatId`（`managedMissionId === missionChatId`）；
 * - 非运行中、处于 `idle`、无运行中子 agent/后台任务、无未决提问/审批（`questions`/`pending` 为空）；
 * - 无结案后真实用户消息（持久化防重启误归档）、无未归档独立 `subtasks`、无活跃 `TaskTrigger`、且无未回写 copy 改动；
 * - 显式绕过 `recyclePolicy === 'manual'` 锁与 `planFiles` 拦截（其方案已通过 Mission 落地并过门禁）。
 */
export async function evaluateOwnerPlanAutoArchiveEligibility(input: {
  brokerRoot: string
  planChatId: string
  missionChatId: string
  missionCompletedAt?: string
  isTaskActivelyRunning?: (chatId: string) => Promise<boolean>
  hasActiveTriggers?: (chatId: string) => boolean | Promise<boolean>
  allMetas?: readonly ChatMeta[]
}): Promise<OwnerPlanAutoArchiveEligibility> {
  const meta = await readChatMeta(input.brokerRoot, input.planChatId).catch(() => null)
  if (
    meta === null ||
    meta.archived === true ||
    meta.closedAt !== undefined ||
    meta.kind !== 'task' ||
    meta.taskKind === 'orchestrator' ||
    meta.taskIntent !== 'plan'
  ) {
    return { eligible: false, reason: 'not_eligible' }
  }
  if (meta.managedMissionId !== input.missionChatId) {
    return { eligible: false, reason: 'binding_mismatch' }
  }
  if (input.isTaskActivelyRunning !== undefined && (await input.isTaskActivelyRunning(input.planChatId))) {
    return { eligible: false, reason: 'actively_running' }
  }
  const loaded = await loadChatState(input.brokerRoot, meta).catch(() => null)
  if (loaded === null || loaded.state.turnState !== 'idle') {
    return { eligible: false, reason: 'not_idle' }
  }
  const bg = countRunningTasks(loaded.state.runningTools, loaded.state.turnState)
  if (bg.runningSubagents > 0 || bg.runningBgTasks > 0) {
    return { eligible: false, reason: 'actively_running' }
  }
  if (loaded.state.questions.size > 0 || loaded.state.pending.size > 0) {
    return { eligible: false, reason: 'pending_decision' }
  }
  if (input.missionCompletedAt !== undefined) {
    const completedAtMs = Date.parse(input.missionCompletedAt)
    if (hasRealUserMessageAfter(loaded.state.messages, completedAtMs)) {
      return { eligible: false, reason: 'user_activity_after_completion' }
    }
  }
  if (meta.subtasks?.some(edge => edge.snapshot?.archived !== true) === true) {
    return { eligible: false, reason: 'has_active_subtasks' }
  }
  const metas = input.allMetas ?? (await listChatMetas(input.brokerRoot).catch(() => []))
  const hasIndependentSubtask = metas.some(
    other =>
      other.chatId !== input.planChatId &&
      other.chatId !== input.missionChatId &&
      other.archived !== true &&
      other.closedAt === undefined &&
      other.parentTask?.parent.chatId === input.planChatId,
  )
  if (hasIndependentSubtask) {
    return { eligible: false, reason: 'has_active_subtasks' }
  }
  if (input.hasActiveTriggers !== undefined && (await input.hasActiveTriggers(input.planChatId))) {
    return { eligible: false, reason: 'has_active_triggers' }
  }
  if (await hasUnappliedCopyWorkspaceChanges(input.brokerRoot, meta)) {
    return { eligible: false, reason: 'unapplied_copy_changes' }
  }
  return { eligible: true, meta }
}
