import type {
  AgentPluginDescriptor,
  EffectiveAgentConfig,
  EngineAuthMode,
  EngineAuthStatus,
  EngineName,
  ManagedEngine,
  McpServer,
  ProviderConfig,
} from '@starhive/protocol'

import type { EngineAdapter, EngineRuntime } from '../chat/contracts.js'

export interface RenderedFile {
  /** 相对配置目录的 POSIX 路径。 */
  path: string
  data: Buffer
  /** 是否保留可执行位。 */
  executable: boolean
}

export type SecretValueLookup = (secretId: string) => string | undefined

export interface RenderedEngine {
  engine: EngineName
  files: RenderedFile[]
  env: Record<string, string>
  model?: string
}

export interface ResolvedEngineProvider {
  mode: EngineAuthMode
  providerId?: string
  provider?: ProviderConfig
  defaultModel?: string
}

export interface RenderContext {
  config: EffectiveAgentConfig
  /** sha256 → 原始内容。 */
  blobs: ReadonlyMap<string, Buffer>
  secrets: SecretValueLookup
  /** 配置目录绝对路径（Codex 的 model_catalog_json / model_instructions_file 需要绝对路径）。 */
  configDir: string
  /** 可选系统内置 MCP（如 starhive-tasks）；若用户未定义同名 MCP 则自动合并注入。 */
  builtinMcpServers?: readonly McpServer[]
}

export interface PluginExtraRuntimeContext {
  root: string
  config: EffectiveAgentConfig
  resolvedProvider: ResolvedEngineProvider
}

/**
 * Broker 侧垂直内聚的 Agent 插件契约：
 * 每个 Agent 将其配置渲染、环境变量、本机订阅凭据链接、运行时扩展、
 * 登录态探测与图形对话适配器工厂收口在单一模块中。
 */
export interface BrokerAgentPlugin<TId extends EngineName = EngineName> {
  readonly descriptor: AgentPluginDescriptor<TId>
  buildEnv(
    config: EffectiveAgentConfig,
    secrets: SecretValueLookup,
  ): { env: Record<string, string>; model?: string }
  renderConfig?(context: RenderContext): RenderedEngine
  renderRuntimeInstructions?(
    config: EffectiveAgentConfig,
    blobs: ReadonlyMap<string, Buffer>,
    configDir?: string,
  ): string
  syncSubscriptionSymlinks?(
    mode: EngineAuthMode,
    targetDir: string,
    userHome: string | undefined,
  ): Promise<void>
  resolveExtraRuntime?(context: PluginExtraRuntimeContext): Partial<EngineRuntime>
  probeLocalAuth(home: string, env?: NodeJS.ProcessEnv): Promise<EngineAuthStatus>
  createChatAdapter(): EngineAdapter
}
