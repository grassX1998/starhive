import {
  engineLockEntrySchema,
  hasBotV1,
  hasHostAgentRemoteV1,
  hasHostAgentV1,
  hasScmV1,
  hasSubtasksV1,
  hasTasksV1,
  isChatV3OnlyOp,
  isEngineName,
  isHostAgentRemoteOp,
  isRetiredEngine,
  isTasksV1DiffBaseBody,
  protocolError,
  type BrokerEvtBody,
  type BrokerEvtOp,
  type BrokerFeature,
  type BrokerRequestFrame,
  type BrokerResBody,
  type ChatListResponse,
  type EngineLockEntry,
  type EngineName,
  type ErrorCode,
  type ProtocolError,
} from '@starhive/protocol'

import type { AgentConfigManager } from '../agentConfig/index.js'
import type { BotManager } from '../bot/manager.js'
import { runSanitizedShellCheck } from '../cron/gateRunner.js'
import type { ChatManager } from '../chat/manager.js'
import { probeAllLocalEngineAuth } from '../engines/auth.js'
import type { EngineLoginManager, EngineManager, SystemEngineProbe } from '../engines/index.js'
import type { ExecManager } from '../exec.js'
import type { FsManager } from '../fs.js'
import type { GitManager } from '../git/runner.js'
import type { HostAgentRpcCallerContext, PeerEffectiveRole } from '../hostAgent/types.js'
import type { Logger } from '../log.js'; import { dispatchMissionRpc, type MissionService } from '../mission/missionService.js'
import type { CodeReviewService } from '../scm/codeReview.js'; import type { DeliveryAutopilot } from '../scm/deliveryAutopilot.js'
import type { ScmManager } from '../scm/manager.js'
import { assertTaskOrProjectOpNegotiated, requireCodeReviewService } from './taskRouterHelpers.js'
import type { TaskMonitor } from '../scm/taskMonitor.js'
import { BrokerRequestError, isBrokerDomainError } from '../shared/errors.js'
import { assertPathAllowed, defaultSensitiveRoots } from '../shared/sensitivePaths.js'
import type { TerminalManager } from '../terminal.js'
import { isInternalSessionName, type TmuxManager } from '../tmux.js'
import { UpdateGuardError, UpdateInProgressError, UpdateInvalidError, type Updater } from '../updater.js'

export { BrokerRequestError }

export function toProtocolError(error: unknown): ProtocolError {
  if (isBrokerDomainError(error)) return protocolError(error.code, error.message)
  if (error instanceof Error) return protocolError('INTERNAL', error.message)
  return protocolError('INTERNAL', String(error))
}

export type BrokerConfigParams = BrokerResBody<'hello'>['config']['params']

export interface BrokerDispatchContext {
  home: string
  deniedRoots?: readonly string[]
  toolsEnv?: NodeJS.ProcessEnv
  logger: Logger
  negotiated: readonly BrokerFeature[]
  peer?: { deviceId: string; role: PeerEffectiveRole; isLocal?: boolean }
  isProjectAllowed?: (projectPath: string) => boolean
  chatCapable: boolean
  exec: ExecManager
  tmux: TmuxManager
  terminal: TerminalManager
  fs: FsManager
  git: GitManager
  updater: Updater | null
  chat: ChatManager | null
  hostAgent?: { dispatch: (op: string, body: Record<string, unknown>, callerCtx?: HostAgentRpcCallerContext) => Promise<unknown>; invalidateProjectVcsCache?: (projectPath?: string) => void } | null; botManager?: BotManager | null; missionService?: MissionService | null
  scm?: ScmManager | null; taskMonitor?: TaskMonitor | null; deliveryAutopilot?: DeliveryAutopilot | null; codeReview?: CodeReviewService | null
  systemEngines: SystemEngineProbe | null
  engineLogin?: EngineLoginManager | null
  hasFeature(feature: BrokerFeature): boolean
  requireFeature(feature: BrokerFeature): void
  requireEngines(): EngineManager
  requireAgentConfig(): AgentConfigManager
  resolveCwd(cwd: string): string
  applyConfigUpdate(rev: number, params: BrokerConfigParams): void
  sendEvent<Op extends BrokerEvtOp>(op: Op, body: BrokerEvtBody<Op>): void
}

function requireScm(ctx: BrokerDispatchContext, op: string): ScmManager {
  if (!hasScmV1(ctx.negotiated) || ctx.scm === null || ctx.scm === undefined) {
    throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${op} requires scm.v1 negotiation`)
  }
  return ctx.scm
}

async function assertCwdAllowed(ctx: BrokerDispatchContext, rawCwd: string): Promise<string> {
  const resolved = ctx.resolveCwd(rawCwd)
  await assertPathAllowed(resolved, defaultSensitiveRoots(ctx.home, ctx.deniedRoots), {
    createError: msg => new BrokerRequestError('UNAUTHORIZED', msg),
  })
  return resolved
}

function assertSupportedEngine(
  ctx: BrokerDispatchContext,
  op: 'engines.ensure' | 'engines.updateSystem' | 'engines.loginStart',
  engine: string,
): EngineName {
  if (isEngineName(engine)) return engine
  const peerId = ctx.peer?.deviceId ?? 'local'
  const kind = isRetiredEngine(engine) ? 'retired' : 'unknown'
  ctx.logger.warn(
    `peer ${peerId} requested ${op} for ${kind} engine '${engine}'; replying UNSUPPORTED_BY_DEVICE without closing ws`,
  )
  throw new BrokerRequestError(
    'UNSUPPORTED_BY_DEVICE',
    `engine '${engine}' is ${kind === 'retired' ? 'retired and no longer supported' : 'not supported'} on this device`,
  )
}

/**
 * Broker 入站 RPC 统一分发器：按能力域路由 40+ 个 gateway→broker 请求并强制执行特性门控。
 */
export async function dispatchBrokerRequest(
  frame: BrokerRequestFrame,
  ctx: BrokerDispatchContext,
): Promise<unknown> {
  switch (frame.op) {
    case 'exec.start': {
      if (ctx.updater?.isUpdating() === true) {
        throw new BrokerRequestError(
          'BROKER_UPDATING',
          'broker is updating; new exec is rejected',
        )
      }
      if (ctx.exec.has(frame.body.execId)) {
        throw new BrokerRequestError('CONFLICT', `exec already running: ${frame.body.execId}`)
      }
      const resolvedCwd =
        frame.body.cwd !== undefined ? await assertCwdAllowed(ctx, frame.body.cwd) : undefined
      ctx.exec.start({
        ...frame.body,
        ...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
      })
      return { execId: frame.body.execId }
    }
    case 'exec.kill': {
      if (!ctx.exec.kill(frame.body.execId)) {
        throw new BrokerRequestError('NOT_FOUND', `exec not found: ${frame.body.execId}`)
      }
      return {}
    }
    case 'session.list': {
      const sessions = await ctx.tmux.list()
      return { sessions }
    }
    case 'session.create': {
      if (frame.body.name !== undefined && isInternalSessionName(frame.body.name)) {
        throw new BrokerRequestError('BAD_REQUEST', '不能在内部对话会话上执行该操作')
      }
      const resolvedCwd = await assertCwdAllowed(ctx, frame.body.cwd)
      return {
        session: await ctx.tmux.create({
          ...frame.body,
          cwd: resolvedCwd,
        }),
      }
    }
    case 'session.kill':
      if (isInternalSessionName(frame.body.name)) {
        throw new BrokerRequestError('BAD_REQUEST', '不能在内部对话会话上执行该操作')
      }
      await ctx.tmux.kill(frame.body.name)
      return {}
    case 'term.open':
      if (isInternalSessionName(frame.body.session)) {
        throw new BrokerRequestError('BAD_REQUEST', '不能在内部对话会话上执行该操作')
      }
      await ctx.terminal.open(frame.body)
      return {}
    case 'term.resize':
      if (!ctx.terminal.resize(frame.body.channel, frame.body.cols, frame.body.rows)) {
        throw new BrokerRequestError('NOT_FOUND', `terminal channel not found: ${frame.body.channel}`)
      }
      return {}
    case 'term.close':
      if (!ctx.terminal.close(frame.body.channel)) {
        throw new BrokerRequestError('NOT_FOUND', `terminal channel not found: ${frame.body.channel}`)
      }
      return {}
    case 'config.update': {
      ctx.applyConfigUpdate(frame.body.rev, frame.body.params)
      return {}
    }
    case 'broker.update': {
      if (ctx.updater === null) {
        throw new BrokerRequestError('INTERNAL', 'broker.update requires a root directory (updates are not configured)')
      }
      try {
        ctx.updater.start(frame.body)
      } catch (error) {
        if (error instanceof UpdateGuardError) {
          ctx.logger?.warn(
            `rejected broker.update from ${ctx.peer?.deviceId ?? 'gateway'} to ${frame.body.version}: [${error.code}] ${error.message}`,
          )
          throw new BrokerRequestError(error.code, error.message)
        }
        if (error instanceof UpdateInProgressError) {
          throw new BrokerRequestError('CONFLICT', error.message)
        }
        if (error instanceof UpdateInvalidError) {
          throw new BrokerRequestError('BAD_REQUEST', error.message)
        }
        throw error
      }
      return {}
    }
    case 'hello':
    case 'heartbeat':
      throw new BrokerRequestError(
        'BAD_REQUEST',
        `${frame.op} is broker-initiated and not accepted from gateway`,
      )
    case 'fs.list':
      return ctx.fs.list(frame.body)
    case 'fs.stat':
      return ctx.fs.stat(frame.body)
    case 'fs.read':
      return ctx.fs.read(frame.body)
    case 'fs.writeBegin':
      return ctx.fs.writeBegin(frame.body)
    case 'fs.writeChunk':
      await ctx.fs.writeChunk(frame.body)
      return {}
    case 'fs.writeCommit':
      return ctx.fs.writeCommit(frame.body)
    case 'fs.writeAbort':
      await ctx.fs.writeAbort(frame.body)
      return {}
    case 'fs.mkdir':
      await ctx.fs.mkdir(frame.body)
      return {}
    case 'fs.rename':
      await ctx.fs.rename(frame.body)
      return {}
    case 'fs.delete':
      await ctx.fs.delete(frame.body)
      return {}
    case 'fs.watch':
      return ctx.fs.watch(frame.body)
    case 'fs.unwatch':
      if (!ctx.fs.unwatch(frame.body.watchId)) {
        throw new BrokerRequestError('NOT_FOUND', `watch not found: ${frame.body.watchId}`)
      }
      return {}
    case 'git.status':
      return ctx.git.status(frame.body)
    case 'git.diffBase':
      if (isTasksV1DiffBaseBody(frame.body) && !hasTasksV1(ctx.negotiated)) {
        throw new BrokerRequestError(
          'UNSUPPORTED_BY_DEVICE',
          `${frame.op} (MERGE_BASE) requires tasks.v1 negotiation`,
        )
      }
      return ctx.git.diffBase(frame.body)
    case 'git.stage':
      await ctx.git.stage(frame.body)
      return {}
    case 'git.unstage':
      await ctx.git.unstage(frame.body)
      return {}
    case 'git.discard':
      await ctx.git.discard(frame.body)
      return {}
    case 'git.commit':
      await ctx.git.commit(frame.body)
      return {}
    case 'git.branches':
      return ctx.git.branches(frame.body)
    case 'git.checkout':
      await ctx.git.checkout(frame.body)
      return {}
    case 'git.worktreeList':
      if (!hasTasksV1(ctx.negotiated)) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${frame.op} requires tasks.v1 negotiation`)
      }
      return ctx.git.worktreeList(frame.body)
    case 'git.worktreeCreate':
      if (!hasTasksV1(ctx.negotiated)) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${frame.op} requires tasks.v1 negotiation`)
      }
      return ctx.git.worktreeCreate(frame.body)
    case 'git.worktreeRemove':
      if (!hasTasksV1(ctx.negotiated)) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${frame.op} requires tasks.v1 negotiation`)
      }
      await ctx.git.worktreeRemove(frame.body)
      return {}
    case 'git.branchRename':
      if (!hasTasksV1(ctx.negotiated)) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${frame.op} requires tasks.v1 negotiation`)
      }
      return ctx.git.branchRename(frame.body)
    case 'git.branchDelete':
      if (!hasTasksV1(ctx.negotiated)) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${frame.op} requires tasks.v1 negotiation`)
      }
      await ctx.git.branchDelete(frame.body)
      return {}
    case 'git.diffBranch':
      if (!hasTasksV1(ctx.negotiated)) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${frame.op} requires tasks.v1 negotiation`)
      }
      return ctx.git.diffBranch(frame.body)
    case 'git.mergeCheck':
      if (!hasTasksV1(ctx.negotiated)) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${frame.op} requires tasks.v1 negotiation`)
      }
      return ctx.git.mergeCheck(frame.body)
    case 'git.remoteInfo':
      if (!hasScmV1(ctx.negotiated)) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${frame.op} requires scm.v1 negotiation`)
      }
      return ctx.git.remoteInfo(frame.body)
    case 'git.fetch':
      if (!hasScmV1(ctx.negotiated)) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${frame.op} requires scm.v1 negotiation`)
      }
      await ctx.git.fetch(frame.body)
      return {}
    case 'git.push': {
      if (!hasScmV1(ctx.negotiated)) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${frame.op} requires scm.v1 negotiation`)
      }
      const pushed = await ctx.git.push(frame.body)
      ctx.hostAgent?.invalidateProjectVcsCache?.(frame.body.root); ctx.taskMonitor?.triggerForRepo(frame.body.root)
      return pushed
    }
    case 'scm.accountList':
      return { accounts: await requireScm(ctx, frame.op).accountList() }
    case 'scm.accountPut': {
      const account = await requireScm(ctx, frame.op).accountPut(frame.body)
      ctx.hostAgent?.invalidateProjectVcsCache?.(); ctx.taskMonitor?.triggerAll()
      return { account }
    }
    case 'scm.accountDelete':
      await requireScm(ctx, frame.op).accountDelete(frame.body.accountId); ctx.hostAgent?.invalidateProjectVcsCache?.()
      return {}
    case 'scm.accountTest':
      return requireScm(ctx, frame.op).accountTest(frame.body.accountId)
    case 'scm.projectGet': {
      const proj = await requireScm(ctx, frame.op).projectGet(frame.body.projectPath)
      if (proj.detected.remotes.length > 0) ctx.taskMonitor?.triggerForRepo(frame.body.projectPath)
      return proj
    }
    case 'scm.projectPut': {
      const saved = await requireScm(ctx, frame.op).projectPut(frame.body.projectPath, frame.body.config)
      ctx.hostAgent?.invalidateProjectVcsCache?.(frame.body.projectPath); ctx.taskMonitor?.triggerForRepo(frame.body.projectPath)
      return saved
    }
    case 'scm.nodeDeliveryGet':
      return requireScm(ctx, frame.op).nodeDeliveryGet()
    case 'scm.nodeDeliveryPut':
      return requireScm(ctx, frame.op).nodeDeliveryPut(frame.body.deliveryDefaults)
    case 'scm.prCreate': {
      const created = await requireScm(ctx, frame.op).prCreate(frame.body)
      if (
        ctx.deliveryAutopilot !== null &&
        ctx.deliveryAutopilot !== undefined &&
        (frame.body.autoMerge === true ||
          frame.body.autoFixCi === true ||
          frame.body.autoResolveConflict === true)
      ) {
        const delivery = await ctx.deliveryAutopilot.configureAfterPr(frame.body.chatId, {
          ...(frame.body.autoMerge !== undefined ? { autoMerge: frame.body.autoMerge } : {}),
          ...(frame.body.mergeMethod !== undefined ? { mergeMethod: frame.body.mergeMethod } : {}),
          ...(frame.body.autoFixCi !== undefined ? { autoFixCi: frame.body.autoFixCi } : {}),
          ...(frame.body.autoResolveConflict !== undefined
            ? { autoResolveConflict: frame.body.autoResolveConflict }
            : {}),
          prNumber: created.pr.number,
          ...(created.remoteStatus.headSha !== undefined
            ? { headSha: created.remoteStatus.headSha }
            : {}),
        })
        created.remoteStatus = { ...created.remoteStatus, delivery }
      }
      ctx.taskMonitor?.triggerForChat(frame.body.chatId)
      return created
    }
    case 'task.refreshRemote': {
      if (!hasScmV1(ctx.negotiated) || ctx.taskMonitor === null || ctx.taskMonitor === undefined) {
        throw new BrokerRequestError(
          'UNSUPPORTED_BY_DEVICE',
          `${frame.op} requires scm.v1 negotiation`,
        )
      }
      return ctx.taskMonitor.refreshTask(frame.body.chatId, { force: true })
    }
    case 'task.failedCheckLog': {
      if (!hasScmV1(ctx.negotiated) || ctx.taskMonitor === null || ctx.taskMonitor === undefined) {
        throw new BrokerRequestError(
          'UNSUPPORTED_BY_DEVICE',
          `${frame.op} requires scm.v1 negotiation`,
        )
      }
      return ctx.taskMonitor.failedCheckLog(frame.body.chatId, frame.body.checkId)
    }
    case 'task.deliveryUpdate': {
      if (
        !hasScmV1(ctx.negotiated) ||
        ctx.deliveryAutopilot === null ||
        ctx.deliveryAutopilot === undefined
      ) {
        throw new BrokerRequestError(
          'UNSUPPORTED_BY_DEVICE',
          `${frame.op} requires scm.v1 negotiation`,
        )
      }
      const res = await ctx.deliveryAutopilot.handleUpdate(frame.body)
      if (frame.body.action === 'configure' || frame.body.action === 'resume') {
        ctx.taskMonitor?.triggerForChat(frame.body.chatId)
      }
      return res
    }
    case 'task.reviewRun':
      return requireCodeReviewService(ctx.codeReview, frame.op).runReview(frame.body)
    case 'task.reviewGet':
      return requireCodeReviewService(ctx.codeReview, frame.op).getReviews(frame.body.chatId)
    case 'engines.ensure': {
      ctx.requireFeature('engines.v1')
      const engine = assertSupportedEngine(ctx, 'engines.ensure', frame.body.engine)
      if (engine === 'agy') {
        ctx.requireFeature('engines.v2')
      }
      let lockEntry: EngineLockEntry | undefined
      if (frame.body.lockEntry !== undefined) {
        const parsed = engineLockEntrySchema.safeParse(frame.body.lockEntry)
        if (!parsed.success) {
          const issue = parsed.error.issues[0]
          throw new BrokerRequestError(
            'BAD_REQUEST',
            `invalid engines.ensure lockEntry: ${issue?.message ?? parsed.error.message}`,
          )
        }
        lockEntry = parsed.data
      }
      await ctx.requireEngines().ensure(engine, frame.body.version, lockEntry)
      return {}
    }
    case 'engines.updateSystem': {
      ctx.requireFeature('engines.v1')
      const engine = assertSupportedEngine(ctx, 'engines.updateSystem', frame.body.engine)
      if (engine === 'agy') {
        ctx.requireFeature('engines.v2')
      }
      if (ctx.systemEngines === null) {
        throw new BrokerRequestError(
          'UNSUPPORTED_BY_DEVICE',
          'system engine management is not enabled on this broker',
        )
      }
      await ctx.systemEngines.update(engine)
      return {}
    }
    case 'engines.probeAuth': {
      ctx.requireFeature('engines.v1')
      const engines = ctx.requireEngines()
      const auth = await probeAllLocalEngineAuth(ctx.home, ctx.toolsEnv)
      engines.setAuthStatuses(auth)
      return { engines: engines.status() }
    }
    case 'engines.loginStart': {
      ctx.requireFeature('engines.v1')
      const engine = assertSupportedEngine(ctx, 'engines.loginStart', frame.body.engine)
      if (engine === 'agy') {
        ctx.requireFeature('engines.v2')
      }
      if (ctx.engineLogin === null || ctx.engineLogin === undefined) {
        throw new BrokerRequestError(
          'UNSUPPORTED_BY_DEVICE',
          'engine web login is not enabled on this broker',
        )
      }
      const session = await ctx.engineLogin.start(engine, frame.body.method)
      return { session }
    }
    case 'engines.loginPoll': {
      ctx.requireFeature('engines.v1')
      if (ctx.engineLogin === null || ctx.engineLogin === undefined) {
        throw new BrokerRequestError(
          'UNSUPPORTED_BY_DEVICE',
          'engine web login is not enabled on this broker',
        )
      }
      const polled = await ctx.engineLogin.poll(frame.body.sessionId)
      return {
        session: polled.session,
        ...(polled.engines !== undefined ? { engines: polled.engines } : {}),
      }
    }
    case 'engines.loginSubmit': {
      ctx.requireFeature('engines.v1')
      if (ctx.engineLogin === null || ctx.engineLogin === undefined) {
        throw new BrokerRequestError(
          'UNSUPPORTED_BY_DEVICE',
          'engine web login is not enabled on this broker',
        )
      }
      const session = await ctx.engineLogin.submit(frame.body.sessionId, frame.body.input)
      return { session }
    }
    case 'engines.loginCancel': {
      ctx.requireFeature('engines.v1')
      if (ctx.engineLogin === null || ctx.engineLogin === undefined) {
        throw new BrokerRequestError(
          'UNSUPPORTED_BY_DEVICE',
          'engine web login is not enabled on this broker',
        )
      }
      await ctx.engineLogin.cancel(frame.body.sessionId)
      return {}
    }
    case 'agentConfig.apply': {
      ctx.requireFeature('agentConfig.v1')
      const agentConfig = ctx.requireAgentConfig()
      const appliedBody = frame.body
      // ACK 先回，实际应用（含 blob 拉取与渲染）在后台完成，结果经 applied 事件上报。
      setImmediate(() => {
        void agentConfig
          .apply(appliedBody)
          .then(applied => {
            if (applied.ok) ctx.chat?.onAgentConfigApplied()
            if (ctx.hasFeature('agentConfig.v1')) ctx.sendEvent('agentConfig.applied', applied)
          })
          .catch((error: unknown) => {
            const raw = error instanceof Error ? error.message : String(error)
            const message = raw.trim().length > 0 ? raw.slice(0, 500) : 'agent config apply failed'
            ctx.logger.warn(`agent config apply failed: ${message}`)
            if (ctx.hasFeature('agentConfig.v1')) {
              ctx.sendEvent('agentConfig.applied', {
                deliveryId: appliedBody.deliveryId, rev: appliedBody.config.rev,
                ok: false, error: { kind: 'internal', message },
              })
            }
          })
      })
      return {}
    }
    case 'agentConfig.scan': {
      ctx.requireFeature('agentConfig.v1')
      return ctx.requireAgentConfig().scan()
    }
    case 'agentConfig.scanBlobGet': {
      ctx.requireFeature('agentConfig.v1')
      return ctx.requireAgentConfig().scanBlobGet(frame.body)
    }
    case 'agentConfig.modelTest': {
      ctx.requireFeature('agentConfig.v1')
      return ctx.requireAgentConfig().modelTest(frame.body.providerId, frame.body.protocol, frame.body.probeToolContract)
    }
    default:
      // chat.* 只在协商 chat.v2 后生效；旧 gateway 不会转发这些 op。
      if (frame.op.startsWith('chat.')) {
        if (!ctx.chatCapable || ctx.chat === null) {
          throw new BrokerRequestError(
            'UNSUPPORTED_BY_DEVICE',
            `${frame.op} requires chat.v2 negotiation`,
          )
        }
        // v3 专属 op 只在本次连接协商 chat.v3 后可用（gateway 正常不会转发）。
        if (isChatV3OnlyOp(frame.op) && !ctx.hasFeature('chat.v3')) {
          throw new BrokerRequestError(
            'UNSUPPORTED_BY_DEVICE',
            `${frame.op} requires chat.v3 negotiation`,
          )
        }
        if (frame.op === 'chat.create' && typeof frame.body.cwd === 'string' && frame.body.cwd.length > 0) {
          await assertCwdAllowed(ctx, frame.body.cwd)
        }
        const result = await ctx.chat.dispatch(frame.op, frame.body)
        if (frame.op === 'chat.list') {
          const list = result as ChatListResponse
          const visible = ctx.isProjectAllowed ? list.chats.filter(s => ctx.isProjectAllowed!(s.projectPath ?? s.cwd)) : list.chats
          return { ...list, chats: visible }
        }
        return result
      }
      if (frame.op.startsWith('task.') || frame.op === 'project.inspect' || frame.op === 'project.gitInit') {
        if (!ctx.chatCapable || ctx.chat === null) throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${frame.op} requires chat service`)
        assertTaskOrProjectOpNegotiated(frame.op, ctx.negotiated)
        if (
          (frame.op === 'task.create' || frame.op === 'project.inspect' || frame.op === 'project.gitInit') &&
          typeof frame.body.projectPath === 'string' &&
          frame.body.projectPath.length > 0
        ) {
          await assertCwdAllowed(ctx, frame.body.projectPath)
        }
        return ctx.chat.dispatch(frame.op, frame.body)
      }
      if (frame.op === 'mission.create' || frame.op === 'mission.get' || frame.op === 'mission.list' || frame.op === 'mission.control' || frame.op === 'mission.updateStages') {
        if (!ctx.missionService) throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${frame.op} requires mission service`)
        return dispatchMissionRpc(ctx.missionService, frame.op, frame.body)
      }
      if (frame.op.startsWith('subtask.')) {
        if (!ctx.chatCapable || ctx.chat === null || !hasSubtasksV1(ctx.negotiated)) throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${frame.op} requires subtasks.v1 negotiation`)
        return ctx.chat.dispatch(frame.op, frame.body)
      }
      if (frame.op === 'bot.rpc') {
        if (!ctx.botManager || !hasBotV1(ctx.negotiated)) throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'bot.rpc requires bot.v1')
        return ctx.botManager.dispatchBotRpc(frame.body.botId, frame.body.action, frame.body.payload, ctx.peer)
      }
      if (frame.op === 'bot.summaries') {
        if (!ctx.botManager || !hasBotV1(ctx.negotiated)) throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'bot.summaries requires bot.v1')
        return { summaries: await ctx.botManager.listHostedSummaries() }
      }
      if (frame.op === 'flow.remoteCheck') {
        if (!hasBotV1(ctx.negotiated)) throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'flow.remoteCheck requires bot.v1')
        const resolvedCwd =
          frame.body.cwd !== undefined ? await assertCwdAllowed(ctx, frame.body.cwd) : undefined
        return runSanitizedShellCheck({
          ...frame.body,
          ...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
          home: ctx.home,
          ...(ctx.deniedRoots !== undefined ? { deniedRoots: ctx.deniedRoots } : {}),
        })
      }
      if (frame.op.startsWith('hostAgent.')) {
        if (!ctx.hostAgent || !hasHostAgentV1(ctx.negotiated)) throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${frame.op} requires hostAgent.v1 negotiation`)
        if (isHostAgentRemoteOp(frame.op) && !hasHostAgentRemoteV1(ctx.negotiated)) throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${frame.op} requires hostAgent.remote.v1 negotiation`)
        const res = isHostAgentRemoteOp(frame.op)
          ? await ctx.hostAgent.dispatch(frame.op, frame.body as Record<string, unknown>, { ...(ctx.peer !== undefined ? { peer: ctx.peer } : {}), negotiated: ctx.negotiated })
          : await ctx.hostAgent.dispatch(frame.op, frame.body as Record<string, unknown>)
        return res
      }
      throw new BrokerRequestError('BAD_REQUEST', `unsupported broker op: ${frame.op}`)
  }
}
