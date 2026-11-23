import {
  hasEnginesV2,
  isChatV3OnlyOp,
  projectChatFrameToV2,
  projectEffectiveAgentConfigWithoutModels,
  projectEffectiveAgentConfigWithoutSystemEngines,
  projectSessionsWithoutSystemEngines,
  protocolError,
  type BrokerEvtBody,
  type BrokerEvtOp,
  type BrokerFeature,
  type BrokerRequestFrame,
  type BrokerResBody,
  type ErrorCode,
  type ProtocolError,
} from '@starhive/protocol'

import { AgentConfigError, type AgentConfigManager } from '../agentConfig/index.js'
import { ChatOpError } from '../chat/errors.js'
import type { ChatManager } from '../chat/manager.js'
import { EngineError, type EngineManager } from '../engines/index.js'
import type { ExecManager } from '../exec.js'
import { FsError, type FsManager } from '../fs.js'
import { GitError, type GitManager } from '../git/runner.js'
import type { Logger } from '../log.js'
import { TerminalChannelBusyError, TerminalSessionGoneError, type TerminalManager } from '../terminal.js'
import {
  TmuxServerUnavailableError,
  TmuxSessionExitedError,
  TmuxSessionNotFoundError,
  isInternalSessionName,
  type TmuxManager,
} from '../tmux.js'
import { UpdateInProgressError, UpdateInvalidError, type Updater } from '../updater.js'

export class BrokerRequestError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'BrokerRequestError'
    this.code = code
  }
}

export function toProtocolError(error: unknown): ProtocolError {
  if (error instanceof BrokerRequestError) return protocolError(error.code, error.message)
  if (error instanceof ChatOpError) return protocolError(error.code, error.message)
  if (error instanceof EngineError) return protocolError(error.code, error.message)
  if (error instanceof AgentConfigError) return protocolError(error.code, error.message)
  if (error instanceof FsError) return protocolError(error.code, error.message)
  if (error instanceof GitError) return protocolError(error.code, error.message)
  if (error instanceof TmuxSessionNotFoundError) return protocolError('NOT_FOUND', error.message)
  if (error instanceof TmuxServerUnavailableError) return protocolError('BAD_REQUEST', error.message)
  if (error instanceof TmuxSessionExitedError) return protocolError('BAD_REQUEST', error.message)
  if (error instanceof TerminalSessionGoneError) return protocolError('NOT_FOUND', error.message)
  if (error instanceof TerminalChannelBusyError) return protocolError('CONFLICT', error.message)
  if (error instanceof Error) return protocolError('INTERNAL', error.message)
  return protocolError('INTERNAL', String(error))
}

/**
 * broker↔gateway 未协商 chat.v3 时，把 chat.event body 投影成 v2 合法帧。
 * 投影是纯函数：不改日志、不改共享广播对象；subscriptionId / seq 原样保留。
 */
export function projectChatEventBodyToV2(
  body: BrokerEvtBody<'chat.event'>,
): BrokerEvtBody<'chat.event'> {
  const projected = projectChatFrameToV2({
    seq: body.seq,
    event: body.event,
    ...(body.subscriptionId !== undefined ? { subscriptionId: body.subscriptionId } : {}),
  })
  return {
    chatId: body.chatId,
    seq: projected.seq,
    event: projected.event,
    ...(projected.subscriptionId !== undefined ? { subscriptionId: projected.subscriptionId } : {}),
  }
}

export type BrokerConfigParams = BrokerResBody<'hello'>['config']['params']

export interface BrokerDispatchContext {
  home: string
  logger: Logger
  negotiated: readonly BrokerFeature[]
  chatCapable: boolean
  exec: ExecManager
  tmux: TmuxManager
  terminal: TerminalManager
  fs: FsManager
  git: GitManager
  updater: Updater | null
  chat: ChatManager | null
  hasFeature(feature: BrokerFeature): boolean
  requireFeature(feature: BrokerFeature): void
  requireEngines(): EngineManager
  requireAgentConfig(): AgentConfigManager
  resolveCwd(cwd: string): string
  applyConfigUpdate(rev: number, params: BrokerConfigParams): void
  sendEvent<Op extends BrokerEvtOp>(op: Op, body: BrokerEvtBody<Op>): void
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
      ctx.exec.start(frame.body)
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
      return {
        sessions: hasEnginesV2(ctx.negotiated)
          ? sessions
          : projectSessionsWithoutSystemEngines(sessions),
      }
    }
    case 'session.create': {
      if (frame.body.name !== undefined && isInternalSessionName(frame.body.name)) {
        throw new BrokerRequestError('BAD_REQUEST', '不能在内部对话会话上执行该操作')
      }
      return {
        session: await ctx.tmux.create({
          ...frame.body,
          cwd: ctx.resolveCwd(frame.body.cwd),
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
        throw new BrokerRequestError(
          'INTERNAL',
          'broker.update requires a root directory (updates are not configured)',
        )
      }
      try {
        ctx.updater.start(frame.body)
      } catch (error) {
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
    case 'engines.ensure': {
      ctx.requireFeature('engines.v1')
      await ctx.requireEngines().ensure(frame.body.engine, frame.body.version)
      return {}
    }
    case 'agentConfig.apply': {
      ctx.requireFeature('agentConfig.v1')
      const agentConfig = ctx.requireAgentConfig()
      const body = frame.body
      // V7：未协商 agentConfig.v2 的 broker 投影掉模型目录（默认模型不受影响）。
      const withModels =
        ctx.hasFeature('agentConfig.v2') || body.config.model === null
          ? body
          : { ...body, config: projectEffectiveAgentConfigWithoutModels(body.config) }
      // A3：systemEngines 只在协商 engines.v2 时生效（防御：未协商的 gateway 不会发）。
      const appliedBody = hasEnginesV2(ctx.negotiated)
        ? withModels
        : { ...withModels, config: projectEffectiveAgentConfigWithoutSystemEngines(withModels.config) }
      // ACK 先回，实际应用（含 blob 拉取与渲染）在后台完成，结果经 applied 事件上报。
      setImmediate(() => {
        void agentConfig
          .apply(appliedBody)
          .then(applied => {
            if (ctx.hasFeature('agentConfig.v1')) {
              ctx.sendEvent('agentConfig.applied', applied)
            }
          })
          .catch((error: unknown) => {
            ctx.logger.warn(`agent config apply failed: ${(error as Error).message}`)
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
      return ctx.requireAgentConfig().modelTest()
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
        return ctx.chat.dispatch(frame.op, frame.body)
      }
      throw new BrokerRequestError('BAD_REQUEST', `unsupported broker op: ${frame.op}`)
  }
}
