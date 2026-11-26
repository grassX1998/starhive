import {
  PROTOCOL_MIN_SUPPORTED,
  PROTOCOL_VERSION,
  hasEnginesV2,
  isBrokerOpFrom,
  parseBrokerFrame,
  parseBrokerResponse,
  projectDeviceToolsWithoutSystemEngines,
  protocolError,
  type BrokerReqBody,
  type DeviceSummary,
  type FrameId,
  type ProtocolError,
} from '@starhive/protocol'

import { asProtocolError } from '../types.js'
import {
  enginesForConnection,
  execKey,
  featureForBrokerOp,
  type BrokerConnection,
  type BrokerHubDeps,
  type ExecEntry,
} from './protocol.js'

export interface BrokerDispatchContext {
  deps: BrokerHubDeps
  execs: Map<string, ExecEntry>
  isCurrent: (conn: BrokerConnection) => boolean
  inMaintenance: () => boolean
  getSummary: (deviceId: string) => DeviceSummary | undefined
  sendResponse: (
    conn: BrokerConnection,
    id: FrameId,
    response: { ok: true; body: unknown } | { ok: false; error: ProtocolError },
  ) => void
}

export function handleBrokerTextFrame(
  ctx: BrokerDispatchContext,
  conn: BrokerConnection,
  text: string,
): void {
  if (!ctx.isCurrent(conn)) {
    ctx.deps.logger.warn(`dropping frame from stale broker connection ${conn.deviceId}`)
    return
  }

  const parsed = parseBrokerFrame(text)
  if (!parsed.ok) {
    ctx.deps.logger.warn(`bad broker frame from ${conn.deviceId}: ${parsed.error.message}`)
    conn.ws.close(1002, 'BAD_REQUEST')
    return
  }

  const frame = parsed.frame
  if (frame.t === 'res') {
    handleBrokerResponse(ctx, conn, text, frame.id)
    return
  }

  if (!isBrokerOpFrom(frame.op, 'broker')) {
    if (frame.t === 'req') {
      ctx.sendResponse(conn, frame.id, {
        ok: false,
        error: protocolError('BAD_REQUEST', `op ${frame.op} is not initiated by broker`),
      })
    }
    return
  }

  // 未协商的旧 broker 不得使用新 op / 新事件；一律按坏帧处理。
  const requiredFeature = featureForBrokerOp(frame.op)
  if (requiredFeature !== undefined && !conn.features.has(requiredFeature)) {
    if (frame.t === 'req') {
      ctx.sendResponse(conn, frame.id, {
        ok: false,
        error: protocolError(
          'BAD_REQUEST',
          `op ${frame.op} requires negotiated feature ${requiredFeature}`,
        ),
      })
    } else {
      ctx.deps.logger.warn(
        `dropping unnegotiated broker event ${frame.op} from ${conn.deviceId}`,
      )
    }
    return
  }

  if (frame.t === 'req') {
    switch (frame.op) {
      case 'hello':
        handleBrokerHello(ctx, conn, frame.id, frame.body)
        return
      case 'heartbeat':
        handleBrokerHeartbeat(ctx, conn, frame.id, frame.body)
        return
      case 'agentConfig.blobGet': {
        const handler = ctx.deps.onAgentConfigBlobGet
        if (handler === undefined) {
          ctx.sendResponse(conn, frame.id, {
            ok: false,
            error: protocolError('INTERNAL', 'agentConfig.blobGet is not available'),
          })
          return
        }
        void handler(conn.deviceId, conn.gen, frame.body).then(
          body => ctx.sendResponse(conn, frame.id, { ok: true, body }),
          error =>
            ctx.sendResponse(conn, frame.id, { ok: false, error: asProtocolError(error) }),
        )
        return
      }
      case 'usage.report': {
        const handler = ctx.deps.onUsageReport
        if (handler === undefined) {
          ctx.sendResponse(conn, frame.id, {
            ok: false,
            error: protocolError('INTERNAL', 'usage.report is not available'),
          })
          return
        }
        void Promise.resolve(handler(conn.deviceId, frame.body)).then(
          body => ctx.sendResponse(conn, frame.id, { ok: true, body }),
          error =>
            ctx.sendResponse(conn, frame.id, { ok: false, error: asProtocolError(error) }),
        )
        return
      }
      case 'cluster.projects': {
        const handler = ctx.deps.onClusterProjects
        if (handler === undefined) {
          ctx.sendResponse(conn, frame.id, {
            ok: false,
            error: protocolError('INTERNAL', 'cluster.projects is not available'),
          })
          return
        }
        void Promise.resolve(handler(conn.deviceId)).then(
          body => ctx.sendResponse(conn, frame.id, { ok: true, body }),
          error =>
            ctx.sendResponse(conn, frame.id, { ok: false, error: asProtocolError(error) }),
        )
        return
      }
      case 'cluster.nodeCall': {
        const handler = ctx.deps.onClusterNodeCall
        if (handler === undefined) {
          ctx.sendResponse(conn, frame.id, {
            ok: false,
            error: protocolError('INTERNAL', 'cluster.nodeCall is not available'),
          })
          return
        }
        void Promise.resolve(handler(conn.deviceId, frame.body)).then(
          body => ctx.sendResponse(conn, frame.id, { ok: true, body }),
          error =>
            ctx.sendResponse(conn, frame.id, { ok: false, error: asProtocolError(error) }),
        )
        return
      }
      default:
        ctx.sendResponse(conn, frame.id, {
          ok: false,
          error: protocolError('BAD_REQUEST', `unsupported broker request op: ${frame.op}`),
        })
        return
    }
  }

  switch (frame.op) {
    case 'exec.output': {
      const entry = ctx.execs.get(execKey(conn.deviceId, frame.body.execId))
      if (entry === undefined || entry.gen !== conn.gen) {
        ctx.deps.logger.warn(
          `dropping exec.output for unknown/stale exec ${frame.body.execId} on ${conn.deviceId}`,
        )
        return
      }
      entry.accepted = true
      ctx.deps.onExecOutput(conn.deviceId, frame.body)
      return
    }
    case 'exec.exit': {
      const key = execKey(conn.deviceId, frame.body.execId)
      const entry = ctx.execs.get(key)
      if (entry === undefined || entry.gen !== conn.gen) {
        ctx.deps.logger.warn(
          `dropping exec.exit for unknown/stale exec ${frame.body.execId} on ${conn.deviceId}`,
        )
        return
      }
      ctx.execs.delete(key)
      ctx.deps.onExecExit(conn.deviceId, frame.body)
      return
    }
    case 'term.closed':
      ctx.deps.onTermClosed(conn.deviceId, frame.body.channel, frame.body.reason, conn.gen)
      return
    case 'fs.changed':
      ctx.deps.onFsChanged(conn.deviceId, frame.body)
      return
    case 'chat.event':
      ctx.deps.onChatEvent(conn.deviceId, frame.body)
      return
    case 'task.setupProgress':
      ctx.deps.onTaskSetupProgress?.(conn.deviceId, frame.body)
      return
    case 'task.remoteStatus':
      ctx.deps.onTaskRemoteStatus?.(conn.deviceId, frame.body)
      return
    case 'engines.status':
      conn.engines = enginesForConnection(conn, frame.body.engines)
      if (!ctx.inMaintenance()) {
        ctx.deps.store.setDeviceEngines(conn.deviceId, conn.engines)
      }
      ctx.deps.onEnginesUpdated?.(conn.deviceId, conn.gen)
      return
    case 'agentConfig.applied':
      ctx.deps.onAgentConfigApplied?.(conn.deviceId, frame.body, conn.gen)
      return
    case 'config.applied':
      if (ctx.inMaintenance()) return
      ctx.deps.store.setConfigRevApplied(conn.deviceId, frame.body.rev)
      {
        const summary = ctx.getSummary(conn.deviceId)
        if (summary !== undefined) ctx.deps.onDeviceChanged(summary)
      }
      return
    case 'update.progress':
      ctx.deps.onUpdateProgress(conn.deviceId, frame.body)
      return
    case 'update.failed':
      ctx.deps.onUpdateFailed(conn.deviceId, frame.body)
      return
    default:
      return
  }
}

function handleBrokerResponse(
  ctx: BrokerDispatchContext,
  conn: BrokerConnection,
  text: string,
  id: FrameId,
): void {
  const pending = conn.pending.get(String(id))
  if (pending === undefined) {
    ctx.deps.logger.warn(`response for unknown broker request id ${String(id)}`)
    return
  }
  clearTimeout(pending.timer)
  conn.pending.delete(String(id))

  const parsed = parseBrokerResponse(pending.op, text)
  if (!parsed.ok) {
    pending.reject(protocolError('BAD_REQUEST', parsed.error.message))
    return
  }
  if (!parsed.frame.ok) {
    pending.reject(parsed.frame.error)
    return
  }
  pending.resolve(parsed.frame.body)
}

function handleBrokerHello(
  ctx: BrokerDispatchContext,
  conn: BrokerConnection,
  id: FrameId,
  body: BrokerReqBody<'hello'>,
): void {
  if (conn.helloDone) {
    ctx.sendResponse(conn, id, {
      ok: false,
      error: protocolError('BAD_REQUEST', 'hello already completed on this connection'),
    })
    return
  }

  if (body.protocol < PROTOCOL_MIN_SUPPORTED || body.protocol > PROTOCOL_VERSION) {
    ctx.sendResponse(conn, id, {
      ok: false,
      error: protocolError(
        'PROTOCOL_UNSUPPORTED',
        `protocol ${body.protocol} is outside [${PROTOCOL_MIN_SUPPORTED}, ${PROTOCOL_VERSION}]`,
      ),
    })
    conn.ws.close(4003, 'PROTOCOL_UNSUPPORTED')
    return
  }

  conn.helloDone = true
  conn.protocol = body.protocol
  conn.caps = new Set(body.caps ?? [])
  // 只有升级头协商了 engines.v1 才读取 engines；未协商时清掉旧值。
  conn.engines = conn.features.has('engines.v1')
    ? enginesForConnection(conn, body.engines)
    : undefined
  conn.update = body.update
  conn.tailnet = body.tailnet ?? undefined
  conn.lastHeartbeatAt = ctx.deps.clock()
  if (!ctx.inMaintenance()) {
    ctx.deps.store.updateDeviceHello(conn.deviceId, {
      hostname: body.hostname,
      version: body.version,
      os: body.os,
      arch: body.arch,
      lastSeenAt: new Date(conn.lastHeartbeatAt).toISOString(),
      ...(body.home !== undefined ? { home: body.home } : {}),
      ...(body.tools !== undefined
        ? {
            tools: hasEnginesV2(conn.features)
              ? body.tools
              : projectDeviceToolsWithoutSystemEngines(body.tools),
          }
        : {}),
      // 旧 broker 不带 caps：显式清空，避免展示过期的能力声明。
      caps: body.caps ?? null,
      engines: conn.engines ?? null,
      ...(body.tailnet !== undefined && body.tailnet !== null
        ? { tailnetIp: body.tailnet.ip, tailnetName: body.tailnet.name }
        : {}),
      ...(body.peerPort !== undefined ? { peerPort: body.peerPort } : {}),
      ...(body.webEnabled !== undefined ? { webEnabled: body.webEnabled } : {}),
      ...(body.webBind !== undefined ? { webBind: body.webBind } : {}),
      ...(body.webPort !== undefined ? { webPort: body.webPort } : {}),
    })
  }

  ctx.sendResponse(conn, id, {
    ok: true,
    body: { connGen: conn.gen, config: ctx.deps.getConfig() },
  })
  ctx.deps.onBrokerHello(conn.deviceId, body.update)
  if (ctx.inMaintenance()) return
  if (conn.engines !== undefined) ctx.deps.onEnginesUpdated?.(conn.deviceId, conn.gen)
  const summary = ctx.getSummary(conn.deviceId)
  if (summary !== undefined) ctx.deps.onDeviceChanged(summary)
}

function handleBrokerHeartbeat(
  ctx: BrokerDispatchContext,
  conn: BrokerConnection,
  id: FrameId,
  body: BrokerReqBody<'heartbeat'>,
): void {
  if (!conn.helloDone) {
    ctx.sendResponse(conn, id, {
      ok: false,
      error: protocolError('BAD_REQUEST', 'hello must be sent before heartbeat'),
    })
    return
  }
  conn.lastHeartbeatAt = ctx.deps.clock()
  conn.metrics = body.metrics
  const engines = enginesForConnection(conn, body.engines)
  const enginesChanged =
    conn.features.has('engines.v1') &&
    engines !== undefined &&
    JSON.stringify(conn.engines) !== JSON.stringify(engines)
  if (conn.features.has('engines.v1')) conn.engines = engines
  if (!ctx.inMaintenance()) {
    ctx.deps.store.touchDevice(conn.deviceId, new Date(conn.lastHeartbeatAt).toISOString())
    if (conn.features.has('engines.v1')) {
      ctx.deps.store.setDeviceEngines(conn.deviceId, engines ?? null)
    }
  }
  ctx.sendResponse(conn, id, { ok: true, body: {} })
  if (ctx.inMaintenance()) return
  if (enginesChanged) {
    ctx.deps.onEnginesUpdated?.(conn.deviceId, conn.gen)
  }
  const summary = ctx.getSummary(conn.deviceId)
  if (summary !== undefined) ctx.deps.onDeviceChanged(summary)
}
