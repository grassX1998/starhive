import type { ChatEngine, EffectiveAgentConfig, EngineName } from '@starhive/protocol'

import {
  BROKER_AGENT_PLUGINS,
  agyBrokerPlugin,
  buildAcpMcpServers,
  claudeBrokerPlugin,
  codexBrokerPlugin,
  getBrokerAgentPlugin,
  opencodeBrokerPlugin,
  providerEnvKey,
  resolveEngineProvider,
  secretEnvName,
  type AcpMcpServerEntry,
  type RenderContext,
  type RenderedEngine,
  type RenderedFile,
  type ResolvedEngineProvider,
  type SecretValueLookup,
} from '../agentPlugins/index.js'

export { safeName, uniqueSafeNames } from '../shared/naming.js'
export {
  buildAcpMcpServers,
  providerEnvKey,
  resolveEngineProvider,
  secretEnvName,
  type AcpMcpServerEntry,
  type RenderContext,
  type RenderedEngine,
  type RenderedFile,
  type ResolvedEngineProvider,
  type SecretValueLookup,
}

/**
 * Agent 配置渲染调度层：
 * 具体渲染实现已按垂直插件拆入 `packages/broker/src/agentPlugins/`，
 * 本文件保留对外统一入口与向后兼容导出。
 */

export function buildEngineEnv(
  config: EffectiveAgentConfig,
  engine: ChatEngine,
  secrets: SecretValueLookup,
): { env: Record<string, string>; model?: string } {
  return getBrokerAgentPlugin(engine).buildEnv(config, secrets)
}

export function renderSystemInstructions(
  config: EffectiveAgentConfig,
  blobs: ReadonlyMap<string, Buffer>,
): string {
  return agyBrokerPlugin.renderRuntimeInstructions!(config, blobs)
}

export function renderClaude(context: RenderContext): RenderedEngine {
  return claudeBrokerPlugin.renderConfig!(context)
}

export function renderCodex(context: RenderContext): RenderedEngine {
  return codexBrokerPlugin.renderConfig!(context)
}

export function renderOpencode(context: RenderContext): RenderedEngine {
  return opencodeBrokerPlugin.renderConfig!(context)
}

export function renderAgy(context: RenderContext): RenderedEngine {
  return agyBrokerPlugin.renderConfig!(context)
}

export function renderEngine(context: RenderContext, engine: EngineName): RenderedEngine {
  const plugin = getBrokerAgentPlugin(engine)
  if (plugin.renderConfig === undefined) {
    throw new Error(`agent plugin ${engine} does not implement renderConfig`)
  }
  return plugin.renderConfig(context)
}

export function renderAllEngines(context: RenderContext): RenderedEngine[] {
  return BROKER_AGENT_PLUGINS.filter(plugin => plugin.renderConfig !== undefined).map(plugin =>
    plugin.renderConfig!(context),
  )
}
