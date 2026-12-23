export {
  BrokerHeadscaleClient,
  BrokerHeadscaleError,
  loadTailnetProviderConfig,
  MAX_PRE_AUTH_KEY_TTL_MS,
  type BrokerHeadscaleClientOptions,
  type CreatePreAuthKeyInput,
  type HeadscalePolicyCheckResult,
  type HeadscalePolicySnapshot,
  type HeadscalePreAuthKey,
  type TailnetControlMetadata,
  type TailnetProviderConfig,
} from './headscaleClient.js'
export {
  computeCaSha256Base64Url,
  issueClientTailnetPreAuthKey,
  resolveTailnetControlMetadata,
} from './clientPreAuth.js'
export {
  BrokerTailnetPolicyService,
  WORKSPACE_TAILNET_POLICY_KEY,
  type BrokerTailnetPolicyServiceOptions,
  type WorkspaceTailnetPolicyRecord,
} from './policyService.js'
