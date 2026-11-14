import { describe, expect, it } from 'vitest'

import {
  BINARY_FRAME_HEADER_BYTES,
  decodeTerminalFrame,
  encodeTerminalFrame,
  MAX_BINARY_FRAME_BYTES,
  MAX_U32,
} from './index.js'

describe('二进制终端帧', () => {
  it('往返编解码并保持 payload', () => {
    const payload = new TextEncoder().encode('echo $((40+2))\r')
    const frame = encodeTerminalFrame(0x01020304, payload)
    expect(Array.from(frame.subarray(0, 4))).toEqual([0x01, 0x02, 0x03, 0x04])
    const decoded = decodeTerminalFrame(frame)
    expect(decoded.ok).toBe(true)
    if (decoded.ok) {
      expect(decoded.channelId).toBe(0x01020304)
      expect(new TextDecoder().decode(decoded.payload)).toBe('echo $((40+2))\r')
    }
  })

  it('接受 channelId 边界 0 与 u32 上限', () => {
    for (const channelId of [0, MAX_U32]) {
      const decoded = decodeTerminalFrame(encodeTerminalFrame(channelId, new Uint8Array([1])))
      expect(decoded.ok).toBe(true)
      if (decoded.ok) {
        expect(decoded.channelId).toBe(channelId)
      }
    }
  })

  it('允许空 payload（恰好 4 字节帧头）', () => {
    const frame = encodeTerminalFrame(7, new Uint8Array())
    expect(frame.byteLength).toBe(BINARY_FRAME_HEADER_BYTES)
    const decoded = decodeTerminalFrame(frame)
    expect(decoded.ok).toBe(true)
    if (decoded.ok) {
      expect(decoded.channelId).toBe(7)
      expect(decoded.payload.byteLength).toBe(0)
    }
  })

  it('拒绝长度小于 4 的帧', () => {
    for (const size of [0, 1, 3]) {
      const result = decodeTerminalFrame(new Uint8Array(size))
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error.code).toBe('BAD_REQUEST')
      }
    }
  })

  it('接受恰好达到上限的帧，拒绝超上限的帧', () => {
    const atLimit = new Uint8Array(MAX_BINARY_FRAME_BYTES)
    expect(decodeTerminalFrame(atLimit).ok).toBe(true)
    const overLimit = new Uint8Array(MAX_BINARY_FRAME_BYTES + 1)
    const result = decodeTerminalFrame(overLimit)
    expect(result.ok).toBe(false)
  })

  it('编码拒绝非法 channelId 与超上限 payload', () => {
    expect(() => encodeTerminalFrame(-1, new Uint8Array())).toThrow(RangeError)
    expect(() => encodeTerminalFrame(1.5, new Uint8Array())).toThrow(RangeError)
    expect(() => encodeTerminalFrame(MAX_U32 + 1, new Uint8Array())).toThrow(RangeError)
    const payload = new Uint8Array(MAX_BINARY_FRAME_BYTES - BINARY_FRAME_HEADER_BYTES + 1)
    expect(() => encodeTerminalFrame(1, payload)).toThrow(RangeError)
  })

  it('解码尊重 byteOffset（subarray 输入）', () => {
    const source = encodeTerminalFrame(9, new Uint8Array([0xaa, 0xbb]))
    const padded = new Uint8Array(source.byteLength + 3)
    padded.set(source, 3)
    const decoded = decodeTerminalFrame(padded.subarray(3))
    expect(decoded.ok).toBe(true)
    if (decoded.ok) {
      expect(decoded.channelId).toBe(9)
      expect(Array.from(decoded.payload)).toEqual([0xaa, 0xbb])
    }
  })
})
