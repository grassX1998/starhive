/**
 * 终端会话的唯一键：同一设备上的同一会话对应一个键。
 *
 * 这是纯函数模块，App 状态与连接层共用，避免两份生成规则漂移。
 * 命名空间保留 `terminal` 前缀（历史标签 key、持久化与显示名都依赖它）。
 */
export function terminalKey(deviceId: string, session: string): string {
  return `terminal\u0000${deviceId}\u0000${session}`
}
