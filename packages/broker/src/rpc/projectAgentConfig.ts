import {
  collectSecretRefs,
  hasAgentConfigV6,
  hasAgentConfigV7,
  hasAgentConfigV8,
  hasEnginesV2,
  projectEffectiveAgentConfigWithoutModels,
  projectEffectiveAgentConfigWithoutSystemEngines,
  projectEffectiveAgentConfigWithoutV6,
  projectEffectiveAgentConfigWithoutV7,
  projectEffectiveAgentConfigWithoutV8,
  type AgentConfigApplyBody,
  type BrokerFeature,
} from '@starhive/protocol'

/**
 * 按连接协商特性投影 `agentConfig.apply` 载荷：
 * - 未协商 `agentConfig.v2`：剥离模型目录；
 * - 未协商 `engines.v2`：剥离系统引擎开关；
 * - 未协商 `agentConfig.v6`：剥离 Provider 代理策略；
 * - 未协商 `agentConfig.v7`：剥离 Host Agent 默认模型配置；
 * - 未协商 `agentConfig.v8`：剥离 Skill `onlyDevices`/`env`，并裁剪多余 secrets。
 */
export function projectAgentConfigApplyForNegotiated(
  body: AgentConfigApplyBody,
  negotiated: readonly BrokerFeature[],
  hasFeature: (feature: BrokerFeature) => boolean,
): AgentConfigApplyBody {
  let config =
    hasFeature('agentConfig.v2') || body.config.model === null
      ? body.config
      : projectEffectiveAgentConfigWithoutModels(body.config)
  if (!hasEnginesV2(negotiated)) {
    config = projectEffectiveAgentConfigWithoutSystemEngines(config)
  }
  if (!hasAgentConfigV6(negotiated)) {
    config = projectEffectiveAgentConfigWithoutV6(config)
  }
  if (!hasAgentConfigV7(negotiated)) {
    config = projectEffectiveAgentConfigWithoutV7(config)
  }
  let secrets = body.secrets
  if (!hasAgentConfigV8(negotiated)) {
    const next = projectEffectiveAgentConfigWithoutV8(config)
    if (next !== config) {
      config = next
      const allowed = new Set(collectSecretRefs(config))
      secrets = Object.fromEntries(
        Object.entries(body.secrets).filter(([id]) => allowed.has(id)),
      )
    }
  }
  return config === body.config && secrets === body.secrets
    ? body
    : { ...body, config, secrets }
}
