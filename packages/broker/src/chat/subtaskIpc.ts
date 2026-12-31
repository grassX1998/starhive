import { randomUUID } from 'node:crypto'
import { chmod, unlink } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'

import {
  MAX_SUBTASK_DEPTH, MAX_SUBTASKS_PER_TASK, subtaskDispatchDeliverySchema,
  type ChatWorkspacePromotionRequestEvent, type ClusterProject, type LinkedSubtaskRef,
  type SubtaskArchiveResponse, type SubtaskCreateBody, type SubtaskCreateResponse,
  type SubtaskDetailResponse, type SubtaskDispatchDelivery, type SubtaskDispatchResponse,
  type SubtaskInterruptResponse, type SubtaskNodeOp, type TaskIntent,
} from '@starhive/protocol'
import type { MissionService } from '../mission/missionService.js'
import { asNonEmptyString, asOptionalString, createIntentSubscriberRegistry, handlePlanMissionTool, handleRequestWorkspacePromotion, isPlanMissionIpcTool } from './subtaskPlanMission.js'

import { createPersistedChatTokenStore } from '../ipcTokenStore.js'
import { silentLogger, type Logger } from '../log.js'
import { ChatOpError } from './errors.js'
import { listChatMetas, readChatMeta } from './log.js'
import { ensureSocketDir, isNamedPipePath, windowsNamedPipePath } from './socket-path.js'
import {
  attachSubtaskLifecycleTriggers,
  cleanupSubtaskTriggers,
  handleCancelSelfWakeup,
  handleListSelfWakeups,
  handleScheduleSelfWakeup,
  parseNotifyOnEvents,
  rearmSubtaskAlertTrigger,
  type SubtaskTriggerBackend,
} from './subtaskTriggers.js'

export type { SubtaskTriggerBackend }

/**
 * 分布式解耦边界：Broker 跨项目 Subtask 编排只依赖这两个无状态原语。
 * - 同机目标由本地 ChatManager 直接处理，不走网络；
 * - 跨机目标可无缝接入分布式节点 Mesh RPC 或无状态中继，零中心关系库。
 */
export interface ClusterTransport {
  readonly selfNodeId: string
  listClusterProjects(): Promise<ClusterProject[]>
  callNode(targetNodeId: string, op: SubtaskNodeOp, body: unknown): Promise<unknown>
}

export interface SubtaskIpcLocalAdapter {
  dispatch(op: string, body: unknown): Promise<unknown>
  attachSubtaskLink(parentChatId: string, link: LinkedSubtaskRef): Promise<unknown>
  updateSubtaskLinkSnapshot?(
    parentChatId: string,
    linkId: string,
    patch: Partial<NonNullable<LinkedSubtaskRef['snapshot']>>,
  ): Promise<unknown>
  emitWorkspacePromotionRequest?(
    chatId: string,
    event: ChatWorkspacePromotionRequestEvent,
  ): Promise<number>
}

export interface SubtaskIpcRequest {
  id: string
  token: string
  tool:
    | 'list_projects'
    | 'create_subtask'
    | 'list_subtasks'
    | 'get_subtask_detail'
    | 'send_to_subtask'
    | 'stop_subtask'
    | 'archive_subtask'
    | 'schedule_self_wakeup'
    | 'list_self_wakeups'
    | 'cancel_self_wakeup'
    | 'propose_mission'
    | 'get_managed_mission'
    | 'update_mission_stages'
    | 'control_mission'
    | 'request_workspace_promotion'
  args?: Record<string, unknown>
}

export interface SubtaskIpcResponse {
  id: string
  ok: boolean
  result?: unknown
  error?: string
}

export interface SubtaskIpcServer {
  readonly socketPath: string
  start(): Promise<void>
  stop(): Promise<void>
  issueToken(chatId: string): string
  revokeToken(chatId: string): void
  notifyTaskIntentChanged(chatId: string, taskIntent: TaskIntent): void
}

export function subtaskIpcSocketPath(
  root: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') return windowsNamedPipePath('starhive-subtask', root)
  return join(root, 'state', 'subtask-ipc.sock')
}

export function createSubtaskIpcServer(options: {
  root: string
  local: SubtaskIpcLocalAdapter
  transport: ClusterTransport
  getTriggers?: () => SubtaskTriggerBackend | null
  getMissionService?: () => MissionService | null
  logger?: Logger
  socketPath?: string
}): SubtaskIpcServer {
  const logger = options.logger ?? silentLogger
  const socketPath = options.socketPath ?? subtaskIpcSocketPath(options.root)
  const tokenStorePath = join(options.root, 'state', 'subtask-ipc-tokens.json')
  const tokenStore = createPersistedChatTokenStore(tokenStorePath, logger)
  const activeSockets = new Set<Socket>()
  const intentSubscribers = createIntentSubscriberRegistry(options.root)
  const MAX_IPC_BUFFER_BYTES = 1024 * 1024
  let server: Server | null = null
  let startPromise: Promise<void> | null = null

  const resolveChatIdForToken = (token: string): string | null => tokenStore.resolve(token)
  const issueToken = (chatId: string): string => tokenStore.issue(chatId)
  const revokeToken = (chatId: string): void => { tokenStore.revoke(chatId); intentSubscribers.revoke(chatId) }
  const notifyTaskIntentChanged = (chatId: string, taskIntent: TaskIntent): void => { intentSubscribers.notify(chatId, taskIntent) }

  async function callTargetNode<T>(
    targetNodeId: string,
    op: SubtaskNodeOp,
    body: unknown,
  ): Promise<T> {
    if (targetNodeId === options.transport.selfNodeId) {
      return (await options.local.dispatch(op, body)) as T
    }
    return (await options.transport.callNode(targetNodeId, op, body)) as T
  }

  async function handleTool(parentChatId: string, req: SubtaskIpcRequest): Promise<unknown> {
    const args = req.args ?? {}

    if (req.tool === 'list_projects') {
      const projects = await options.transport.listClusterProjects()
      if (projects.length > 0) return { projects }
      // 无外部目录时兜底从本机已有对话推导本地项目列表。
      const metas = await listChatMetas(options.root)
      const seen = new Set<string>()
      const fallback: ClusterProject[] = []
      for (const meta of metas) {
        const path = meta.projectPath ?? meta.cwd
        if (seen.has(path)) continue
        seen.add(path)
        fallback.push({
          nodeId: options.transport.selfNodeId,
          hostname: 'local',
          online: true,
          path,
          name: path === '/' ? '/' : (path.split('/').pop() ?? path),
        })
      }
      return { projects: fallback }
    }

    const parentMeta = await readChatMeta(options.root, parentChatId)
    if (parentMeta === null) {
      throw new ChatOpError('NOT_FOUND', '当前父对话元数据不存在')
    }

    if (isPlanMissionIpcTool(req.tool)) {
      const missionSvc = options.getMissionService?.() ?? null
      if (missionSvc === null) throw new ChatOpError('INTERNAL', '当前节点未启用 Mission 编排服务')
      return handlePlanMissionTool(options.root, req.tool, missionSvc, parentChatId, parentMeta, args)
    }

    if (req.tool === 'request_workspace_promotion') {
      const emitEvent = options.local.emitWorkspacePromotionRequest
      if (emitEvent === undefined) throw new ChatOpError('INTERNAL', '当前节点不支持发送工作区晋升确认卡')
      return handleRequestWorkspacePromotion({ root: options.root, parentChatId, parentMeta, args, emitEvent })
    }

    if (
      req.tool === 'schedule_self_wakeup' ||
      req.tool === 'list_self_wakeups' ||
      req.tool === 'cancel_self_wakeup'
    ) {
      if (parentMeta.parentTask !== undefined || parentMeta.cronScout === true) {
        throw new ChatOpError('BAD_REQUEST', '当前受限子会话禁止调用自唤醒触发器工具')
      }
      const triggers = options.getTriggers?.() ?? null
      if (triggers === null) {
        throw new ChatOpError('INTERNAL', '当前节点未启用 TaskTrigger 引擎，无法管理自唤醒触发器')
      }
      if (req.tool === 'schedule_self_wakeup') {
        return handleScheduleSelfWakeup(triggers, parentChatId, args)
      }
      if (req.tool === 'list_self_wakeups') {
        return handleListSelfWakeups(triggers, parentChatId)
      }
      return handleCancelSelfWakeup(triggers, parentChatId, args)
    }

    if (req.tool === 'create_subtask') {
      if (parentMeta.parentTask !== undefined) {
        throw new ChatOpError(
          'BAD_REQUEST',
          `当前任务已是跨项目 Subtask（depth=${parentMeta.parentTask.depth}），禁止递归派发下级 Subtask`,
        )
      }
      if ((parentMeta.subtasks?.length ?? 0) >= MAX_SUBTASKS_PER_TASK) {
        throw new ChatOpError('BAD_REQUEST', `单个父任务最多关联 ${MAX_SUBTASKS_PER_TASK} 个 Subtask`)
      }
      const autoNotifyParent = args.autoNotifyParent !== false
      if (autoNotifyParent && args.notifyOn !== undefined) {
        // 提前校验 notifyOn 参数合法性，避免先创建子任务再因参数报错。
        parseNotifyOnEvents(args.notifyOn)
      }

      const targetNodeId = asOptionalString(args.nodeId) ?? options.transport.selfNodeId
      const projectPath = asNonEmptyString(args.projectPath, 'projectPath')
      const title = asNonEmptyString(args.title, 'title').slice(0, 200)
      const goal = (asOptionalString(args.goal) ?? title).slice(0, 2000)
      const prompt = asNonEmptyString(args.prompt, 'prompt')
      const baseRef = asOptionalString(args.baseRef)
      const branch = asOptionalString(args.branch)
      const relation = args.relation === 'blocks' ? 'blocks' : 'subtask'
      const engine = asOptionalString(args.engine) ?? parentMeta.engine
      const idempotencyKey =
        asOptionalString(args.idempotencyKey) ?? `${parentChatId}:${targetNodeId}:${projectPath}:${title}`
      const linkId = `sub_${randomUUID().replace(/-/g, '').slice(0, 12)}`
      const parentProjectPath = parentMeta.projectPath ?? parentMeta.cwd

      const createBody: SubtaskCreateBody = {
        linkId,
        idempotencyKey,
        projectPath,
        engine: engine as SubtaskCreateBody['engine'],
        ...(baseRef !== undefined ? { baseRef } : {}),
        ...(branch !== undefined ? { branch } : {}),
        title,
        goal,
        prompt,
        relation,
        parent: {
          nodeId: options.transport.selfNodeId,
          chatId: parentChatId,
          projectPath: parentProjectPath,
        },
        ancestors: [],
        depth: Math.min(1, MAX_SUBTASK_DEPTH),
        ...(parentMeta.title !== undefined ? { parentTitle: parentMeta.title } : {}),
      }

      const created = await callTargetNode<SubtaskCreateResponse>(
        targetNodeId,
        'subtask.create',
        createBody,
      )
      const nowIso = new Date().toISOString()
      const link: LinkedSubtaskRef = {
        linkId: created.linkId,
        target: {
          nodeId: targetNodeId,
          chatId: created.chatId,
          projectPath,
        },
        relation,
        goal,
        idempotencyKey,
        createdAt: nowIso,
        snapshot: {
          title: created.title ?? title,
          ...(created.worktree?.branch !== undefined ? { branch: created.worktree.branch } : {}),
          ...(created.worktree?.baseBranch !== undefined
            ? { baseBranch: created.worktree.baseBranch }
            : {}),
          updatedAt: nowIso,
        },
      }
      await options.local.attachSubtaskLink(parentChatId, link)
      let notifyTriggers:
        | { triggerIds: string[]; terminalEvents: string[]; alertEvents: string[] }
        | undefined
      const triggers = options.getTriggers?.() ?? null
      if (autoNotifyParent && triggers !== null) {
        notifyTriggers = await attachSubtaskLifecycleTriggers(triggers, {
          parentChatId,
          linkId: link.linkId,
          childChatId: created.chatId,
          targetNodeId,
          selfNodeId: options.transport.selfNodeId,
          projectPath,
          title: created.title ?? title,
          ...(args.notifyOn !== undefined ? { notifyOn: args.notifyOn } : {}),
        }).catch(error => {
          logger.warn(
            `failed to attach lifecycle triggers for subtask ${link.linkId}: ${(error as Error).message}`,
          )
          return undefined
        })
      }
      return {
        linkId: link.linkId,
        nodeId: targetNodeId,
        chatId: created.chatId,
        projectPath,
        ...(created.worktree?.branch !== undefined ? { branch: created.worktree.branch } : {}),
        ...(created.worktree?.baseBranch !== undefined
          ? { baseBranch: created.worktree.baseBranch }
          : {}),
        ...(created.workspace !== undefined ? { workspaceMode: created.workspace.mode } : {}),
        ...(notifyTriggers !== undefined ? { notifyTriggers } : {}),
        reused: created.reused,
      }
    }

    const subtasks = parentMeta.subtasks ?? []

    if (req.tool === 'list_subtasks') {
      const includeArchived = args.includeArchived !== false
      const results = await Promise.all(
        subtasks.map(async link => {
          try {
            const detail = await callTargetNode<SubtaskDetailResponse>(
              link.target.nodeId,
              'subtask.detail',
              {
                chatId: link.target.chatId,
                parentNodeId: options.transport.selfNodeId,
                parentChatId,
              },
            )
            return {
              linkId: link.linkId,
              nodeId: link.target.nodeId,
              chatId: link.target.chatId,
              projectPath: link.target.projectPath,
              relation: link.relation,
              goal: link.goal,
              online: true,
              title: detail.summary.title ?? link.snapshot?.title,
              turnState: detail.summary.turnState,
              pendingApprovals: detail.summary.pendingApprovals,
              archived: detail.summary.archived === true,
              ...(detail.summary.archiveReason !== undefined
                ? { archiveReason: detail.summary.archiveReason }
                : {}),
              branch: detail.summary.worktree?.branch ?? link.snapshot?.branch,
              pr: detail.summary.remoteStatus?.pr,
              ciState: detail.summary.remoteStatus?.ci.state,
              merged:
                detail.summary.remoteStatus?.mergedIntoBase === true ||
                detail.summary.remoteStatus?.pr?.state === 'merged',
              updatedAt: detail.updatedAt,
            }
          } catch {
            return {
              linkId: link.linkId,
              nodeId: link.target.nodeId,
              chatId: link.target.chatId,
              projectPath: link.target.projectPath,
              relation: link.relation,
              goal: link.goal,
              online: false,
              title: link.snapshot?.title,
              branch: link.snapshot?.branch,
              archived: link.snapshot?.archived === true,
              merged: link.snapshot?.merged === true,
              updatedAt: link.snapshot?.updatedAt ?? link.createdAt,
            }
          }
        }),
      )
      return {
        subtasks: includeArchived ? results : results.filter(item => item.archived !== true),
      }
    }

    const targetLinkId = asOptionalString(args.linkId)
    const targetChatId = asOptionalString(args.chatId)
    if (targetLinkId === undefined && targetChatId === undefined) {
      throw new ChatOpError('BAD_REQUEST', '缺少必填参数 linkId 或 chatId')
    }
    const matched = subtasks.find(
      item =>
        (targetLinkId === undefined || item.linkId === targetLinkId) &&
        (targetChatId === undefined || item.target.chatId === targetChatId),
    )
    if (matched === undefined) {
      throw new ChatOpError('NOT_FOUND', '未找到归属于当前父任务的指定 Subtask')
    }

    if (req.tool === 'get_subtask_detail') {
      return callTargetNode<SubtaskDetailResponse>(matched.target.nodeId, 'subtask.detail', {
        chatId: matched.target.chatId,
        parentNodeId: options.transport.selfNodeId,
        parentChatId,
      })
    }

    if (req.tool === 'send_to_subtask') {
      const instruction = asNonEmptyString(args.instruction, 'instruction')
      const rawDelivery = asOptionalString(args.delivery)
      let delivery: SubtaskDispatchDelivery | undefined
      if (rawDelivery !== undefined) {
        const parsedDelivery = subtaskDispatchDeliverySchema.safeParse(rawDelivery)
        if (!parsedDelivery.success) {
          throw new ChatOpError(
            'BAD_REQUEST',
            `无效的 delivery 参数：${rawDelivery}（可选 queue / steer / interrupt）`,
          )
        }
        delivery = parsedDelivery.data
      }
      const dispatchRes = await callTargetNode<SubtaskDispatchResponse>(
        matched.target.nodeId,
        'subtask.dispatch',
        {
          chatId: matched.target.chatId,
          parentNodeId: options.transport.selfNodeId,
          parentChatId,
          instruction,
          ...(delivery !== undefined ? { delivery } : {}),
        },
      )
      const triggers = options.getTriggers?.() ?? null
      if (triggers !== null) {
        await rearmSubtaskAlertTrigger(triggers, {
          parentChatId,
          linkId: matched.linkId,
          childChatId: matched.target.chatId,
          targetNodeId: matched.target.nodeId,
          selfNodeId: options.transport.selfNodeId,
          projectPath: matched.target.projectPath,
          title: matched.snapshot?.title ?? matched.goal,
        }).catch(error => {
          logger.warn(
            `failed to rearm alert trigger for subtask ${matched.linkId}: ${(error as Error).message}`,
          )
        })
      }
      return dispatchRes
    }

    if (req.tool === 'stop_subtask') {
      const res = await callTargetNode<SubtaskInterruptResponse>(
        matched.target.nodeId,
        'subtask.interrupt',
        {
          chatId: matched.target.chatId,
          parentNodeId: options.transport.selfNodeId,
          parentChatId,
        },
      )
      return {
        linkId: matched.linkId,
        nodeId: matched.target.nodeId,
        chatId: matched.target.chatId,
        ...res,
      }
    }

    if (req.tool === 'archive_subtask') {
      const force = args.force === true
      const res = await callTargetNode<SubtaskArchiveResponse>(
        matched.target.nodeId,
        'subtask.archive',
        {
          chatId: matched.target.chatId,
          parentNodeId: options.transport.selfNodeId,
          parentChatId,
          ...(force ? { force: true } : {}),
        },
      )
      if (res.archived) {
        const triggers = options.getTriggers?.() ?? null
        if (triggers !== null) {
          cleanupSubtaskTriggers(triggers, {
            parentChatId,
            linkId: matched.linkId,
            targetNodeId: matched.target.nodeId,
            selfNodeId: options.transport.selfNodeId,
            childChatId: matched.target.chatId,
            reason: 'Subtask 已归档，自动清理生命周期监听器',
          })
        }
        await options.local
          .updateSubtaskLinkSnapshot?.(parentChatId, matched.linkId, {
            archived: true,
            ...(res.reason === 'merged' ? { merged: true } : {}),
            updatedAt: new Date().toISOString(),
          })
          .catch(error => {
            logger.warn(
              `failed to update parent subtask snapshot for ${matched.linkId}: ${(error as Error).message}`,
            )
          })
      }
      return {
        linkId: matched.linkId,
        nodeId: matched.target.nodeId,
        chatId: matched.target.chatId,
        ...res,
      }
    }

    throw new ChatOpError('BAD_REQUEST', `unsupported subtask tool: ${String(req.tool)}`)
  }

  function handleConnection(socket: Socket): void {
    activeSockets.add(socket)
    socket.on('close', () => {
      activeSockets.delete(socket)
    })
    socket.on('error', err => {
      logger.debug(`subtask IPC socket error: ${err.message}`)
      if (!socket.destroyed) socket.destroy()
    })
    let buffer = ''
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8')
      if (Buffer.byteLength(buffer, 'utf8') > MAX_IPC_BUFFER_BYTES) {
        logger.warn(`subtask IPC line exceeded ${MAX_IPC_BUFFER_BYTES} bytes, closing connection`)
        buffer = ''
        socket.destroy()
        return
      }
      let newlineIdx = buffer.indexOf('\n')
      while (newlineIdx >= 0) {
        const line = buffer.slice(0, newlineIdx).trim()
        buffer = buffer.slice(newlineIdx + 1)
        newlineIdx = buffer.indexOf('\n')
        if (line.length === 0) continue
        void processLine(socket, line)
      }
    })
  }

  async function processLine(socket: Socket, line: string): Promise<void> {
    let parsed: (SubtaskIpcRequest & { op?: string }) | null = null
    try {
      parsed = JSON.parse(line) as SubtaskIpcRequest & { op?: string }
    } catch {
      return
    }
    if (parsed === null) return
    if (parsed.op === 'subscribe_intent') {
      const chatId = typeof parsed.token === 'string' && parsed.token.length > 0 ? resolveChatIdForToken(parsed.token) : null
      if (chatId === null) {
        if (!socket.destroyed) socket.destroy()
        return
      }
      await intentSubscribers.subscribe(chatId, socket)
      return
    }
    const id = typeof parsed.id === 'string' ? parsed.id : 'unknown'
    const send = (res: SubtaskIpcResponse): void => {
      if (!socket.destroyed && socket.writable) socket.write(`${JSON.stringify(res)}\n`)
    }
    if (typeof parsed.token !== 'string' || parsed.token.length === 0) {
      send({ id, ok: false, error: 'missing session token' })
      return
    }
    const chatId = resolveChatIdForToken(parsed.token)
    if (chatId === null) {
      send({ id, ok: false, error: 'invalid or expired session token' })
      return
    }
    try {
      const result = await handleTool(chatId, parsed)
      send({ id, ok: true, result })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      send({ id, ok: false, error: msg })
    }
  }

  async function start(): Promise<void> {
    if (server !== null) return
    if (startPromise !== null) return startPromise
    startPromise = (async () => {
      tokenStore.reload()
      const isPipe = isNamedPipePath(socketPath)
      if (!isPipe) {
        ensureSocketDir(socketPath)
        await unlink(socketPath).catch(() => undefined)
      }
      await new Promise<void>((resolve, reject) => {
        const srv = createServer(handleConnection)
        const onStartError = (err: Error): void => reject(err)
        srv.once('error', onStartError)
        const listenTarget = isPipe ? { path: socketPath, exclusive: true } : socketPath
        srv.listen(listenTarget, () => {
          srv.off('error', onStartError)
          srv.on('error', err => {
            logger.warn(`subtask IPC server error: ${err.message}`)
          })
          server = srv
          resolve()
        })
      })
      if (!isPipe) await chmod(socketPath, 0o600).catch(() => undefined)
      logger.info(`subtask IPC listening on ${socketPath}`)
    })()
    try {
      await startPromise
    } finally {
      startPromise = null
    }
  }

  async function stop(): Promise<void> {
    if (startPromise !== null) {
      await startPromise.catch(() => undefined)
    }
    tokenStore.clearMemory()
    intentSubscribers.clear()
    for (const socket of activeSockets) {
      if (!socket.destroyed) socket.destroy()
    }
    activeSockets.clear()
    const srv = server
    server = null
    if (srv !== null) {
      await new Promise<void>(resolve => srv.close(() => resolve()))
    }
    if (!isNamedPipePath(socketPath)) {
      await unlink(socketPath).catch(() => undefined)
    }
  }

  return {
    socketPath,
    start,
    stop,
    issueToken,
    revokeToken,
    notifyTaskIntentChanged,
  }
}
