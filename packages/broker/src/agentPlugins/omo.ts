import { stat } from 'node:fs/promises'
import { join } from 'node:path'

import {
  OMO_AGENT_PLUGIN,
  yamlQuotedString,
  type EffectiveAgentConfig,
  type EngineAuthStatus,
  type McpServer,
  type ProviderConfig,
  type Subagent,
} from '@starhive/protocol'

import { createOmoAdapter } from '../chat/adapters/omo.js'
import {
  OMO_CONFIG_FILENAME,
  OMO_INSTRUCTIONS_FILENAME,
  OMO_MODELS_FILENAME,
} from '../chat/adapters/omo/protocol.js'
import { safeName, uniqueSafeNames } from '../shared/naming.js'
import {
  collectMcpSecretEnv,
  collectSkillEnv,
  normalizeOpenAiV1BaseUrl,
  providerEnvKey,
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

type OmoApiKind = 'openai-completions' | 'openai-responses' | 'anthropic-messages'

function resolveOmoApiKind(provider: ProviderConfig): OmoApiKind {
  const protocols = provider.protocols
  if (protocols !== undefined && protocols.length > 0) {
    if (
      !protocols.includes('openai-chat') &&
      !protocols.includes('openai-responses') &&
      protocols.includes('anthropic-messages')
    ) {
      return 'anthropic-messages'
    }
    if (!protocols.includes('openai-chat') && protocols.includes('openai-responses')) {
      return 'openai-responses'
    }
  }
  return 'openai-completions'
}

function resolveOmoBaseUrl(provider: ProviderConfig, api: OmoApiKind): string {
  const raw = resolveProviderBaseUrl(provider, 'omo')
  return api === 'anthropic-messages' ? raw : normalizeOpenAiV1BaseUrl(raw)
}

interface OmoModelSpec {
  id: string
  name: string
  contextWindow?: number
  reasoning?: boolean
}

function collectOmoModels(
  provider: ProviderConfig,
  defaultModel: string | undefined,
): OmoModelSpec[] {
  const seen = new Set<string>()
  const models: OmoModelSpec[] = []
  const add = (id: string, name?: string, contextWindow?: number, reasoning?: boolean): void => {
    const trimmed = id.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) return
    seen.add(trimmed)
    models.push({
      id: trimmed,
      name: name !== undefined && name.trim().length > 0 ? name.trim() : trimmed,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
    })
  }
  for (const item of provider.models?.omo ?? []) {
    add(item.id, item.label, item.contextWindow, item.thinking)
  }
  if (defaultModel !== undefined) add(defaultModel)
  return models
}

function resolveOmoValueMap(
  record: Record<string, { literal: string } | { secret: { secretId: string } }> | undefined,
): Record<string, string> {
  if (record === undefined) return {}
  const out: Record<string, string> = {}
  for (const [key, val] of Object.entries(record)) {
    out[key] = 'literal' in val ? val.literal : `\${${secretEnvName(val.secret.secretId)}}`
  }
  return out
}

function renderOmoMcpJsonc(servers: readonly McpServer[]): string | undefined {
  const enabled = servers.filter(
    server => server.engines.omo?.enabled === true && server.transport.type !== 'sse',
  )
  if (enabled.length === 0) return undefined
  const mcpServers: Record<string, unknown> = {}
  for (const server of enabled) {
    const t = server.transport
    if (t.type === 'stdio') {
      const env = resolveOmoValueMap(t.env)
      mcpServers[server.name] = {
        command: t.command,
        ...(t.args !== undefined && t.args.length > 0 ? { args: [...t.args] } : {}),
        ...(t.cwd !== undefined ? { cwd: t.cwd } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
      }
    } else if (t.type === 'http') {
      const headers = resolveOmoValueMap(t.headers)
      mcpServers[server.name] = {
        type: 'http',
        url: t.url,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      }
    }
  }
  if (Object.keys(mcpServers).length === 0) return undefined
  return `${JSON.stringify({ mcpServers }, null, 2)}\n`
}

function omoAgentMarkdown(agent: Subagent, prompt: string): string {
  const model = agent.modelByEngine?.omo ?? agent.model
  const lines = [
    '---',
    `name: ${yamlQuotedString(agent.name)}`,
    `description: ${yamlQuotedString(agent.description)}`,
  ]
  if (model !== undefined) lines.push(`model: ${yamlQuotedString(model)}`)
  if (agent.tools !== 'all') lines.push(`tools: ${agent.tools.join(', ')}`)
  lines.push('---', '', prompt, '')
  return lines.join('\n')
}

function buildOmoEnv(
  config: EffectiveAgentConfig,
  secrets: SecretValueLookup,
): { env: Record<string, string>; model?: string } {
  const env: Record<string, string> = {}
  const resolved = resolveEngineProvider(config, 'omo')
  const model = resolved.defaultModel
  if (resolved.mode === 'provider' && resolved.provider !== undefined) {
    const key = secrets(resolved.provider.keySecret.secretId)
    if (key !== undefined) {
      env[providerEnvKey(resolved.provider.id, 'omo')] = key
    }
  }
  collectMcpSecretEnv(
    config.mcp.filter(server => server.engines.omo?.enabled === true),
    secrets,
    env,
  )
  collectSkillEnv(config.skills, 'omo', secrets, env)
  return { env, ...(model !== undefined ? { model } : {}) }
}

function renderOmoConfig(context: RenderContext): RenderedEngine {
  const { config, blobs, secrets } = context
  const base = buildOmoEnv(config, secrets)
  const files: RenderedFile[] = []

  const resolved = resolveEngineProvider(config, 'omo')
  if (resolved.mode === 'provider' && resolved.provider !== undefined) {
    const api = resolveOmoApiKind(resolved.provider)
    const apiKeyEnv = providerEnvKey(resolved.provider.id, 'omo')
    const baseUrl = resolveOmoBaseUrl(resolved.provider, api)
    const models = collectOmoModels(resolved.provider, resolved.defaultModel)
    const modelsDoc = {
      providers: {
        [resolved.provider.id]: {
          baseUrl,
          api,
          apiKey: apiKeyEnv,
          models: models.map(m => ({
            id: m.id,
            name: m.name,
            ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
            ...(m.reasoning !== undefined ? { reasoning: m.reasoning } : {}),
          })),
        },
      },
    }
    files.push({
      path: OMO_MODELS_FILENAME,
      data: Buffer.from(`${JSON.stringify(modelsDoc, null, 2)}\n`, 'utf8'),
      executable: false,
    })
  }

  const mcpJsonc = renderOmoMcpJsonc(config.mcp)
  if (mcpJsonc !== undefined) {
    files.push({
      path: OMO_CONFIG_FILENAME,
      data: Buffer.from(mcpJsonc, 'utf8'),
      executable: false,
    })
  }

  const instructions = withSystemSkillInstructions(
    engineInstructionsFromBlobs(config, 'omo', blobs),
    'omo',
    config,
  )
  if (instructions.length > 0) {
    files.push({
      path: OMO_INSTRUCTIONS_FILENAME,
      data: Buffer.from(`${instructions}\n`, 'utf8'),
      executable: false,
    })
  }

  renderDirectorySkills(files, config, 'omo', blobs)

  const enabledAgents = config.agents.filter(agent => agent.engines.omo?.enabled === true)
  const agentNames = uniqueSafeNames(enabledAgents.map(agent => agent.name))
  enabledAgents.forEach((agent, index) => {
    const name = agentNames[index] ?? safeName(agent.name)
    files.push({
      path: `agents/${name}.md`,
      data: Buffer.from(omoAgentMarkdown(agent, textOf(agent.prompt, blobs)), 'utf8'),
      executable: false,
    })
  })

  return {
    engine: 'omo',
    files,
    env: { ...base.env },
    ...(base.model !== undefined ? { model: base.model } : {}),
  }
}

async function isNonEmptyAuthFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath)
    // `omo` 初始化时会写入空对象 `{}`（2 字节），大于 2 字节表示存在有效凭据条目。
    return info.isFile() && info.size > 2
  } catch {
    return false
  }
}

/**
 * 探测本机 `$PI_CODING_AGENT_DIR` 或 `~/.omo/agent` 下的登录态。
 * 安全红线：仅通过 `stat` 检测凭据文件存在性与体积，绝不读取明文密钥内容。
 */
export async function probeOmoAuth(
  home: string,
  env?: NodeJS.ProcessEnv,
): Promise<EngineAuthStatus> {
  const rawAgentDir = env?.PI_CODING_AGENT_DIR?.trim()
  const candidates = [
    ...(rawAgentDir !== undefined && rawAgentDir.length > 0 ? [join(rawAgentDir, 'auth.json')] : []),
    join(home, '.omo', 'agent', 'auth.json'),
    join(home, '.omo', 'auth.json'),
  ]
  for (const file of candidates) {
    if (await isNonEmptyAuthFile(file)) {
      return {
        loggedIn: true,
        account: '本机 OmO 凭据',
        source: 'omo-home',
      }
    }
  }
  return { loggedIn: false }
}

export const omoBrokerPlugin: BrokerAgentPlugin<'omo'> = {
  descriptor: OMO_AGENT_PLUGIN,
  buildEnv: buildOmoEnv,
  renderConfig: renderOmoConfig,
  probeLocalAuth: (home, env) => probeOmoAuth(home, env),
  createChatAdapter: () => createOmoAdapter(),
}
