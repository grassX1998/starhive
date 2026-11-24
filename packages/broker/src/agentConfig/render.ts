import {
  effectiveEngineAuthOf,
  effectiveProvidersOf,
  isManagedEngine,
  resolveAgyMcpServers,
  type AgentText,
  type ChatEngine,
  type EffectiveAgentConfig,
  type ManagedEngine,
  type McpServer,
  type ProviderConfig,
  type Skill,
  type Subagent,
} from '@starhive/protocol'

/**
 * Agent 配置：把有效配置渲染成三引擎原生隔离配置目录。
 *
 * 渲染出的文件里只出现变量名引用，绝不写入密钥明文；真实值只经
 * `EngineRuntime.env` 交给 host 进程。三个引擎的目录结构：
 *
 * - Claude（CLAUDE_CONFIG_DIR）：`CLAUDE.md`、`skills/<name>/...`、
 *   `agents/<name>.md`、`mcp.json`（host 经 SDK `mcpServers` 传入）。
 * - Codex（CODEX_HOME）：`config.toml`、`instructions.md`、`AGENTS.md`、
 *   `skills/`、`agents/<name>.toml`（`model-catalog.json` 由适配器启动时生成）。
 * - OpenCode（OPENCODE_CONFIG_DIR / OPENCODE_CONFIG）：`opencode.json`、
 *   `AGENTS.md`、`skills/`、`agents/<name>.md`。
 *
 * 系统引擎 agy 没有渲染目录（A5）：MCP 与指令由适配器从有效配置直接取用。
 */

export type SecretValueLookup = (secretId: string) => string | undefined

export interface RenderedFile {
  /** 相对配置目录的 POSIX 路径。 */
  path: string
  data: Buffer
  /** 是否保留可执行位。 */
  executable: boolean
}

export interface RenderedEngine {
  engine: ManagedEngine
  files: RenderedFile[]
  env: Record<string, string>
  model?: string
}

export interface ResolvedEngineProvider {
  mode: 'provider' | 'subscription'
  providerId?: string
  provider?: ProviderConfig
  defaultModel?: string
}

const UNCONFIGURED_FALLBACK_MODEL = {
  name: '未配置',
  baseUrl: 'https://unused.invalid',
  keySecret: { secretId: 'unused' },
  defaultModels: {},
} as const

/** 为多 Provider（除 legacy magpie 保持旧名外）生成环境变量名。 */
export function providerEnvKey(providerId: string, engine: 'codex' | 'opencode'): string {
  if (providerId === 'magpie') return engine === 'codex' ? 'MAGPIE_API_KEY' : 'MAGPIE_KEY'
  const safe = providerId
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return `STARHIVE_PROVIDER_KEY_${safe.length > 0 ? safe : 'CUSTOM'}`
}

/** 解析单个托管引擎生效的鉴权通道（Provider / 官方订阅）与默认模型。 */
export function resolveEngineProvider(
  config: EffectiveAgentConfig,
  engine: ManagedEngine,
): ResolvedEngineProvider {
  const resolveInput = {
    model: config.model ?? UNCONFIGURED_FALLBACK_MODEL,
    ...(config.providers !== undefined ? { providers: config.providers } : {}),
    ...(config.engineAuth !== undefined ? { engineAuth: config.engineAuth } : {}),
  }
  const providers = effectiveProvidersOf(resolveInput)
  const auth = effectiveEngineAuthOf(resolveInput)[engine]
  if (auth.mode === 'subscription') {
    return {
      mode: 'subscription',
      ...(auth.defaultModel !== undefined ? { defaultModel: auth.defaultModel } : {}),
    }
  }
  const provider =
    (auth.providerId !== undefined
      ? providers.find(item => item.id === auth.providerId)
      : undefined) ?? providers[0]
  return {
    mode: 'provider',
    ...(provider !== undefined ? { providerId: provider.id, provider } : {}),
    ...(auth.defaultModel !== undefined ? { defaultModel: auth.defaultModel } : {}),
  }
}

export interface RenderContext {
  config: EffectiveAgentConfig
  /** sha256 → 原始内容。 */
  blobs: ReadonlyMap<string, Buffer>
  secrets: SecretValueLookup
  /** 配置目录绝对路径（Codex 的 model_catalog_json / model_instructions_file 需要绝对路径）。 */
  configDir: string
}

import { safeName, sha256Hex, uniqueSafeNames } from './naming.js'
export { safeName, uniqueSafeNames } from './naming.js'

/** secretId → 稳定的环境变量名（只暴露名字，不暴露值）。 */
export function secretEnvName(secretId: string): string {
  const digest = sha256Hex(secretId).slice(0, 16).toUpperCase()
  return `STARHIVE_SECRET_${digest}`
}

function textOf(value: AgentText | undefined, blobs: ReadonlyMap<string, Buffer>): string {
  if (value === undefined) return ''
  if (typeof value === 'string') return value
  const content = blobs.get(value.blob)
  if (content === undefined) {
    throw new Error(`missing blob ${value.blob} while rendering engine config`)
  }
  if (content.byteLength !== value.size) {
    throw new Error(`blob ${value.blob} size mismatch while rendering engine config`)
  }
  return content.toString('utf8')
}

function joinInstructions(parts: readonly string[]): string {
  return parts.filter(part => part.length > 0).join('\n\n')
}

function engineInstructionsFromBlobs(
  config: EffectiveAgentConfig,
  engine: ChatEngine,
  blobs: ReadonlyMap<string, Buffer>,
): string {
  const parts: string[] = [textOf(config.instructions.text, blobs)]
  if (config.instructions.deviceAppend !== undefined) {
    parts.push(textOf(config.instructions.deviceAppend, blobs))
  }
  // agy 只用全局正文（A3），不读 instructions.byEngine。
  const append = isManagedEngine(engine) ? config.instructions.byEngine?.[engine]?.append : undefined
  if (append !== undefined) parts.push(textOf(append, blobs))
  return joinInstructions(parts)
}

function skillFiles(skill: Skill, blobs: ReadonlyMap<string, Buffer>): RenderedFile[] {
  const files: RenderedFile[] = []
  for (const file of skill.files) {
    const content = blobs.get(file.sha256)
    if (content === undefined) {
      throw new Error(`missing skill file blob ${file.sha256}`)
    }
    files.push({ path: file.path, data: content, executable: file.executable })
  }
  return files
}

function skillMarkdown(skill: Skill, body: string): string {
  return `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n${body}\n`
}

function claudeAgentMarkdown(
  agent: Subagent,
  prompt: string,
  defaultModel: string | undefined,
): string {
  const model = agent.modelByEngine?.claude ?? agent.model ?? defaultModel
  const lines = ['---', `name: ${agent.name}`, `description: ${agent.description}`]
  if (model !== undefined) lines.push(`model: ${model}`)
  if (agent.tools !== 'all') lines.push(`tools: ${agent.tools.join(', ')}`)
  lines.push('---', '', prompt, '')
  return lines.join('\n')
}

function codexAgentToml(agent: Subagent, prompt: string): string {
  return [
    `name = ${tomlString(agent.name)}`,
    `description = ${tomlString(agent.description)}`,
    `developer_instructions = ${tomlString(prompt)}`,
    '',
  ].join('\n')
}

function opencodeAgentMarkdown(agent: Subagent, prompt: string, defaultModel?: string): string {
  const model = agent.modelByEngine?.opencode ?? agent.model ?? defaultModel
  const lines = ['---', `description: ${agent.description}`, 'mode: subagent']
  if (model !== undefined) lines.push(`model: ${model}`)
  lines.push('---', '', prompt, '')
  return lines.join('\n')
}

function tomlString(value: string): string {
  // TOML 基本字符串与 JSON 字符串的转义集合兼容（\\ \" \n \r \t \uXXXX）。
  return JSON.stringify(value)
}

function tomlArray(values: readonly string[] | undefined): string | undefined {
  if (values === undefined || values.length === 0) return undefined
  return `[${values.map(value => tomlString(value)).join(', ')}]`
}

/** 渲染一个 MCP 值：字面量原样，密钥引用改为变量名引用。 */
function renderClaudeHeaderValue(
  value: { literal: string } | { secret: { secretId: string } },
  env: Record<string, string>,
  secrets: SecretValueLookup,
): string {
  if ('literal' in value) return value.literal
  const name = secretEnvName(value.secret.secretId)
  const secret = secrets(value.secret.secretId)
  if (secret !== undefined) env[name] = secret
  return `\${${name}}`
}

function renderClaudeMcp(
  servers: readonly McpServer[],
  names: readonly string[],
  secrets: SecretValueLookup,
  env: Record<string, string>,
): Record<string, unknown> | undefined {
  if (servers.length === 0) return undefined
  const mcpServers: Record<string, unknown> = {}
  servers.forEach((server, index) => {
    const name = names[index] ?? safeName(server.id)
    const transport = server.transport
    if (transport.type === 'stdio') {
      const entry: Record<string, unknown> = { type: 'stdio', command: transport.command }
      if (transport.args !== undefined && transport.args.length > 0) entry.args = transport.args
      if (transport.cwd !== undefined) entry.cwd = transport.cwd
      if (transport.env !== undefined && Object.keys(transport.env).length > 0) {
        entry.env = Object.fromEntries(
          Object.entries(transport.env).map(([key, value]) => [
            key,
            renderClaudeHeaderValue(value, env, secrets),
          ]),
        )
      }
      mcpServers[name] = entry
      return
    }
    const entry: Record<string, unknown> = { type: transport.type, url: transport.url }
    if (transport.headers !== undefined && Object.keys(transport.headers).length > 0) {
      entry.headers = Object.fromEntries(
        Object.entries(transport.headers).map(([key, value]) => [
          key,
          renderClaudeHeaderValue(value, env, secrets),
        ]),
      )
    }
    mcpServers[name] = entry
  })
  return { mcpServers }
}

/**
 * 单引擎运行环境（模型服务地址/密钥与 MCP 引用到的密钥变量）；值只在内存。
 * 系统引擎 agy 用设备本机登录（A2）；托管引擎选择 `subscription` 时同样不注入模型服务环境变量。
 */
export function buildEngineEnv(
  config: EffectiveAgentConfig,
  engine: ChatEngine,
  secrets: SecretValueLookup,
): { env: Record<string, string>; model?: string } {
  const env: Record<string, string> = {}
  let model: string | undefined
  if (isManagedEngine(engine)) {
    const resolved = resolveEngineProvider(config, engine)
    model = resolved.defaultModel
    if (resolved.mode === 'provider' && resolved.provider !== undefined) {
      const key = secrets(resolved.provider.keySecret.secretId)
      if (engine === 'claude') {
        env.ANTHROPIC_BASE_URL = resolved.provider.baseUrl
        if (key !== undefined) env.ANTHROPIC_AUTH_TOKEN = key
        if (model !== undefined) env.ANTHROPIC_MODEL = model
      } else if (key !== undefined) {
        env[providerEnvKey(resolved.provider.id, engine)] = key
      }
    }
  }
  const servers = isManagedEngine(engine)
    ? config.mcp.filter(server => server.engines[engine].enabled)
    : resolveAgyMcpServers(config)
  for (const server of servers) {
    const values =
      server.transport.type === 'stdio' ? server.transport.env : server.transport.headers
    if (values === undefined) continue
    for (const value of Object.values(values)) {
      if (!('secret' in value)) continue
      const name = secretEnvName(value.secret.secretId)
      const secret = secrets(value.secret.secretId)
      if (secret !== undefined) env[name] = secret
    }
  }
  return { env, ...(model !== undefined ? { model } : {}) }
}

/**
 * 系统引擎 agy 的全局指令正文（A3/A5）：只用全局正文与本设备追加，不读 `instructions.byEngine`。
 * 由 apply 写入 rev 目录（`SYSTEM_INSTRUCTIONS_FILE`），会话启动时经
 * `_meta.antigravity.systemPrompt.append` 注入。
 */
export function renderSystemInstructions(
  config: EffectiveAgentConfig,
  blobs: ReadonlyMap<string, Buffer>,
): string {
  return engineInstructionsFromBlobs(config, 'agy', blobs)
}

/** ACP `mcpServers` 条目（与 chat/contracts 的 `AcpMcpServer` 同形）。 */
export type AcpMcpServerEntry =
  | { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
  | { type: 'http'; name: string; url: string; headers: Array<{ name: string; value: string }> }

/**
 * agy 的 MCP 集合（A3 派生）→ ACP 形状（A5）：stdio `{name,command,args,env:[{name,value}]}`、
 * http `{type:'http',name,url,headers:[{name,value}]}`；SSE 已由派生排除，这里兜底跳过。
 * 不依赖引擎的变量展开，密钥按值放入（只经私有 IPC 交给 host）；缺少的密钥省略该项。
 */
export function buildAcpMcpServers(
  servers: readonly McpServer[],
  secrets: SecretValueLookup,
): AcpMcpServerEntry[] {
  const names = uniqueSafeNames(servers.map(server => server.name))
  const result: AcpMcpServerEntry[] = []
  servers.forEach((server, index) => {
    const name = names[index] ?? safeName(server.id)
    const transport = server.transport
    const pairs = (values: Record<string, { literal: string } | { secret: { secretId: string } }> | undefined) => {
      const entries: Array<{ name: string; value: string }> = []
      for (const [key, value] of Object.entries(values ?? {})) {
        const resolved = 'literal' in value ? value.literal : secrets(value.secret.secretId)
        if (resolved !== undefined) entries.push({ name: key, value: resolved })
      }
      return entries
    }
    if (transport.type === 'stdio') {
      result.push({ name, command: transport.command, args: [...(transport.args ?? [])], env: pairs(transport.env) })
    } else if (transport.type === 'http') {
      result.push({ type: 'http', name, url: transport.url, headers: pairs(transport.headers) })
    }
  })
  return result
}

/** Claude：CLAUDE_CONFIG_DIR。 */
export function renderClaude(context: RenderContext): RenderedEngine {
  const { config, blobs, secrets } = context
  const base = buildEngineEnv(config, 'claude', secrets)
  const env: Record<string, string> = { ...base.env }
  const files: RenderedFile[] = []

  const instructions = engineInstructionsFromBlobs(config, 'claude', blobs)
  if (instructions.length > 0) {
    files.push({ path: 'CLAUDE.md', data: Buffer.from(`${instructions}\n`, 'utf8'), executable: false })
  }

  const claudeModel = resolveEngineProvider(config, 'claude').defaultModel
  const enabledSkills = config.skills.filter(skill => skill.engines.claude.enabled)
  const skillNames = uniqueSafeNames(enabledSkills.map(skill => skill.name))
  enabledSkills.forEach((skill, index) => {
    const name = skillNames[index] ?? safeName(skill.name)
    const body = textOf(skill.body, blobs)
    files.push({
      path: `skills/${name}/SKILL.md`,
      data: Buffer.from(skillMarkdown(skill, body), 'utf8'),
      executable: false,
    })
    for (const file of skillFiles(skill, blobs)) {
      files.push({
        path: `skills/${name}/${file.path}`,
        data: file.data,
        executable: file.executable,
      })
    }
  })

  const enabledAgents = config.agents.filter(agent => agent.engines.claude.enabled)
  const agentNames = uniqueSafeNames(enabledAgents.map(agent => agent.name))
  enabledAgents.forEach((agent, index) => {
    const name = agentNames[index] ?? safeName(agent.name)
    files.push({
      path: `agents/${name}.md`,
      data: Buffer.from(
        claudeAgentMarkdown(agent, textOf(agent.prompt, blobs), claudeModel),
        'utf8',
      ),
      executable: false,
    })
  })

  const enabledMcp = config.mcp.filter(server => server.engines.claude.enabled)
  const mcpNames = uniqueSafeNames(enabledMcp.map(server => server.name))
  const mcpJson = renderClaudeMcp(enabledMcp, mcpNames, secrets, env)
  if (mcpJson !== undefined) {
    files.push({ path: 'mcp.json', data: Buffer.from(`${JSON.stringify(mcpJson, null, 2)}\n`), executable: false })
  }

  return {
    engine: 'claude',
    files,
    env,
    ...(base.model !== undefined ? { model: base.model } : {}),
  }
}

interface CodexMcpEntry {
  section: string
  lines: string[]
}

function renderCodexMcp(
  servers: readonly McpServer[],
  names: readonly string[],
  env: Record<string, string>,
  secrets: SecretValueLookup,
): CodexMcpEntry[] {
  const entries: CodexMcpEntry[] = []
  servers.forEach((server, index) => {
    const name = names[index] ?? safeName(server.id)
    const lines: string[] = []
    const transport = server.transport
    if (transport.type === 'stdio') {
      lines.push(`command = ${tomlString(transport.command)}`)
      const args = tomlArray(transport.args)
      if (args !== undefined) lines.push(`args = ${args}`)
      if (transport.cwd !== undefined) lines.push(`cwd = ${tomlString(transport.cwd)}`)
      const literalEnv: string[] = []
      const secretEnv: string[] = []
      for (const [key, value] of Object.entries(transport.env ?? {})) {
        if ('literal' in value) {
          literalEnv.push(`${tomlString(key)} = ${tomlString(value.literal)}`)
        } else {
          const variable = secretEnvName(value.secret.secretId)
          secretEnv.push(variable)
          const secret = secrets(value.secret.secretId)
          if (secret !== undefined) env[variable] = secret
        }
      }
      if (literalEnv.length > 0) lines.push(`env = { ${literalEnv.join(', ')} }`)
      if (secretEnv.length > 0) lines.push(`env_vars = ${tomlArray(secretEnv)}`)
    } else {
      lines.push(`url = ${tomlString(transport.url)}`)
      const literalHeaders: string[] = []
      const secretHeaders: string[] = []
      let bearer: string | undefined
      for (const [key, value] of Object.entries(transport.headers ?? {})) {
        if ('literal' in value) {
          literalHeaders.push(`${tomlString(key)} = ${tomlString(value.literal)}`)
          continue
        }
        const variable = secretEnvName(value.secret.secretId)
        const secret = secrets(value.secret.secretId)
        if (secret !== undefined) env[variable] = secret
        if (key.toLowerCase() === 'authorization') bearer = variable
        else secretHeaders.push(`${tomlString(key)} = ${tomlString(variable)}`)
      }
      if (bearer !== undefined) lines.push(`bearer_token_env_var = ${tomlString(bearer)}`)
      if (literalHeaders.length > 0) lines.push(`http_headers = { ${literalHeaders.join(', ')} }`)
      if (secretHeaders.length > 0) {
        lines.push(`env_http_headers = { ${secretHeaders.join(', ')} }`)
      }
    }
    if (server.startupTimeoutSec !== undefined) {
      lines.push(`startup_timeout_sec = ${server.startupTimeoutSec}`)
    }
    if (server.toolTimeoutSec !== undefined) {
      lines.push(`tool_timeout_sec = ${server.toolTimeoutSec}`)
    }
    entries.push({ section: `[mcp_servers.${tomlString(name)}]`, lines })
  })
  return entries
}

/** Codex：CODEX_HOME。 */
export function renderCodex(context: RenderContext): RenderedEngine {
  const { config, blobs, secrets, configDir } = context
  const base = buildEngineEnv(config, 'codex', secrets)
  const env: Record<string, string> = { ...base.env }
  const files: RenderedFile[] = []
  const lines: string[] = []

  const resolved = resolveEngineProvider(config, 'codex')
  const codexModel = resolved.defaultModel
  if (codexModel !== undefined) lines.push(`model = ${tomlString(codexModel)}`)
  if (resolved.mode === 'provider' && resolved.provider !== undefined) {
    lines.push(`model_provider = ${tomlString(resolved.provider.id)}`)
  }
  if (resolved.provider !== undefined || config.model !== null) {
    lines.push('approvals_reviewer = "user"')
  }

  const instructions = engineInstructionsFromBlobs(config, 'codex', blobs)
  if (instructions.length > 0) {
    files.push({ path: 'instructions.md', data: Buffer.from(`${instructions}\n`, 'utf8'), executable: false })
    lines.push(`model_instructions_file = ${tomlString(`${configDir}/instructions.md`)}`)
    // 实测 model_instructions_file 生效（0.162.1）；AGENTS.md 作为兼容副本，不依赖它。
    files.push({ path: 'AGENTS.md', data: Buffer.from(`${instructions}\n`, 'utf8'), executable: false })
  }

  if (codexModel !== undefined) {
    // 目录内容由 Codex 适配器启动时用锁定版本的 `codex debug models` 生成（见 codexCatalog.ts），
    // 这里只声明路径：手写条目会缺字段（0.162.1 要求 experimental_supported_tools 等）
    // 并丢掉官方系统提示词。
    lines.push(`model_catalog_json = ${tomlString(`${configDir}/model-catalog.json`)}`)
  }

  if (resolved.mode === 'provider' && resolved.provider !== undefined) {
    const providerKey = /^[A-Za-z0-9_-]+$/.test(resolved.provider.id)
      ? resolved.provider.id
      : tomlString(resolved.provider.id)
    lines.push('')
    lines.push(`[model_providers.${providerKey}]`)
    lines.push(`name = ${tomlString(resolved.provider.id)}`)
    lines.push(`base_url = ${tomlString(`${resolved.provider.baseUrl.replace(/\/+$/, '')}/v1`)}`)
    lines.push(`env_key = ${tomlString(providerEnvKey(resolved.provider.id, 'codex'))}`)
    lines.push('wire_api = "responses"')
    lines.push('requires_openai_auth = false')
    lines.push('request_max_retries = 1')
    lines.push('stream_max_retries = 1')
  }

  lines.push('')
  lines.push('[shell_environment_policy]')
  lines.push('inherit = "core"')
  lines.push('ignore_default_excludes = false')

  const enabledMcp = config.mcp.filter(server => server.engines.codex.enabled)
  const mcpNames = uniqueSafeNames(enabledMcp.map(server => server.name))
  for (const entry of renderCodexMcp(enabledMcp, mcpNames, env, secrets)) {
    lines.push('')
    lines.push(entry.section)
    lines.push(...entry.lines)
  }

  files.push({ path: 'config.toml', data: Buffer.from(`${lines.join('\n')}\n`, 'utf8'), executable: false })

  const enabledSkills = config.skills.filter(skill => skill.engines.codex.enabled)
  const skillNames = uniqueSafeNames(enabledSkills.map(skill => skill.name))
  enabledSkills.forEach((skill, index) => {
    const name = skillNames[index] ?? safeName(skill.name)
    files.push({
      path: `skills/${name}/SKILL.md`,
      data: Buffer.from(skillMarkdown(skill, textOf(skill.body, blobs)), 'utf8'),
      executable: false,
    })
    for (const file of skillFiles(skill, blobs)) {
      files.push({
        path: `skills/${name}/${file.path}`,
        data: file.data,
        executable: file.executable,
      })
    }
  })

  const enabledAgents = config.agents.filter(agent => agent.engines.codex.enabled)
  const agentNames = uniqueSafeNames(enabledAgents.map(agent => agent.name))
  enabledAgents.forEach((agent, index) => {
    const name = agentNames[index] ?? safeName(agent.name)
    files.push({
      path: `agents/${name}.toml`,
      data: Buffer.from(codexAgentToml(agent, textOf(agent.prompt, blobs)), 'utf8'),
      executable: false,
    })
  })

  return {
    engine: 'codex',
    files,
    env,
    ...(base.model !== undefined ? { model: base.model } : {}),
  }
}

function opencodeValue(
  value: { literal: string } | { secret: { secretId: string } },
  env: Record<string, string>,
  secrets: SecretValueLookup,
): string {
  if ('literal' in value) return value.literal
  const name = secretEnvName(value.secret.secretId)
  const secret = secrets(value.secret.secretId)
  if (secret !== undefined) env[name] = secret
  return `{env:${name}}`
}

interface OpencodeMcpEntry {
  name: string
  config: Record<string, unknown>
}

function renderOpencodeMcp(
  servers: readonly McpServer[],
  names: readonly string[],
  env: Record<string, string>,
  secrets: SecretValueLookup,
): OpencodeMcpEntry[] {
  return servers.map((server, index) => {
    const name = names[index] ?? safeName(server.id)
    const transport = server.transport
    if (transport.type === 'stdio') {
      const entry: Record<string, unknown> = {
        type: 'local',
        command: [transport.command, ...(transport.args ?? [])],
        enabled: true,
      }
      if (transport.env !== undefined && Object.keys(transport.env).length > 0) {
        entry.environment = Object.fromEntries(
          Object.entries(transport.env).map(([key, value]) => [
            key,
            opencodeValue(value, env, secrets),
          ]),
        )
      }
      if (server.startupTimeoutSec !== undefined || server.toolTimeoutSec !== undefined) {
        entry.timeout = {
          ...(server.startupTimeoutSec !== undefined
            ? { startup: server.startupTimeoutSec * 1000 }
            : {}),
          ...(server.toolTimeoutSec !== undefined
            ? { catalog: server.toolTimeoutSec * 1000 }
            : {}),
        }
      }
      return { name, config: entry }
    }
    const entry: Record<string, unknown> = { type: 'remote', url: transport.url, enabled: true }
    if (transport.headers !== undefined && Object.keys(transport.headers).length > 0) {
      entry.headers = Object.fromEntries(
        Object.entries(transport.headers).map(([key, value]) => [
          key,
          opencodeValue(value, env, secrets),
        ]),
      )
    }
    if (server.startupTimeoutSec !== undefined || server.toolTimeoutSec !== undefined) {
      entry.timeout = {
        ...(server.startupTimeoutSec !== undefined
          ? { startup: server.startupTimeoutSec * 1000 }
          : {}),
        ...(server.toolTimeoutSec !== undefined
          ? { catalog: server.toolTimeoutSec * 1000 }
          : {}),
      }
    }
    return { name, config: entry }
  })
}

const OMO_SLIM_BUILTIN_ROLES = new Set(['oracle', 'explorer', 'designer', 'fixer', 'observer'])

/**
 * 合成单个 OpenCode / oh-my-opencode-slim agent 的 permission 映射。
 * 规则按对象键顺序求值、后者优先：auto 模式下先写 `"*": "allow"` 压住默认 ask（如 external_directory），
 * 再写显式拒绝项（如 `edit: "deny"`），确保明确禁止的权限不受影响。
 */
function buildOpencodePermission(
  autoPermission: boolean,
  editDeny?: boolean,
): Record<string, 'allow' | 'deny'> | undefined {
  const permission: Record<string, 'allow' | 'deny'> = {}
  if (autoPermission) permission['*'] = 'allow'
  if (editDeny === true) permission.edit = 'deny'
  return Object.keys(permission).length > 0 ? permission : undefined
}

function qualifyOpencodeModel(model: string, providerId: string | undefined): string {
  if (providerId === undefined || model.startsWith(`${providerId}/`)) return model
  return `${providerId}/${model}`
}

function stripOpencodeProviderPrefix(model: string, providerId: string | undefined): string {
  if (providerId !== undefined && model.startsWith(`${providerId}/`)) {
    return model.slice(providerId.length + 1)
  }
  return model
}

/** OpenCode：OPENCODE_CONFIG_DIR + OPENCODE_CONFIG。 */
export function renderOpencode(context: RenderContext): RenderedEngine {
  const { config, blobs, secrets, configDir } = context
  const base = buildEngineEnv(config, 'opencode', secrets)
  const env: Record<string, string> = { ...base.env }
  const files: RenderedFile[] = []
  const json: Record<string, unknown> = {
    update: 'disable',
    share: 'disabled',
    warming: false,
  }

  const opencodeCfg = config.opencode
  const omoSlim = opencodeCfg?.omoSlim
  const dcp = opencodeCfg?.dcp
  const omoSlimEnabled = omoSlim?.enabled === true
  const dcpEnabled = dcp?.enabled === true
  const autoPermission = (opencodeCfg?.permissionMode ?? 'auto') === 'auto'
  if (autoPermission) {
    json.permission = { '*': 'allow' }
  }

  const enabledAgents = config.agents.filter(agent => agent.engines.opencode.enabled)
  const agentNames = uniqueSafeNames(enabledAgents.map(agent => agent.name))

  const resolved = resolveEngineProvider(config, 'opencode')
  const providerId = resolved.mode === 'provider' ? resolved.provider?.id : undefined
  if (resolved.mode === 'provider' && resolved.provider !== undefined) {
    const models: Record<string, Record<string, unknown>> = {}
    const registerModel = (rawId: string, label?: string, contextWindow?: number): void => {
      const id = stripOpencodeProviderPrefix(rawId, resolved.provider!.id)
      const existing = models[id]
      const entry: Record<string, unknown> = { ...(existing ?? {}), name: label ?? existing?.name ?? id }
      if (contextWindow !== undefined) {
        entry.limit = {
          context: contextWindow,
          output: 32_000,
        }
      }
      models[id] = entry
    }
    if (resolved.defaultModel !== undefined) {
      registerModel(resolved.defaultModel)
    }
    for (const item of resolved.provider.models?.opencode ?? []) {
      registerModel(item.id, item.label ?? item.id, item.contextWindow)
    }
    if (opencodeCfg?.smallModel !== undefined) {
      registerModel(opencodeCfg.smallModel)
    }
    for (const agent of enabledAgents) {
      const agentModel = agent.modelByEngine?.opencode ?? agent.model
      if (agentModel !== undefined) registerModel(agentModel)
    }
    if (config.providers === undefined && config.model !== null) {
      for (const alias of Object.values(config.model.defaultModels)) {
        if (typeof alias === 'string') registerModel(alias)
      }
    } else if (config.engineAuth !== undefined) {
      for (const item of Object.values(config.engineAuth)) {
        if (
          item !== undefined &&
          item.mode === 'provider' &&
          (item.providerId ?? resolved.provider.id) === resolved.provider.id &&
          item.defaultModel !== undefined
        ) {
          registerModel(item.defaultModel)
        }
      }
    }
    json.providers = {
      [resolved.provider.id]: {
        package: '@opencode/ai/providers/anthropic-compatible',
        env: [providerEnvKey(resolved.provider.id, 'opencode')],
        settings: { baseURL: resolved.provider.baseUrl },
        ...(Object.keys(models).length > 0 ? { models } : {}),
      },
    }
  }

  if (opencodeCfg?.smallModel !== undefined) {
    json.small_model = qualifyOpencodeModel(opencodeCfg.smallModel, providerId)
  }

  const plugins: string[] = []
  if (omoSlimEnabled) {
    plugins.push(`oh-my-opencode-slim@${omoSlim.version ?? '3.0.7'}`)
  }
  if (dcpEnabled) {
    plugins.push(`@tarquinen/opencode-dcp@${dcp.version ?? 'latest'}`)
  }
  if (plugins.length > 0) {
    json.plugins = plugins
  }

  const instructions = engineInstructionsFromBlobs(config, 'opencode', blobs)
  if (instructions.length > 0) {
    files.push({ path: 'AGENTS.md', data: Buffer.from(`${instructions}\n`, 'utf8'), executable: false })
    json.instructions = [`${configDir}/AGENTS.md`]
  }

  const enabledMcp = config.mcp.filter(server => server.engines.opencode.enabled)
  const mcpNames = uniqueSafeNames(enabledMcp.map(server => server.name))
  if (enabledMcp.length > 0) {
    const servers: Record<string, unknown> = {}
    for (const entry of renderOpencodeMcp(enabledMcp, mcpNames, env, secrets)) {
      servers[entry.name] = entry.config
    }
    json.mcp = { servers }
  }

  const enabledSkills = config.skills.filter(skill => skill.engines.opencode.enabled)
  const skillNames = uniqueSafeNames(enabledSkills.map(skill => skill.name))
  if (enabledSkills.length > 0) {
    json.skills = { paths: [`${configDir}/skills`] }
  }
  enabledSkills.forEach((skill, index) => {
    const name = skillNames[index] ?? safeName(skill.name)
    files.push({
      path: `skills/${name}/SKILL.md`,
      data: Buffer.from(skillMarkdown(skill, textOf(skill.body, blobs)), 'utf8'),
      executable: false,
    })
    for (const file of skillFiles(skill, blobs)) {
      files.push({
        path: `skills/${name}/${file.path}`,
        data: file.data,
        executable: file.executable,
      })
    }
  })

  const opencodeModel = resolved.defaultModel
  if (omoSlimEnabled) {
    // 启用 oh-my-opencode-slim 时，由单一事实源 agents[] 自动合成 oh-my-opencode-slim.json，
    // 不再重复写原生 agents/*.md 与 opencode.json#agent，避免重复注册冲突。
    const presetName = providerId ?? 'default'
    const orchestratorPermission = buildOpencodePermission(autoPermission)
    const presetAgents: Record<string, unknown> = {
      orchestrator: {
        ...(opencodeModel !== undefined
          ? { model: qualifyOpencodeModel(opencodeModel, providerId) }
          : {}),
        skills: ['*'],
        mcps: omoSlim.orchestratorMcps ?? ['*', '!context7'],
        ...(orchestratorPermission !== undefined ? { permission: orchestratorPermission } : {}),
      },
    }
    const customAgents: Record<string, unknown> = {}
    enabledAgents.forEach((agent, index) => {
      const name = agentNames[index] ?? safeName(agent.name)
      const rawModel = agent.modelByEngine?.opencode ?? agent.model ?? opencodeModel
      const qualifiedModel =
        rawModel !== undefined ? qualifyOpencodeModel(rawModel, providerId) : undefined
      const override = omoSlim.agentOverrides?.[name] ?? omoSlim.agentOverrides?.[agent.id]
      const permission = buildOpencodePermission(autoPermission, override?.editDeny)
      const prompt = textOf(agent.prompt, blobs)
      if (OMO_SLIM_BUILTIN_ROLES.has(name)) {
        presetAgents[name] = {
          ...(qualifiedModel !== undefined ? { model: qualifiedModel } : {}),
          description: agent.description,
          prompt,
          skills: override?.skills ?? [],
          mcps: override?.mcps ?? [],
          ...(permission !== undefined ? { permission } : {}),
        }
      } else {
        customAgents[name] = {
          ...(qualifiedModel !== undefined ? { model: qualifiedModel } : {}),
          description: agent.description,
          prompt,
          orchestratorPrompt: override?.orchestratorPrompt ?? `@${name}\n${agent.description}`,
          skills: override?.skills ?? [],
          mcps: override?.mcps ?? [],
          ...(permission !== undefined ? { permission } : {}),
        }
      }
    })
    // 未在 agents[] 中显式定制、但未停用的内置角色，也需写入 permission 覆盖插件默认的 external_directory: ask。
    const disabledAgents = new Set(omoSlim.disabledAgents ?? [])
    for (const role of OMO_SLIM_BUILTIN_ROLES) {
      if (disabledAgents.has(role) || role in presetAgents) continue
      const override = omoSlim.agentOverrides?.[role]
      const permission = buildOpencodePermission(autoPermission, override?.editDeny)
      if (
        permission === undefined &&
        override?.skills === undefined &&
        override?.mcps === undefined
      ) {
        continue
      }
      presetAgents[role] = {
        ...(override?.skills !== undefined ? { skills: override.skills } : {}),
        ...(override?.mcps !== undefined ? { mcps: override.mcps } : {}),
        ...(permission !== undefined ? { permission } : {}),
      }
    }
    const omoJson: Record<string, unknown> = {
      preset: presetName,
      autoUpdate: false,
      ...(omoSlim.disabledAgents !== undefined && omoSlim.disabledAgents.length > 0
        ? { disabled_agents: omoSlim.disabledAgents }
        : {}),
      multiplexer: { type: 'none' },
      companion: { enabled: false },
      presets: { [presetName]: presetAgents },
      ...(Object.keys(customAgents).length > 0 ? { agents: customAgents } : {}),
    }
    files.push({
      path: 'oh-my-opencode-slim.json',
      data: Buffer.from(`${JSON.stringify(omoJson, null, 2)}\n`, 'utf8'),
      executable: false,
    })
    const orchestratorAppend = textOf(omoSlim.orchestratorAppend, blobs)
    if (orchestratorAppend.length > 0) {
      files.push({
        path: 'oh-my-opencode-slim/orchestrator_append.md',
        data: Buffer.from(`${orchestratorAppend}\n`, 'utf8'),
        executable: false,
      })
    }
  } else if (enabledAgents.length > 0) {
    const agents: Record<string, unknown> = {}
    enabledAgents.forEach((agent, index) => {
      const name = agentNames[index] ?? safeName(agent.name)
      agents[name] = {
        description: agent.description,
        mode: 'subagent',
        ...(autoPermission ? { permission: { '*': 'allow' } } : {}),
      }
      files.push({
        path: `agents/${name}.md`,
        data: Buffer.from(
          opencodeAgentMarkdown(agent, textOf(agent.prompt, blobs), opencodeModel),
          'utf8',
        ),
        executable: false,
      })
    })
    json.agent = agents
  }

  if (dcpEnabled) {
    const dcpJson = {
      enabled: true,
      autoUpdate: false,
      experimental: {
        allowSubAgents: dcp.allowSubAgents ?? true,
      },
      compress: {
        minContextLimit: dcp.minContextLimit ?? 80_000,
        maxContextLimit: dcp.maxContextLimit ?? 180_000,
      },
    }
    files.push({
      path: 'dcp.jsonc',
      data: Buffer.from(`${JSON.stringify(dcpJson, null, 2)}\n`, 'utf8'),
      executable: false,
    })
  }

  files.push({
    path: 'opencode.json',
    data: Buffer.from(`${JSON.stringify(json, null, 2)}\n`, 'utf8'),
    executable: false,
  })

  return {
    engine: 'opencode',
    files,
    env,
    ...(base.model !== undefined ? { model: base.model } : {}),
  }
}

export function renderEngine(context: RenderContext, engine: ManagedEngine): RenderedEngine {
  if (engine === 'claude') return renderClaude(context)
  if (engine === 'codex') return renderCodex(context)
  return renderOpencode(context)
}

export function renderAllEngines(context: RenderContext): RenderedEngine[] {
  return [renderClaude(context), renderCodex(context), renderOpencode(context)]
}

