export {
  SYSTEM_BASELINE_RULES,
  SYSTEM_TAG_SET,
  TAG_ADMIN,
  TAG_CLIENT,
  TAG_DEVICE,
  TAG_HUB,
  TAG_RELAY,
  TAILNET_DEFAULT_HUB_PORT,
  TAILNET_DEFAULT_PEER_PORT,
  TAILNET_EGRESS_PROXY_PORT,
  buildNodeViews,
  checkRouteDanger,
  detectRelayConverged,
  isExitNodeRoute,
  normalizePolicyJson,
  parsePortRanges,
  portMatchesSpec,
  type CompiledAclRule,
  type CompiledHeadscalePolicy,
  type CompiledPolicyTest,
  type HeadscaleNodeLike,
} from './tailnetPolicy/baseline.js'
export { compileTailnetPolicy, summarizePolicyChanges } from './tailnetPolicy/compiler.js'
export {
  analyzeTailnetPolicyDrift,
  type TailnetPolicyDriftAnalysis,
  type TailnetPolicyDriftInput,
} from './tailnetPolicy/drift.js'
export { simulateTailnetConnectivity } from './tailnetPolicy/simulator.js'
