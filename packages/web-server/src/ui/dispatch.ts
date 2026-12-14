import {
  hasBotV1,
  hasChatChildEventsV1,
  hasChatLazyV1,
  hasEnginesV2,
  hasHostAgentProjectVcsV1,
  hasHostAgentQueueV1,
  hasHostAgentRemoteV1,
  hasHostAgentRetryV1,
  hasHostAgentV1,
  hasHostAgentV2,
  hasImageAttachment,
  hasScmV1,
  hasTasksV1,
  hasTasksV2,
  isChatV3OnlyOp,
  isHostAgentQueueV1Request,
  isHostAgentV1OnlyOp,
  isScmV1OnlyOp,
  isSystemEngine,
  isTasksV1DiffBaseBody,
  isTasksV1OnlyOp,
  isTasksV2OnlyOp,
  projectChatListResponseWithoutSystemEngines,
  projectHostAgentRpcResultWithoutProjectVcsV1,
  projectHostAgentRpcResultWithoutRemoteV1,
  projectHostAgentRpcResultWithoutV2,
  protocolError,
  stripHostAgentSubscribeQueue,
  type BotDefinition,
  type BrokerReqOp,
  type BrokerResBody,
  type ChatAttachment,
  type DeviceSummary,
  type HostAgentSummary,
  type ProtocolError,
  type ResumeResponse,
  type UiRequestFrame,
  type UiResBody,
  type UpdateRecord,
} from '@starhive/protocol'

import type { PeerRouter, WebLogger } from '../types.js'
import type { UiSubscriptionManager } from './subscriptions.js'
import type { UiTerminalManager } from './terminals.js'
import {
  asProtocolError,
  capabilityForOp,
  chatEventFor,
  projectChatSummaryForConn,
  watchKey,
  type UiConnection,
} from './types.js'

export interface UiDispatchContext {
  router: PeerRouter
  listUpdates: (ids?: readonly string[]) => UpdateRecord[]
  resolveBot?: (botId: string) => BotDefinition | undefined
  listBots?: () => BotDefinition[]
  logger: WebLogger
  terminals: UiTerminalManager
  subscriptions: UiSubscriptionManager
  updateSubscription: (conn: UiConnection, deviceIds: string[] | undefined) => void
  visibleDevices: (conn: UiConnection) => DeviceSummary[]
  chatsChanged: (deviceId: string) => void
  forwardOp: (
    conn: UiConnection,
    deviceId: string,
    op: BrokerReqOp,
    body: Record<string, unknown>,
  ) => Promise<unknown>
}

function isUntrustedUiConnection(conn: UiConnection): boolean {
  if (conn.principal?.role === 'untrusted') return true
  const wsInfo = conn.getWorkspaceInfo?.()
  return wsInfo !== undefined && !wsInfo.canWrite
}

function assertUiWriteAllowed(conn: UiConnection, op: string): void {
  if (isUntrustedUiConnection(conn)) {
    throw protocolError('UNAUTHORIZED', `当前会话为非管理角色（untrusted），无权执行 ${op}`)
  }
}

export async function dispatchUiRequest(
  ctx: UiDispatchContext,
  conn: UiConnection,
  frame: UiRequestFrame,
): Promise<UiResBody<typeof frame.op>> {
  switch (frame.op) {
    case 'devices.subscribe': {
      ctx.updateSubscription(conn, frame.body.deviceIds)
      return { devices: ctx.visibleDevices(conn) }
    }
    case 'resume': {
      return handleResume(ctx, conn, frame)
    }
    case 'term.open': {
      assertUiWriteAllowed(conn, frame.op)
      const channel = await ctx.terminals.openTerminal(
        conn,
        frame.body.deviceId,
        frame.body.session,
        frame.body.cols,
        frame.body.rows,
      )
      return { channel }
    }
    case 'term.resize': {
      assertUiWriteAllowed(conn, frame.op)
      const channel = ctx.terminals.requireOwnedChannel(conn, frame.body.channel)
      if (!ctx.router.isOnline(channel.deviceId)) {
        throw protocolError('BROKER_DISCONNECTED', `device ${channel.deviceId} is not online`)
      }
      await ctx.router.request(channel.deviceId, 'term.resize', {
        channel: channel.id,
        cols: frame.body.cols,
        rows: frame.body.rows,
      })
      return {}
    }
    case 'term.close': {
      assertUiWriteAllowed(conn, frame.op)
      const channel = ctx.terminals.requireOwnedChannel(conn, frame.body.channel)
      ctx.terminals.closeChannel(channel, 'client_closed', false, true)
      return {}
    }
    case 'fs.watch': {
      assertUiWriteAllowed(conn, frame.op)
      const body = frame.body as unknown as { deviceId: string; path: string }
      const watchId = await ctx.subscriptions.openWatch(conn, body.deviceId, body.path)
      return { watchId }
    }
    case 'fs.unwatch': {
      assertUiWriteAllowed(conn, frame.op)
      const body = frame.body as unknown as { deviceId: string; watchId: string }
      ctx.subscriptions.releaseWatch(conn, watchKey(body.deviceId, body.watchId), true)
      return {}
    }
    case 'chat.subscribe': {
      assertUiWriteAllowed(conn, frame.op)
      const body = frame.body as unknown as {
        deviceId: string
        chatId: string
        fromSeq: number
      }
      if (!conn.features.has('chat.v2')) return {}
      const subscribed = await ctx.subscriptions.subscribeChat(
        conn,
        body.deviceId,
        body.chatId,
        body.fromSeq,
      )
      return {
        ...subscribed,
        summary: projectChatSummaryForConn(conn, subscribed.summary),
      } as UiResBody<'chat.subscribe'>
    }
    case 'chat.unsubscribe': {
      assertUiWriteAllowed(conn, frame.op)
      const body = frame.body as unknown as { deviceId: string; chatId: string }
      ctx.subscriptions.unsubscribeChat(conn, body.deviceId, body.chatId)
      return {}
    }
    case 'bot.rpc': {
      assertUiWriteAllowed(conn, frame.op)
      if (!hasBotV1(conn.features)) {
        throw protocolError('PROTOCOL_UNSUPPORTED', 'UI did not negotiate bot.v1 for bot.rpc')
      }
      const { botId, action, payload } = frame.body
      const bot = ctx.resolveBot?.(botId)
      if (bot === undefined || bot.archived === true) {
        throw protocolError('NOT_FOUND', `未找到活跃 Bot "${botId}"`)
      }
      const hostDeviceId = bot.hostDeviceId
      if (!ctx.router.isOnline(hostDeviceId)) {
        throw protocolError('BROKER_DISCONNECTED', `Bot "${bot.name}" 的宿主设备 (${hostDeviceId}) 当前离线`)
      }
      if (!ctx.router.hasFeature(hostDeviceId, 'bot.v1')) {
        throw protocolError('UNSUPPORTED_BY_DEVICE', `宿主设备 ${hostDeviceId} 尚未支持 bot.v1`)
      }
      const res = await ctx.router.request(hostDeviceId, 'bot.rpc', {
        botId,
        action,
        ...(payload !== undefined ? { payload } : {}),
      })
      if (action === 'proposals.approve') ctx.chatsChanged(hostDeviceId)
      return res
    }
    case 'bot.listSummaries': {
      if (!hasBotV1(conn.features)) {
        throw protocolError('PROTOCOL_UNSUPPORTED', 'UI did not negotiate bot.v1 for bot.listSummaries')
      }
      const bots = (ctx.listBots?.() ?? []).filter(b => b.archived !== true)
      const byHost = new Map<string, BotDefinition[]>()
      for (const bot of bots) {
        const list = byHost.get(bot.hostDeviceId) ?? []
        list.push(bot)
        byHost.set(bot.hostDeviceId, list)
      }
      const summaries: Record<string, HostAgentSummary> = {}
      const offlineBotIds: string[] = []
      await Promise.all(
        [...byHost.entries()].map(async ([hostId, hostBots]) => {
          if (!ctx.router.isOnline(hostId) || !ctx.router.hasFeature(hostId, 'bot.v1')) {
            for (const b of hostBots) offlineBotIds.push(b.id)
            return
          }
          try {
            const res = await ctx.router.request(hostId, 'bot.summaries', {})
            for (const [id, summary] of Object.entries(res.summaries)) {
              summaries[id] = summary
            }
          } catch (error) {
            ctx.logger.warn(`bot.summaries failed on ${hostId}: ${String(error)}`)
            for (const b of hostBots) offlineBotIds.push(b.id)
          }
        }),
      )
      return { summaries, offlineBotIds }
    }
    default: {
      return handleForwardedOp(ctx, conn, frame)
    }
  }
}

async function handleResume(
  ctx: UiDispatchContext,
  conn: UiConnection,
  frame: Extract<UiRequestFrame, { op: 'resume' }>,
): Promise<UiResBody<'resume'>> {
  ctx.updateSubscription(conn, frame.body.deviceIds)

  const untrusted = isUntrustedUiConnection(conn)
  const wantsWatches = frame.body.watches !== undefined
  const wantsChats = frame.body.chats !== undefined
  const watches: { deviceId: string; path: string; watchId: string }[] = []
  const failedWatches: { deviceId: string; path: string; error: ProtocolError }[] = []
  for (const watch of frame.body.watches ?? []) {
    if (conn.closed) break
    if (untrusted) {
      failedWatches.push({
        deviceId: watch.deviceId,
        path: watch.path,
        error: protocolError('UNAUTHORIZED', '当前会话为非管理角色（untrusted），无权执行 fs.watch'),
      })
      continue
    }
    try {
      const existing = ctx.subscriptions.findWatch(conn, watch.deviceId, watch.path)
      const watchId = existing ?? (await ctx.subscriptions.openWatch(conn, watch.deviceId, watch.path))
      watches.push({ deviceId: watch.deviceId, path: watch.path, watchId })
    } catch (error) {
      const err = asProtocolError(error)
      failedWatches.push({ deviceId: watch.deviceId, path: watch.path, error: err })
      ctx.logger.warn(`resume fs.watch failed for ${watch.deviceId}:${watch.path}: ${err.message}`)
    }
  }

  const chats: {
    deviceId: string
    chatId: string
    subscriptionId: string
    summary: BrokerResBody<'chat.subscribe'>['summary']
    replayTo: number
  }[] = []
  const failedChats: { deviceId: string; chatId: string; error: ProtocolError }[] = []
  for (const chat of frame.body.chats ?? []) {
    if (conn.closed) break
    if (untrusted) {
      failedChats.push({
        deviceId: chat.deviceId,
        chatId: chat.chatId,
        error: protocolError('UNAUTHORIZED', '当前会话为非管理角色（untrusted），无权执行 chat.subscribe'),
      })
      continue
    }
    if (!conn.features.has('chat.v2')) {
      failedChats.push({
        deviceId: chat.deviceId,
        chatId: chat.chatId,
        error: protocolError('PROTOCOL_UNSUPPORTED', 'UI did not negotiate chat.v2'),
      })
      continue
    }
    try {
      const response = await ctx.subscriptions.subscribeChat(
        conn,
        chat.deviceId,
        chat.chatId,
        chat.fromSeq,
      )
      chats.push({
        deviceId: chat.deviceId,
        chatId: chat.chatId,
        subscriptionId: response.subscriptionId,
        summary: projectChatSummaryForConn(conn, response.summary),
        replayTo: response.replayTo,
      })
    } catch (error) {
      const err = asProtocolError(error)
      failedChats.push({ deviceId: chat.deviceId, chatId: chat.chatId, error: err })
      ctx.logger.warn(`resume chat.subscribe failed for ${chat.deviceId}/${chat.chatId}: ${err.message}`)
    }
  }

  const terminals: { deviceId: string; session: string; channel: number }[] = []
  const failedTerminals: { deviceId: string; session: string; error: ProtocolError }[] = []
  for (const terminal of frame.body.terminals ?? []) {
    if (conn.closed) break
    if (untrusted) {
      failedTerminals.push({
        deviceId: terminal.deviceId,
        session: terminal.session,
        error: protocolError('UNAUTHORIZED', '当前会话为非管理角色（untrusted），无权执行 term.open'),
      })
      continue
    }
    try {
      const channel = await ctx.terminals.openTerminal(
        conn,
        terminal.deviceId,
        terminal.session,
        terminal.cols,
        terminal.rows,
      )
      terminals.push({ deviceId: terminal.deviceId, session: terminal.session, channel })
    } catch (error) {
      const err = asProtocolError(error)
      failedTerminals.push({ deviceId: terminal.deviceId, session: terminal.session, error: err })
      ctx.logger.warn(`resume term.open failed for ${terminal.deviceId}/${terminal.session}: ${err.message}`)
    }
  }

  const response: ResumeResponse = {
    devices: ctx.visibleDevices(conn),
    updates: ctx.listUpdates(frame.body.updateIds),
    terminals,
    ...(failedTerminals.length > 0 ? { failedTerminals } : {}),
    ...(wantsWatches ? { watches } : {}),
    ...(wantsWatches && failedWatches.length > 0 ? { failedWatches } : {}),
    ...(wantsChats ? { chats } : {}),
    ...(wantsChats && failedChats.length > 0 ? { failedChats } : {}),
  }
  return response as unknown as UiResBody<'resume'>
}

function assertForwardedOpFeatures(
  ctx: UiDispatchContext,
  conn: UiConnection,
  op: UiRequestFrame['op'],
  deviceId: string,
  body: Record<string, unknown>,
): void {
  if (isChatV3OnlyOp(op) || (op === 'chat.list' && 'includeArchived' in body)) {
    if (!conn.features.has('chat.v3')) {
      throw protocolError('PROTOCOL_UNSUPPORTED', `UI did not negotiate chat.v3 for ${op}`)
    }
    if (ctx.router.isOnline(deviceId) && !ctx.router.hasFeature(deviceId, 'chat.v3')) {
      throw protocolError(
        'UNSUPPORTED_BY_DEVICE',
        `device ${deviceId} does not support chat.v3 (broker too old)`,
      )
    }
  }
  if (isTasksV1OnlyOp(op) || (op === 'git.diffBase' && isTasksV1DiffBaseBody(body))) {
    if (!hasTasksV1(conn.features)) {
      throw protocolError('PROTOCOL_UNSUPPORTED', `UI did not negotiate tasks.v1 for ${op}`)
    }
    if (
      ctx.router.isOnline(deviceId) &&
      (!ctx.router.hasFeature(deviceId, 'tasks.v1') || !ctx.router.hasFeature(deviceId, 'chat.v3'))
    ) {
      throw protocolError(
        'UNSUPPORTED_BY_DEVICE',
        `device ${deviceId} does not support tasks.v1 (broker too old)`,
      )
    }
  }
  if (isTasksV2OnlyOp(op)) {
    if (!hasTasksV2(conn.features)) {
      throw protocolError('PROTOCOL_UNSUPPORTED', `UI did not negotiate tasks.v2 for ${op}`)
    }
    if (
      ctx.router.isOnline(deviceId) &&
      (!ctx.router.hasFeature(deviceId, 'tasks.v2') ||
        !ctx.router.hasFeature(deviceId, 'tasks.v1') ||
        !ctx.router.hasFeature(deviceId, 'chat.v3'))
    ) {
      throw protocolError(
        'UNSUPPORTED_BY_DEVICE',
        `device ${deviceId} does not support tasks.v2 (broker too old)`,
      )
    }
  }
  if (isScmV1OnlyOp(op)) {
    if (!hasScmV1(conn.features)) {
      throw protocolError('PROTOCOL_UNSUPPORTED', `UI did not negotiate scm.v1 for ${op}`)
    }
    if (ctx.router.isOnline(deviceId) && !ctx.router.hasFeature(deviceId, 'scm.v1')) {
      throw protocolError(
        'UNSUPPORTED_BY_DEVICE',
        `device ${deviceId} does not support scm.v1 (broker too old)`,
      )
    }
  }
  if (isHostAgentV1OnlyOp(op)) {
    if (!hasHostAgentV1(conn.features)) {
      throw protocolError('PROTOCOL_UNSUPPORTED', `UI did not negotiate hostAgent.v1 for ${op}`)
    }
    if (
      ctx.router.isOnline(deviceId) &&
      (!ctx.router.hasFeature(deviceId, 'hostAgent.v1') ||
        !ctx.router.hasFeature(deviceId, 'tasks.v1') ||
        !ctx.router.hasFeature(deviceId, 'chat.v3'))
    ) {
      throw protocolError(
        'UNSUPPORTED_BY_DEVICE',
        `device ${deviceId} does not support hostAgent.v1 (broker too old)`,
      )
    }
    if (op === 'hostAgent.retry' && !hasHostAgentRetryV1(conn.features)) {
      throw protocolError('PROTOCOL_UNSUPPORTED', `UI did not negotiate hostAgent.retry.v1 for ${op}`)
    }
    if (op === 'hostAgent.retry' && ctx.router.isOnline(deviceId) && !ctx.router.hasFeature(deviceId, 'hostAgent.retry.v1')) {
      throw protocolError(
        'UNSUPPORTED_BY_DEVICE',
        `device ${deviceId} does not support hostAgent.retry.v1 (broker too old)`,
      )
    }
  }
  if (isHostAgentQueueV1Request(op, body)) {
    if (!hasHostAgentQueueV1(conn.features)) {
      throw protocolError('PROTOCOL_UNSUPPORTED', `UI did not negotiate hostAgent.queue.v1 for ${op}`)
    }
    if (
      ctx.router.isOnline(deviceId) &&
      !ctx.router.hasFeature(deviceId, 'hostAgent.queue.v1')
    ) {
      throw protocolError(
        'UNSUPPORTED_BY_DEVICE',
        `device ${deviceId} does not support hostAgent.queue.v1 (broker too old)`,
      )
    }
  }
  if (
    (op === 'chat.create' || op === 'task.create') &&
    isSystemEngine((body as { engine?: string }).engine ?? '')
  ) {
    if (!hasEnginesV2(conn.features)) {
      throw protocolError('PROTOCOL_UNSUPPORTED', 'UI did not negotiate engines.v2')
    }
    if (ctx.router.isOnline(deviceId) && !ctx.router.hasEnginesV2(deviceId)) {
      throw protocolError(
        'UNSUPPORTED_BY_DEVICE',
        `device ${deviceId} does not support system engines (broker too old)`,
      )
    }
  }
  if (
    op === 'chat.send' &&
    (hasImageAttachment((body as { attachments?: ChatAttachment[] }).attachments) ||
      hasImageAttachment(
        (body as { input?: { attachments?: ChatAttachment[] } }).input?.attachments,
      )) &&
    ctx.router.isOnline(deviceId) &&
    !ctx.router.hasFeature(deviceId, 'chat.images.v1')
  ) {
    throw protocolError(
      'UNSUPPORTED_BY_DEVICE',
      `device ${deviceId} does not support image attachments (broker too old)`,
    )
  }
  if (
    op === 'task.create' &&
    hasImageAttachment(
      (body as { initialInput?: { attachments?: ChatAttachment[] } }).initialInput?.attachments,
    ) &&
    ctx.router.isOnline(deviceId) &&
    !ctx.router.hasFeature(deviceId, 'chat.images.v1')
  ) {
    throw protocolError(
      'UNSUPPORTED_BY_DEVICE',
      `device ${deviceId} does not support image attachments (broker too old)`,
    )
  }
}

async function handleForwardedOp(
  ctx: UiDispatchContext,
  conn: UiConnection,
  frame: UiRequestFrame,
): Promise<UiResBody<typeof frame.op>> {
  assertUiWriteAllowed(conn, frame.op)
  if (capabilityForOp(frame.op) === undefined) {
    throw protocolError('BAD_REQUEST', `ui op ${frame.op} is not implemented yet`)
  }
  const { deviceId, ...body } = frame.body as unknown as {
    deviceId: string
    [field: string]: unknown
  }
  assertForwardedOpFeatures(ctx, conn, frame.op, deviceId, body)

  const result = await ctx.forwardOp(conn, deviceId, frame.op as BrokerReqOp, body)
  if (
    frame.op === 'chat.create' ||
    frame.op === 'chat.close' ||
    frame.op === 'chat.setMode' ||
    frame.op === 'chat.rename' ||
    frame.op === 'chat.archive' ||
    frame.op === 'chat.fork' ||
    frame.op === 'chat.stopTask' ||
    frame.op === 'task.create' ||
    frame.op === 'hostAgent.proposals.approve' ||
    frame.op === 'scm.prCreate' ||
    frame.op === 'task.deliveryUpdate' ||
    frame.op === 'mission.control' ||
    (frame.op === 'task.mergeLocal' && (result as { merged?: boolean }).merged === true) ||
    (frame.op === 'task.applyCopy' && (result as { applied?: boolean }).applied === true) ||
    (frame.op === 'task.archive' && (result as { archived?: boolean }).archived === true)
  ) {
    ctx.chatsChanged(deviceId)
  }
  if (frame.op === 'chat.list') {
    let listResult = result as BrokerResBody<'chat.list'>
    if (!hasEnginesV2(conn.features)) {
      listResult = projectChatListResponseWithoutSystemEngines(listResult)
    }
    listResult = {
      ...listResult,
      chats: listResult.chats.map(summary => projectChatSummaryForConn(conn, summary)),
    }
    return listResult as UiResBody<typeof frame.op>
  }
  if (frame.op === 'chat.history') {
    const historyResult = result as BrokerResBody<'chat.history'>
    if (!hasChatLazyV1(conn.features) || !conn.features.has('chat.images.v1')) {
      return {
        ...historyResult,
        events: historyResult.events.map(entry => ({
          seq: entry.seq,
          event: chatEventFor(conn, entry),
        })),
      } as UiResBody<typeof frame.op>
    }
    return historyResult as UiResBody<typeof frame.op>
  }
  if (frame.op === 'chat.childHistory') {
    const childResult = result as BrokerResBody<'chat.childHistory'>
    if (childResult.events === undefined) return childResult as UiResBody<typeof frame.op>
    if (!hasChatChildEventsV1(conn.features)) {
      const { events: _events, ...rest } = childResult
      return rest as UiResBody<typeof frame.op>
    }
    if (!hasChatLazyV1(conn.features) || !conn.features.has('chat.images.v1')) {
      return {
        ...childResult,
        events: childResult.events.map((event, index) =>
          chatEventFor(conn, { seq: index + 1, event }),
        ),
      } as UiResBody<typeof frame.op>
    }
    return childResult as UiResBody<typeof frame.op>
  }
  let projected: unknown = result
  if (
    (frame.op === 'hostAgent.get' || frame.op === 'hostAgent.subscribe') &&
    !hasHostAgentV2(conn.features)
  ) {
    projected = projectHostAgentRpcResultWithoutV2(frame.op, projected)
  }
  if (
    (frame.op === 'hostAgent.get' || frame.op === 'hostAgent.subscribe') &&
    !hasHostAgentProjectVcsV1(conn.features)
  ) {
    projected = projectHostAgentRpcResultWithoutProjectVcsV1(frame.op, projected)
  }
  if (
    (frame.op === 'hostAgent.get' || frame.op === 'hostAgent.subscribe') &&
    !hasHostAgentRemoteV1(conn.features)
  ) {
    projected = projectHostAgentRpcResultWithoutRemoteV1(frame.op, projected)
  }
  if (frame.op === 'hostAgent.subscribe' && !hasHostAgentQueueV1(conn.features)) {
    projected = stripHostAgentSubscribeQueue(projected as { queue?: unknown })
  }
  return projected as UiResBody<typeof frame.op>
}
