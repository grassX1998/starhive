import { ENGINE_NAMES, type EngineAuthStatus, type EngineName } from '@starhive/protocol'

import { getBrokerAgentPlugin } from '../agentPlugins/index.js'

/**
 * 探测设备本机官方订阅登录态（只读结构检查，绝不读取/返回任何 token 或 API key 原文）。
 * 具体探测逻辑由各 Broker Agent 插件实现。
 */
export async function probeLocalEngineAuth(
  home: string,
  engine: EngineName,
  env?: NodeJS.ProcessEnv,
): Promise<EngineAuthStatus> {
  try {
    return await getBrokerAgentPlugin(engine).probeLocalAuth(home, env)
  } catch {
    return { loggedIn: false }
  }
}

export async function probeAllLocalEngineAuth(
  home: string,
  env?: NodeJS.ProcessEnv,
): Promise<Record<EngineName, EngineAuthStatus>> {
  const entries = await Promise.all(
    ENGINE_NAMES.map(async engine => [engine, await probeLocalEngineAuth(home, engine, env)] as const),
  )
  return Object.fromEntries(entries) as Record<EngineName, EngineAuthStatus>
}
