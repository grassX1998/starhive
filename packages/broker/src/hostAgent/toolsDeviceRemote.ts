import { asString, type HostToolsBackend } from './toolsShared.js'
import type { HostToolDefinition } from './types.js'

/**
 * 构建集群跨设备发现与远端 Host 委托控制面工具（hostAgent.remote.v1）：
 * - `list_devices`：按需查看集群内所有节点的在线态、角色权限、支持引擎及活跃/阻塞数；
 * - `delegate_to_remote_host`：在非被委托上下文中向远端单机 Host Agent 委托复杂编排。
 */
export function buildDeviceRemoteControlTools(
  backend: HostToolsBackend,
  options: { isRemoteDelegatedTurn?: boolean } = {},
): HostToolDefinition[] {
  const tools: HostToolDefinition[] = []

  if (backend.listDevices !== undefined) {
    tools.push({
      name: 'list_devices',
      description:
        '列出当前集群内所有计算节点（含本机与远端）的在线态、角色权限、支持引擎及活跃/阻塞任务数。',
      inputSchema: {
        type: 'object',
        properties: {
          includeOffline: { type: 'boolean', description: '是否包含离线设备，默认 true' },
        },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async input => {
        const includeOffline = input.includeOffline !== false
        const devices = await backend.listDevices!(includeOffline)
        return { text: JSON.stringify(devices, null, 2) }
      },
    })
  }

  if (options.isRemoteDelegatedTurn !== true && backend.delegateToRemoteHost !== undefined) {
    tools.push({
      name: 'delegate_to_remote_host',
      description:
        '将需要结合远端项目记忆/提案闭环的复杂编排需求委托给远端设备的单机 Host Agent 自治执行（简单查状态/创任务/停任务优先直接用带 deviceId 的 Task 工具）。',
      inputSchema: {
        type: 'object',
        required: ['deviceId', 'instruction'],
        properties: {
          deviceId: { type: 'string', description: '目标远端设备 ID' },
          projectPath: {
            type: 'string',
            description: '可选：聚焦远端指定托管项目路径作为委托上下文',
          },
          instruction: { type: 'string', description: '清晰的自包含委托需求说明' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async (input, ctx) => {
        const deviceId = asString(input.deviceId)
        const instruction = asString(input.instruction)
        if (!deviceId || !instruction) {
          return { text: '缺少必填参数 deviceId/instruction', isError: true }
        }
        const projectPath = asString(input.projectPath)
        const res = await backend.delegateToRemoteHost!(
          {
            deviceId,
            ...(projectPath !== undefined ? { projectPath } : {}),
            instruction,
          },
          ctx.signal,
        )
        return {
          text: JSON.stringify(res, null, 2),
          ...(res.ok ? {} : { isError: true }),
        }
      },
    })
  }

  return tools
}
