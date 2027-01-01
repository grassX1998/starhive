import {
  areProjectPathsEqual, hostAgentConfirmationRecommendedActionSchema,
  isBotUiWorkspacePath, NON_RECOMMENDABLE_CONFIRMATION_CATEGORIES, TASK_CONFIRMATION_CATEGORIES,
  type EngineName, type HostAgentRemoteBoardResponse,
  type HostAgentRemoteTaskConfirmationResponse, type HostAgentRemoteTaskCreateResponse,
  type HostAgentRemoteTaskDetailResponse, type HostAgentRemoteTaskOkResponse,
  type HostAgentRemoteTaskPromoteResponse, type HostAgentRemoteTaskResumeDeliveryResponse,
  type HostAgentScope, type HostAgentStateBoard, type TaskConfirmationCategory, type TaskDeliveryOverride,
} from '@starhive/protocol'

import { listChatMetas, patchChatMeta, readChatMeta, type ChatMeta } from '../chat/log.js'
import { isTaintedTaskSource } from '../chat/managerParts/taskGovernance.js'
import { BrokerRequestError } from '../shared/errors.js'
import { KeyedLock } from '../shared/keyedLock.js'
import { normalizeTaskDetailTextOptions } from '../shared/textSlice.js'
import { parseBlueprintRef } from './blueprintRefPrompt.js'
import type { TaskConfirmationStore } from './confirmationStore.js'
import {
  canAccessRemoteDeviceWorkspace,
  matchSafeDeviceWorkspacePath,
  type RemoteDeviceWorkspaceAuthInput,
} from './deviceWorkspace.js'
import type { HostOwnerGuard } from './ownerGuard.js'
import type { RegisterProjectInput, RegisterProjectResult } from './projectAdmin.js'
import {
  handleRemoteDeviceTaskCreate, handleRemoteProjectRegister, handleRemoteTaskApplyCopy,
  handleRemoteTaskDiff, handleRemoteTaskMergeLocal, handleRemoteTaskReopen, handleRemoteTaskRollback,
  type RemoteExtraHandlerContext,
} from './remoteRpcExtraHandlers.js'

export { canAccessRemoteDeviceWorkspace, type RemoteDeviceWorkspaceAuthInput }
import { normalizeProjectPath } from './store.js'
import { parseRemoteRpcAttachments } from './taskAttachments.js'
import type { HostTaskBridge } from './taskBridge.js'
import type { HostAgentRpcCallerContext, PeerEffectiveRole } from './types.js'

const VALID_CONF_CATEGORIES = new Set<string>(TASK_CONFIRMATION_CATEGORIES)

interface RemoteRpcCallerAuth {
  peerDeviceId: string
  peerRole: PeerEffectiveRole
  callerBotId?: string
  op: string
}

export interface HostRemoteRpcDeps {
  brokerRoot: string
  selfDeviceId: string
  hostname: string
  taskBridge: HostTaskBridge
  confirmations: TaskConfirmationStore
  ownerGuard: HostOwnerGuard
  listManagedProjects: () => string[]
  onBoardMutated?: (projectPath?: string) => void
  ensureDeviceWorkspace?: () => Promise<string>
  registerProject?: (input: RegisterProjectInput) => Promise<RegisterProjectResult>
  /** 校验宿主在 untrusted 设备上的受控 Bot 横向调用是否已获 NS2 签名与领地授权。 */
  isAuthorizedBotCaller?: (input: {
    peerDeviceId: string
    callerBotId: string
    op: string
    projectPath?: string
  }) => boolean
  now?: () => Date
}

function assertPeerForOp(
  caller: HostAgentRpcCallerContext | undefined,
  op: string,
): { peerDeviceId: string; peerRole: PeerEffectiveRole } {
  const peer = caller?.peer
  if (peer === undefined) {
    throw new BrokerRequestError('UNAUTHORIZED', `拒绝执行 ${op}：缺少可信 mTLS 调用方身份`)
  }
  if (peer.role === 'revoked' || peer.role === 'unknown') {
    throw new BrokerRequestError('UNAUTHORIZED', `拒绝执行 ${op}：调用方设备已吊销或未授权`)
  }
  return { peerDeviceId: peer.deviceId, peerRole: peer.role }
}

/**
 * 目标节点入站 `hostAgent.remote.*` RPC 统一处理器：
 * - 基于 mTLS `PeerSession.peer` 与 NS1 有效角色强制执行读写分离鉴权；
 * - 所有写操作校验目标机托管项目白名单、写入防伪造的 `meta.orchestrator` 与幂等键；
 * - 远程委托强校验 `delegationChain` 防环与 `MAX_REMOTE_DELEGATION_DEPTH = 1`。
 */
export class HostRemoteRpcHandler {
  private readonly createLocks = new KeyedLock()
  private readonly now: () => Date

  constructor(private readonly deps: HostRemoteRpcDeps) {
    this.now = deps.now ?? (() => new Date())
  }

  private assertManagedProject(projectPath: string, auth: RemoteRpcCallerAuth, meta?: ChatMeta): string {
    const norm = normalizeProjectPath(projectPath)
    const matched = this.deps.listManagedProjects().map(normalizeProjectPath).find(item => areProjectPathsEqual(item, norm))
    if (matched !== undefined) return matched
    if (
      canAccessRemoteDeviceWorkspace({
        peerDeviceId: auth.peerDeviceId,
        peerRole: auth.peerRole,
        ...(auth.callerBotId !== undefined ? { callerBotId: auth.callerBotId } : {}),
        op: auth.op,
        ...(meta?.orchestrator !== undefined ? { taskOrchestrator: meta.orchestrator } : {}),
      })
    ) {
      const safeDw = matchSafeDeviceWorkspacePath(this.deps.brokerRoot, projectPath)
      if (safeDw !== null) return safeDw
    }
    throw new BrokerRequestError('UNAUTHORIZED', `拒绝操作：项目路径 "${norm}" 不在目标节点已托管项目白名单中`)
  }

  private async assertTaskInManagedProject(chatId: string, auth: RemoteRpcCallerAuth): Promise<string> {
    const meta = await readChatMeta(this.deps.brokerRoot, chatId)
    if (meta === null) throw new BrokerRequestError('NOT_FOUND', `目标节点未找到任务：${chatId}`)
    return this.assertManagedProject(meta.projectPath ?? meta.cwd, auth, meta)
  }

  private extraContext(): RemoteExtraHandlerContext {
    return {
      brokerRoot: this.deps.brokerRoot, taskBridge: this.deps.taskBridge, createLocks: this.createLocks, now: this.now,
      ...(this.deps.onBoardMutated !== undefined ? { onBoardMutated: this.deps.onBoardMutated } : {}),
      ...(this.deps.ensureDeviceWorkspace !== undefined ? { ensureDeviceWorkspace: this.deps.ensureDeviceWorkspace } : {}),
      ...(this.deps.registerProject !== undefined ? { registerProject: this.deps.registerProject } : {}),
      assertTaskInManagedProject: (chatId, auth) => this.assertTaskInManagedProject(chatId, auth),
    }
  }

  async dispatch(
    op: string,
    body: Record<string, unknown>,
    caller?: HostAgentRpcCallerContext,
  ): Promise<unknown> {
    const { peerDeviceId, peerRole } = assertPeerForOp(caller, op)
    const callerBotId =
      typeof body.callerBotId === 'string' && body.callerBotId.trim().length > 0
        ? body.callerBotId.trim()
        : undefined
    const auth: RemoteRpcCallerAuth = {
      peerDeviceId,
      peerRole,
      op,
      ...(callerBotId !== undefined ? { callerBotId } : {}),
    }

    this.deps.ownerGuard.markOwnerSeen(peerDeviceId)

    switch (op) {
      case 'hostAgent.remote.board': return this.handleBoard(body, auth)
      case 'hostAgent.remote.taskDetail': return this.handleTaskDetail(body, auth)
      case 'hostAgent.remote.taskCreate': return this.handleTaskCreate(body, auth)
      case 'hostAgent.remote.deviceTaskCreate': return handleRemoteDeviceTaskCreate(this.extraContext(), body, auth)
      case 'hostAgent.remote.projectRegister': return handleRemoteProjectRegister(this.extraContext(), body, auth)
      case 'hostAgent.remote.taskMergeLocal': return handleRemoteTaskMergeLocal(this.extraContext(), body, auth)
      case 'hostAgent.remote.taskApplyCopy': return handleRemoteTaskApplyCopy(this.extraContext(), body, auth)
      case 'hostAgent.remote.taskDiff': return handleRemoteTaskDiff(this.extraContext(), body, auth)
      case 'hostAgent.remote.taskRollback': return handleRemoteTaskRollback(this.extraContext(), body, auth)
      case 'hostAgent.remote.taskReopen': return handleRemoteTaskReopen(this.extraContext(), body, auth)
      case 'hostAgent.remote.taskSend': return this.handleTaskSend(body, auth)
      case 'hostAgent.remote.taskPromote': return this.handleTaskPromote(body, auth)
      case 'hostAgent.remote.taskStop': return this.handleTaskStop(body, auth)
      case 'hostAgent.remote.taskArchive': return this.handleTaskArchive(body, auth)
      case 'hostAgent.remote.taskAnswer': return this.handleTaskAnswer(body, auth)
      case 'hostAgent.remote.taskConfirmation': return this.handleTaskConfirmation(body, auth)
      case 'hostAgent.remote.taskResumeDelivery': return this.handleTaskResumeDelivery(body, auth)
      default:
        throw new BrokerRequestError('BAD_REQUEST', `unsupported remote hostAgent op: ${op}`)
    }
  }

  private async handleBoard(body: Record<string, unknown>, auth: RemoteRpcCallerAuth): Promise<HostAgentRemoteBoardResponse> {
    const chatIds = Array.isArray(body.chatIds) ? new Set(body.chatIds.filter((x): x is string => typeof x === 'string')) : undefined
    const isProjectAllowed = (p: string): boolean => {
      if (auth.callerBotId === undefined || this.deps.isAuthorizedBotCaller === undefined) return true
      return this.deps.isAuthorizedBotCaller({ peerDeviceId: auth.peerDeviceId, callerBotId: auth.callerBotId, op: auth.op, projectPath: normalizeProjectPath(p) })
    }
    const projectPath = typeof body.projectPath === 'string' && body.projectPath.length > 0 ? this.assertManagedProject(body.projectPath, auth) : undefined
    if (projectPath !== undefined && !isProjectAllowed(projectPath)) {
      throw new BrokerRequestError('UNAUTHORIZED', `受控 Bot "${auth.callerBotId ?? ''}" 无权访问项目 "${projectPath}" 状态板`)
    }
    const scope: HostAgentScope = projectPath !== undefined ? { kind: 'project', projectPath } : { kind: 'device' }
    const rawBoard = await this.deps.taskBridge.buildStateBoard(scope, undefined, { includeAllBots: true })
    let effectiveChatIds = chatIds
    if (chatIds !== undefined) {
      const expanded = new Set(chatIds)
      for (const task of rawBoard.activeTasks) {
        if (
          !chatIds.has(task.chatId) ||
          isBotUiWorkspacePath(task.projectPath, this.deps.brokerRoot) ||
          !isProjectAllowed(task.projectPath)
        ) {
          continue
        }
        if (task.managedMissionId !== undefined && task.managedMissionId.length > 0) {
          expanded.add(task.managedMissionId)
        }
        if (task.ownerPlanChatId !== undefined && task.ownerPlanChatId.length > 0) {
          expanded.add(task.ownerPlanChatId)
        }
      }
      effectiveChatIds = expanded
    }
    const isEntryAllowed = (chatId: string, projPath: string): boolean => {
      if (isBotUiWorkspacePath(projPath, this.deps.brokerRoot)) return false
      if (effectiveChatIds !== undefined && !effectiveChatIds.has(chatId)) return false
      return isProjectAllowed(projPath)
    }
    const managedProjects = this.deps.listManagedProjects().map(normalizeProjectPath).filter(isProjectAllowed)
    const board: HostAgentStateBoard = {
      ...rawBoard,
      activeTasks: rawBoard.activeTasks.filter(t => isEntryAllowed(t.chatId, t.projectPath)),
      pendingDecisions: rawBoard.pendingDecisions.filter(d => isEntryAllowed(d.chatId, d.projectPath)),
      ...(rawBoard.pendingTaskConfirmations !== undefined
        ? { pendingTaskConfirmations: rawBoard.pendingTaskConfirmations.filter(c => isEntryAllowed(c.taskRef.chatId, c.taskRef.projectPath)) }
        : {}),
      ...(rawBoard.projectOverviews !== undefined
        ? { projectOverviews: rawBoard.projectOverviews.filter(p => !isBotUiWorkspacePath(p.projectPath, this.deps.brokerRoot) && isProjectAllowed(p.projectPath)) }
        : {}),
      ...(rawBoard.recentAutoArchived !== undefined
        ? { recentAutoArchived: rawBoard.recentAutoArchived.filter(item => !isBotUiWorkspacePath(item.projectPath, this.deps.brokerRoot)) }
        : {}),
    }
    return { deviceId: this.deps.selfDeviceId, hostname: this.deps.hostname, board, managedProjects }
  }

  private async handleTaskDetail(body: Record<string, unknown>, auth: RemoteRpcCallerAuth): Promise<HostAgentRemoteTaskDetailResponse> {
    const chatId = String(body.chatId ?? '')
    await this.assertTaskInManagedProject(chatId, auth)
    const textOptions = normalizeTaskDetailTextOptions({
      ...(typeof body.textOffset === 'number' ? { textOffset: body.textOffset } : {}),
      ...(typeof body.textMaxChars === 'number' ? { textMaxChars: body.textMaxChars } : {}),
    })
    return { detail: await this.deps.taskBridge.getTaskDetail(chatId, { kind: 'device' }, textOptions) }
  }

  private async handleTaskCreate(body: Record<string, unknown>, auth: RemoteRpcCallerAuth): Promise<HostAgentRemoteTaskCreateResponse> {
    const peerDeviceId = auth.peerDeviceId
    const projectPath = this.assertManagedProject(String(body.projectPath ?? ''), auth)
    const title = String(body.title ?? '').trim()
    const prompt = String(body.prompt ?? '').trim()
    const idempotencyKey =
      typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim().length > 0
        ? body.idempotencyKey.trim()
        : undefined
    const lockKey = idempotencyKey !== undefined ? `${peerDeviceId}:${idempotencyKey}` : `new:${Date.now()}`

    return this.createLocks.run(lockKey, async () => {
      if (idempotencyKey !== undefined) {
        const metas = await listChatMetas(this.deps.brokerRoot)
        const existing = metas.find(
          m =>
            m.archived !== true &&
            m.closedAt === undefined &&
            m.remoteIdempotencyKey === idempotencyKey &&
            m.orchestrator?.deviceId === peerDeviceId,
        )
        if (existing !== undefined) {
          return {
            chatId: existing.chatId,
            ...(existing.worktree?.branch !== undefined ? { branch: existing.worktree.branch } : {}),
            projectPath: normalizeProjectPath(existing.projectPath ?? projectPath),
          }
        }
      }

      const wsMode =
        body.workspaceMode === 'auto' ||
        body.workspaceMode === 'worktree' ||
        body.workspaceMode === 'inplace' ||
        body.workspaceMode === 'copy'
          ? body.workspaceMode
          : undefined
      const sourceTrust =
        body.sourceTrust === 'trusted' || body.sourceTrust === 'untrusted'
          ? body.sourceTrust
          : undefined
      const taintSources = Array.isArray(body.taintSources)
        ? body.taintSources
            .filter((item): item is string => typeof item === 'string')
            .map(item => item.trim())
            .filter(item => item.length > 0)
        : undefined
      const attachments = parseRemoteRpcAttachments(body.attachments)
      const orchestrator = {
        deviceId: peerDeviceId,
        hostId: typeof body.callerHostId === 'string' ? body.callerHostId : 'device:self',
        ...(typeof body.callerBotId === 'string' && body.callerBotId.trim().length > 0
          ? { botId: body.callerBotId.trim() }
          : {}),
        ...(typeof body.callerBotName === 'string' && body.callerBotName.trim().length > 0
          ? { botName: body.callerBotName.trim() }
          : {}),
        ...(typeof body.flowRunId === 'string' && body.flowRunId.trim().length > 0
          ? { flowRunId: body.flowRunId.trim() }
          : {}),
        ...(typeof body.callerHostname === 'string' && body.callerHostname.trim().length > 0
          ? { hostname: body.callerHostname.trim() }
          : {}),
        boundAt: this.now().toISOString(),
      }
      const created = await this.deps.taskBridge.createTask({
        projectPath,
        title,
        prompt,
        orchestrator,
        ...(attachments !== undefined ? { attachments } : {}),
        ...(typeof body.engine === 'string' ? { engine: body.engine as EngineName } : {}),
        ...(typeof body.model === 'string' ? { model: body.model } : {}),
        ...(typeof body.branch === 'string' ? { branch: body.branch } : {}),
        ...(typeof body.baseRef === 'string' ? { baseRef: body.baseRef } : {}),
        ...(wsMode !== undefined ? { workspaceMode: wsMode } : {}),
        ...(body.allowSharedInplace === true ? { allowSharedInplace: true } : {}),
        ...(body.deliveryOverride !== undefined && typeof body.deliveryOverride === 'object' && body.deliveryOverride !== null
          ? { deliveryOverride: body.deliveryOverride as import('@starhive/protocol').TaskDeliveryOverride }
          : {}),
        ...(body.triggerOrigin === 'external' || body.triggerOrigin === 'local'
          ? { triggerOrigin: body.triggerOrigin }
          : {}),
        ...(sourceTrust !== undefined ? { sourceTrust } : {}),
        ...(taintSources !== undefined && taintSources.length > 0 ? { taintSources } : {}),
        ...(body.taskIntent === 'execute' ||
        body.taskIntent === 'plan' ||
        body.taskIntent === 'explore' ||
        body.taskIntent === 'ops'
          ? { taskIntent: body.taskIntent }
          : {}),
        ...(body.recyclePolicy === 'on_merged' ||
        body.recyclePolicy === 'on_idle_grace' ||
        body.recyclePolicy === 'on_stage_done' ||
        body.recyclePolicy === 'manual'
          ? { recyclePolicy: body.recyclePolicy }
          : {}),
        ...(() => {
          const bp = parseBlueprintRef(body.blueprintRef)
          return bp.ok && bp.value !== undefined ? { blueprintRef: bp.value } : {}
        })(),
      })

      await patchChatMeta(this.deps.brokerRoot, created.chatId, {
        orchestrator,
        ...(idempotencyKey !== undefined ? { remoteIdempotencyKey: idempotencyKey } : {}),
      })
      this.deps.onBoardMutated?.(projectPath)
      return {
        chatId: created.chatId,
        ...(created.branch !== undefined ? { branch: created.branch } : {}),
        projectPath,
        ...(created.workspaceMode !== undefined ? { workspaceMode: created.workspaceMode } : {}),
      }
    })
  }

  private async handleTaskSend(body: Record<string, unknown>, auth: RemoteRpcCallerAuth): Promise<HostAgentRemoteTaskOkResponse> {
    const chatId = String(body.chatId ?? '')
    const projectPath = await this.assertTaskInManagedProject(chatId, auth)
    const delivery =
      body.delivery === 'steer' || body.delivery === 'interrupt' || body.delivery === 'queue'
        ? body.delivery
        : undefined
    const taskIntent =
      body.taskIntent === 'execute' ||
      body.taskIntent === 'plan' ||
      body.taskIntent === 'explore' ||
      body.taskIntent === 'ops'
        ? body.taskIntent
        : undefined
    const notifyOn =
      body.notifyOn === 'terminal' || body.notifyOn === 'every_turn' || body.notifyOn === 'silent'
        ? body.notifyOn
        : undefined
    const origin: 'user' | 'event' | undefined =
      body.origin === 'user' || body.origin === 'event' ? body.origin : undefined
    const attachments = parseRemoteRpcAttachments(body.attachments)
    const res = await this.deps.taskBridge.sendToTask({
      chatId,
      scope: { kind: 'device' },
      text: String(body.text ?? ''),
      ...(delivery !== undefined ? { delivery } : {}),
      ...(taskIntent !== undefined ? { taskIntent } : {}),
      ...(notifyOn !== undefined ? { notifyOn } : {}),
      ...(origin !== undefined ? { origin } : {}),
      ...(attachments !== undefined ? { attachments } : {}),
    })
    this.deps.onBoardMutated?.(projectPath)
    return res
  }

  private async handleTaskPromote(body: Record<string, unknown>, auth: RemoteRpcCallerAuth): Promise<HostAgentRemoteTaskPromoteResponse> {
    const chatId = String(body.chatId ?? '')
    const projectPath = await this.assertTaskInManagedProject(chatId, auth)
    const targetMode =
      body.targetMode === 'worktree' ||
      body.targetMode === 'copy' ||
      body.targetMode === 'inplace-write'
        ? body.targetMode
        : undefined
    const carryUncommitted =
      body.carryUncommitted === 'patch' || body.carryUncommitted === 'none'
        ? body.carryUncommitted
        : undefined
    const notifyOn =
      body.notifyOn === 'terminal' || body.notifyOn === 'every_turn' || body.notifyOn === 'silent'
        ? body.notifyOn
        : undefined
    const origin: 'user' | 'event' = body.origin === 'user' ? 'user' : 'event'
    const res = await this.deps.taskBridge.promoteTaskWorkspace({
      chatId,
      scope: { kind: 'device' },
      ...(targetMode !== undefined ? { targetMode } : {}),
      ...(typeof body.baseRef === 'string' && body.baseRef.trim().length > 0 ? { baseRef: body.baseRef.trim() } : {}),
      ...(typeof body.branch === 'string' && body.branch.trim().length > 0 ? { branch: body.branch.trim() } : {}),
      ...(typeof body.fetchRemote === 'boolean' ? { fetchRemote: body.fetchRemote } : {}),
      ...(body.deliveryOverride !== undefined && typeof body.deliveryOverride === 'object' && body.deliveryOverride !== null
        ? { deliveryOverride: body.deliveryOverride as TaskDeliveryOverride }
        : {}),
      ...(notifyOn !== undefined ? { notifyOn } : {}),
      ...(carryUncommitted !== undefined ? { carryUncommitted } : {}),
      ...(typeof body.handoffNotes === 'string' && body.handoffNotes.trim().length > 0 ? { handoffNotes: body.handoffNotes.trim() } : {}),
      ...(typeof body.message === 'string' && body.message.trim().length > 0 ? { message: body.message.trim() } : {}),
      origin,
    })
    if (res.promoted) this.deps.onBoardMutated?.(projectPath)
    return res
  }

  private async handleTaskStop(body: Record<string, unknown>, auth: RemoteRpcCallerAuth): Promise<HostAgentRemoteTaskOkResponse> {
    const chatId = String(body.chatId ?? '')
    const projectPath = await this.assertTaskInManagedProject(chatId, auth)
    const res = await this.deps.taskBridge.stopTask(chatId, { kind: 'device' })
    this.deps.onBoardMutated?.(projectPath)
    return res
  }

  private async handleTaskArchive(body: Record<string, unknown>, auth: RemoteRpcCallerAuth): Promise<HostAgentRemoteTaskOkResponse> {
    const chatId = String(body.chatId ?? '')
    const projectPath = await this.assertTaskInManagedProject(chatId, auth)
    const force = body.force === true
    const origin: 'user' | 'event' = body.origin === 'user' ? 'user' : 'event'
    if (force && origin === 'event') {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        '权限拒绝：后台事件 Turn 不允许强制归档远端任务（force=true）',
      )
    }
    const res = await this.deps.taskBridge.archiveTask(
      chatId,
      { kind: 'device' },
      force,
      origin,
      auth.peerDeviceId,
    )
    if (res.ok) this.deps.onBoardMutated?.(projectPath)
    return res
  }

  private async handleTaskAnswer(body: Record<string, unknown>, auth: RemoteRpcCallerAuth): Promise<HostAgentRemoteTaskOkResponse> {
    const chatId = String(body.chatId ?? '')
    const projectPath = await this.assertTaskInManagedProject(chatId, auth)
    const kind = body.kind === 'approval' ? 'approval' : 'question'
    const res = await this.deps.taskBridge.answerDecision({
      chatId,
      scope: { kind: 'device' },
      kind,
      requestId: String(body.requestId ?? ''),
      ...(typeof body.decision === 'string' ? { decision: body.decision } : {}),
      ...(body.answers !== undefined
        ? { answers: body.answers as Record<string, string | string[]> }
        : {}),
      ...(typeof body.note === 'string' ? { note: body.note } : {}),
    })
    this.deps.onBoardMutated?.(projectPath)
    return res
  }

  private async handleTaskConfirmation(body: Record<string, unknown>, auth: RemoteRpcCallerAuth): Promise<HostAgentRemoteTaskConfirmationResponse> {
    const chatId = String(body.chatId ?? '')
    const projectPath = await this.assertTaskInManagedProject(chatId, auth)
    const state =
      body.state === 'awaiting_confirmation' || body.state === 'resolved'
        ? body.state
        : 'resolved'
    const nowIso = this.now().toISOString()
    if (state === 'resolved') {
      this.deps.confirmations.resolve(chatId, nowIso)
      this.deps.taskBridge.invalidateStateBoardCache()
      this.deps.onBoardMutated?.(projectPath)
      return { ok: true, chatId, state: 'resolved' }
    }
    const ref = await this.deps.taskBridge.resolveTaskRef(chatId)
    if (ref === null) {
      throw new BrokerRequestError('NOT_FOUND', `目标节点未找到任务：${chatId}`)
    }
    const rawCat = typeof body.category === 'string' ? body.category : undefined
    const category: TaskConfirmationCategory =
      rawCat !== undefined && VALID_CONF_CATEGORIES.has(rawCat)
        ? (rawCat as TaskConfirmationCategory)
        : 'review_result'
    const summary =
      typeof body.summary === 'string' && body.summary.trim().length > 0
        ? body.summary.trim()
        : `任务「${ref.title}」等待你确认`
    const parsedRec =
      body.recommendedAction !== undefined
        ? hostAgentConfirmationRecommendedActionSchema.safeParse(body.recommendedAction)
        : null
    const meta = await readChatMeta(this.deps.brokerRoot, chatId).catch(() => null)
    const tainted = isTaintedTaskSource(meta)
    const stripRecommended = tainted || NON_RECOMMENDABLE_CONFIRMATION_CATEGORIES.has(category)
    this.deps.confirmations.upsertPending(
      {
        taskRef: ref,
        category,
        summary,
        ...(tainted ? { tainted: true } : {}),
        ...(!stripRecommended && parsedRec?.success ? { recommendedAction: parsedRec.data } : {}),
      },
      nowIso,
    )
    this.deps.taskBridge.invalidateStateBoardCache()
    this.deps.onBoardMutated?.(projectPath)
    return { ok: true, chatId, state: 'pending', ...(tainted ? { tainted: true } : {}) }
  }

  private async handleTaskResumeDelivery(body: Record<string, unknown>, auth: RemoteRpcCallerAuth): Promise<HostAgentRemoteTaskResumeDeliveryResponse> {
    const chatId = String(body.chatId ?? '')
    const projectPath = await this.assertTaskInManagedProject(chatId, auth)
    const reason =
      typeof body.reason === 'string' && body.reason.trim().length > 0
        ? body.reason.trim()
        : undefined
    const res = await this.deps.taskBridge.resumeTaskDelivery({
      chatId,
      scope: { kind: 'device' },
      ...(reason !== undefined ? { reason } : {}),
    })
    if (res.ok && res.resumed) this.deps.onBoardMutated?.(projectPath)
    return {
      ok: res.ok,
      resumed: res.resumed,
      chatId: res.chatId,
      ...(res.code !== undefined ? { code: res.code } : {}),
      ...(res.previousPhase !== undefined ? { previousPhase: res.previousPhase } : {}),
      ...(res.phase !== undefined ? { phase: res.phase } : {}),
      ...(res.message !== undefined ? { message: res.message } : {}),
    }
  }
}
