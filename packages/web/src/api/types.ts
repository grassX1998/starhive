import type {
  ConfigUpdateRequest,
  GatewayInfoResponse,
  GatewayTailnetEntry,
  GatewayTailnetInfo,
  GatewayTlsInfo,
  GatewayWorkspaceInfo,
} from '@starhive/protocol'

/** protocol 只导出 schema；这里给出 Web 侧常用的推导类型别名。 */
export type BrokerConfigParams = ConfigUpdateRequest['params']

export type {
  GatewayInfoResponse,
  GatewayTailnetEntry,
  GatewayTailnetInfo,
  GatewayTlsInfo,
  GatewayWorkspaceInfo,
}
