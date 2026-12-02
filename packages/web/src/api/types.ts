import type {
  AuthPrincipal,
  ClientMode,
  ConfigUpdateRequest,
  WorkspaceRole,
} from '@starhive/protocol'

/** protocol 只导出 schema；这里给出 Web 侧常用的推导类型别名。 */
export type BrokerConfigParams = ConfigUpdateRequest['params']

/** gateway 启用 TLS 时下发的证书信息（GET /api/gateway）。 */
export interface GatewayTlsInfo {
  caFingerprint: string
  serverPin: string
  caUrl: string
}

export interface GatewayTailnetEntry {
  name: string
  label: string
}

export interface GatewayTailnetInfo {
  entries: GatewayTailnetEntry[]
}

export interface GatewayWorkspaceInfo {
  workspaceId: string
  deviceId: string
  role: WorkspaceRole
  canWrite: boolean
}

export interface GatewayInfoResponse {
  version: string
  protocol: number
  startedAt: string
  updateAvailable?: { version: string }
  tls?: GatewayTlsInfo
  tailnet?: GatewayTailnetInfo
  workspace?: GatewayWorkspaceInfo
  principal?: AuthPrincipal
  clientMode?: ClientMode
}
