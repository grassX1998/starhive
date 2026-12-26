import type {
  BaseEnginePlatform,
  EngineLockByPlatform,
  EngineName,
  EnginePlatform,
  ManagedEngine,
  SystemEngine,
} from '../engines.js'

/** 模型通信协议（供 Provider 同步与插件匹配共用）。 */
export const AGENT_MODEL_PROTOCOLS = [
  'anthropic-messages',
  'openai-responses',
  'openai-chat',
] as const

export type AgentModelProtocol = (typeof AGENT_MODEL_PROTOCOLS)[number]

/** Agent 接入鉴权方式。 */
export const AGENT_AUTH_MODES = ['provider', 'subscription'] as const

export type AgentAuthMode = (typeof AGENT_AUTH_MODES)[number]

/** 共享条目兼容校验类别。 */
export const AGENT_CONFIG_ITEM_KINDS = ['skill', 'mcp', 'agent'] as const

export type AgentConfigItemKind = (typeof AGENT_CONFIG_ITEM_KINDS)[number]

export const ENGINE_COMPAT_LEVELS = ['full', 'partial', 'off', 'confirm'] as const

export type EngineCompatLevel = (typeof ENGINE_COMPAT_LEVELS)[number]

/** 兼容原因码；界面文案由 web 的 copy.ts 映射。 */
export const ENGINE_COMPAT_REASONS = {
  /** Codex 子代理无法限制工具：限制失效可能做出超出预期的修改，需用户确认。 */
  codexAgentTools: 'codex.agent.tool-restriction',
  /** Claude 的 MCP 忽略单独的工作目录。 */
  claudeMcpCwd: 'claude.mcp.cwd-ignored',
  /** Codex 不支持旧式 SSE 远程 MCP。 */
  codexMcpSse: 'codex.mcp.sse-unsupported',
  /** OpenCode 不支持旧式 SSE 远程 MCP。 */
  opencodeMcpSse: 'opencode.mcp.sse-unsupported',
  /** agy（ACP）不支持旧式 SSE 远程 MCP。 */
  agyMcpSse: 'agy.mcp.sse-unsupported',
  /** dsh（ACP）不支持旧式 SSE 远程 MCP。 */
  dshMcpSse: 'dsh.mcp.sse-unsupported',
  /** omo（Native）不支持旧式 SSE 远程 MCP。 */
  omoMcpSse: 'omo.mcp.sse-unsupported',
  /** 历史保留兼容码（agy 现已通过 agentConfig.v4 原生支持 Skills / Subagents）。 */
  agyUnsupported: 'agy.unsupported',
} as const

export type EngineCompatReason = (typeof ENGINE_COMPAT_REASONS)[keyof typeof ENGINE_COMPAT_REASONS]

export interface EngineCompatResult {
  level: EngineCompatLevel
  reasons: string[]
}

/** 兼容判定所需的最小结构视图，避免插件描述层与配置 schema 产生循环依赖。 */
export interface AgentCompatItemView {
  id?: string
  name?: string
  transport?: {
    type: 'stdio' | 'http' | 'sse'
    cwd?: string | undefined
  }
  tools?: 'all' | readonly string[]
}

export interface NpmPackageSpec {
  /** URL 编码后的 npm 包名（例如 `@anthropic-ai%2Fclaude-code-linux-x64`）。 */
  pkg: string
  /** 某些包按版本后缀分平台（例如 Codex 的 `-linux-x64`）。 */
  versionSuffix: string
  /** tarball 解包后的相对可执行文件路径。 */
  bin: string
}

export interface ManifestPlatformSpec {
  /** 相对于 manifest baseUrl 的平台 JSON 路径（如 `/manifests/linux_amd64.json`）。 */
  path: string
  /** 归档解包后的相对可执行文件路径。 */
  bin: string
  /** 解包体积上限估算（字节），用于严格解包限额。 */
  estimatedUnpackedSize: number
}

export interface OfficialManifestSpec {
  /** 官方版本清单服务基础 URL。 */
  baseUrl: string
  /** 平台清单映射（三 POSIX 平台必填，win32-x64 按需提供）。 */
  platforms: Record<BaseEnginePlatform, ManifestPlatformSpec> &
    Partial<Record<EnginePlatform, ManifestPlatformSpec>>
}

export interface GithubBinaryReleasePlatformSpec {
  /** GitHub Release 资产文件名（如 `omo-linux-x64`、`omo-windows-x64.exe`）。 */
  assetName: string
  /** 落盘后的相对可执行文件路径（如 `omo`、`omo.exe`）。 */
  bin: string
  /** 解包/下载体积估算（字节），用于下载限额。 */
  estimatedUnpackedSize: number
}

export interface GithubBinaryReleaseSpec {
  /** GitHub 仓库 `owner/repo`（如 `code-yeongyu/oh-my-openagent`）。 */
  repo: string
  /** 可选轻量版本通道 URL（纯文本版本号，优先于 GitHub API 规避匿名限流）。 */
  channelUrl?: string
  /** Release tag 前缀，默认 `'v'`。 */
  tagPrefix?: string
  /** 校验和资产文件名，默认 `'SHA256SUMS'`。 */
  checksumAsset?: string
  /** 各平台原生单文件二进制资产映射。 */
  platforms: Record<BaseEnginePlatform, GithubBinaryReleasePlatformSpec> &
    Partial<Record<EnginePlatform, GithubBinaryReleasePlatformSpec>>
}

export const ENGINE_NPM_DIST_TAGS = ['latest', 'next', 'alpha'] as const

export type EngineNpmDistTag = (typeof ENGINE_NPM_DIST_TAGS)[number]

export interface NpmPackageInstallSpec {
  /** npm 包名（如 `@deepseek-ai/dsh`）。 */
  packageName: string
  /** URL 编码后的 npm 包名（如 `@deepseek-ai%2Fdsh`），用于查询 registry 元数据。 */
  encodedPackageName: string
  /** 默认发布通道（如 `'latest'`）。 */
  defaultDistTag: EngineNpmDistTag
  /** 支持切换的发布通道列表（如 `['latest', 'next', 'alpha']`）。 */
  distTags: readonly EngineNpmDistTag[]
  /** 包内 `node_modules/.bin/<bin>` 可执行名（如 `'dsh'`）。 */
  bin: string
  /** 安装体积估算（字节）。 */
  estimatedUnpackedSize: number
}

export interface AgentPluginManagedLifecycle {
  kind: 'managed'
  binary: string
  updateArgs: readonly string[]
  updateCommandDisplay: string
  /** npm registry 分平台单二进制 tarball 分发规格。 */
  npmPackages?: Record<BaseEnginePlatform, NpmPackageSpec> &
    Partial<Record<EnginePlatform, NpmPackageSpec>>
  /** 官方 JSON manifest 分发规格（agy）。 */
  manifest?: OfficialManifestSpec
  /** GitHub Releases 单文件原生二进制 + SHA256SUMS 分发规格（omo）。 */
  githubBinaryRelease?: GithubBinaryReleaseSpec
  /** 隔离前缀 npm-package 托管安装规格（dsh，支持 distTag 通道）。 */
  npmPackage?: NpmPackageInstallSpec
  /** 开启全局自动热更新且未显式覆盖单引擎开关时，该引擎是否默认纳入自动热更新。 */
  autoUpdateDefault?: boolean
  /** 内置默认锁定清单（纯 npm-package 托管 CLI 如 dsh 可省略）。 */
  defaultLock?: EngineLockByPlatform
  /** 是否支持用户输入任意历史版本号（manifest 源仅提供当前官方最新版）。 */
  supportsArbitraryVersion: boolean
}

export type AgentPluginLifecycle = AgentPluginManagedLifecycle

export interface AgentSubscriptionModelPreset {
  value: string
  label: string
}

export interface AgentPluginAuthCapability {
  modes: readonly AgentAuthMode[]
  defaultMode: AgentAuthMode
  loginCommand?: string
  subscriptionModelPresets?: readonly AgentSubscriptionModelPreset[]
}

export interface AgentPluginInstructionsCapability {
  /** file：写入隔离配置目录文件；runtime-append：经协议/启动参数动态追加。 */
  delivery: 'file' | 'runtime-append'
  /** 投递目标文件名或协议位置（用于 UI 展示与预览）。 */
  targetDisplay: string
  targetFiles: readonly string[]
  supportsPerAgentAppend: boolean
}

export interface AgentPluginSkillsCapability {
  /** directory：落盘 skills/<name>/SKILL.md + 指令引导；prompt-inline：内联注入统一指令流。 */
  delivery: 'directory' | 'prompt-inline'
  targetDisplay: string
  supportsUserSkills: boolean
  supportsBuiltinSkills: boolean
}

export interface AgentPluginMcpCapability {
  delivery: 'file' | 'acp-runtime'
  supportedTransports: readonly ('stdio' | 'http' | 'sse')[]
  supportsCwd: boolean
  supportsTimeout: boolean
  targetDisplay: string
}

export type AgentSubagentSchemaKind = 'claude-md' | 'codex-toml' | 'opencode-orchestrated' | 'agy-md' | 'dsh-md' | 'omo-md'

export interface AgentPluginSubagentsCapability {
  supported: boolean
  schemaKind?: AgentSubagentSchemaKind
  supportsToolRestriction: boolean
  targetDisplay: string
}

/**
 * 内置 Skill 适配参数：各 Agent 插件声明自身原生环境差异，
 * 内置 Skill 据此动态合成该插件的精简指令引导，不再在 systemSkills.ts 中硬编码具体引擎字段。
 */
export interface BuiltinSkillAdapterHints {
  /** 原生计划目录说明（如 Antigravity 的 `brain/<conversation-id>/`）。 */
  nativePlanHint?: string
  /** 原生提问工具名（如 Antigravity 的 `ask_question`；未填则用通用「原生问题卡」）。 */
  questionToolName?: string
  /** 是否在指令引导中强调内置 skill 名称（目录投递通常有独立 SKILL.md 可查阅）。 */
  referenceSkillFile: boolean
}

export interface AgentPluginCapabilities {
  instructions: AgentPluginInstructionsCapability
  skills: AgentPluginSkillsCapability
  mcp: AgentPluginMcpCapability
  subagents: AgentPluginSubagentsCapability
  /** 该插件注册的专属配置扩展标识（如 `['opencode-plugins']`）。 */
  extensions: readonly string[]
}

/**
 * Agent 插件声明式元数据契约（protocol 层纯数据 + 纯函数，零 IO）。
 * 新增 Agent 时只需新增一个满足本契约的插件描述并在 registry 注册。
 */
export interface AgentPluginDescriptor<TId extends EngineName = EngineName> {
  readonly id: TId
  readonly label: string
  readonly shortLabel: string
  readonly description: string
  readonly icon: TId
  readonly lifecycle: AgentPluginLifecycle
  readonly auth: AgentPluginAuthCapability
  readonly protocols: readonly AgentModelProtocol[]
  readonly capabilities: AgentPluginCapabilities
  readonly builtinSkillAdapter: BuiltinSkillAdapterHints
  compat(kind: AgentConfigItemKind, item: AgentCompatItemView): EngineCompatResult
}

export type ManagedAgentPluginDescriptor<TId extends ManagedEngine = ManagedEngine> =
  AgentPluginDescriptor<TId>

export type SystemAgentPluginDescriptor<TId extends SystemEngine = SystemEngine> =
  AgentPluginDescriptor<TId>
