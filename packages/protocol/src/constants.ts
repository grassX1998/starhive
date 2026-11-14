/**
 * 协议常量。
 *
 * 协议版本采用区间语义：gateway 接受 [PROTOCOL_MIN_SUPPORTED, PROTOCOL_VERSION]。
 * hello.protocol 超出区间时以 PROTOCOL_UNSUPPORTED 拒绝（architecture.md §2）。
 */
export const PROTOCOL_VERSION = 1
export const PROTOCOL_MIN_SUPPORTED = 1

/** 二进制终端帧头：u32 大端 channelId。 */
export const BINARY_FRAME_HEADER_BYTES = 4

/** 单个二进制终端帧上限（含 4 字节帧头）。 */
export const MAX_BINARY_FRAME_BYTES = 1024 * 1024

/** u32 上限，channelId 与 connGen 的取值边界。 */
export const MAX_U32 = 0xffffffff

/** ws bufferedAmount 上限；超出时终端 channel 以 slow_consumer 关闭。 */
export const MAX_WS_BUFFERED_BYTES = 4 * 1024 * 1024
