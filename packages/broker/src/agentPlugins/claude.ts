import { execFile } from 'node:child_process'
import { join } from 'node:path'

import {
  CLAUDE_AGENT_PLUGIN,
  type EffectiveAgentConfig,
  type EngineAuthMode,
  type EngineAuthStatus,
  type McpServer,
  type Subagent,
} from '@starhive/protocol'

import { safeName, uniqueSafeNames } from '../shared/naming.js'
import { createClaudeAdapter } from '../chat/adapters/claude.js'
import {
  collectMcpSecretEnv,
  collectSkillEnv,
  ensureHostSymlink,
  isRecord,
  mergeBuiltinMcpServers,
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

function hasMacClaudeKeychain(): Promise<boolean> {
  if (process.platform !== 'darwin') return Promise.resolve(false)
  return new Promise(resolve => {
    execFile(
      'security',
      ['find-generic-password', '-s', 'Claude Code-credentials'],
      { timeout: 1500 },
      error => resolve(error === null),
    )
  })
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

function buildClaudeEnv(
  config: EffectiveAgentConfig,
  secrets: SecretValueLookup,
): { env: Record<string, string>; model?: string } {
  const env: Record<string, string> = {}
  const resolved = resolveEngineProvider(config, 'claude')
  const model = resolved.defaultModel
  if (resolved.mode === 'provider' && resolved.provider !== undefined) {
    const key = secrets(resolved.provider.keySecret.secretId)
    env.ANTHROPIC_BASE_URL = resolveProviderBaseUrl(resolved.provider, 'claude')
    if (key !== undefined) env.ANTHROPIC_AUTH_TOKEN = key
    if (model !== undefined) env.ANTHROPIC_MODEL = model
  }
  collectMcpSecretEnv(
    config.mcp.filter(server => server.engines.claude.enabled),
    secrets,
    env,
  )
  collectSkillEnv(config.skills, 'claude', secrets, env)
  return { env, ...(model !== undefined ? { model } : {}) }
}

function renderClaudeConfig(context: RenderContext): RenderedEngine {
  const { config, blobs, secrets } = context
  const base = buildClaudeEnv(config, secrets)
  const env: Record<string, string> = { ...base.env }
  const files: RenderedFile[] = []

  const instructions = withSystemSkillInstructions(
    engineInstructionsFromBlobs(config, 'claude', blobs),
    'claude',
    config,
  )
  if (instructions.length > 0) {
    files.push({ path: 'CLAUDE.md', data: Buffer.from(`${instructions}\n`, 'utf8'), executable: false })
  }

  const claudeModel = resolveEngineProvider(config, 'claude').defaultModel
  renderDirectorySkills(files, config, 'claude', blobs)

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

  const enabledMcp = mergeBuiltinMcpServers(
    config.mcp.filter(server => server.engines.claude.enabled),
    context.builtinMcpServers,
  )
  const mcpNames = uniqueSafeNames(enabledMcp.map(server => server.name))
  const mcpJson = renderClaudeMcp(enabledMcp, mcpNames, secrets, env)
  if (mcpJson !== undefined) {
    files.push({
      path: 'mcp.json',
      data: Buffer.from(`${JSON.stringify(mcpJson, null, 2)}\n`),
      executable: false,
    })
  }

  return {
    engine: 'claude',
    files,
    env,
    ...(base.model !== undefined ? { model: base.model } : {}),
  }
}

async function syncClaudeSymlinks(
  mode: EngineAuthMode,
  targetDir: string,
  userHome: string | undefined,
): Promise<void> {
  const credsLink = join(targetDir, '.credentials.json')
  const stateLink = join(targetDir, '.claude.json')
  if (mode === 'subscription' && userHome !== undefined) {
    await ensureHostSymlink(join(userHome, '.claude', '.credentials.json'), credsLink)
    await ensureHostSymlink(join(userHome, '.claude.json'), stateLink)
  } else {
    await removeSymlinkIfPresent(credsLink)
    await removeSymlinkIfPresent(stateLink)
  }
}

async function probeClaudeAuth(home: string): Promise<EngineAuthStatus> {
  const creds = await readJsonObject(join(home, '.claude', '.credentials.json'))
  const claudeJson = await readJsonObject(join(home, '.claude.json'))
  const oauthEmail =
    claudeJson !== null &&
    isRecord(claudeJson.oauthAccount) &&
    typeof claudeJson.oauthAccount.emailAddress === 'string'
      ? claudeJson.oauthAccount.emailAddress.trim().slice(0, 120)
      : undefined
  const hasFileCreds =
    creds !== null &&
    (isRecord(creds.claudeAiOauth) || isRecord(creds.oauthAccount) || Object.keys(creds).length > 0)
  if (hasFileCreds) {
    return {
      loggedIn: true,
      account: oauthEmail && oauthEmail.length > 0 ? oauthEmail : 'Claude 订阅',
      source: 'host-credentials',
    }
  }
  if (await hasMacClaudeKeychain()) {
    return {
      loggedIn: true,
      account: oauthEmail && oauthEmail.length > 0 ? oauthEmail : 'Claude 订阅',
      source: 'keychain',
    }
  }
  return { loggedIn: false }
}

export const claudeBrokerPlugin: BrokerAgentPlugin<'claude'> = {
  descriptor: CLAUDE_AGENT_PLUGIN,
  buildEnv: buildClaudeEnv,
  renderConfig: renderClaudeConfig,
  syncSubscriptionSymlinks: syncClaudeSymlinks,
  probeLocalAuth: home => probeClaudeAuth(home),
  createChatAdapter: () => createClaudeAdapter(),
}
