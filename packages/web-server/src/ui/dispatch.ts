import {
  hasBotV1,
  hasEnginesV2,
  hasGenericAttachment,
  hasImageAttachment,
  hasScmV1,
  hasTasksV1,
  hasTasksV2,
  isChatV3OnlyOp,
  isScmV1OnlyOp,
  isTasksV1DiffBaseBody,
  isTasksV1OnlyOp,
  isTasksV2OnlyOp,
  protocolError,
  type BotDefinition,
  type BrokerReqOp,
  type BrokerResBody,
  type ChatAttachment,
  type DeviceSummary,
  type EngineName,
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
  isReadOnlyUiConnection,
  watchKey,
  type UiConnection,
} from './types.js'

export interface UiDispatchContext {
  router: PeerRouter
  listUpdates: (ids?: readonly string[]) => UpdateRecord[]
  resolveBot?: (botId: string) => BotDefinition | undefined
  listBots?: () => BotDefinition[]
  setBotDefaultEngine?: (botId: string, defaultEngine: EngineName | null) => Promise<BotDefinition>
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

function assertUiWriteAllowed(conn: UiConnection, op: string): void {
  if (isReadOnlyUiConnection(conn)) {
    throw protocolError('UNAUTHORIZED', `当前节点不是活跃入域成员，无权执行 ${op}`)
  }
}

/** 首连/前台探活（`devices.subscribe`）与断线重连（`resume`）后，向已协商 `bot.v1` 的连接补推权威 Bot 列表。 */
export function shouldPushBotsSnapshot(op: UiRequestFrame['op'], conn: UiConnection): boolean {
  return (op === 'devices.subscribe' || op === 'resume') && hasBotV1(conn.features)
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
      if (!conn.features.has('chat.v2')) {
        throw protocolError('PROTOCOL_UNSUPPORTED', 'UI did not negotiate chat.v2 for chat.subscribe')
      }
      const subscribed = await ctx.subscriptions.subscribeChat(
        conn,
        body.deviceId,
        body.chatId,
        body.fromSeq,
      )
      return subscribed as UiResBody<'chat.subscribe'>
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
      if (action === 'unsubscribe') {
        if (
          bot === undefined ||
          bot.archived === true ||
          !ctx.router.isOnline(bot.hostDeviceId) ||
          !ctx.router.hasFeature(bot.hostDeviceId, 'bot.v1')
        ) {
          ctx.subscriptions.releaseBotLocal(conn, botId)
          return {}
        }
        return ctx.subscriptions.unsubscribeBot(conn, bot.hostDeviceId, botId, payload)
      }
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
      if (action === 'subscribe') {
        return ctx.subscriptions.subscribeBot(conn, hostDeviceId, botId, payload)
      }
      return ctx.router.request(hostDeviceId, 'bot.rpc', {
        botId,
        action,
        ...(payload !== undefined ? { payload } : {}),
      })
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
    case 'bot.setDefaultEngine': {
      assertUiWriteAllowed(conn, frame.op)
      if (!hasBotV1(conn.features)) {
        throw protocolError('PROTOCOL_UNSUPPORTED', 'UI did not negotiate bot.v1 for bot.setDefaultEngine')
      }
      if (ctx.setBotDefaultEngine === undefined) {
        throw protocolError('UNSUPPORTED_BY_DEVICE', 'bot.setDefaultEngine is unavailable on this node')
      }
      const bot = await ctx.setBotDefaultEngine(frame.body.botId, frame.body.defaultEngine)
      return { bot }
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

  const readOnly = isReadOnlyUiConnection(conn)
  const wantsWatches = frame.body.watches !== undefined
  const wantsChats = frame.body.chats !== undefined
  const watches: { deviceId: string; path: string; watchId: string }[] = []
  const failedWatches: { deviceId: string; path: string; error: ProtocolError }[] = []
  for (const watch of frame.body.watches ?? []) {
    if (conn.closed) break
    if (readOnly) {
      failedWatches.push({
        deviceId: watch.deviceId,
        path: watch.path,
        error: protocolError('UNAUTHORIZED', '当前节点不是活跃入域成员，无权执行 fs.watch'),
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
    if (readOnly) {
      failedChats.push({
        deviceId: chat.deviceId,
        chatId: chat.chatId,
        error: protocolError('UNAUTHORIZED', '当前节点不是活跃入域成员，无权执行 chat.subscribe'),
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
        summary: response.summary,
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
    if (readOnly) {
      failedTerminals.push({
        deviceId: terminal.deviceId,
        session: terminal.session,
        error: protocolError('UNAUTHORIZED', '当前节点不是活跃入域成员，无权执行 term.open'),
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
  if (
    (op === 'chat.create' || op === 'task.create') &&
    (body as { engine?: string }).engine === 'agy'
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
  if (
    op === 'chat.send' &&
    (hasGenericAttachment((body as { attachments?: ChatAttachment[] }).attachments) ||
      hasGenericAttachment(
        (body as { input?: { attachments?: ChatAttachment[] } }).input?.attachments,
      )) &&
    ctx.router.isOnline(deviceId) &&
    !ctx.router.hasFeature(deviceId, 'chat.attachments.v1')
  ) {
    throw protocolError(
      'UNSUPPORTED_BY_DEVICE',
      `device ${deviceId} does not support file attachments (broker too old)`,
    )
  }
  if (
    op === 'task.create' &&
    hasGenericAttachment(
      (body as { initialInput?: { attachments?: ChatAttachment[] } }).initialInput?.attachments,
    ) &&
    ctx.router.isOnline(deviceId) &&
    !ctx.router.hasFeature(deviceId, 'chat.attachments.v1')
  ) {
    throw protocolError(
      'UNSUPPORTED_BY_DEVICE',
      `device ${deviceId} does not support file attachments (broker too old)`,
    )
  }
}

async function handleForwardedOp(
  ctx: UiDispatchContext,
  conn: UiConnection,
  frame: UiRequestFrame,
): Promise<UiResBody<typeof frame.op>> {
  assertUiWriteAllowed(conn, frame.op)
  if (frame.op.startsWith('hostAgent.') && !frame.op.startsWith('hostAgent.memory.')) {
    throw protocolError(
      'PROTOCOL_UNSUPPORTED',
      `${frame.op} 已随单机 Host Agent 退场，请改用 bot.rpc 访问 bot:starhive 或 Scenario Bot`,
    )
  }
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
    frame.op === 'chat.muteStall' ||
    frame.op === 'chat.restartEngine' ||
    frame.op === 'task.create' ||
    frame.op === 'task.setIntent' ||
    frame.op === 'task.setRecyclePolicy' ||
    frame.op === 'task.executeStagingDrafts' ||
    frame.op === 'scm.prCreate' ||
    frame.op === 'task.deliveryUpdate' ||
    frame.op === 'mission.create' ||
    frame.op === 'mission.control' ||
    frame.op === 'mission.updateStages' ||
    (frame.op === 'task.mergeLocal' && (result as { merged?: boolean }).merged === true) ||
    (frame.op === 'task.applyCopy' && (result as { applied?: boolean }).applied === true) ||
    (frame.op === 'task.archive' && (result as { archived?: boolean }).archived === true) ||
    (frame.op === 'task.reopen' && (result as { reopened?: boolean }).reopened === true) ||
    (frame.op === 'task.promoteWorkspace' && (result as { promoted?: boolean }).promoted === true)
  ) {
    ctx.chatsChanged(deviceId)
  }
  return result as UiResBody<typeof frame.op>
}
