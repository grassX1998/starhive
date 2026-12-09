import {
  collectSecretRefs,
  hasAgentConfigV8,
  projectEffectiveAgentConfigForNegotiated,
  projectEffectiveAgentConfigWithoutV8,
  type AgentConfigApplyBody,
  type BrokerFeature,
} from '@starhive/protocol'

/**
 * 按连接协商特性投影 `agentConfig.apply` 载荷：
 * - 完整覆盖 `agentConfig.v2`~`v8` 与 `engines.v2` 投影链；
 * - 未协商 `agentConfig.v8` 时，剥离 Skill `onlyDevices`/`env` 并按投影后的有效配置裁剪多余 secrets。
 */
export function projectAgentConfigApplyForNegotiated(
  body: AgentConfigApplyBody,
  negotiated: readonly BrokerFeature[],
  hasFeature: (feature: BrokerFeature) => boolean,
): AgentConfigApplyBody {
  const effectiveNegotiated = hasFeature('agentConfig.v2')
    ? negotiated
    : negotiated.filter(f => f !== 'agentConfig.v2')
  let config = projectEffectiveAgentConfigForNegotiated(body.config, effectiveNegotiated)
  let secrets = body.secrets
  if (!hasAgentConfigV8(effectiveNegotiated)) {
    const next = projectEffectiveAgentConfigWithoutV8(config)
    if (next !== config) {
      config = next
    }
    if (config !== body.config) {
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
