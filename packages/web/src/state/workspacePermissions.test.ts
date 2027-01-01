import { describe, expect, it } from 'vitest'

import type { GatewayInfoResponse } from '../api/types'
import { resolveWorkspacePermissions, type WorkspacePermissions } from './workspacePermissions'

const BASE_GATEWAY: GatewayInfoResponse = {
  version: '0.157.3',
  protocol: 1,
  startedAt: '2027-01-01T00:00:00.000Z',
}

const CASES: Array<{
  label: string
  gatewayInfo: GatewayInfoResponse | undefined
  connectionCanWrite: boolean
  expected: WorkspacePermissions
}> = [
  {
    label: '初始化未就绪（gatewayInfo 为 undefined）',
    gatewayInfo: undefined,
    connectionCanWrite: true,
    expected: { hasWorkspace: false, canWriteWorkspace: false, isRoot: false, role: undefined },
  },
  {
    label: '/api/gateway 降级缺失 workspace 字段',
    gatewayInfo: BASE_GATEWAY,
    connectionCanWrite: true,
    expected: { hasWorkspace: false, canWriteWorkspace: false, isRoot: false, role: undefined },
  },
  {
    label: 'workspace 显式只读（canWrite: false）',
    gatewayInfo: {
      ...BASE_GATEWAY,
      workspace: { workspaceId: 'ws-1', deviceId: 'dev-1', role: 'root', canWrite: false },
    },
    connectionCanWrite: true,
    expected: { hasWorkspace: true, canWriteWorkspace: false, isRoot: false, role: 'root' },
  },
  {
    label: 'WS 连接断开（connectionCanWrite: false）即使 workspace.canWrite 为 true 也拒绝写入',
    gatewayInfo: {
      ...BASE_GATEWAY,
      workspace: { workspaceId: 'ws-1', deviceId: 'dev-1', role: 'root', canWrite: true },
    },
    connectionCanWrite: false,
    expected: { hasWorkspace: true, canWriteWorkspace: false, isRoot: false, role: 'root' },
  },
  {
    label: '合法 Zero-Hub member 节点可写但非 root',
    gatewayInfo: {
      ...BASE_GATEWAY,
      workspace: { workspaceId: 'ws-1', deviceId: 'dev-2', role: 'member', canWrite: true },
    },
    connectionCanWrite: true,
    expected: { hasWorkspace: true, canWriteWorkspace: true, isRoot: false, role: 'member' },
  },
  {
    label: '合法 Zero-Hub root 节点同时具备写权限与 isRoot',
    gatewayInfo: {
      ...BASE_GATEWAY,
      workspace: { workspaceId: 'ws-1', deviceId: 'dev-1', role: 'root', canWrite: true },
    },
    connectionCanWrite: true,
    expected: { hasWorkspace: true, canWriteWorkspace: true, isRoot: true, role: 'root' },
  },
]

describe('resolveWorkspacePermissions (fail-closed)', () => {
  it.each(CASES)('$label', ({ gatewayInfo, connectionCanWrite, expected }) => {
    expect(resolveWorkspacePermissions(gatewayInfo, connectionCanWrite)).toEqual(expected)
  })
})
