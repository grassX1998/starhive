import type { WorkspaceRole } from '@starhive/protocol'

import type { GatewayInfoResponse } from '../api/types'

export interface WorkspacePermissions {
  /** `/api/gateway` 是否已返回合法的工作区上下文。 */
  hasWorkspace: boolean
  /** 当前会话是否具备工作区写权限（fail-closed：初始化未就绪或缺少 workspace 一律 false）。 */
  canWriteWorkspace: boolean
  /** 当前节点是否具备 Root 治理写权限（fail-closed：需同时可写且 role === 'root'）。 */
  isRoot: boolean
  /** 当前工作区角色（缺失 workspace 上下文时为 undefined）。 */
  role: WorkspaceRole | undefined
}

/**
 * 统一解析前端工作区权限（严格 fail-closed）：
 * 当初始化尚未就绪或 `/api/gateway` 降级缺 `workspace` 字段时，
 * 一律返回 `canWriteWorkspace: false`、`isRoot: false`，杜绝历史 Hub 模式 fail-open 兜底。
 */
export function resolveWorkspacePermissions(
  gatewayInfo: GatewayInfoResponse | undefined,
  connectionCanWrite: boolean,
): WorkspacePermissions {
  const workspace = gatewayInfo?.workspace
  if (workspace === undefined) {
    return {
      hasWorkspace: false,
      canWriteWorkspace: false,
      isRoot: false,
      role: undefined,
    }
  }
  const canWriteWorkspace = connectionCanWrite && workspace.canWrite === true
  return {
    hasWorkspace: true,
    canWriteWorkspace,
    isRoot: canWriteWorkspace && workspace.role === 'root',
    role: workspace.role,
  }
}
