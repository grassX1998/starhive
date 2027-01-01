import { describe, expect, it } from 'vitest'

import type { GatewayWorkspaceInfo } from '../api/types'
import { resolveWorkspacePermissions, type WorkspacePermissions } from './workspacePermissions'

const CLOSED: WorkspacePermissions = {
  hasWorkspace: false,
  canWriteWorkspace: false,
  isRoot: false,
  canApproveJoin: false,
  canRejectJoin: false,
  canRevokeMember: false,
  canRemoveDevice: false,
  canSshOnboard: false,
}

const CASES: Array<{
  label: string
  params: {
    connectionCanWrite: boolean
    gatewayWorkspace?: GatewayWorkspaceInfo | undefined
    workspaceStatus?: { canWrite: boolean; isRoot: boolean } | null | undefined
  }
  expected: WorkspacePermissions
}> = [
  {
    label: '初始化未就绪或 /api/gateway 缺 workspace 字段时严格 fail-closed',
    params: { connectionCanWrite: true },
    expected: CLOSED,
  },
  {
    label: 'gatewayWorkspace 与 workspaceStatus 均为 null/undefined 时严格 fail-closed',
    params: { connectionCanWrite: true, gatewayWorkspace: undefined, workspaceStatus: null },
    expected: CLOSED,
  },
  {
    label: 'workspace 显式只读（canWrite: false）时拒绝写入且 isRoot=false',
    params: {
      connectionCanWrite: true,
      gatewayWorkspace: { workspaceId: 'ws_1', deviceId: 'dev-1', role: 'root', canWrite: false },
    },
    expected: { ...CLOSED, hasWorkspace: true },
  },
  {
    label: 'workspaceStatus 显式只读（canWrite: false, isRoot: true）时拒绝写入且 isRoot=false',
    params: {
      connectionCanWrite: true,
      workspaceStatus: { canWrite: false, isRoot: true },
    },
    expected: { ...CLOSED, hasWorkspace: true },
  },
  {
    label: 'WS 连接断开（connectionCanWrite: false）即使 root 可写也拒绝全部写操作',
    params: {
      connectionCanWrite: false,
      gatewayWorkspace: { workspaceId: 'ws_1', deviceId: 'dev-1', role: 'root', canWrite: true },
    },
    expected: { ...CLOSED, hasWorkspace: true },
  },
  {
    label: '合法 Zero-Hub member 节点可写工作区并拒绝入域申请，但不具 Root 治理权限',
    params: {
      connectionCanWrite: true,
      gatewayWorkspace: { workspaceId: 'ws_1', deviceId: 'dev-2', role: 'member', canWrite: true },
    },
    expected: {
      hasWorkspace: true,
      canWriteWorkspace: true,
      isRoot: false,
      canApproveJoin: false,
      canRejectJoin: true,
      canRevokeMember: false,
      canRemoveDevice: false,
      canSshOnboard: false,
    },
  },
  {
    label: '合法 Zero-Hub root 节点开放全部工作区与 Root 治理权限',
    params: {
      connectionCanWrite: true,
      gatewayWorkspace: { workspaceId: 'ws_1', deviceId: 'dev-1', role: 'root', canWrite: true },
    },
    expected: {
      hasWorkspace: true,
      canWriteWorkspace: true,
      isRoot: true,
      canApproveJoin: true,
      canRejectJoin: true,
      canRevokeMember: true,
      canRemoveDevice: true,
      canSshOnboard: true,
    },
  },
  {
    label: 'workspaceStatus 优先于 gatewayWorkspace 判定有效权限',
    params: {
      connectionCanWrite: true,
      gatewayWorkspace: { workspaceId: 'ws_1', deviceId: 'dev-1', role: 'member', canWrite: true },
      workspaceStatus: { canWrite: true, isRoot: true },
    },
    expected: {
      hasWorkspace: true,
      canWriteWorkspace: true,
      isRoot: true,
      canApproveJoin: true,
      canRejectJoin: true,
      canRevokeMember: true,
      canRemoveDevice: true,
      canSshOnboard: true,
    },
  },
]

describe('resolveWorkspacePermissions (fail-closed)', () => {
  it.each(CASES)('$label', ({ params, expected }) => {
    expect(resolveWorkspacePermissions(params)).toEqual(expected)
  })
})
