import type { BrokerReqOp, FrameId } from '@starhive/protocol'
import { WebSocket, type RawData } from 'ws'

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
