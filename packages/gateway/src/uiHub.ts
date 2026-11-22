import { randomUUID } from 'node:crypto'

import type { RawData, WebSocket } from 'ws'

import {
  decodeTerminalFrame,
  downgradeChatEventImages,
  encodeTerminalFrame,
  hasEnginesV2,
  hasImageAttachment,
  isSystemEngine,
  isUiOpFrom,
  MAX_WS_BUFFERED_BYTES,
  parseUiFrame,
  projectChatFrameToV2,
  projectChatListResponseWithoutSystemEngines,
  projectChatSummaryToV2,
  projectDeviceSummaryWithoutSystemEngines,
  projectLegacyDeviceStatusBody,
  projectLegacyDeviceSummary,
  projectUiEnginesStatusBodyWithoutSystemEngines,
  protocolError,
  type BrokerEvtBody,
  type BrokerReqBody,
  type BrokerReqOp,
  type BrokerResBody,
  type ChatAttachment,
  type ChatStreamEvent,
  type DeviceCap,
  type DeviceSummary,
  type EngineStatusMap,
  type FrameId,
  type Project,
  type ProtocolError,
  type ResumeResponse,
  type TermClosedReason,
  type UiEvtBody,
  type UiEvtOp,
  type UiRequestFrame,
  type UiResBody,
  type UpdateRecord,
} from '@starhive/protocol'

import type { BrokerHub } from './brokerHub.js'
import type { BrokerConfig } from './config.js'
import { asProtocolError, type Logger } from './types.js'

const WS_OPEN = 1

/**
 * 按每个 Web 连接投影 chat.event（V1）：
 * - 未协商 chat.v3：projectChatFrameToV2 去掉 v3 字段，不支持的事件投影成同 seq 的 gap；
 * - 已协商：原样。
 * 之后再按 chat.images.v1 降级图片附件。投影产出新对象，不改 broker 广播对象。
 */
function chatEventFor(
  conn: { features: ReadonlySet<string> },
  frame: { seq: number; event: ChatStreamEvent; subscriptionId?: string },
): ChatStreamEvent {
  const event = conn.features.has('chat.v3')
    ? frame.event
    : projectChatFrameToV2({
        seq: frame.seq,
        event: frame.event,
        ...(frame.subscriptionId === undefined ? {} : { subscriptionId: frame.subscriptionId }),
      }).event
  return conn.features.has('chat.images.v1') ? event : downgradeChatEventImages(event)
}

export interface UiHubDeps {
  brokerHub: BrokerHub
  getConfig: () => BrokerConfig
  /** resume 时回填升级记录；ids 省略表示最近的记录。 */
  listUpdates: (ids?: string[]) => UpdateRecord[]
  logger: Logger
}

interface UiConnection {
  ws: WebSocket
  closed: boolean
  subscribedAll: boolean
  /** WS 升级查询参数协商出的 feature 集合；未协商为空。 */
  features: ReadonlySet<string>
  devices: Set<string>
  channels: Set<number>
  /** 本连接持有的 fs.watch，key = watchKey(deviceId, watchId)。 */
  watches: Map<string, WatchedFile>
  /** 本连接订阅的对话，key = chatKey(deviceId, chatId)。 */
  chats: Set<string>
  /** 本连接为每个对话分配的 subscriptionId（定向回放帧路由用）。 */
  chatSubscriptionIds: Map<string, Set<string>>
  /** 因背压被截断过的 exec，避免重复推送 truncated 标记。 */
  truncatedExecs: Set<string>
}

interface WatchedFile {
  deviceId: string
  watchId: string
  path: string
}

/** gateway 侧的 watch 登记：同一 watchId 可被多个 UI 连接引用，归零时向 broker 释放。 */
interface WatchEntry extends WatchedFile {
  owners: Set<UiConnection>
}

interface TerminalChannel {
  id: number
  deviceId: string
  session: string
  gen: number
  owner: UiConnection
}

function rawDataToBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data))
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}

function execTruncationKey(deviceId: string, execId: string): string {
  return `${deviceId}\u0000${execId}`
}

function watchKey(deviceId: string, watchId: string): string {
  return `${deviceId}\u0000${watchId}`
}

function chatKey(deviceId: string, chatId: string): string {
  return `${deviceId}\u0000${chatId}`
}

/** fs.* / git.* / chat.* 的转发前置能力。 */
function capabilityForOp(op: string): DeviceCap | undefined {
  if (op.startsWith('fs.')) return 'fs'
  if (op.startsWith('git.')) return 'git'
  if (op.startsWith('chat.')) return 'chat'
  return undefined
}

const UI_CHAT_V3_ONLY_OPS = new Set([
  'chat.catalog',
  'chat.blobGet',
  'chat.answer',
  'chat.setModel',
  'chat.queueEdit',
  'chat.fork',
  'chat.rewindFiles',
  'chat.revert',
  'chat.compact',
  'chat.rename',
  'chat.archive',
  'chat.mcp',
  'chat.export',
  'chat.diff',
  'chat.childHistory',
  'chat.history',
])

/**
 * 浏览器实时通道。
 *
 * channel 由 gateway 分配并登记归属（ui 连接 + 设备 + 会话 + connGen）；
 * 每帧校验归属，不匹配即丢弃并关闭该 channel。
 */
export class UiHub {
  private readonly deps: UiHubDeps
  private readonly connections = new Set<UiConnection>()
  private readonly channels = new Map<number, TerminalChannel>()
  private readonly watches = new Map<string, WatchEntry>()
  private readonly chatSubscriptions = new Map<string, Set<UiConnection>>()
  /** subscriptionId → 发起该订阅的窗口连接；用于定向回放帧路由。 */
  private readonly subscriptionOwners = new Map<string, UiConnection>()
  private nextChannel = 0
  private closing = false

  constructor(deps: UiHubDeps) {
    this.deps = deps
  }

  attach(ws: WebSocket, features: readonly string[] = []): void {
    const conn: UiConnection = {
      ws,
      closed: false,
      subscribedAll: true,
      features: new Set(features),
      devices: new Set(),
      channels: new Set(),
      watches: new Map(),
      chats: new Set(),
      chatSubscriptionIds: new Map(),
      truncatedExecs: new Set(),
    }
    this.connections.add(conn)

    ws.on('message', (data, isBinary) => {
      if (conn.closed) return
      if (isBinary) this.handleBinary(conn, rawDataToBytes(data))
      else this.handleText(conn, data.toString())
    })
    ws.on('close', () => this.dropConnection(conn))
    ws.on('error', error => {
      this.deps.logger.warn(`ui ws error: ${String(error)}`)
    })
  }

  deviceStatus(device: DeviceSummary): void {
    for (const conn of this.connections) {
      if (!this.subscribes(conn, device.deviceId)) continue
      // 未协商 engines.v1 的旧 Web 不认识 engines 字段，投影成旧形状；
      // 未协商 engines.v2 的 Web 不认识系统引擎 agy（A4）。
      const body = !conn.features.has('engines.v1')
        ? projectLegacyDeviceStatusBody({ device })
        : hasEnginesV2(conn.features)
          ? { device }
          : { device: projectDeviceSummaryWithoutSystemEngines(device) }
      this.sendEvent(conn, 'device.status', body)
    }
  }

  /** 对话列表有变化（新建/关闭/模式或标题改变），仅发给协商 chat.v2 的窗口。 */
  chatsChanged(deviceId: string): void {
    for (const conn of this.connections) {
      if (!conn.features.has('chat.v2')) continue
      if (!this.subscribes(conn, deviceId)) continue
      this.sendEvent(conn, 'chats.changed', { deviceId })
    }
  }

  /** 引擎安装状态变化，仅发给协商 engines.v1 的窗口。 */
  enginesStatus(deviceId: string, engines: EngineStatusMap): void {
    for (const conn of this.connections) {
      if (!conn.features.has('engines.v1')) continue
      if (!this.subscribes(conn, deviceId)) continue
      const body = hasEnginesV2(conn.features)
        ? { deviceId, engines }
        : projectUiEnginesStatusBodyWithoutSystemEngines({ deviceId, engines })
      this.sendEvent(conn, 'engines.status', body)
    }
  }

  /** Agent 配置 rev 变化，仅发给协商 agentConfig.v1 的窗口。 */
  agentConfigChanged(rev: number): void {
    for (const conn of this.connections) {
      if (!conn.features.has('agentConfig.v1')) continue
      this.sendEvent(conn, 'agentConfig.changed', { rev })
    }
  }

  /** 单台设备的 Agent 配置应用进度，仅发给协商 agentConfig.v1 的窗口。 */
  agentConfigDeviceStatus(body: UiEvtBody<'agentConfig.deviceStatus'>): void {
    for (const conn of this.connections) {
      if (!conn.features.has('agentConfig.v1')) continue
      this.sendEvent(conn, 'agentConfig.deviceStatus', body)
    }
  }

  /** 当前打开的终端 channel 数（诊断/测试用）。 */
  channelCount(): number {
    return this.channels.size
  }

  hasChannel(channel: number): boolean {
    return this.channels.has(channel)
  }

  /** 升级状态变化：广播给所有浏览器连接（updates 不按设备订阅过滤）。 */
  updateStatus(update: UpdateRecord): void {
    for (const conn of this.connections) {
      this.sendEvent(conn, 'update.status', { update })
    }
  }

  /** 设备被移除：推 `device.removed`，浏览器据此清理侧栏与相关标签。 */
  deviceRemoved(deviceId: string): void {
    for (const conn of this.connections) {
      this.sendEvent(conn, 'device.removed', { deviceId })
    }
  }

  /** 项目列表变化：广播全量列表给所有浏览器连接（多窗口同步）。 */
  projectsChanged(projects: Project[]): void {
    for (const conn of this.connections) {
      this.sendEvent(conn, 'projects', { projects })
    }
  }

  execOutput(deviceId: string, body: BrokerEvtBody<'exec.output'>): void {
    const limit = this.maxBufferedBytes()
    for (const conn of this.connections) {
      if (!this.subscribes(conn, deviceId)) continue
      const key = execTruncationKey(deviceId, body.execId)

      if (conn.ws.bufferedAmount > limit) {
        if (conn.truncatedExecs.has(key)) continue
        conn.truncatedExecs.add(key)
        this.sendEvent(conn, 'exec.output', {
          deviceId,
          execId: body.execId,
          stream: body.stream,
          data: '',
          truncated: true,
        })
        continue
      }

      conn.truncatedExecs.delete(key)
      const event: UiEvtBody<'exec.output'> = {
        deviceId,
        execId: body.execId,
        stream: body.stream,
        data: body.data,
      }
      if (body.truncated === true) event.truncated = true
      this.sendEvent(conn, 'exec.output', event)
    }
  }

  execExit(deviceId: string, body: BrokerEvtBody<'exec.exit'>): void {
    for (const conn of this.connections) {
      if (!this.subscribes(conn, deviceId)) continue
      conn.truncatedExecs.delete(execTruncationKey(deviceId, body.execId))
      this.sendEvent(conn, 'exec.exit', {
        deviceId,
        execId: body.execId,
        code: body.code,
        signal: body.signal,
        reason: body.reason,
      })
    }
  }

  /** broker 推送 fs.changed：只发给持有该 watchId 的 UI 连接，并补上 deviceId。 */
  fsChanged(deviceId: string, body: BrokerEvtBody<'fs.changed'>): void {
    const key = watchKey(deviceId, body.watchId)
    for (const conn of this.connections) {
      if (!conn.watches.has(key)) continue
      this.sendEvent(conn, 'fs.changed', {
        deviceId,
        watchId: body.watchId,
        path: body.path,
        kind: body.kind,
      })
    }
  }

  /** broker 推送 chat.event：
   * - 带 subscriptionId：只发给发起该订阅的窗口（定向回放帧）。
   * - 不带：实时帧，广播给所有订阅者。
   * 未协商 chat.v2 的连接一律不接收。
   */
  chatEvent(deviceId: string, body: BrokerEvtBody<'chat.event'>): void {
    const key = chatKey(deviceId, body.chatId)
    if (body.subscriptionId !== undefined) {
      const owner = this.subscriptionOwners.get(body.subscriptionId)
      if (owner === undefined || owner.closed) return
      if (!owner.features.has('chat.v2') || !owner.chats.has(key)) return
      this.sendEvent(owner, 'chat.event', {
        deviceId,
        chatId: body.chatId,
        seq: body.seq,
        event: chatEventFor(owner, {
          seq: body.seq,
          event: body.event,
          subscriptionId: body.subscriptionId,
        }),
        subscriptionId: body.subscriptionId,
      })
      return
    }
    for (const conn of this.connections) {
      if (!conn.features.has('chat.v2')) continue
      if (!conn.chats.has(key)) continue
      this.sendEvent(conn, 'chat.event', {
        deviceId,
        chatId: body.chatId,
        seq: body.seq,
        event: chatEventFor(conn, { seq: body.seq, event: body.event }),
      })
    }
  }

  /** broker 主动发 term.closed：关闭对应 channel 并通知浏览器。 */
  termClosed(deviceId: string, channel: number, reason: TermClosedReason, gen: number): void {
    const existing = this.channels.get(channel)
    if (existing === undefined) return
    if (existing.deviceId !== deviceId || existing.gen !== gen) return
    this.closeChannel(existing, reason, true, false)
  }

  /** broker 的二进制帧转发给 channel 所属浏览器；归属/gen 不匹配则丢弃。 */
  terminalData(deviceId: string, channel: number, payload: Uint8Array, gen: number): void {
    const existing = this.channels.get(channel)
    if (existing === undefined) {
      this.deps.logger.warn(`dropping broker terminal frame for unknown channel ${channel}`)
      return
    }
    if (existing.deviceId !== deviceId || existing.gen !== gen) {
      this.deps.logger.warn(`dropping broker terminal frame for mismatched channel ${channel}`)
      this.closeChannel(existing, 'error', true, false)
      return
    }
    const owner = existing.owner
    if (owner.closed || owner.ws.readyState !== WS_OPEN) {
      this.closeChannel(existing, 'client_closed', false, false)
      return
    }
    if (owner.ws.bufferedAmount > this.maxBufferedBytes()) {
      this.closeChannel(existing, 'slow_consumer', true, true)
      return
    }
    try {
      owner.ws.send(encodeTerminalFrame(channel, payload))
    } catch (error) {
      this.deps.logger.warn(`failed to forward terminal frame on channel ${channel}: ${String(error)}`)
      this.closeChannel(existing, 'error', true, true)
    }
  }

  /** broker 断线：该 gen 下所有 channel 以 broker_offline 关闭，并清理该设备的 watch/chat 订阅。 */
  brokerDisconnected(deviceId: string, gen: number): void {
    for (const channel of [...this.channels.values()]) {
      if (channel.deviceId !== deviceId || channel.gen !== gen) continue
      this.closeChannel(channel, 'broker_offline', true, false)
    }
    // 订阅与回放屏障绑定 broker 连接代际：换代或下线后 gateway 侧一律清理，
    // 由窗口用自己「已连续应用」的 seq 通过 resume.chats 重新订阅（gateway 不保存游标）。
    this.dropDeviceChatSubscriptions(deviceId)
    // 同设备已有新一代在线连接（旧连接被顶替）时，保留新代际刚登记的 fs.watch。
    if (this.deps.brokerHub.currentGen(deviceId) === undefined) {
      this.dropDeviceWatches(deviceId)
    }
  }

  close(): void {
    this.closing = true
    for (const conn of this.connections) {
      conn.closed = true
      try {
        conn.ws.close(1001, 'gateway_shutdown')
      } catch {
        // 已关闭的连接无需处理。
      }
    }
    this.connections.clear()
    this.channels.clear()
    this.watches.clear()
    this.chatSubscriptions.clear()
  }

  private handleText(conn: UiConnection, text: string): void {
    const parsed = parseUiFrame(text)
    if (!parsed.ok) {
      this.deps.logger.warn(`bad ui frame: ${parsed.error.message}`)
      conn.ws.close(1002, 'BAD_REQUEST')
      return
    }
    const frame = parsed.frame
    if (frame.t !== 'req') {
      this.deps.logger.warn(`browser sent ${frame.t} frame; closing connection`)
      conn.ws.close(1002, 'BAD_REQUEST')
      return
    }
    if (!isUiOpFrom(frame.op, 'browser')) {
      this.sendResponse(conn, frame.id, {
        ok: false,
        error: protocolError('BAD_REQUEST', `op ${frame.op} is not initiated by browser`),
      })
      return
    }
    void this.handleRequest(conn, frame)
  }

  private async handleRequest(conn: UiConnection, frame: UiRequestFrame): Promise<void> {
    try {
      const body = await this.dispatch(conn, frame)
      this.sendResponse(conn, frame.id, { ok: true, body })
    } catch (error) {
      this.sendResponse(conn, frame.id, { ok: false, error: asProtocolError(error) })
    }
  }

  private async dispatch(conn: UiConnection, frame: UiRequestFrame): Promise<UiResBody<typeof frame.op>> {
    switch (frame.op) {
      case 'devices.subscribe': {
        this.updateSubscription(conn, frame.body.deviceIds)
        return { devices: this.visibleDevices(conn) }
      }
      case 'resume': {
        this.updateSubscription(conn, frame.body.deviceIds)
        const terminals: { deviceId: string; session: string; channel: number }[] = []
        const failedTerminals: {
          deviceId: string
          session: string
          error: ProtocolError
        }[] = []
        for (const terminal of frame.body.terminals ?? []) {
          try {
            const channel = await this.openTerminal(
              conn,
              terminal.deviceId,
              terminal.session,
              terminal.cols,
              terminal.rows,
            )
            terminals.push({
              deviceId: terminal.deviceId,
              session: terminal.session,
              channel,
            })
          } catch (error) {
            const protocolError = asProtocolError(error)
            failedTerminals.push({
              deviceId: terminal.deviceId,
              session: terminal.session,
              error: protocolError,
            })
            this.deps.logger.warn(
              `resume term.open failed for ${terminal.deviceId}/${terminal.session}: ${protocolError.message}`,
            )
          }
        }

        // 旧 Web 不发送 watches/chats：响应也必须不带这些字段（旧 strict schema）。
        const wantsWatches = frame.body.watches !== undefined
        const wantsChats = frame.body.chats !== undefined
        const watches: { deviceId: string; path: string; watchId: string }[] = []
        const failedWatches: {
          deviceId: string
          path: string
          error: ProtocolError
        }[] = []
        for (const watch of frame.body.watches ?? []) {
          try {
            const existing = this.findWatch(conn, watch.deviceId, watch.path)
            const watchId =
              existing ?? (await this.openWatch(conn, watch.deviceId, watch.path))
            watches.push({ deviceId: watch.deviceId, path: watch.path, watchId })
          } catch (error) {
            const protocolError = asProtocolError(error)
            failedWatches.push({
              deviceId: watch.deviceId,
              path: watch.path,
              error: protocolError,
            })
            this.deps.logger.warn(
              `resume fs.watch failed for ${watch.deviceId}:${watch.path}: ${protocolError.message}`,
            )
          }
        }

        const chats: {
          deviceId: string
          chatId: string
          subscriptionId: string
          summary: BrokerResBody<'chat.subscribe'>['summary']
          replayTo: number
        }[] = []
        const failedChats: {
          deviceId: string
          chatId: string
          error: ProtocolError
        }[] = []
        for (const chat of frame.body.chats ?? []) {
          if (!conn.features.has('chat.v2')) {
            failedChats.push({
              deviceId: chat.deviceId,
              chatId: chat.chatId,
              error: protocolError('PROTOCOL_UNSUPPORTED', 'UI did not negotiate chat.v2'),
            })
            continue
          }
          try {
            const response = await this.subscribeChat(
              conn,
              chat.deviceId,
              chat.chatId,
              chat.fromSeq,
            )
            chats.push({
              deviceId: chat.deviceId,
              chatId: chat.chatId,
              subscriptionId: response.subscriptionId,
              summary: conn.features.has('chat.v3')
                ? response.summary
                : projectChatSummaryToV2(response.summary),
              replayTo: response.replayTo,
            })
          } catch (error) {
            const protocolError = asProtocolError(error)
            failedChats.push({
              deviceId: chat.deviceId,
              chatId: chat.chatId,
              error: protocolError,
            })
            this.deps.logger.warn(
              `resume chat.subscribe failed for ${chat.deviceId}/${chat.chatId}: ${protocolError.message}`,
            )
          }
        }

        const response: ResumeResponse = {
          devices: this.visibleDevices(conn),
          updates: this.deps.listUpdates(frame.body.updateIds),
          terminals,
          ...(failedTerminals.length > 0 ? { failedTerminals } : {}),
          ...(wantsWatches ? { watches } : {}),
          ...(wantsWatches && failedWatches.length > 0 ? { failedWatches } : {}),
          ...(wantsChats ? { chats } : {}),
          ...(wantsChats && failedChats.length > 0 ? { failedChats } : {}),
        }
        // B2：devices 已在 visibleDevices 里按 engines.v1 投影；chats 只发给协商了
        // chat.v2 的窗口（未协商时进入 failedChats），无需再整体降级。
        return response as unknown as UiResBody<typeof frame.op>
      }
      case 'term.open': {
        const channel = await this.openTerminal(
          conn,
          frame.body.deviceId,
          frame.body.session,
          frame.body.cols,
          frame.body.rows,
        )
        return { channel }
      }
      case 'term.resize': {
        const channel = this.requireOwnedChannel(conn, frame.body.channel)
        if (!this.deps.brokerHub.isOnline(channel.deviceId)) {
          throw protocolError('BROKER_DISCONNECTED', `device ${channel.deviceId} is not online`)
        }
        await this.deps.brokerHub.request(channel.deviceId, 'term.resize', {
          channel: channel.id,
          cols: frame.body.cols,
          rows: frame.body.rows,
        })
        return {}
      }
      case 'term.close': {
        const channel = this.requireOwnedChannel(conn, frame.body.channel)
        this.closeChannel(channel, 'client_closed', false, true)
        return {}
      }
      case 'fs.watch': {
        const body = frame.body as unknown as { deviceId: string; path: string }
        const watchId = await this.openWatch(conn, body.deviceId, body.path)
        return { watchId }
      }
      case 'fs.unwatch': {
        const body = frame.body as unknown as { deviceId: string; watchId: string }
        this.releaseWatch(conn, watchKey(body.deviceId, body.watchId), true)
        return {}
      }
      case 'chat.subscribe': {
        const body = frame.body as unknown as {
          deviceId: string
          chatId: string
          fromSeq: number
        }
        // B2：未协商 chat.v2 的 UI 连接不建立 v2 聊天订阅，回旧形状空回执。
        if (!conn.features.has('chat.v2')) return {}
        const subscribed = await this.subscribeChat(
          conn,
          body.deviceId,
          body.chatId,
          body.fromSeq,
        )
        const projected = conn.features.has('chat.v3')
          ? subscribed
          : { ...subscribed, summary: projectChatSummaryToV2(subscribed.summary) }
        return projected as UiResBody<'chat.subscribe'>
      }
      case 'chat.unsubscribe': {
        const body = frame.body as unknown as { deviceId: string; chatId: string }
        this.unsubscribeChat(conn, body.deviceId, body.chatId)
        return {}
      }
      default: {
        // fs.* / git.* / chat.* 通用转发：校验能力、剥离 deviceId、原样透传响应。
        if (capabilityForOp(frame.op) === undefined) {
          throw protocolError('BAD_REQUEST', `ui op ${frame.op} is not implemented yet`)
        }
        const { deviceId, ...body } = frame.body as unknown as {
          deviceId: string
          [field: string]: unknown
        }
        // chat.v3 专属 op（及 chat.list.includeArchived）：Web 未协商 chat.v3 时不可用。
        if (
          (UI_CHAT_V3_ONLY_OPS.has(frame.op) ||
            (frame.op === 'chat.list' && 'includeArchived' in body)) &&
          !conn.features.has('chat.v3')
        ) {
          throw protocolError('PROTOCOL_UNSUPPORTED', `UI did not negotiate chat.v3 for ${frame.op}`)
        }
        // A4：系统引擎（agy）对话只在两跳都协商 engines.v2 时可建。
        if (
          frame.op === 'chat.create' &&
          isSystemEngine((body as { engine?: string }).engine ?? '')
        ) {
          if (!hasEnginesV2(conn.features)) {
            throw protocolError('PROTOCOL_UNSUPPORTED', 'UI did not negotiate engines.v2')
          }
          if (
            this.deps.brokerHub.isOnline(deviceId) &&
            !this.deps.brokerHub.hasEnginesV2(deviceId)
          ) {
            throw protocolError(
              'UNSUPPORTED_BY_DEVICE',
              `device ${deviceId} does not support system engines (broker too old)`,
            )
          }
        }
        // 图片附件只转给协商了 chat.images.v1 的 broker；旧 broker 会按 strict schema 拒绝。
        if (
          frame.op === 'chat.send' &&
          hasImageAttachment((body as { attachments?: ChatAttachment[] }).attachments) &&
          this.deps.brokerHub.isOnline(deviceId) &&
          !this.deps.brokerHub.hasFeature(deviceId, 'chat.images.v1')
        ) {
          throw protocolError(
            'UNSUPPORTED_BY_DEVICE',
            `device ${deviceId} does not support image attachments (broker too old)`,
          )
        }
        const result = await this.forwardOp(
          conn,
          deviceId,
          frame.op as BrokerReqOp,
          body,
        )
        // 列表级变化提示窗口重新拉取 chat.list（新建/关闭/切换模式/重命名/归档/分叉）。
        if (
          frame.op === 'chat.create' ||
          frame.op === 'chat.close' ||
          frame.op === 'chat.setMode' ||
          frame.op === 'chat.rename' ||
          frame.op === 'chat.archive' ||
          frame.op === 'chat.fork'
        ) {
          this.chatsChanged(deviceId)
        }
        if (frame.op === 'chat.list') {
          let listResult = result as BrokerResBody<'chat.list'>
          // A4：未协商 engines.v2 的 Web 看不到 agy 对话。
          if (!hasEnginesV2(conn.features)) {
            listResult = projectChatListResponseWithoutSystemEngines(listResult)
          }
          if (!conn.features.has('chat.v3')) {
            listResult = { ...listResult, chats: listResult.chats.map(projectChatSummaryToV2) }
          }
          return listResult as UiResBody<typeof frame.op>
        }
        return result as UiResBody<typeof frame.op>
      }
    }
  }

  private async openTerminal(
    conn: UiConnection,
    deviceId: string,
    session: string,
    cols: number,
    rows: number,
  ): Promise<number> {
    const gen = this.deps.brokerHub.currentGen(deviceId)
    if (gen === undefined) {
      throw protocolError('BROKER_DISCONNECTED', `device ${deviceId} is not online`)
    }
    const channelId = this.allocateChannel()
    const channel: TerminalChannel = { id: channelId, deviceId, session, gen, owner: conn }
    this.channels.set(channelId, channel)
    conn.channels.add(channelId)
    try {
      await this.deps.brokerHub.request(deviceId, 'term.open', { channel: channelId, session, cols, rows })
    } catch (error) {
      this.channels.delete(channelId)
      conn.channels.delete(channelId)
      throw error
    }
    return channelId
  }

  /** 设备必须在线且声明了对应能力；否则直接拒绝，绝不把请求转发给老 broker。 */
  private requireCapability(deviceId: string, cap: DeviceCap): void {
    if (!this.deps.brokerHub.isOnline(deviceId)) {
      throw protocolError('BROKER_DISCONNECTED', `device ${deviceId} is not online`)
    }
    if (!this.deps.brokerHub.hasCap(deviceId, cap)) {
      throw protocolError(
        'UNSUPPORTED_BY_DEVICE',
        `device ${deviceId} does not support ${cap}`,
      )
    }
  }

  private async forwardOp(
    conn: UiConnection,
    deviceId: string,
    op: BrokerReqOp,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    const cap = capabilityForOp(op)
    if (cap === undefined) {
      throw protocolError('BAD_REQUEST', `op ${op} is not forwardable`)
    }
    this.requireCapability(deviceId, cap)
    return this.deps.brokerHub.request(
      deviceId,
      op,
      this.withClientProto(conn, deviceId, op, body) as BrokerReqBody<BrokerReqOp>,
    )
  }

  /**
   * chat.* 转发时附 clientProto（V1）：仅当 broker 协商了 chat.v3 才附，
   * 避免旧 broker 的 strict schema 拒绝；值由本 Web 连接的协商结果决定。
   * 浏览器自带的值一律丢弃。
   */
  private withClientProto(
    conn: UiConnection,
    deviceId: string,
    op: string,
    body: Record<string, unknown>,
  ): Record<string, unknown> {
    const { clientProto: _clientProto, ...rest } = body
    if (!op.startsWith('chat.')) return rest
    if (!this.deps.brokerHub.hasFeature(deviceId, 'chat.v3')) return rest
    return { ...rest, clientProto: conn.features.has('chat.v3') ? 3 : 2 }
  }

  private async openWatch(conn: UiConnection, deviceId: string, path: string): Promise<string> {
    this.requireCapability(deviceId, 'fs')
    const { watchId } = await this.deps.brokerHub.request(deviceId, 'fs.watch', { path })
    this.registerWatch(conn, deviceId, watchId, path)
    return watchId
  }

  private findWatch(conn: UiConnection, deviceId: string, path: string): string | undefined {
    for (const info of conn.watches.values()) {
      if (info.deviceId === deviceId && info.path === path) return info.watchId
    }
    return undefined
  }

  private registerWatch(
    conn: UiConnection,
    deviceId: string,
    watchId: string,
    path: string,
  ): void {
    const key = watchKey(deviceId, watchId)
    let entry = this.watches.get(key)
    if (entry === undefined) {
      entry = { deviceId, watchId, path, owners: new Set() }
      this.watches.set(key, entry)
    }
    entry.owners.add(conn)
    conn.watches.set(key, { deviceId, watchId, path })
  }

  /** 释放引用；最后一个 UI 连接释放时向在线 broker 发 fs.unwatch。 */
  private releaseWatch(conn: UiConnection, key: string, notifyBroker: boolean): void {
    if (!conn.watches.has(key)) return
    conn.watches.delete(key)
    const entry = this.watches.get(key)
    if (entry === undefined) return
    entry.owners.delete(conn)
    if (entry.owners.size > 0) return
    this.watches.delete(key)
    if (!notifyBroker || !this.deps.brokerHub.isOnline(entry.deviceId)) return
    void this.deps.brokerHub
      .request(entry.deviceId, 'fs.unwatch', { watchId: entry.watchId })
      .catch(() => {
        // broker 已离线时引用已随连接清理。
      })
  }

  private async subscribeChat(
    conn: UiConnection,
    deviceId: string,
    chatId: string,
    fromSeq: number,
  ): Promise<BrokerResBody<'chat.subscribe'>> {
    this.requireCapability(deviceId, 'chat')
    const key = chatKey(deviceId, chatId)
    this.addChatOwner(conn, key)
    const subscriptionId = randomUUID()
    try {
      // B3：同一窗口再次订阅也要用新的 fromSeq 重新取屏障，不能直接返回空。
      // gateway 分配 subscriptionId；broker 回放帧原样带回，用于定向路由到本窗口。
      const response = await this.deps.brokerHub.request(
        deviceId,
        'chat.subscribe',
        this.withClientProto(conn, deviceId, 'chat.subscribe', {
          chatId,
          fromSeq,
          subscriptionId,
        }) as BrokerReqBody<'chat.subscribe'>,
      )
      // A4：未协商 engines.v2 的 Web 订阅到 agy 对话 → 不登记订阅、向 broker 退订、
      // 回 PROTOCOL_UNSUPPORTED（resume.chats 经调用方列入 failedChats）。
      if (isSystemEngine(response.summary.engine) && !hasEnginesV2(conn.features)) {
        this.removeChatOwner(conn, key, true)
        throw protocolError(
          'PROTOCOL_UNSUPPORTED',
          `UI did not negotiate engines.v2 (chat engine ${response.summary.engine})`,
        )
      }
      this.registerSubscription(conn, key, response.subscriptionId)
      return response
    } catch (error) {
      if (conn.chats.has(key)) this.removeChatOwner(conn, key, false)
      throw error
    }
  }

  /** 绑定 subscriptionId 到发起订阅的连接；回放帧据此定向。 */
  private registerSubscription(
    conn: UiConnection,
    key: string,
    subscriptionId: string,
  ): void {
    let ids = conn.chatSubscriptionIds.get(key)
    if (ids === undefined) {
      ids = new Set()
      conn.chatSubscriptionIds.set(key, ids)
    }
    ids.add(subscriptionId)
    this.subscriptionOwners.set(subscriptionId, conn)
  }

  /** 清掉某连接在某对话上的 subscriptionId 绑定。 */
  private clearSubscriptions(conn: UiConnection, key: string): void {
    const ids = conn.chatSubscriptionIds.get(key)
    if (ids === undefined) return
    for (const id of ids) {
      if (this.subscriptionOwners.get(id) === conn) this.subscriptionOwners.delete(id)
    }
    conn.chatSubscriptionIds.delete(key)
  }

  private unsubscribeChat(conn: UiConnection, deviceId: string, chatId: string): void {
    const key = chatKey(deviceId, chatId)
    if (!conn.chats.has(key)) return
    this.removeChatOwner(conn, key, true)
  }

  private addChatOwner(conn: UiConnection, key: string): void {
    conn.chats.add(key)
    let owners = this.chatSubscriptions.get(key)
    if (owners === undefined) {
      owners = new Set()
      this.chatSubscriptions.set(key, owners)
    }
    owners.add(conn)
  }

  /** 最后一个 UI 连接取消订阅时向在线 broker 发 chat.unsubscribe。 */
  private removeChatOwner(conn: UiConnection, key: string, notifyBroker: boolean): void {
    conn.chats.delete(key)
    this.clearSubscriptions(conn, key)
    const owners = this.chatSubscriptions.get(key)
    if (owners === undefined) return
    owners.delete(conn)
    if (owners.size > 0) return
    this.chatSubscriptions.delete(key)
    if (!notifyBroker) return
    const separator = key.indexOf('\u0000')
    const deviceId = key.slice(0, separator)
    const chatId = key.slice(separator + 1)
    if (!this.deps.brokerHub.isOnline(deviceId)) return
    void this.deps.brokerHub
      .request(
        deviceId,
        'chat.unsubscribe',
        this.withClientProto(conn, deviceId, 'chat.unsubscribe', { chatId }) as BrokerReqBody<'chat.unsubscribe'>,
      )
      .catch(() => {
        // broker 已离线时订阅已随连接清理。
      })
  }

  /** 设备断开：清掉该设备的所有 watch 记录（broker 已不在，无需再通知）。 */
  private dropDeviceWatches(deviceId: string): void {
    const prefix = `${deviceId}\u0000`
    for (const conn of this.connections) {
      for (const key of [...conn.watches.keys()]) {
        if (!key.startsWith(prefix)) continue
        conn.watches.delete(key)
        const entry = this.watches.get(key)
        if (entry === undefined) continue
        entry.owners.delete(conn)
        if (entry.owners.size === 0) this.watches.delete(key)
      }
    }
  }

  /** 设备断开：清掉该设备的所有对话订阅与 subscriptionId 绑定（含定向回放路由表）。 */
  private dropDeviceChatSubscriptions(deviceId: string): void {
    const prefix = `${deviceId}\u0000`
    for (const conn of this.connections) {
      for (const key of [...conn.chats]) {
        if (!key.startsWith(prefix)) continue
        conn.chats.delete(key)
        this.clearSubscriptions(conn, key)
        const owners = this.chatSubscriptions.get(key)
        if (owners === undefined) continue
        owners.delete(conn)
        if (owners.size === 0) this.chatSubscriptions.delete(key)
      }
      // 即使 conn.chats 已被清空，也清掉该设备残留的 subscriptionId。
      for (const [key, ids] of [...conn.chatSubscriptionIds]) {
        if (!key.startsWith(prefix)) continue
        for (const id of ids) {
          if (this.subscriptionOwners.get(id) === conn) this.subscriptionOwners.delete(id)
        }
        conn.chatSubscriptionIds.delete(key)
      }
    }
  }

  private handleBinary(conn: UiConnection, frame: Uint8Array): void {
    const decoded = decodeTerminalFrame(frame)
    if (!decoded.ok) {
      this.deps.logger.warn(`bad ui binary frame: ${decoded.error.message}`)
      return
    }
    const channel = this.channels.get(decoded.channelId)
    if (channel === undefined) {
      this.deps.logger.warn(`ui binary frame for unknown channel ${decoded.channelId}`)
      return
    }
    if (channel.owner !== conn) {
      this.deps.logger.warn(
        `ui binary frame for channel ${decoded.channelId} owned by another connection; dropping and closing`,
      )
      this.closeChannel(channel, 'error', true, true)
      return
    }
    const gen = this.deps.brokerHub.currentGen(channel.deviceId)
    if (gen === undefined || gen !== channel.gen) {
      this.closeChannel(channel, 'broker_offline', true, false)
      return
    }
    if (!this.deps.brokerHub.sendTerminalFrame(channel.deviceId, channel.id, decoded.payload, channel.gen)) {
      this.closeChannel(channel, 'broker_offline', true, false)
    }
  }

  private requireOwnedChannel(conn: UiConnection, channelId: number): TerminalChannel {
    const channel = this.channels.get(channelId)
    if (channel === undefined) {
      throw protocolError('NOT_FOUND', `unknown terminal channel ${channelId}`)
    }
    if (channel.owner !== conn) {
      throw protocolError('NOT_FOUND', `terminal channel ${channelId} is not owned by this connection`)
    }
    return channel
  }

  private updateSubscription(conn: UiConnection, deviceIds: string[] | undefined): void {
    if (deviceIds === undefined || deviceIds.length === 0) {
      conn.subscribedAll = true
      conn.devices.clear()
      return
    }
    conn.subscribedAll = false
    conn.devices = new Set(deviceIds)
  }

  private visibleDevices(conn: UiConnection): DeviceSummary[] {
    const devices = this.deps.brokerHub.listSummaries()
    const visible = conn.subscribedAll
      ? devices
      : devices.filter(device => conn.devices.has(device.deviceId))
    // B2：未协商 engines.v1 的旧 Web 不认识 DeviceSummary.engines。
    if (!conn.features.has('engines.v1')) {
      return visible.map(projectLegacyDeviceSummary) as unknown as DeviceSummary[]
    }
    // A4：未协商 engines.v2 的 Web 不认识系统引擎 agy。
    if (hasEnginesV2(conn.features)) return visible
    return visible.map(projectDeviceSummaryWithoutSystemEngines)
  }

  private subscribes(conn: UiConnection, deviceId: string): boolean {
    return conn.subscribedAll || conn.devices.has(deviceId)
  }

  private allocateChannel(): number {
    for (let attempt = 0; attempt <= MAX_CHANNEL_SCAN; attempt++) {
      this.nextChannel = this.nextChannel >= MAX_CHANNEL_ID ? 1 : this.nextChannel + 1
      if (!this.channels.has(this.nextChannel)) return this.nextChannel
    }
    throw protocolError('INTERNAL', 'no free terminal channel id')
  }

  private closeChannel(
    channel: TerminalChannel,
    reason: TermClosedReason,
    notifyUi: boolean,
    notifyBroker: boolean,
  ): void {
    if (this.channels.get(channel.id) !== channel) return
    this.channels.delete(channel.id)
    channel.owner.channels.delete(channel.id)

    if (notifyUi && !channel.owner.closed) {
      this.sendEvent(channel.owner, 'term.closed', { channel: channel.id, reason })
    }
    if (notifyBroker) {
      void this.deps.brokerHub
        .request(channel.deviceId, 'term.close', { channel: channel.id })
        .catch(() => {
          // broker 已离线时 channel 已在断线路径释放。
        })
    }
  }

  private dropConnection(conn: UiConnection): void {
    if (conn.closed) return
    conn.closed = true
    this.connections.delete(conn)
    for (const key of [...conn.watches.keys()]) {
      this.releaseWatch(conn, key, true)
    }
    for (const key of [...conn.chats]) {
      this.removeChatOwner(conn, key, true)
    }
    for (const channelId of [...conn.channels]) {
      const channel = this.channels.get(channelId)
      if (channel === undefined) continue
      this.channels.delete(channelId)
      conn.channels.delete(channelId)
      if (this.deps.brokerHub.isOnline(channel.deviceId)) {
        void this.deps.brokerHub
          .request(channel.deviceId, 'term.close', { channel: channelId })
          .catch(() => {
            // broker 已离线；pty attach 会随连接断开清理。
          })
      }
    }
  }

  private maxBufferedBytes(): number {
    return this.deps.getConfig().params.maxWsBufferedBytes ?? MAX_WS_BUFFERED_BYTES
  }

  private sendResponse(
    conn: UiConnection,
    id: FrameId,
    response: { ok: true; body: unknown } | { ok: false; error: ProtocolError },
  ): void {
    this.sendJson(conn, { t: 'res', id, ...response })
  }

  private sendEvent<T extends UiEvtOp>(conn: UiConnection, op: T, body: UiEvtBody<T>): void {
    this.sendJson(conn, { t: 'evt', op, body })
  }

  private sendJson(conn: UiConnection, frame: unknown): void {
    if (this.closing || conn.closed || conn.ws.readyState !== WS_OPEN) return
    try {
      conn.ws.send(JSON.stringify(frame))
    } catch (error) {
      this.deps.logger.warn(`failed to send ui frame: ${String(error)}`)
    }
  }
}

const MAX_CHANNEL_ID = 0xffffffff
const MAX_CHANNEL_SCAN = 100_000
