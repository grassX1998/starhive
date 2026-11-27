import { createHash } from 'node:crypto'

export {
  buildNodeViews,
  checkRouteDanger,
  compileTailnetPolicy,
  detectRelayConverged,
  isExitNodeRoute,
  normalizePolicyJson,
  parsePortRanges,
  portMatchesSpec,
  simulateTailnetConnectivity,
  summarizePolicyChanges,
  SYSTEM_BASELINE_RULES,
  SYSTEM_TAG_SET,
  TAG_ADMIN,
  TAG_DEVICE,
  TAG_HUB,
  TAG_RELAY,
  TAILNET_DEFAULT_HUB_PORT as DEFAULT_HUB_PORT,
  TAILNET_DEFAULT_PEER_PORT as DEFAULT_PEER_PORT,
  TAILNET_EGRESS_PROXY_PORT as EGRESS_PROXY_PORT,
  type CompiledAclRule,
  type CompiledHeadscalePolicy,
  type CompiledPolicyTest,
  type HeadscaleNodeLike,
} from '@starhive/protocol'

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}
