import {
  MAX_WS_PAYLOAD_BYTES,
  protocolError,
  type BrokerReqOp,
  type FrameId,
  type ProtocolError,
} from '@starhive/protocol'
import { WebSocket, type RawData } from 'ws'

import type { Logger } from '../log.js'
import { BrokerRequestError } from './errors.js'

export const DEFAULT_PEER_PING_INTERVAL_MS = 25_000

export interface PendingRequest {
  op: BrokerReqOp
  resolve: (body: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

export function pendingKey(id: FrameId): string {
  return `${typeof id}:${String(id)}`
}

export function rawToBuffer(data: RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data)
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
}

/**
 * 序列化 WS 响应帧并执行 `MAX_WS_PAYLOAD_BYTES` 发送前硬拦截：
 * 超限时打 warn 日志并改发 `BAD_REQUEST` 轻量错误帧，严禁发出超限帧触发对端 close 1009 断链。
 */
export function serializeBoundedResponseFrame(
  id: FrameId,
  result: { ok: true; body: unknown } | { ok: false; error: ProtocolError },
  logger: Logger,
  context: string,
): string {
  const frame = result.ok
    ? { t: 'res', id, ok: true, body: result.body }
    : { t: 'res', id, ok: false, error: result.error }
  const serialized = JSON.stringify(frame)
  const bytes = Buffer.byteLength(serialized, 'utf8')
  if (bytes <= MAX_WS_PAYLOAD_BYTES) return serialized
  logger.warn(
    `blocked oversized ws response (${context}, id=${String(id)}, bytes=${bytes}, max=${MAX_WS_PAYLOAD_BYTES})`,
  )
  return JSON.stringify({
    t: 'res',
    id,
    ok: false,
    error: protocolError(
      'BAD_REQUEST',
      `响应帧体积 ${bytes} 字节超过单帧上限 ${MAX_WS_PAYLOAD_BYTES} 字节`,
    ),
  })
}

/**
 * 序列化 WS 请求帧并执行 `MAX_WS_PAYLOAD_BYTES` 发送前硬拦截：
 * 超限时直接抛 `BrokerRequestError('BAD_REQUEST', ...)`，避免发出超限帧导致对端 close 1009 断链。
 */
export function serializeBoundedRequestFrame(
  id: FrameId,
  op: BrokerReqOp,
  body: unknown,
): string {
  const serialized = JSON.stringify({ t: 'req', id, op, body })
  const bytes = Buffer.byteLength(serialized, 'utf8')
  if (bytes > MAX_WS_PAYLOAD_BYTES) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      `请求 ${op} 体积 ${bytes} 字节超过单帧上限 ${MAX_WS_PAYLOAD_BYTES} 字节`,
    )
  }
  return serialized
}

export interface WsHeartbeatHandle {
  markAlive(): void
  stop(): void
}

/**
 * 为已建连的 Peer WebSocket 挂载对称 ping/pong 保活探活：
 * 每 `intervalMs` 发送一次 ping，未在下一周期前收到 pong 或业务消息时强制 `terminate()`。
 */
export function attachWsHeartbeat(
  ws: WebSocket,
  intervalMs: number,
  onTimeout?: () => void,
): WsHeartbeatHandle {
  let alive = true
  let timer: NodeJS.Timeout | null = null
  const stop = (): void => {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }
  const markAlive = (): void => {
    alive = true
  }
  if (intervalMs > 0) {
    ws.on('pong', markAlive)
    timer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) {
        stop()
        return
      }
      if (!alive) {
        stop()
        onTimeout?.()
        try {
          ws.terminate()
        } catch {
          // ignore
        }
        return
      }
      alive = false
      try {
        ws.ping()
      } catch {
        // ignore
      }
    }, intervalMs)
    timer.unref()
  }
  return { markAlive, stop }
}
