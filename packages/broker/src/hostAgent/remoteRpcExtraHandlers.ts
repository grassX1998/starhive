import type {
  EngineName,
  HostAgentRemoteProjectRegisterResponse,
  HostAgentRemoteTaskApplyCopyResponse,
  HostAgentRemoteTaskCreateResponse,
  HostAgentRemoteTaskDiffResponse,
  HostAgentRemoteTaskMergeLocalResponse,
  HostAgentRemoteTaskReopenResponse,
  HostAgentRemoteTaskRollbackResponse,
  TaskLocalMergeStrategy,
  TaskReopenRecyclePolicy,
} from '@starhive/protocol'

import { listChatMetas, patchChatMeta } from '../chat/log.js'
import { BrokerRequestError } from '../shared/errors.js'
import type { KeyedLock } from '../shared/keyedLock.js'
import { ensureDeviceWorkspace } from './deviceWorkspace.js'
import type { RegisterProjectInput, RegisterProjectResult } from './projectAdmin.js'
import { normalizeProjectPath } from './store.js'
import { parseRemoteRpcAttachments } from './taskAttachments.js'
import type { HostTaskBridge } from './taskBridge.js'
import type { PeerEffectiveRole } from './types.js'

export interface RemoteExtraHandlerAuth {
  peerDeviceId: string
  peerRole: PeerEffectiveRole
  callerBotId?: string
  op: string
}

export interface RemoteExtraHandlerContext {
  brokerRoot: string
  taskBridge: HostTaskBridge
  createLocks: KeyedLock
  now: () => Date
  onBoardMutated?: (projectPath?: string) => void
  ensureDeviceWorkspace?: () => Promise<string>
  registerProject?: (input: RegisterProjectInput) => Promise<RegisterProjectResult>
  assertTaskInManagedProject: (chatId: string, auth: RemoteExtraHandlerAuth) => Promise<string>
}

function assertTrustedPeer(auth: RemoteExtraHandlerAuth): void {
  if (auth.peerRole !== 'root' && auth.peerRole !== 'member') {
    throw new BrokerRequestError(
      'UNAUTHORIZED',
      `权限拒绝：节点 "${auth.peerDeviceId}" 角色为 "${auth.peerRole}"，仅活跃入域成员允许发起 ${auth.op}`,
    )
  }
}

function asStringList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out = raw
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(item => item.length > 0)
  return out.length > 0 ? out : undefined
}

export async function handleRemoteDeviceTaskCreate(
  ctx: RemoteExtraHandlerContext,
  body: Record<string, unknown>,
  auth: RemoteExtraHandlerAuth,
): Promise<HostAgentRemoteTaskCreateResponse> {
  assertTrustedPeer(auth)
  const peerDeviceId = auth.peerDeviceId
  const title = String(body.title ?? '').trim()
  const prompt = String(body.prompt ?? '').trim()
  const idempotencyKey =
    typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim().length > 0
      ? body.idempotencyKey.trim()
      : undefined
  const lockKey =
    idempotencyKey !== undefined ? `device:${peerDeviceId}:${idempotencyKey}` : `device:new:${Date.now()}`

  return ctx.createLocks.run(lockKey, async () => {
    const workspacePath = normalizeProjectPath(
      await (ctx.ensureDeviceWorkspace !== undefined
        ? ctx.ensureDeviceWorkspace()
        : ensureDeviceWorkspace(ctx.brokerRoot)),
    )
    if (idempotencyKey !== undefined) {
      const metas = await listChatMetas(ctx.brokerRoot)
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
          projectPath: normalizeProjectPath(existing.projectPath ?? workspacePath),
          ...(existing.workspace?.mode !== undefined ? { workspaceMode: existing.workspace.mode } : {}),
        }
      }
    }

    const wsMode =
      body.workspaceMode === 'auto' ||
      body.workspaceMode === 'worktree' ||
      body.workspaceMode === 'inplace' ||
      body.workspaceMode === 'copy'
        ? body.workspaceMode
        : 'inplace'
    const taskIntent =
      body.taskIntent === 'execute' ||
      body.taskIntent === 'plan' ||
      body.taskIntent === 'explore' ||
      body.taskIntent === 'ops'
        ? body.taskIntent
        : 'ops'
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
      ...(typeof body.callerHostname === 'string' && body.callerHostname.trim().length > 0
        ? { hostname: body.callerHostname.trim() }
        : {}),
      boundAt: ctx.now().toISOString(),
    }
    const created = await ctx.taskBridge.createTask({
      projectPath: workspacePath,
      title,
      prompt,
      taskIntent,
      workspaceMode: wsMode,
      allowSharedInplace: body.allowSharedInplace !== false,
      orchestrator,
      ...(attachments !== undefined ? { attachments } : {}),
      ...(typeof body.engine === 'string' ? { engine: body.engine as EngineName } : {}),
      ...(typeof body.model === 'string' ? { model: body.model } : {}),
      ...(typeof body.branch === 'string' ? { branch: body.branch } : {}),
      ...(typeof body.baseRef === 'string' ? { baseRef: body.baseRef } : {}),
    })

    await patchChatMeta(ctx.brokerRoot, created.chatId, {
      orchestrator,
      ...(idempotencyKey !== undefined ? { remoteIdempotencyKey: idempotencyKey } : {}),
    })
    ctx.onBoardMutated?.(workspacePath)
    return {
      chatId: created.chatId,
      ...(created.branch !== undefined ? { branch: created.branch } : {}),
      projectPath: workspacePath,
      ...(created.workspaceMode !== undefined ? { workspaceMode: created.workspaceMode } : {}),
    }
  })
}

export async function handleRemoteProjectRegister(
  ctx: RemoteExtraHandlerContext,
  body: Record<string, unknown>,
  auth: RemoteExtraHandlerAuth,
): Promise<HostAgentRemoteProjectRegisterResponse> {
  assertTrustedPeer(auth)
  if (ctx.registerProject === undefined) {
    throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', '目标节点未启用托管项目注册能力')
  }
  const projectPath = typeof body.projectPath === 'string' ? body.projectPath : ''
  const res = await ctx.registerProject({
    projectPath,
    ...(typeof body.name === 'string' && body.name.trim().length > 0 ? { name: body.name.trim() } : {}),
    ...(typeof body.createDir === 'boolean' ? { createDir: body.createDir } : {}),
    ...(typeof body.initGit === 'boolean' ? { initGit: body.initGit } : {}),
    ...(typeof body.scaffold === 'boolean' ? { scaffold: body.scaffold } : {}),
    ...(typeof body.description === 'string' ? { description: body.description } : {}),
  })
  ctx.onBoardMutated?.(res.project.path)
  return res
}

export async function handleRemoteTaskMergeLocal(
  ctx: RemoteExtraHandlerContext,
  body: Record<string, unknown>,
  auth: RemoteExtraHandlerAuth,
): Promise<HostAgentRemoteTaskMergeLocalResponse> {
  const chatId = String(body.chatId ?? '')
  const projectPath = await ctx.assertTaskInManagedProject(chatId, auth)
  const strategy: TaskLocalMergeStrategy | undefined =
    body.strategy === 'ff-only' || body.strategy === 'merge' || body.strategy === 'squash'
      ? body.strategy
      : undefined
  const origin: 'user' | 'event' = body.origin === 'event' ? 'event' : 'user'
  const res = (await ctx.taskBridge.mergeTaskLocal({
    chatId,
    scope: { kind: 'device' },
    origin,
    ...(strategy !== undefined ? { strategy } : {}),
    ...(body.autoArchive === true ? { autoArchive: true } : {}),
  })) as HostAgentRemoteTaskMergeLocalResponse
  if (res.merged === true || res.archived === true) {
    ctx.onBoardMutated?.(projectPath)
  }
  return res
}

export async function handleRemoteTaskApplyCopy(
  ctx: RemoteExtraHandlerContext,
  body: Record<string, unknown>,
  auth: RemoteExtraHandlerAuth,
): Promise<HostAgentRemoteTaskApplyCopyResponse> {
  const chatId = String(body.chatId ?? '')
  const projectPath = await ctx.assertTaskInManagedProject(chatId, auth)
  const paths = asStringList(body.paths)
  const origin: 'user' | 'event' = body.origin === 'event' ? 'event' : 'user'
  const res = await ctx.taskBridge.applyTaskCopy({
    chatId,
    scope: { kind: 'device' },
    origin,
    ...(typeof body.overwriteConflicts === 'boolean'
      ? { overwriteConflicts: body.overwriteConflicts }
      : {}),
    ...(paths !== undefined ? { paths } : {}),
    ...(body.autoArchive === true ? { autoArchive: true } : {}),
    ...(body.autoApply === true ? { autoApply: true } : {}),
  })
  if (res.applied === true || res.archived === true) {
    ctx.onBoardMutated?.(projectPath)
  }
  return res
}

export async function handleRemoteTaskDiff(
  ctx: RemoteExtraHandlerContext,
  body: Record<string, unknown>,
  auth: RemoteExtraHandlerAuth,
): Promise<HostAgentRemoteTaskDiffResponse> {
  const chatId = String(body.chatId ?? '')
  await ctx.assertTaskInManagedProject(chatId, auth)
  return ctx.taskBridge.getTaskDiff({
    chatId,
    scope: { kind: 'device' },
    ...(typeof body.baseRef === 'string' && body.baseRef.trim().length > 0
      ? { baseRef: body.baseRef.trim() }
      : {}),
    ...(typeof body.maxChars === 'number' ? { maxChars: body.maxChars } : {}),
  })
}

export async function handleRemoteTaskRollback(
  ctx: RemoteExtraHandlerContext,
  body: Record<string, unknown>,
  auth: RemoteExtraHandlerAuth,
): Promise<HostAgentRemoteTaskRollbackResponse> {
  const chatId = String(body.chatId ?? '')
  const projectPath = await ctx.assertTaskInManagedProject(chatId, auth)
  const paths = asStringList(body.paths)
  const origin: 'user' | 'event' = body.origin === 'event' ? 'event' : 'user'
  const res = await ctx.taskBridge.rollbackTaskChanges({
    chatId,
    scope: { kind: 'device' },
    origin,
    ...(paths !== undefined ? { paths } : {}),
  })
  if (!('reason' in res)) {
    ctx.onBoardMutated?.(projectPath)
  }
  return res
}

export async function handleRemoteTaskReopen(
  ctx: RemoteExtraHandlerContext,
  body: Record<string, unknown>,
  auth: RemoteExtraHandlerAuth,
): Promise<HostAgentRemoteTaskReopenResponse> {
  const chatId = String(body.chatId ?? '')
  const projectPath = await ctx.assertTaskInManagedProject(chatId, auth)
  const recyclePolicy: TaskReopenRecyclePolicy | undefined =
    body.recyclePolicy === 'manual' || body.recyclePolicy === 'on_idle_grace'
      ? body.recyclePolicy
      : undefined
  const res = await ctx.taskBridge.reopenTask({
    chatId,
    scope: { kind: 'device' },
    ...(recyclePolicy !== undefined ? { recyclePolicy } : {}),
  })
  if (res.ok) {
    ctx.onBoardMutated?.(projectPath)
  }
  return res
}
