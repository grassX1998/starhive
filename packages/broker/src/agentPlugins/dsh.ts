import { stat } from 'node:fs/promises'
import { join } from 'node:path'

import {
  DSH_AGENT_PLUGIN,
  yamlQuotedString,
  type EffectiveAgentConfig,
  type EngineAuthStatus,
  type ProviderConfig,
  type Subagent,
} from '@starhive/protocol'

import { createDshAdapter } from '../chat/adapters/dsh.js'
import { DSH_PATCH_FILENAME } from '../chat/adapters/dsh/helpers.js'
import { safeName, uniqueSafeNames } from '../shared/naming.js'
import {
  collectMcpSecretEnv,
  collectSkillEnv,
  normalizeOpenAiV1BaseUrl,
  providerEnvKey,
  resolveEngineProvider,
  resolveProviderBaseUrl,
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

export { DSH_PATCH_FILENAME }

type DshApiKind = 'openai-completions' | 'openai-responses' | 'anthropic-messages'

const DSH_NATIVE_PROVIDER = 'deepseek-official'

function resolveDshApiKind(provider: ProviderConfig): DshApiKind {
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

function resolveDshBaseUrl(provider: ProviderConfig, api: DshApiKind): string {
  const raw = resolveProviderBaseUrl(provider, 'dsh')
  return api === 'anthropic-messages' ? raw : normalizeOpenAiV1BaseUrl(raw)
}

interface DshPatchModel {
  id: string
  name: string
  contextWindow?: number
}

function collectDshModels(
  provider: ProviderConfig,
  defaultModel: string | undefined,
): DshPatchModel[] {
  const seen = new Set<string>()
  const models: DshPatchModel[] = []
  const add = (id: string, name?: string, contextWindow?: number): void => {
    const trimmed = id.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) return
    seen.add(trimmed)
    models.push({
      id: trimmed,
      name: name !== undefined && name.trim().length > 0 ? name.trim() : trimmed,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    })
  }
  for (const item of provider.models?.dsh ?? []) {
    add(item.id, item.label, item.contextWindow)
  }
  if (defaultModel !== undefined) add(defaultModel)
  return models
}

function renderDshPatchYaml(options: {
  providerId?: string
  api?: DshApiKind
  apiKeyEnv?: string
  baseURL?: string
  models?: readonly DshPatchModel[]
  defaultModel?: string
}): string | undefined {
  const lines: string[] = []
  const hasProvider =
    options.providerId !== undefined &&
    options.api !== undefined &&
    options.apiKeyEnv !== undefined &&
    options.baseURL !== undefined
  const trimmedDefault = options.defaultModel?.trim()
  const effectiveModel =
    trimmedDefault !== undefined && trimmedDefault.length > 0
      ? trimmedDefault
      : hasProvider
        ? options.models?.[0]?.id
        : undefined
  const hasEffectiveModel = effectiveModel !== undefined && effectiveModel.length > 0
  if (!hasProvider && !hasEffectiveModel) return undefined

  if (hasProvider) {
    lines.push('- id: llm-pi-ai')
    lines.push('  name: "@deepseek-ai/dsh-llm-pi-ai"')
    lines.push('  config:')
    lines.push('    providers:')
    lines.push(`      ${yamlQuotedString(options.providerId!)}:`)
    lines.push(`        api: ${yamlQuotedString(options.api!)}`)
    lines.push(`        apiKeyEnv: ${yamlQuotedString(options.apiKeyEnv!)}`)
    lines.push(`        baseURL: ${yamlQuotedString(options.baseURL!)}`)
    const models = options.models ?? []
    if (models.length > 0) {
      lines.push('        models:')
      for (const model of models) {
        lines.push(`          - id: ${yamlQuotedString(model.id)}`)
        lines.push(`            name: ${yamlQuotedString(model.name)}`)
        if (model.contextWindow !== undefined) {
          lines.push(`            contextWindow: ${model.contextWindow}`)
        }
      }
    }
  }
  if (hasEffectiveModel) {
    const targetProvider = options.providerId ?? DSH_NATIVE_PROVIDER
    lines.push('- id: agent-default-model')
    lines.push('  name: "@deepseek-ai/dsh-agent-default-model"')
    lines.push('  config:')
    lines.push(`    provider: ${yamlQuotedString(targetProvider)}`)
    lines.push(`    model: ${yamlQuotedString(effectiveModel)}`)
    lines.push('- id: acp')
    lines.push('  name: "@deepseek-ai/dsh-acp"')
    lines.push('  config:')
    lines.push(`    provider: ${yamlQuotedString(targetProvider)}`)
    lines.push(`    model: ${yamlQuotedString(effectiveModel)}`)
  }
  return `${lines.join('\n')}\n`
}

function dshAgentMarkdown(agent: Subagent, prompt: string): string {
  const model = agent.modelByEngine?.dsh ?? agent.model
  const lines = ['---', `name: ${yamlQuotedString(agent.name)}`, `description: ${yamlQuotedString(agent.description)}`]
  if (model !== undefined) lines.push(`model: ${yamlQuotedString(model)}`)
  if (agent.tools !== 'all') lines.push(`tools: ${agent.tools.join(', ')}`)
  lines.push('---', '', prompt, '')
  return lines.join('\n')
}

function buildDshEnv(
  config: EffectiveAgentConfig,
  secrets: SecretValueLookup,
): { env: Record<string, string>; model?: string } {
  const env: Record<string, string> = {}
  const resolved = resolveEngineProvider(config, 'dsh')
  const model = resolved.defaultModel
  if (resolved.mode === 'provider' && resolved.provider !== undefined) {
    const key = secrets(resolved.provider.keySecret.secretId)
    if (key !== undefined) {
      env[providerEnvKey(resolved.provider.id, 'dsh')] = key
    }
  }
  collectMcpSecretEnv(
    config.mcp.filter(server => server.engines.dsh?.enabled === true),
    secrets,
    env,
  )
  collectSkillEnv(config.skills, 'dsh', secrets, env)
  return { env, ...(model !== undefined ? { model } : {}) }
}

function renderDshConfig(context: RenderContext): RenderedEngine {
  const { config, blobs, secrets } = context
  const base = buildDshEnv(config, secrets)
  const files: RenderedFile[] = []

  const resolved = resolveEngineProvider(config, 'dsh')
  if (resolved.mode === 'provider' && resolved.provider !== undefined) {
    const api = resolveDshApiKind(resolved.provider)
    const apiKeyEnv = providerEnvKey(resolved.provider.id, 'dsh')
    const baseURL = resolveDshBaseUrl(resolved.provider, api)
    const models = collectDshModels(resolved.provider, resolved.defaultModel)
    const patchYaml = renderDshPatchYaml({
      providerId: resolved.provider.id,
      api,
      apiKeyEnv,
      baseURL,
      models,
      ...(resolved.defaultModel !== undefined ? { defaultModel: resolved.defaultModel } : {}),
    })
    if (patchYaml !== undefined) {
      files.push({
        path: DSH_PATCH_FILENAME,
        data: Buffer.from(patchYaml, 'utf8'),
        executable: false,
      })
    }
  } else if (resolved.defaultModel !== undefined) {
    const patchYaml = renderDshPatchYaml({ defaultModel: resolved.defaultModel })
    if (patchYaml !== undefined) {
      files.push({
        path: DSH_PATCH_FILENAME,
        data: Buffer.from(patchYaml, 'utf8'),
        executable: false,
      })
    }
  }

  const instructions = withSystemSkillInstructions(
    engineInstructionsFromBlobs(config, 'dsh', blobs),
    'dsh',
    config,
  )
  if (instructions.length > 0) {
    files.push({
      path: 'instructions.md',
      data: Buffer.from(`${instructions}\n`, 'utf8'),
      executable: false,
    })
  }

  renderDirectorySkills(files, config, 'dsh', blobs)

  const enabledAgents = config.agents.filter(agent => agent.engines.dsh?.enabled === true)
  const agentNames = uniqueSafeNames(enabledAgents.map(agent => agent.name))
  enabledAgents.forEach((agent, index) => {
    const name = agentNames[index] ?? safeName(agent.name)
    files.push({
      path: `agents/${name}.md`,
      data: Buffer.from(dshAgentMarkdown(agent, textOf(agent.prompt, blobs)), 'utf8'),
      executable: false,
    })
  })

  return {
    engine: 'dsh',
    files,
    env: { ...base.env },
    ...(base.model !== undefined ? { model: base.model } : {}),
  }
}

const DSH_AUTH_CANDIDATE_FILES = [
  'auth.json',
  'credentials.json',
  'token.json',
  'session.json',
] as const

async function isNonEmptyFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath)
    return info.isFile() && info.size > 0
  } catch {
    return false
  }
}

/**
 * 探测本机 `$DSH_HOME`（缺省 `~/.dsh`）的凭据/登录态。
 * 安全红线：仅通过 `stat` 检测凭据文件存在性与非空，绝不读取明文密钥内容。
 */
export async function probeDshAuth(
  home: string,
  env?: NodeJS.ProcessEnv,
): Promise<EngineAuthStatus> {
  const rawDshHome = env?.DSH_HOME?.trim()
  const dshHome = rawDshHome !== undefined && rawDshHome.length > 0 ? rawDshHome : join(home, '.dsh')
  for (const file of DSH_AUTH_CANDIDATE_FILES) {
    if (await isNonEmptyFile(join(dshHome, file))) {
      return {
        loggedIn: true,
        account: '本机 DSH 凭据',
        source: 'dsh-home',
      }
    }
  }
  return { loggedIn: false }
}

export const dshBrokerPlugin: BrokerAgentPlugin<'dsh'> = {
  descriptor: DSH_AGENT_PLUGIN,
  buildEnv: buildDshEnv,
  renderConfig: renderDshConfig,
  probeLocalAuth: (home, env) => probeDshAuth(home, env),
  createChatAdapter: () => createDshAdapter(),
}
