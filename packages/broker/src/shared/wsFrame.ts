import type { BrokerReqOp, FrameId } from '@starhive/protocol'
import type { RawData } from 'ws'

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
