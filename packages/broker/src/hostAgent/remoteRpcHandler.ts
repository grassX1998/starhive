import {
  areProjectPathsEqual, DELEGATION_GRANT_READONLY_OPS, hasHostAgentRemoteV1, isBotUiWorkspacePath,
  isDelegationTaskGrantValid, isHostAgentRemoteTrustedOnlyOp, isHostAgentRemoteWriteOp, TASK_CONFIRMATION_CATEGORIES,
  type EngineName, type HostAgentRemoteBoardResponse, type HostAgentRemoteDelegateResponse,
  type HostAgentRemoteTaskConfirmationResponse, type HostAgentRemoteTaskCreateResponse,
  type HostAgentRemoteTaskDetailResponse, type HostAgentRemoteTaskOkResponse,
  type HostAgentRemoteTaskPromoteResponse, type HostAgentRemoteTaskResumeDeliveryResponse,
  type HostAgentScope, type HostAgentStateBoard, type TaskConfirmationCategory, type TaskDeliveryOverride,
} from '@starhive/protocol'

import { listChatMetas, patchChatMeta, readChatMeta, type ChatMeta } from '../chat/log.js'
import { BrokerRequestError } from '../shared/errors.js'
import { KeyedLock } from '../shared/keyedLock.js'
import { normalizeTaskDetailTextOptions } from '../shared/textSlice.js'
import type { TaskConfirmationStore } from './confirmationStore.js'
import {
  canAccessRemoteDeviceWorkspace,
  collectGrantedChatIds,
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
import type { HostTaskBridge } from './taskBridge.js'
import type { HostAgentRpcCallerContext, PeerEffectiveRole } from './types.js'

const MAX_REMOTE_DELEGATION_DEPTH = 1
const VALID_CONF_CATEGORIES = new Set<string>(TASK_CONFIRMATION_CATEGORIES)

interface RemoteRpcCallerAuth {
  peerDeviceId: string
  peerRole: PeerEffectiveRole
  callerBotId?: string
  untrustedBotId?: string
  delegationGrantOnly?: boolean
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
  delegateLocalHost: (
    scope: HostAgentScope,
    instruction: string,
    opts: { delegatedFromDeviceId: string; delegationChain: string[] },
  ) => Promise<{ ok: boolean; text: string; affectedChatIds?: string[] }>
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
  body: Record<string, unknown>,
  isAuthorizedBotCaller?: HostRemoteRpcDeps['isAuthorizedBotCaller'],
): { peerDeviceId: string; peerRole: PeerEffectiveRole; untrustedBotId?: string; delegationGrantOnly?: boolean } {
  const peer = caller?.peer
  if (peer === undefined) {
    throw new BrokerRequestError('UNAUTHORIZED', `拒绝执行 ${op}：缺少可信 mTLS 调用方身份`)
  }
  if (peer.role === 'revoked' || peer.role === 'unknown') {
    throw new BrokerRequestError('UNAUTHORIZED', `拒绝执行 ${op}：调用方设备已吊销或未授权`)
  }
  if (peer.role === 'root' || peer.role === 'trusted') {
    return { peerDeviceId: peer.deviceId, peerRole: peer.role }
  }
  if (isHostAgentRemoteTrustedOnlyOp(op)) {
    throw new BrokerRequestError(
      'UNAUTHORIZED',
      `权限拒绝：节点 "${peer.deviceId}" 角色为 "${peer.role}"，仅 root / trusted 节点允许发起 ${op}（FORBIDDEN_UNTRUSTED_PEER）`,
    )
  }
  const callerBotId =
    typeof body.callerBotId === 'string' && body.callerBotId.trim().length > 0
      ? body.callerBotId.trim()
      : undefined
  const projectPath =
    typeof body.projectPath === 'string' && body.projectPath.trim().length > 0
      ? body.projectPath.trim()
      : undefined
  if (
    callerBotId !== undefined &&
    isAuthorizedBotCaller?.({
      peerDeviceId: peer.deviceId,
      callerBotId,
      op,
      ...(projectPath !== undefined ? { projectPath } : {}),
    }) === true
  ) {
    return { peerDeviceId: peer.deviceId, peerRole: peer.role, untrustedBotId: callerBotId }
  }
  if (peer.role === 'untrusted' && callerBotId !== undefined && DELEGATION_GRANT_READONLY_OPS.has(op)) {
    return { peerDeviceId: peer.deviceId, peerRole: peer.role, delegationGrantOnly: true }
  }
  if (isHostAgentRemoteWriteOp(op)) {
    throw new BrokerRequestError(
      'UNAUTHORIZED',
      `权限拒绝：节点 "${peer.deviceId}" 角色为 "${peer.role}"，仅 root / trusted 节点或已授权 Scenario Bot 允许发起跨设备写操作（FORBIDDEN_UNTRUSTED_PEER）`,
    )
  }
  throw new BrokerRequestError(
    'UNAUTHORIZED',
    `权限拒绝：节点 "${peer.deviceId}" 角色为 "${peer.role}"，无 Bot 领地授权禁止调用 ${op}`,
  )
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
        ...(meta?.delegationGrant !== undefined ? { delegationGrant: meta.delegationGrant } : {}),
        ...(meta?.archived !== undefined ? { taskArchived: meta.archived } : {}),
        ...(meta?.closedAt !== undefined ? { taskClosedAt: meta.closedAt } : {}),
        nowMs: this.now().getTime(),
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
    const hasValidGrant = isDelegationTaskGrantValid({
      ...(meta.delegationGrant !== undefined ? { grant: meta.delegationGrant } : {}),
      ...(meta.archived !== undefined ? { archived: meta.archived } : {}),
      ...(meta.closedAt !== undefined ? { closedAt: meta.closedAt } : {}),
      peerDeviceId: auth.peerDeviceId,
      ...(auth.callerBotId !== undefined ? { callerBotId: auth.callerBotId } : {}),
      op: auth.op,
      nowMs: this.now().getTime(),
    })
    if (auth.delegationGrantOnly === true && !hasValidGrant) {
      throw new BrokerRequestError('UNAUTHORIZED', `权限拒绝：任务 "${chatId}" 无有效委托授权，禁止跨节点访问`)
    }
    const managed = this.assertManagedProject(meta.projectPath ?? meta.cwd, auth, meta)
    if (
      !hasValidGrant &&
      auth.untrustedBotId !== undefined &&
      this.deps.isAuthorizedBotCaller?.({ peerDeviceId: auth.peerDeviceId, callerBotId: auth.untrustedBotId, op: auth.op, projectPath: managed }) !== true
    ) {
      throw new BrokerRequestError('UNAUTHORIZED', `受控 Bot "${auth.untrustedBotId}" 无权访问任务 "${chatId}" 所属项目 "${managed}"`)
    }
    return managed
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
    if (caller?.negotiated !== undefined && !hasHostAgentRemoteV1(caller.negotiated)) {
      throw new BrokerRequestError(
        'UNSUPPORTED_BY_DEVICE',
        `${op} requires hostAgent.remote.v1 negotiation`,
      )
    }
    const { peerDeviceId, peerRole, untrustedBotId, delegationGrantOnly } = assertPeerForOp(
      caller,
      op,
      body,
      this.deps.isAuthorizedBotCaller,
    )
    const bodyCallerBotId =
      typeof body.callerBotId === 'string' && body.callerBotId.trim().length > 0
        ? body.callerBotId.trim()
        : undefined
    const callerBotId = untrustedBotId ?? bodyCallerBotId
    const auth: RemoteRpcCallerAuth = {
      peerDeviceId,
      peerRole,
      op,
      ...(callerBotId !== undefined ? { callerBotId } : {}),
      ...(untrustedBotId !== undefined ? { untrustedBotId } : {}),
      ...(delegationGrantOnly === true ? { delegationGrantOnly: true } : {}),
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
      case 'hostAgent.remote.delegate': return this.handleDelegate(body, auth)
      default:
        throw new BrokerRequestError('BAD_REQUEST', `unsupported remote hostAgent op: ${op}`)
    }
  }

  private async handleBoard(body: Record<string, unknown>, auth: RemoteRpcCallerAuth): Promise<HostAgentRemoteBoardResponse> {
    const chatIds = Array.isArray(body.chatIds) ? new Set(body.chatIds.filter((x): x is string => typeof x === 'string')) : undefined
    if (auth.delegationGrantOnly === true) {
      if ((typeof body.projectPath === 'string' && body.projectPath.length > 0) || chatIds === undefined || chatIds.size === 0) {
        throw new BrokerRequestError('UNAUTHORIZED', '权限拒绝：任务级委托授权仅允许按指定 chatIds 只读查询，禁止枚举节点项目或全量状态板')
      }
      const grantedIds = await collectGrantedChatIds({
        chatIds, readMeta: id => readChatMeta(this.deps.brokerRoot, id), peerDeviceId: auth.peerDeviceId,
        ...(auth.callerBotId !== undefined ? { callerBotId: auth.callerBotId } : {}), op: auth.op, nowMs: this.now().getTime(),
      })
      if (grantedIds.size === 0) throw new BrokerRequestError('UNAUTHORIZED', '权限拒绝：指定任务均无有效委托授权，禁止跨节点读取状态板')
      const rawBoard = await this.deps.taskBridge.buildStateBoard({ kind: 'device' }, undefined, { includeAllBots: true })
      const { projectOverviews: _omitted, ...boardBase } = rawBoard
      const board: HostAgentStateBoard = {
        ...boardBase,
        activeTasks: rawBoard.activeTasks.filter(t => grantedIds.has(t.chatId)),
        pendingDecisions: rawBoard.pendingDecisions.filter(d => grantedIds.has(d.chatId)),
        ...(rawBoard.pendingTaskConfirmations !== undefined
          ? { pendingTaskConfirmations: rawBoard.pendingTaskConfirmations.filter(c => grantedIds.has(c.taskRef.chatId)) }
          : {}),
      }
      return { deviceId: this.deps.selfDeviceId, hostname: this.deps.hostname, board, managedProjects: [] }
    }
    const isProjectAllowed = (p: string): boolean => {
      if (auth.untrustedBotId === undefined || this.deps.isAuthorizedBotCaller === undefined) return true
      return this.deps.isAuthorizedBotCaller({ peerDeviceId: auth.peerDeviceId, callerBotId: auth.untrustedBotId, op: auth.op, projectPath: normalizeProjectPath(p) })
    }
    const projectPath = typeof body.projectPath === 'string' && body.projectPath.length > 0 ? this.assertManagedProject(body.projectPath, auth) : undefined
    if (projectPath !== undefined && !isProjectAllowed(projectPath)) {
      throw new BrokerRequestError('UNAUTHORIZED', `受控 Bot "${auth.untrustedBotId ?? ''}" 无权访问项目 "${projectPath}" 状态板`)
    }
    const scope: HostAgentScope = projectPath !== undefined ? { kind: 'project', projectPath } : { kind: 'device' }
    const rawBoard = await this.deps.taskBridge.buildStateBoard(scope, undefined, { includeAllBots: true })
    const isUntrusted = auth.peerRole === 'untrusted'
    const dwTaskIds = isUntrusted
      ? new Set([
          ...(chatIds ?? []),
          ...rawBoard.activeTasks.filter(t => matchSafeDeviceWorkspacePath(this.deps.brokerRoot, t.projectPath) !== null).map(t => t.chatId),
          ...rawBoard.pendingDecisions.filter(d => matchSafeDeviceWorkspacePath(this.deps.brokerRoot, d.projectPath) !== null).map(d => d.chatId),
          ...(rawBoard.pendingTaskConfirmations ?? []).filter(c => matchSafeDeviceWorkspacePath(this.deps.brokerRoot, c.taskRef.projectPath) !== null).map(c => c.taskRef.chatId),
        ])
      : new Set<string>()
    const grantedIds = dwTaskIds.size > 0
      ? await collectGrantedChatIds({
          chatIds: dwTaskIds, readMeta: id => readChatMeta(this.deps.brokerRoot, id), peerDeviceId: auth.peerDeviceId,
          ...(auth.callerBotId !== undefined ? { callerBotId: auth.callerBotId } : {}), op: auth.op, nowMs: this.now().getTime(),
        })
      : new Set<string>()
    const isEntryAllowed = (chatId: string, projPath: string): boolean => {
      if (isBotUiWorkspacePath(projPath, this.deps.brokerRoot)) return false
      if (chatIds !== undefined && !chatIds.has(chatId)) return false
      if (isUntrusted && matchSafeDeviceWorkspacePath(this.deps.brokerRoot, projPath) !== null) return grantedIds.has(chatId)
      return isProjectAllowed(projPath) || (isUntrusted && grantedIds.has(chatId))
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
        ? { projectOverviews: rawBoard.projectOverviews.filter(p => !isBotUiWorkspacePath(p.projectPath, this.deps.brokerRoot) && !(isUntrusted && matchSafeDeviceWorkspacePath(this.deps.brokerRoot, p.projectPath) !== null) && isProjectAllowed(p.projectPath)) }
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
      const created = await this.deps.taskBridge.createTask({
        projectPath,
        title,
        prompt,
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
      })

      await patchChatMeta(this.deps.brokerRoot, created.chatId, {
        orchestrator: {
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
        },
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
    const res = await this.deps.taskBridge.sendToTask({
      chatId,
      scope: { kind: 'device' },
      text: String(body.text ?? ''),
      ...(delivery !== undefined ? { delivery } : {}),
      ...(taskIntent !== undefined ? { taskIntent } : {}),
      ...(notifyOn !== undefined ? { notifyOn } : {}),
      ...(origin !== undefined ? { origin } : {}),
    })
    this.deps.onBoardMutated?.(projectPath)
    return res
  }

  private async handleTaskPromote(body: Record<string, unknown>, auth: RemoteRpcCallerAuth): Promise<HostAgentRemoteTaskPromoteResponse> {
    const chatId = String(body.chatId ?? '')
    const projectPath = await this.assertTaskInManagedProject(chatId, auth)
    const targetMode =
      body.targetMode === 'worktree' || body.targetMode === 'copy' ? body.targetMode : undefined
    const carryUncommitted =
      body.carryUncommitted === 'patch' || body.carryUncommitted === 'none'
        ? body.carryUncommitted
        : undefined
    const origin: 'user' | 'event' = body.origin === 'event' ? 'event' : 'user'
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
    const origin: 'user' | 'event' = body.origin === 'event' ? 'event' : 'user'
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
    this.deps.confirmations.upsertPending({ taskRef: ref, category, summary }, nowIso)
    this.deps.onBoardMutated?.(projectPath)
    return { ok: true, chatId, state: 'pending' }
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

  private async handleDelegate(
    body: Record<string, unknown>,
    auth: RemoteRpcCallerAuth,
  ): Promise<HostAgentRemoteDelegateResponse> {
    const { peerDeviceId, peerRole } = auth
    if (peerRole !== 'root' && peerRole !== 'trusted') {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `权限拒绝：节点 "${peerDeviceId}" 角色为 "${peerRole}"，仅 root / trusted 节点允许发起跨设备委托 hostAgent.remote.delegate（FORBIDDEN_UNTRUSTED_PEER）`,
      )
    }

    const incomingChain = Array.isArray(body.delegationChain)
      ? body.delegationChain.filter((x): x is string => typeof x === 'string' && x.length > 0)
      : []
    // 以 mTLS peerDeviceId 构造真实上游链，防客户端伪造空链绕过限深
    const effectiveChain = incomingChain.includes(peerDeviceId)
      ? incomingChain
      : [...incomingChain, peerDeviceId]
    if (
      effectiveChain.length > MAX_REMOTE_DELEGATION_DEPTH ||
      effectiveChain.includes(this.deps.selfDeviceId)
    ) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `拒绝跨设备委托：已超过最大委托深度（${MAX_REMOTE_DELEGATION_DEPTH}）或检测到环形委托（REMOTE_DELEGATION_DEPTH_EXCEEDED）`,
      )
    }

    const scope: HostAgentScope =
      typeof body.projectPath === 'string' && body.projectPath.length > 0
        ? { kind: 'project', projectPath: this.assertManagedProject(body.projectPath, auth) }
        : { kind: 'device' }
    const instruction = String(body.instruction ?? '').trim()
    const res = await this.deps.delegateLocalHost(scope, instruction, {
      delegatedFromDeviceId: peerDeviceId,
      delegationChain: [...effectiveChain, this.deps.selfDeviceId],
    })
    return res
  }
}
