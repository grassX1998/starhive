import {
  hasAgentConfigV3,
  hasAgentConfigV4,
  hasAgentConfigV5,
  hasAgentConfigV6,
  hasAgentConfigV7,
  hasEnginesV2,
} from '../features.js'
import type { EffectiveAgentConfig } from './effective.js'
import {
  projectEffectiveAgentConfigWithoutModels,
  projectEffectiveAgentConfigWithoutSystemEngines,
  projectEffectiveAgentConfigWithoutV3,
  projectEffectiveAgentConfigWithoutV4,
  projectEffectiveAgentConfigWithoutV6,
  projectEffectiveAgentConfigWithoutV7,
} from './project.js'
import type { AgentConfigModelTestResponse } from './rpc.js'
import { projectEffectiveAgentConfigWithoutV5 } from './skillSources.js'

/** 未协商 agentConfig.v6 的 Web POST /api/agent-config/model-test：剥离分协议 checks 详情数组。 */
export function projectAgentConfigModelTestResponseWithoutV6(
  response: AgentConfigModelTestResponse,
): AgentConfigModelTestResponse {
  if (response.checks === undefined) return response
  const { checks: _checks, ...rest } = response
  return rest
}

/**
 * Broker 侧按本次连接协商特性执行完整的 EffectiveAgentConfig 兼容投影链（v2~v7 与 engines.v2），
 * 防止任意低协商连接上的 `agentConfig.apply` 携带未协商的新字段。
 */
export function projectEffectiveAgentConfigForNegotiated(
  config: EffectiveAgentConfig,
  negotiated: Iterable<string>,
): EffectiveAgentConfig {
  const features = new Set(negotiated)
  let next = config
  if (!features.has('agentConfig.v2') && next.model !== null) {
    next = projectEffectiveAgentConfigWithoutModels(next)
  }
  if (!hasEnginesV2(features)) {
    next = projectEffectiveAgentConfigWithoutSystemEngines(next)
  }
  if (!hasAgentConfigV3(features)) {
    next = projectEffectiveAgentConfigWithoutV3(next)
  }
  if (!hasAgentConfigV4(features)) {
    next = projectEffectiveAgentConfigWithoutV4(next)
  }
  if (!hasAgentConfigV5(features)) {
    next = projectEffectiveAgentConfigWithoutV5(next)
  }
  if (!hasAgentConfigV6(features)) {
    next = projectEffectiveAgentConfigWithoutV6(next)
  }
  if (!hasAgentConfigV7(features)) {
    next = projectEffectiveAgentConfigWithoutV7(next)
  }
  return next
}
