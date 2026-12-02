/**
 * 终端会话的唯一键：同一设备上的同一会话对应一个键。
 *
 * 位于 `conn/` 基础传输层，供连接层与状态层单向共用，避免 `conn -> state` 反向依赖。
 * 命名空间保留 `terminal` 前缀（历史标签 key、持久化与显示名都依赖它）。
 */
export function terminalKey(deviceId: string, session: string): string {
  return `terminal\u0000${deviceId}\u0000${session}`
}
