import { BINARY_FRAME_HEADER_BYTES, MAX_BINARY_FRAME_BYTES, MAX_U32 } from './constants.js'
import { protocolError, type ProtocolError } from './errors.js'

export type TerminalFrameDecodeResult =
  | { ok: true; channelId: number; payload: Uint8Array }
  | { ok: false; error: ProtocolError }

function assertChannelId(channelId: number): void {
  if (!Number.isInteger(channelId) || channelId < 0 || channelId > MAX_U32) {
    throw new RangeError(`channelId must be a u32 integer, got ${String(channelId)}`)
  }
}

/**
 * 编码二进制终端帧：`[u32 BE channelId][payload]`。
 *
 * 编码是程序错误防护：channelId 非 u32 或超出帧上限时抛 RangeError（不做静默截断）。
 */
export function encodeTerminalFrame(channelId: number, payload: Uint8Array): Uint8Array {
  assertChannelId(channelId)
  const total = BINARY_FRAME_HEADER_BYTES + payload.byteLength
  if (total > MAX_BINARY_FRAME_BYTES) {
    throw new RangeError(
      `terminal frame too large: ${total} > ${MAX_BINARY_FRAME_BYTES} bytes`,
    )
  }
  const frame = new Uint8Array(total)
  new DataView(frame.buffer).setUint32(0, channelId, false)
  frame.set(payload, BINARY_FRAME_HEADER_BYTES)
  return frame
}

/**
 * 解码二进制终端帧：长度 <4 或超过上限返回 BAD_REQUEST。
 * payload 是输入数组上的 subarray 视图（不拷贝）。
 */
export function decodeTerminalFrame(frame: Uint8Array): TerminalFrameDecodeResult {
  if (frame.byteLength < BINARY_FRAME_HEADER_BYTES) {
    return {
      ok: false,
      error: protocolError(
        'BAD_REQUEST',
        `binary frame too short: ${frame.byteLength} < ${BINARY_FRAME_HEADER_BYTES}`,
      ),
    }
  }
  if (frame.byteLength > MAX_BINARY_FRAME_BYTES) {
    return {
      ok: false,
      error: protocolError(
        'BAD_REQUEST',
        `binary frame too large: ${frame.byteLength} > ${MAX_BINARY_FRAME_BYTES}`,
      ),
    }
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
  return {
    ok: true,
    channelId: view.getUint32(0, false),
    payload: frame.subarray(BINARY_FRAME_HEADER_BYTES),
  }
}
