import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import {
  DEFAULT_ENGINE,
  MAX_MISSION_STAGES,
  validateMissionStagesDag,
  type MissionBudgetInput,
  type MissionControlBody,
  type MissionControlResponse,
  type MissionCreateBody,
  type MissionGetResponse,
  type MissionLedger,
  type MissionListBody,
  type MissionListItem,
  type MissionListResponse,
  type MissionProgress,
  type MissionStageInput,
  type TaskDeliveryOverride,
  type TaskRecyclePolicy,
  type TaskTriggerRecord,
} from '@starhive/protocol'

import { patchChatMeta, readChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import {
  createInitialMissionLedger,
  readMissionLedger,
  writeMissionLedger,
} from '../chat/storage/missionStore.js'
import { BrokerRequestError } from '../shared/errors.js'
import { readTaskRemoteStatus } from '../scm/remoteStatusStore.js'
import { areStageArtifactsEqual, extractStageArtifactsFromDetail } from './contextBuilder.js'
import { computeMissionProgress } from './ledgerTransitions.js'
import type { MissionRunner } from './missionRunner.js'
import {
  assertEligibleOwnerPlanMeta,
  assertNoActiveManagedMission,
  assertPlanMissionBudgetGuard,
  bindPlanTaskToMission,
} from './ownerPlanBinding.js'

export interface CreateMissionInput {
  goal: string
  title?: string
  projectPath?: string
  stages: readonly MissionStageInput[]
  deliveryOverride?: TaskDeliveryOverride
  maxStageFailures?: number
  budget?: MissionBudgetInput
  ownerBotId?: string
  ownerBotName?: string
  ownerPlanChatId?: string
  scopeProjects?: readonly string[]
  autoStart?: boolean
}

export interface CreateMissionResult {
  chatId: string
  ledger: MissionLedger
  progress: MissionProgress
}

export interface MissionServiceDeps {
  brokerRoot: string
  selfDeviceId?: string
  hostname?: string
  runner: MissionRunner
  getChat: () => ChatManager | null
  listRelatedTriggers?: (chatIds: ReadonlySet<string>) => TaskTriggerRecord[]
  listManagedProjects?: () => string[]
  assertBotTargetAllowed?: (botId: string, targetDeviceId: string, projectPath: string) => void
  onPlanRecyclePolicyChanged?: (chatId: string, policy: TaskRecyclePolicy) => void
  now?: () => Date
}

function normalizePath(p: string): string {
  return p.replace(/[\\/]+$/, '')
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
    const dag = validateMissionStagesDag(
      input.stages.map(s => ({ id: s.id, dependsOn: s.dependsOn ?? [] })),
    )
    if (!dag.ok) {
      throw new BrokerRequestError('BAD_REQUEST', dag.error)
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
        assertPlanMissionBudgetGuard({
          stages: input.stages,
          ...(input.budget !== undefined ? { budget: input.budget } : {}),
          ...(input.maxStageFailures !== undefined
            ? { maxStageFailures: input.maxStageFailures }
            : {}),
        })
        const planMeta = await readChatMeta(this.deps.brokerRoot, ownerPlanChatId)
        assertEligibleOwnerPlanMeta(planMeta, ownerPlanChatId)
        await assertNoActiveManagedMission(this.deps.brokerRoot, planMeta)
        effectiveOwnerBotId = effectiveOwnerBotId ?? planMeta.orchestrator?.botId
        effectiveOwnerBotName = effectiveOwnerBotName ?? planMeta.orchestrator?.botName
      }

      const selfDeviceId = this.deps.selfDeviceId ?? 'local'
      const managed = this.deps.listManagedProjects?.().map(normalizePath) ?? []
      for (const stage of input.stages) {
        const targetDev = stage.deviceId ?? selfDeviceId
        if (effectiveOwnerBotId !== undefined && this.deps.assertBotTargetAllowed !== undefined) {
          this.deps.assertBotTargetAllowed(effectiveOwnerBotId, targetDev, stage.projectPath)
        }
        if (
          targetDev === selfDeviceId &&
          managed.length > 0 &&
          !managed.includes(normalizePath(stage.projectPath))
        ) {
          throw new BrokerRequestError('BAD_REQUEST', `项目不在托管白名单内：${stage.projectPath}`)
        }
      }

      const chat = this.deps.getChat()
      if (chat === null) {
        throw new BrokerRequestError('INTERNAL', 'ChatManager 未初始化，无法创建 Mission')
      }

      const primaryProjectPath = input.projectPath ?? input.stages[0]!.projectPath
      const title = input.title?.trim() || goal.slice(0, 80)
      const scopeProjects =
        input.scopeProjects !== undefined && input.scopeProjects.length > 0
          ? [...input.scopeProjects]
          : [...new Set(input.stages.map(s => s.projectPath))]

      const created = (await chat.dispatch('task.create', {
        opId: `mission-create-${randomUUID().slice(0, 12)}`,
        projectPath: primaryProjectPath,
        engine: DEFAULT_ENGINE,
        taskKind: 'orchestrator',
        title,
        missionGoal: goal,
        missionScopeProjects: scopeProjects,
        ...(input.budget !== undefined ? { missionBudget: input.budget } : {}),
        clientProto: 3,
      })) as { chatId: string }

      const nowIso = this.now().toISOString()
      const initialLedger = createInitialMissionLedger({
        goal,
        stages: input.stages,
        scopeProjects,
        ...(input.budget !== undefined ? { budget: input.budget } : {}),
        ...(input.deliveryOverride !== undefined
          ? { deliveryOverride: input.deliveryOverride }
          : {}),
        ...(input.maxStageFailures !== undefined
          ? { maxStageFailures: input.maxStageFailures }
          : {}),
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

      // Plan Task 提议的 Mission 强制 Draft-First（phase: 'planning'），绝不直接启动 Stage。
      const shouldAutoStart = ownerPlanChatId === undefined && input.autoStart !== false
      let finalLedger = initialLedger
      if (shouldAutoStart) {
        finalLedger = await this.deps.runner.startMission(created.chatId)
      }
      chat.invalidateChatSummary?.(created.chatId)

      return {
        chatId: created.chatId,
        ledger: finalLedger,
        progress: computeMissionProgress(finalLedger),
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
    const normProj = filter.projectPath !== undefined ? normalizePath(filter.projectPath) : undefined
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
      if (normProj !== undefined) {
        const matchesMain = normalizePath(projectPath) === normProj
        const matchesStage = (ledger.stages ?? []).some(s => normalizePath(s.projectPath) === normProj)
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

  async controlMission(input: MissionControlBody): Promise<MissionControlResponse> {
    let ledger: MissionLedger
    switch (input.action) {
      case 'start':
        ledger = await this.deps.runner.startMission(input.chatId)
        break
      case 'pause':
        ledger = await this.deps.runner.pauseMission(input.chatId, input.reason)
        break
      case 'resume':
        ledger = await this.deps.runner.resumeMission(input.chatId, {
          retryFailedStages: input.retryFailedStages ?? true,
          ...(input.stageId !== undefined ? { stageId: input.stageId } : {}),
        })
        break
      case 'cancel':
        ledger = await this.deps.runner.cancelMission(input.chatId, input.reason)
        break
      case 'skip_stage':
        if (input.stageId === undefined || input.stageId.trim().length === 0) {
          throw new BrokerRequestError('BAD_REQUEST', 'skip_stage 操作必须提供 stageId')
        }
        ledger = await this.deps.runner.skipStage(input.chatId, input.stageId, input.reason)
        break
    }
    return {
      chatId: input.chatId,
      ledger,
      progress: computeMissionProgress(ledger),
    }
  }

  isStageTask(chatId: string): boolean {
    return this.deps.runner.isStageTask(chatId)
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
  op: 'mission.create' | 'mission.get' | 'mission.list' | 'mission.control',
  body: unknown,
): Promise<unknown> {
  if (op === 'mission.create') {
    const req = body as MissionCreateBody
    return service.createMission({
      goal: req.goal,
      stages: req.stages,
      ...(req.title !== undefined ? { title: req.title } : {}),
      ...(req.projectPath !== undefined ? { projectPath: req.projectPath } : {}),
      ...(req.deliveryOverride !== undefined ? { deliveryOverride: req.deliveryOverride } : {}),
      ...(req.maxStageFailures !== undefined ? { maxStageFailures: req.maxStageFailures } : {}),
      ...(req.budget !== undefined ? { budget: req.budget } : {}),
      ...(req.ownerPlanChatId !== undefined ? { ownerPlanChatId: req.ownerPlanChatId } : {}),
      // 受控 mission.create RPC 默认 Draft-First（phase: 'planning'），需显式 autoStart: true 且非 Plan 提议才启动。
      autoStart: req.autoStart ?? false,
    })
  }
  if (op === 'mission.get') {
    const req = body as { chatId: string }
    const res = await service.getMission(req.chatId)
    if (res === null) {
      throw new BrokerRequestError('NOT_FOUND', `Mission 不存在：${req.chatId}`)
    }
    return res
  }
  if (op === 'mission.list') {
    return service.listMissions((body ?? {}) as MissionListBody)
  }
  return service.controlMission(body as MissionControlBody)
}
