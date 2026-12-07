import { join } from 'node:path'

import {
  CODEX_AGENT_PLUGIN,
  type EffectiveAgentConfig,
  type EngineAuthMode,
  type EngineAuthStatus,
  type McpServer,
  type Subagent,
} from '@starhive/protocol'

import { safeName, uniqueSafeNames } from '../shared/naming.js'
import { createCodexAdapter } from '../chat/adapters/codex.js'
import {
  collectMcpSecretEnv,
  collectSkillEnv,
  collectSkillEnvKeys,
  ensureHostSymlink,
  extractJwtEmail,
  isRecord,
  mergeBuiltinMcpServers,
  normalizeOpenAiV1BaseUrl,
  providerEnvKey,
  readJsonObject,
  removeSymlinkIfPresent,
  resolveEngineProvider,
  resolveProviderBaseUrl,
  secretEnvName,
} from './shared/helpers.js'
import {
  engineInstructionsFromBlobs,
  renderDirectorySkills,
  textOf,
  withSystemSkillInstructions,
} from './shared/instructionsAndSkills.js'
import type {
  BrokerAgentPlugin,
  RenderContext,
  RenderedEngine,
  RenderedFile,
  SecretValueLookup,
} from './types.js'

function tomlString(value: string): string {
  return JSON.stringify(value)
}

function tomlArray(values: readonly string[] | undefined): string | undefined {
  if (values === undefined || values.length === 0) return undefined
  return `[${values.map(value => tomlString(value)).join(', ')}]`
}

function codexAgentToml(agent: Subagent, prompt: string): string {
  return [
    `name = ${tomlString(agent.name)}`,
    `description = ${tomlString(agent.description)}`,
    `developer_instructions = ${tomlString(prompt)}`,
    '',
  ].join('\n')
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

const CODEX_SHELL_CORE_ENV_KEYS = [
  'HOME',
  'LOGNAME',
  'PATH',
  'SHELL',
  'USER',
  'USERNAME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_*',
  'TERM',
] as const

function buildCodexEnv(
  config: EffectiveAgentConfig,
  secrets: SecretValueLookup,
): { env: Record<string, string>; model?: string } {
  const env: Record<string, string> = {}
  const resolved = resolveEngineProvider(config, 'codex')
  const model = resolved.defaultModel
  if (resolved.mode === 'provider' && resolved.provider !== undefined) {
    const key = secrets(resolved.provider.keySecret.secretId)
    if (key !== undefined) {
      env[providerEnvKey(resolved.provider.id, 'codex')] = key
    }
  }
  collectMcpSecretEnv(
    config.mcp.filter(server => server.engines.codex.enabled),
    secrets,
    env,
  )
  collectSkillEnv(config.skills, 'codex', secrets, env)
  return { env, ...(model !== undefined ? { model } : {}) }
}

function renderCodexConfig(context: RenderContext): RenderedEngine {
  const { config, blobs, secrets, configDir } = context
  const base = buildCodexEnv(config, secrets)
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

  const instructions = withSystemSkillInstructions(
    engineInstructionsFromBlobs(config, 'codex', blobs),
    'codex',
    config,
  )
  if (instructions.length > 0) {
    files.push({
      path: 'instructions.md',
      data: Buffer.from(`${instructions}\n`, 'utf8'),
      executable: false,
    })
    lines.push(`model_instructions_file = ${tomlString(`${configDir}/instructions.md`)}`)
    // 实测 model_instructions_file 生效（0.162.1）；AGENTS.md 作为兼容副本，不依赖它。
    files.push({
      path: 'AGENTS.md',
      data: Buffer.from(`${instructions}\n`, 'utf8'),
      executable: false,
    })
  }

  if (codexModel !== undefined) {
    lines.push(`model_catalog_json = ${tomlString(`${configDir}/model-catalog.json`)}`)
  }

  if (resolved.mode === 'provider' && resolved.provider !== undefined) {
    const providerKey = /^[A-Za-z0-9_-]+$/.test(resolved.provider.id)
      ? resolved.provider.id
      : tomlString(resolved.provider.id)
    lines.push('')
    lines.push(`[model_providers.${providerKey}]`)
    lines.push(`name = ${tomlString(resolved.provider.id)}`)
    lines.push(
      `base_url = ${tomlString(normalizeOpenAiV1BaseUrl(resolveProviderBaseUrl(resolved.provider, 'codex')))}`,
    )
    lines.push(`env_key = ${tomlString(providerEnvKey(resolved.provider.id, 'codex'))}`)
    lines.push('wire_api = "responses"')
    lines.push('requires_openai_auth = false')
    lines.push('request_max_retries = 1')
    lines.push('stream_max_retries = 1')
  }

  const skillEnvKeys = collectSkillEnvKeys(config.skills, 'codex')
  lines.push('')
  lines.push('[shell_environment_policy]')
  if (skillEnvKeys.length > 0) {
    lines.push('inherit = "all"')
    lines.push('ignore_default_excludes = true')
    lines.push(`include_only = ${tomlArray([...CODEX_SHELL_CORE_ENV_KEYS, ...skillEnvKeys])}`)
  } else {
    lines.push('inherit = "core"')
    lines.push('ignore_default_excludes = false')
  }

  const enabledMcp = mergeBuiltinMcpServers(
    config.mcp.filter(server => server.engines.codex.enabled),
    context.builtinMcpServers,
  )
  const mcpNames = uniqueSafeNames(enabledMcp.map(server => server.name))
  for (const entry of renderCodexMcp(enabledMcp, mcpNames, env, secrets)) {
    lines.push('')
    lines.push(entry.section)
    lines.push(...entry.lines)
  }

  files.push({
    path: 'config.toml',
    data: Buffer.from(`${lines.join('\n')}\n`, 'utf8'),
    executable: false,
  })

  renderDirectorySkills(files, config, 'codex', blobs)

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

async function syncCodexSymlinks(
  mode: EngineAuthMode,
  targetDir: string,
  userHome: string | undefined,
): Promise<void> {
  const authLink = join(targetDir, 'auth.json')
  if (mode === 'subscription' && userHome !== undefined) {
    await ensureHostSymlink(join(userHome, '.codex', 'auth.json'), authLink)
  } else {
    await removeSymlinkIfPresent(authLink)
  }
}

async function probeCodexAuth(home: string): Promise<EngineAuthStatus> {
  const auth = await readJsonObject(join(home, '.codex', 'auth.json'))
  if (auth === null) return { loggedIn: false }
  const tokens = isRecord(auth.tokens) ? auth.tokens : null
  const hasTokens =
    tokens !== null &&
    ((typeof tokens.access_token === 'string' && tokens.access_token.length > 0) ||
      (typeof tokens.refresh_token === 'string' && tokens.refresh_token.length > 0) ||
      (typeof tokens.id_token === 'string' && tokens.id_token.length > 0))
  const hasApiKey = typeof auth.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY.trim().length > 0
  if (!hasTokens && !hasApiKey) return { loggedIn: false }
  const email = tokens !== null ? extractJwtEmail(tokens.id_token) : undefined
  return {
    loggedIn: true,
    account: email ?? (hasTokens ? 'ChatGPT 订阅' : '本机 auth.json'),
    source: 'host-auth-json',
  }
}

export const codexBrokerPlugin: BrokerAgentPlugin<'codex'> = {
  descriptor: CODEX_AGENT_PLUGIN,
  buildEnv: buildCodexEnv,
  renderConfig: renderCodexConfig,
  syncSubscriptionSymlinks: syncCodexSymlinks,
  probeLocalAuth: home => probeCodexAuth(home),
  createChatAdapter: () => createCodexAdapter(),
}
