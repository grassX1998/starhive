import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import {
  areProjectPathsEqual, DEFAULT_ENGINE, DEFAULT_MISSION_MAX_CHILD_TASKS, MAX_MISSION_STAGES,
  missionAcceptanceCriterionSchema, validateMissionAcceptanceCriteria, validateMissionStagesDag,
  type EngineName, type MissionAcceptanceCriterion, type MissionAcceptanceCriterionInput,
  type MissionBudgetInput, type MissionControlBody, type MissionControlResponse,
  type MissionCreateBody, type MissionGetResponse, type MissionLedger, type MissionListBody,
  type MissionListItem, type MissionListResponse, type MissionProgress, type MissionStageInput,
  type MissionUpdateStagesBody, type MissionUpdateStagesResponse, type MissionVerificationPolicy,
  type TaskDeliveryOverride, type TaskRecyclePolicy, type TaskTriggerRecord,
} from '@starhive/protocol'

import { patchChatMeta, readChatMeta } from '../chat/log.js'
import { isTaintedTaskSource } from '../chat/managerParts/taskGovernance.js'
import type { ChatManager } from '../chat/manager.js'
import {
  createInitialMissionLedger,
  patchMissionLedger,
  readMissionLedger,
  writeMissionLedger,
} from '../chat/storage/missionStore.js'
import type { Logger } from '../log.js'
import { BrokerRequestError } from '../shared/errors.js'
import { readTaskRemoteStatus } from '../scm/remoteStatusStore.js'
import { assertControlMissionBudgetInput, type MissionBudgetExpansionPolicy } from './budgetExpansion.js'
import { areStageArtifactsEqual, extractStageArtifactsFromDetail } from './contextBuilder.js'
import { computeMissionProgress } from './ledgerTransitions.js'
import type { MissionRunner } from './missionRunner.js'
import {
  assertEligibleOwnerPlanMeta,
  assertNoActiveManagedMission,
  assertPlanMissionBudgetGuard,
  bindPlanTaskToMission,
  computePlanMissionMaxChildTasks,
} from './ownerPlanBinding.js'
import { buildPlanEscalationSummary } from './ownerPlanNotify.js'
import { ensureVerificationStage } from './verifyStageBuilder.js'
import {
  assertMissionStagesTargetsAllowed,
  assertProjectPathNotSensitive,
  resolveMissionStagesTargets,
  type ResolvedMissionStageInput,
} from './workspaceTargetResolver.js'

export interface CreateMissionInput {
  goal: string
  title?: string
  projectPath?: string
  stages: readonly MissionStageInput[]
  acceptanceCriteria?: readonly MissionAcceptanceCriterionInput[]
  deliveryOverride?: TaskDeliveryOverride
  autoApplyCopy?: boolean
  verificationPolicy?: MissionVerificationPolicy
  maxStageFailures?: number
  budget?: MissionBudgetInput
  ownerBotId?: string
  ownerBotName?: string
  ownerPlanChatId?: string
  scopeProjects?: readonly string[]
  autoStart?: boolean
  /** 仅限 Broker 内部消费一次性用户授权令牌后置 true，严禁暴露给外部 RPC Schema。 */
  authorizedByUserToken?: boolean
  /** 是否来自人工显式操作；false 时禁止从带外部 Taint 的 Plan Task 创建 Mission。 */
  humanConfirmed?: boolean
  /** 是否来自后台事件轮次；true 时禁止从带外部 Taint 的 Plan Task 创建 Mission。 */
  fromEventTurn?: boolean
}

export interface CreateMissionResult {
  chatId: string
  ledger: MissionLedger
  progress: MissionProgress
  warnings?: string[]
}

export interface MissionServiceDeps {
  brokerRoot: string
  selfDeviceId?: string
  hostname?: string
  runner: MissionRunner
  getChat: () => ChatManager | null
  logger?: Logger
  getBotDefaultEngine?: (botId?: string) => EngineName | undefined
  listRelatedTriggers?: (chatIds: ReadonlySet<string>) => TaskTriggerRecord[]
  listManagedProjects?: () => string[]
  assertBotTargetAllowed?: (botId: string, targetDeviceId: string, projectPath: string) => void
  isActiveHostedBot?: (botId: string) => boolean
  onPlanRecyclePolicyChanged?: (chatId: string, policy: TaskRecyclePolicy) => void
  onPlanDecisionEscalated?: (input: {
    missionChatId: string
    planChatId: string
    ownerBotId?: string
    stageId?: string
    summary: string
    at: string
  }) => void
  now?: () => Date
}

/**
 * Broker 侧 Mission 编排服务（薄封装层）：
 * - 统一承载 Bot 控制面 MCP 工具与 Web/RPC 控制面的创建、查询、列表与状态控制；
 * - 所有推进逻辑委托给确定性 0-Token `MissionRunner`。
 */
export class MissionService {
  private readonly now: () => Date
  private readonly inFlightPlanBindings = new Set<string>()

  constructor(private readonly deps: MissionServiceDeps) {
    this.now = deps.now ?? (() => new Date())
  }

  /** 暴露注入时钟供 Plan MCP 消费授权令牌复用。 */
  currentTime(): Date {
    return this.now()
  }

  async createMission(input: CreateMissionInput): Promise<CreateMissionResult> {
    const goal = input.goal.trim()
    if (goal.length === 0) {
      throw new BrokerRequestError('BAD_REQUEST', 'Mission goal 不能为空')
    }
    if (input.stages.length === 0) {
      throw new BrokerRequestError('BAD_REQUEST', 'Mission 至少需要定义一个阶段 (stages)')
    }
    if (input.stages.length > MAX_MISSION_STAGES) {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        `Mission 阶段数量超出上限（最多 ${MAX_MISSION_STAGES} 个，当前 ${input.stages.length} 个）`,
      )
    }

    const ownerPlanChatId = input.ownerPlanChatId?.trim() || undefined
    if (ownerPlanChatId !== undefined) {
      if (this.inFlightPlanBindings.has(ownerPlanChatId)) {
        throw new BrokerRequestError('CONFLICT', '该 Plan Task 正在提议 Mission，请勿重复提交')
      }
      this.inFlightPlanBindings.add(ownerPlanChatId)
    }

    try {
      let effectiveOwnerBotId = input.ownerBotId
      let effectiveOwnerBotName = input.ownerBotName
      if (ownerPlanChatId !== undefined) {
        const planMeta = await readChatMeta(this.deps.brokerRoot, ownerPlanChatId)
        assertEligibleOwnerPlanMeta(planMeta, ownerPlanChatId)
        if (
          isTaintedTaskSource(planMeta) &&
          (input.fromEventTurn === true || input.humanConfirmed !== true)
        ) {
          throw new BrokerRequestError(
            'UNAUTHORIZED',
            `Plan Task ${ownerPlanChatId} 携带外部不可信来源污点（${planMeta.sourceTrust ?? 'untrusted'}），禁止在后台事件轮次或未经人工确认时创建 Mission`,
          )
        }
        await assertNoActiveManagedMission(this.deps.brokerRoot, planMeta)
        effectiveOwnerBotId = effectiveOwnerBotId ?? planMeta.orchestrator?.botId
        effectiveOwnerBotName = effectiveOwnerBotName ?? planMeta.orchestrator?.botName
      }

      const selfDeviceId = this.deps.selfDeviceId ?? 'local'
      const resolvedStages = this.resolveStagesTargets(
        input.stages,
        effectiveOwnerBotId,
        selfDeviceId,
        true,
      )
      if (input.projectPath !== undefined) {
        assertProjectPathNotSensitive(this.deps.brokerRoot, input.projectPath)
      }
      const primaryProjectPath =
        input.projectPath ??
        resolvedStages.find(s => (s.workspaceTarget ?? 'project') === 'project')?.projectPath ??
        resolvedStages[0]!.projectPath
      const effectiveStages = ensureVerificationStage({
        stages: resolvedStages,
        ...(input.verificationPolicy !== undefined ? { verificationPolicy: input.verificationPolicy } : {}),
        primaryProjectPath,
      })
      await this.deps.runner.validateProjectStages?.(effectiveStages)
      let effectiveBudget = input.budget
      if (ownerPlanChatId !== undefined) {
        assertPlanMissionBudgetGuard({
          stages: effectiveStages,
          ...(input.verificationPolicy !== undefined ? { verificationPolicy: input.verificationPolicy } : {}),
          ...(input.budget !== undefined ? { budget: input.budget } : {}),
          ...(input.maxStageFailures !== undefined ? { maxStageFailures: input.maxStageFailures } : {}),
        })
        if (effectiveBudget?.maxChildTasks === undefined) {
          const dynMax = computePlanMissionMaxChildTasks({ stages: effectiveStages, ...(input.verificationPolicy !== undefined ? { verificationPolicy: input.verificationPolicy } : {}) })
          if (dynMax > DEFAULT_MISSION_MAX_CHILD_TASKS) effectiveBudget = { ...(effectiveBudget ?? {}), maxChildTasks: dynMax }
        }
      }
      const dag = validateMissionStagesDag(
        effectiveStages.map(s => ({
          id: s.id,
          dependsOn: s.dependsOn ?? [],
          ...(s.kind !== undefined ? { kind: s.kind } : {}),
          ...(s.workspaceTarget !== undefined ? { workspaceTarget: s.workspaceTarget } : {}),
          ...(s.projectPath !== undefined ? { projectPath: s.projectPath } : {}),
          ...(s.workspaceMode !== undefined ? { workspaceMode: s.workspaceMode } : {}),
          ...(s.allowParallelRoot !== undefined ? { allowParallelRoot: s.allowParallelRoot } : {}),
          ...(s.deliveryOverride !== undefined ? { deliveryOverride: s.deliveryOverride } : {}),
        })),
        input.deliveryOverride !== undefined ? { missionDeliveryOverride: input.deliveryOverride } : undefined,
      )
      if (!dag.ok) {
        throw new BrokerRequestError('BAD_REQUEST', dag.error)
      }
      if (dag.warnings !== undefined && dag.warnings.length > 0) {
        this.deps.logger?.warn(
          `mission.create DAG 静态风险告警 (goal=${goal.slice(0, 60)}): ${dag.warnings.join('；')}`,
        )
      }
      let normalizedAcceptanceCriteria: MissionAcceptanceCriterion[] | undefined
      if (input.acceptanceCriteria !== undefined && input.acceptanceCriteria.length > 0) {
        normalizedAcceptanceCriteria = input.acceptanceCriteria.map((ac, idx) => {
          const parsed = missionAcceptanceCriterionSchema.safeParse(ac)
          if (!parsed.success) {
            throw new BrokerRequestError(
              'BAD_REQUEST',
              `acceptanceCriteria[${idx}] 参数不合法：${parsed.error.message}`,
            )
          }
          return parsed.data
        })
        const rtm = validateMissionAcceptanceCriteria(normalizedAcceptanceCriteria, effectiveStages)
        if (!rtm.ok) {
          throw new BrokerRequestError('BAD_REQUEST', rtm.error)
        }
      }

      const chat = this.deps.getChat()
      if (chat === null) {
        throw new BrokerRequestError('INTERNAL', 'ChatManager 未初始化，无法创建 Mission')
      }

      const title = input.title?.trim() || goal.slice(0, 80)
      const scopeProjects =
        input.scopeProjects !== undefined && input.scopeProjects.length > 0
          ? [...input.scopeProjects]
          : [...new Set(effectiveStages.map(s => s.projectPath).filter((p): p is string => p !== undefined))]

      const created = (await chat.dispatch('task.create', {
        opId: `mission-create-${randomUUID().slice(0, 12)}`,
        projectPath: primaryProjectPath,
        engine: this.deps.getBotDefaultEngine?.(effectiveOwnerBotId) ?? DEFAULT_ENGINE,
        taskKind: 'orchestrator',
        title,
        missionGoal: goal,
        missionScopeProjects: scopeProjects,
        ...(effectiveBudget !== undefined ? { missionBudget: effectiveBudget } : {}),
        clientProto: 3,
      })) as { chatId: string }

      const nowIso = this.now().toISOString()
      const initialLedger = createInitialMissionLedger({
        goal,
        stages: effectiveStages,
        ...(normalizedAcceptanceCriteria !== undefined ? { acceptanceCriteria: normalizedAcceptanceCriteria } : {}),
        scopeProjects,
        ...(effectiveBudget !== undefined ? { budget: effectiveBudget } : {}),
        ...(input.deliveryOverride !== undefined ? { deliveryOverride: input.deliveryOverride } : {}),
        ...(input.autoApplyCopy !== undefined ? { autoApplyCopy: input.autoApplyCopy } : {}),
        ...(input.verificationPolicy !== undefined ? { verificationPolicy: input.verificationPolicy } : {}),
        ...(input.maxStageFailures !== undefined ? { maxStageFailures: input.maxStageFailures } : {}),
        ...(effectiveOwnerBotId !== undefined ? { ownerBotId: effectiveOwnerBotId } : {}),
        ...(ownerPlanChatId !== undefined ? { ownerPlanChatId } : {}),
        nowIso,
      })
      await writeMissionLedger(this.deps.brokerRoot, created.chatId, initialLedger)

      await patchChatMeta(this.deps.brokerRoot, created.chatId, {
        orchestrator: {
          deviceId: selfDeviceId,
          hostId: effectiveOwnerBotId ?? `mission:${created.chatId}`,
          boundAt: nowIso,
          ...(effectiveOwnerBotId !== undefined ? { botId: effectiveOwnerBotId } : {}),
          ...(effectiveOwnerBotName !== undefined ? { botName: effectiveOwnerBotName } : {}),
          ...(this.deps.hostname !== undefined && this.deps.hostname.length > 0
            ? { hostname: this.deps.hostname }
            : {}),
        },
        updatedAt: nowIso,
      }).catch(() => undefined)

      if (ownerPlanChatId !== undefined) {
        await bindPlanTaskToMission({
          brokerRoot: this.deps.brokerRoot,
          planChatId: ownerPlanChatId,
          missionChatId: created.chatId,
          nowIso,
          ...(this.deps.onPlanRecyclePolicyChanged !== undefined
            ? { onRecyclePolicyChanged: this.deps.onPlanRecyclePolicyChanged }
            : {}),
          invalidateChatSummary: id => chat.invalidateChatSummary?.(id),
        })
      }

      // Plan Task 提议的 Mission 默认严格 Draft-First（phase: 'planning'）；仅当消费到有效用户一次性授权令牌时允许原子启动。
      const shouldAutoStart =
        ownerPlanChatId === undefined
          ? input.autoStart !== false
          : input.authorizedByUserToken === true && input.autoStart === true
      let finalLedger = initialLedger
      if (shouldAutoStart) {
        finalLedger = await this.deps.runner.startMission(created.chatId)
      }
      chat.invalidateChatSummary?.(created.chatId)

      return {
        chatId: created.chatId,
        ledger: finalLedger,
        progress: computeMissionProgress(finalLedger),
        ...(dag.warnings !== undefined && dag.warnings.length > 0 ? { warnings: dag.warnings } : {}),
      }
    } finally {
      if (ownerPlanChatId !== undefined) {
        this.inFlightPlanBindings.delete(ownerPlanChatId)
      }
    }
  }

  async getMission(chatId: string): Promise<MissionGetResponse | null> {
    const rawLedger = await readMissionLedger(this.deps.brokerRoot, chatId)
    if (rawLedger === null) return null
    const ledger = await this.projectLiveStageArtifacts(rawLedger)
    const meta = await readChatMeta(this.deps.brokerRoot, chatId).catch(() => null)
    const relatedChatIds = new Set<string>([chatId])
    for (const s of ledger.stages ?? []) {
      if (s.chatId !== undefined) relatedChatIds.add(s.chatId)
    }
    const triggers = this.deps.listRelatedTriggers?.(relatedChatIds)
    return {
      chatId,
      ...(meta?.title !== undefined ? { title: meta.title } : {}),
      ...(meta?.projectPath !== undefined ? { projectPath: meta.projectPath } : {}),
      ledger,
      progress: computeMissionProgress(ledger),
      ...(triggers !== undefined && triggers.length > 0 ? { triggers } : {}),
    }
  }

  async listMissions(filter: MissionListBody = {}): Promise<MissionListResponse> {
    const chatsDir = join(resolve(this.deps.brokerRoot), 'state', 'chats')
    let entries: string[]
    try {
      entries = await readdir(chatsDir)
    } catch {
      return { missions: [] }
    }
    const filterProjectPath = filter.projectPath
    const phaseFilter = filter.phase ?? 'all'
    const items: MissionListItem[] = []
    for (const chatId of entries) {
      const ledger = await readMissionLedger(this.deps.brokerRoot, chatId)
      if (ledger === null) continue
      if (phaseFilter === 'active') {
        if (ledger.phase === 'completed' || ledger.phase === 'cancelled') continue
      } else if (phaseFilter !== 'all' && ledger.phase !== phaseFilter) {
        continue
      }
      if (filter.ownerBotId !== undefined && ledger.ownerBotId !== filter.ownerBotId) {
        continue
      }
      if (
        filter.ownerPlanChatId !== undefined &&
        ledger.ownerPlanChatId !== filter.ownerPlanChatId
      ) {
        continue
      }
      const meta = await readChatMeta(this.deps.brokerRoot, chatId).catch(() => null)
      const projectPath = meta?.projectPath ?? ledger.stages?.[0]?.projectPath ?? meta?.cwd ?? '/'
      if (filterProjectPath !== undefined) {
        const matchesMain = areProjectPathsEqual(projectPath, filterProjectPath)
        const matchesStage = (ledger.stages ?? []).some(s =>
          areProjectPathsEqual(s.projectPath, filterProjectPath),
        )
        if (!matchesMain && !matchesStage) continue
      }
      items.push({
        chatId,
        title: (meta?.title ?? ledger.goal).slice(0, 200),
        projectPath,
        goal: ledger.goal,
        phase: ledger.phase,
        progress: computeMissionProgress(ledger),
        ...(ledger.ownerBotId !== undefined ? { ownerBotId: ledger.ownerBotId } : {}),
        ...(ledger.ownerPlanChatId !== undefined
          ? { ownerPlanChatId: ledger.ownerPlanChatId }
          : {}),
        ...(ledger.pausedReason !== undefined ? { pausedReason: ledger.pausedReason } : {}),
        updatedAt: ledger.updatedAt,
      })
    }
    items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    const limit = Math.min(200, Math.max(1, filter.limit ?? 50))
    return { missions: items.slice(0, limit) }
  }

  async controlMission(
    input: MissionControlBody,
    options?: { budgetExpansionPolicy?: MissionBudgetExpansionPolicy },
  ): Promise<MissionControlResponse> {
    const budgetPolicy = options?.budgetExpansionPolicy ?? 'unbounded'
    assertControlMissionBudgetInput(input, budgetPolicy)
    let ledger: MissionLedger
    switch (input.action) {
      case 'start': ledger = await this.deps.runner.startMission(input.chatId); break
      case 'pause': ledger = await this.deps.runner.pauseMission(input.chatId, input.reason); break
      case 'resume':
        ledger = await this.deps.runner.resumeMission(input.chatId, {
          retryFailedStages: input.retryFailedStages ?? true,
          ...(input.stageId !== undefined ? { stageId: input.stageId } : {}),
          ...(input.maxChildTasks !== undefined ? { maxChildTasks: input.maxChildTasks, budgetExpansionPolicy: budgetPolicy } : {}),
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        })
        break
      case 'cancel': ledger = await this.deps.runner.cancelMission(input.chatId, input.reason); break
      case 'skip_stage':
        if (input.stageId === undefined || input.stageId.trim().length === 0) throw new BrokerRequestError('BAD_REQUEST', 'skip_stage 操作必须提供 stageId')
        ledger = await this.deps.runner.skipStage(input.chatId, input.stageId, input.reason)
        break
      case 'rerun_verify':
        ledger = await this.deps.runner.rerunVerify(input.chatId, input.reason, input.maxChildTasks !== undefined ? { maxChildTasks: input.maxChildTasks, budgetExpansionPolicy: budgetPolicy } : undefined)
        break
    }
    return { chatId: input.chatId, ledger, progress: computeMissionProgress(ledger) }
  }

  async updateMissionStages(
    input: Omit<MissionUpdateStagesBody, 'acceptanceCriteria' | 'stages'> & {
      stages: readonly MissionStageInput[]
      acceptanceCriteria?: readonly MissionAcceptanceCriterionInput[]
      expectedOwnerPlanChatId?: string
    },
  ): Promise<MissionUpdateStagesResponse> {
    const existing = await readMissionLedger(this.deps.brokerRoot, input.chatId)
    if (existing === null) {
      throw new BrokerRequestError('NOT_FOUND', `Mission 不存在：${input.chatId}`)
    }
    if (
      input.expectedOwnerPlanChatId !== undefined &&
      existing.ownerPlanChatId !== input.expectedOwnerPlanChatId
    ) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `无权修改 Mission ${input.chatId}：当前 Plan Task (${input.expectedOwnerPlanChatId}) 不是该 Mission 的归属方案任务`,
      )
    }
    const selfDeviceId = this.deps.selfDeviceId ?? 'local'
    const resolvedIncoming = this.resolveStagesTargets(
      input.stages,
      existing.ownerBotId,
      selfDeviceId,
      false,
    )
    await this.deps.runner.validateProjectStages?.(resolvedIncoming)
    const updated = await this.deps.runner.updateMissionStages(input.chatId, resolvedIncoming, {
      ...(input.acceptanceCriteria !== undefined
        ? { acceptanceCriteria: input.acceptanceCriteria }
        : {}),
      validateChangedStages: (changed, ledger) => {
        if (changed.length > 0) {
          this.assertStagesTargetsAllowed(changed, ledger.ownerBotId, selfDeviceId)
        }
      },
    })
    if (updated.warnings !== undefined && updated.warnings.length > 0) {
      this.deps.logger?.warn(
        `mission.updateStages DAG 静态风险告警 (chatId=${input.chatId}): ${updated.warnings.join('；')}`,
      )
    }
    return {
      chatId: input.chatId,
      ledger: updated.ledger,
      progress: computeMissionProgress(updated.ledger),
      updatedStageIds: updated.updatedStageIds,
      addedStageIds: updated.addedStageIds,
      removedStageIds: updated.removedStageIds,
    }
  }

  /** Owner Plan Task 显式向 HostAgent / Bot 上报「需人工决策」摘要。 */
  async escalateMissionDecision(input: {
    chatId: string
    planChatId: string
    reason: string
    stageId?: string
    recommendation?: string
  }): Promise<{ chatId: string; summary: string; ledger: MissionLedger; progress: MissionProgress }> {
    const existing = await readMissionLedger(this.deps.brokerRoot, input.chatId)
    if (existing === null) {
      throw new BrokerRequestError('NOT_FOUND', `Mission 不存在：${input.chatId}`)
    }
    if (existing.ownerPlanChatId !== input.planChatId) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `无权上报 Mission ${input.chatId}：当前 Plan Task (${input.planChatId}) 不是该 Mission 的归属方案任务`,
      )
    }
    if (existing.phase === 'completed' || existing.phase === 'cancelled') {
      throw new BrokerRequestError('CONFLICT', `Mission ${input.chatId} 已处于终态 (${existing.phase})，无需上报人工决策`)
    }
    const nowIso = this.now().toISOString()
    const waitingReason = `需人工决策：${input.reason.slice(0, 280)}`
    const updated = await patchMissionLedger(this.deps.brokerRoot, input.chatId, prev => ({
      ...prev,
      waitingReason,
      updatedAt: nowIso,
    }))
    if (updated === null) {
      throw new BrokerRequestError('NOT_FOUND', `Mission 不存在：${input.chatId}`)
    }
    const summary = buildPlanEscalationSummary({
      missionChatId: input.chatId,
      planChatId: input.planChatId,
      ledger: updated,
      reason: input.reason,
      ...(input.stageId !== undefined ? { stageId: input.stageId } : {}),
      ...(input.recommendation !== undefined ? { recommendation: input.recommendation } : {}),
    })
    this.deps.onPlanDecisionEscalated?.({
      missionChatId: input.chatId,
      planChatId: input.planChatId,
      ...(updated.ownerBotId !== undefined ? { ownerBotId: updated.ownerBotId } : {}),
      ...(input.stageId !== undefined ? { stageId: input.stageId } : {}),
      summary,
      at: nowIso,
    })
    this.deps.getChat()?.invalidateChatSummary?.(input.chatId)
    return {
      chatId: input.chatId,
      summary,
      ledger: updated,
      progress: computeMissionProgress(updated),
    }
  }

  isStageTask(chatId: string): boolean {
    return this.deps.runner.isStageTask(chatId)
  }

  private resolveStagesTargets(
    stages: readonly MissionStageInput[],
    ownerBotId: string | undefined,
    selfDeviceId: string,
    checkManagedWhitelist: boolean,
  ): ResolvedMissionStageInput[] {
    return resolveMissionStagesTargets(stages, {
      brokerRoot: this.deps.brokerRoot,
      selfDeviceId,
      ...(ownerBotId !== undefined ? { ownerBotId } : {}),
      ...(this.deps.isActiveHostedBot !== undefined ? { isActiveHostedBot: this.deps.isActiveHostedBot } : {}),
      ...(this.deps.listManagedProjects !== undefined ? { listManagedProjects: this.deps.listManagedProjects } : {}),
      ...(this.deps.assertBotTargetAllowed !== undefined ? { assertBotTargetAllowed: this.deps.assertBotTargetAllowed } : {}),
      checkManagedWhitelist,
    })
  }

  private assertStagesTargetsAllowed(
    stages: readonly MissionStageInput[],
    ownerBotId: string | undefined,
    selfDeviceId: string,
  ): void {
    assertMissionStagesTargetsAllowed(stages, {
      selfDeviceId,
      ...(ownerBotId !== undefined ? { ownerBotId } : {}),
      ...(this.deps.listManagedProjects !== undefined ? { listManagedProjects: this.deps.listManagedProjects } : {}),
      ...(this.deps.assertBotTargetAllowed !== undefined ? { assertBotTargetAllowed: this.deps.assertBotTargetAllowed } : {}),
    })
  }

  /** 读时轻量对账：叠加各阶段最新本地 `remoteStatus.json`，避免已合并/状态变化的 PR 卡片长期展示陈旧快照。 */
  private async projectLiveStageArtifacts(ledger: MissionLedger): Promise<MissionLedger> {
    const stages = ledger.stages
    if (stages === undefined || stages.length === 0) return ledger
    let changed = false
    const nextStages = await Promise.all(
      stages.map(async stage => {
        if (stage.chatId === undefined) return stage
        const remoteStatus = await readTaskRemoteStatus(this.deps.brokerRoot, stage.chatId).catch(
          () => null,
        )
        if (remoteStatus === null) return stage
        const extracted = extractStageArtifactsFromDetail({ remoteStatus }, stage.artifacts)
        if (
          extracted.artifacts === undefined ||
          areStageArtifactsEqual(stage.artifacts, extracted.artifacts)
        ) {
          return stage
        }
        changed = true
        return { ...stage, artifacts: extracted.artifacts }
      }),
    )
    return changed ? { ...ledger, stages: nextStages } : ledger
  }
}

export async function dispatchMissionRpc(
  service: MissionService,
  op: 'mission.create' | 'mission.get' | 'mission.list' | 'mission.control' | 'mission.updateStages',
  body: unknown,
): Promise<unknown> {
  if (op === 'mission.create') {
    const req = body as MissionCreateBody
    return service.createMission({
      goal: req.goal,
      stages: req.stages,
      ...(req.acceptanceCriteria !== undefined ? { acceptanceCriteria: req.acceptanceCriteria } : {}),
      ...(req.title !== undefined ? { title: req.title } : {}),
      ...(req.projectPath !== undefined ? { projectPath: req.projectPath } : {}),
      ...(req.deliveryOverride !== undefined ? { deliveryOverride: req.deliveryOverride } : {}),
      ...(req.autoApplyCopy !== undefined ? { autoApplyCopy: req.autoApplyCopy } : {}),
      ...(req.verificationPolicy !== undefined ? { verificationPolicy: req.verificationPolicy } : {}),
      ...(req.maxStageFailures !== undefined ? { maxStageFailures: req.maxStageFailures } : {}),
      ...(req.budget !== undefined ? { budget: req.budget } : {}),
      ...(req.ownerPlanChatId !== undefined ? { ownerPlanChatId: req.ownerPlanChatId } : {}),
      ...(req.humanConfirmed !== undefined ? { humanConfirmed: req.humanConfirmed } : {}),
      // 受控 mission.create RPC 默认 Draft-First（phase: 'planning'），需显式 autoStart: true 且非 Plan 提议才启动。
      autoStart: req.autoStart ?? false,
    })
  }
  if (op === 'mission.get') {
    const req = body as { chatId: string }
    const res = await service.getMission(req.chatId)
    if (res === null) throw new BrokerRequestError('NOT_FOUND', `Mission 不存在：${req.chatId}`)
    return res
  }
  if (op === 'mission.list') return service.listMissions((body ?? {}) as MissionListBody)
  if (op === 'mission.updateStages') return service.updateMissionStages(body as MissionUpdateStagesBody)
  return service.controlMission(body as MissionControlBody)
}
