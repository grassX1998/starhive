import { join } from 'node:path'

import {
  OPENCODE_AGENT_PLUGIN,
  type EffectiveAgentConfig,
  type EngineAuthStatus,
  type McpServer,
  type Subagent,
} from '@starhive/protocol'

import { safeName, uniqueSafeNames } from '../shared/naming.js'
import { createOpenCodeAdapter } from '../chat/adapters/opencode.js'
import type { EngineRuntime } from '../chat/contracts.js'
import {
  collectMcpSecretEnv,
  collectSkillEnv,
  isRecord,
  mergeBuiltinMcpServers,
  providerEnvKey,
  readJsonObject,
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
  PluginExtraRuntimeContext,
  RenderContext,
  RenderedEngine,
  RenderedFile,
  SecretValueLookup,
} from './types.js'

const OMO_SLIM_BUILTIN_ROLES = new Set(['oracle', 'explorer', 'designer', 'fixer', 'observer'])

function opencodeAgentMarkdown(agent: Subagent, prompt: string, defaultModel?: string): string {
  const model = agent.modelByEngine?.opencode ?? agent.model ?? defaultModel
  const lines = ['---', `description: ${agent.description}`, 'mode: subagent']
  if (model !== undefined) lines.push(`model: ${model}`)
  lines.push('---', '', prompt, '')
  return lines.join('\n')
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

function buildOpencodeEnv(
  config: EffectiveAgentConfig,
  secrets: SecretValueLookup,
): { env: Record<string, string>; model?: string } {
  const env: Record<string, string> = {}
  const resolved = resolveEngineProvider(config, 'opencode')
  const model = resolved.defaultModel
  if (resolved.mode === 'provider' && resolved.provider !== undefined) {
    const key = secrets(resolved.provider.keySecret.secretId)
    if (key !== undefined) {
      env[providerEnvKey(resolved.provider.id, 'opencode')] = key
    }
  }
  collectMcpSecretEnv(
    config.mcp.filter(server => server.engines.opencode.enabled),
    secrets,
    env,
  )
  collectSkillEnv(config.skills, 'opencode', secrets, env)
  return { env, ...(model !== undefined ? { model } : {}) }
}

function renderOpencodeConfig(context: RenderContext): RenderedEngine {
  const { config, blobs, secrets, configDir } = context
  const base = buildOpencodeEnv(config, secrets)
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
      const entry: Record<string, unknown> = {
        ...(existing ?? {}),
        name: label ?? existing?.name ?? id,
      }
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
        settings: { baseURL: resolveProviderBaseUrl(resolved.provider, 'opencode') },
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

  const instructions = withSystemSkillInstructions(
    engineInstructionsFromBlobs(config, 'opencode', blobs),
    'opencode',
    config,
  )
  if (instructions.length > 0) {
    files.push({
      path: 'instructions.md',
      data: Buffer.from(`${instructions}\n`, 'utf8'),
      executable: false,
    })
    json.instructions = [`${configDir}/instructions.md`]
  }

  const enabledMcp = mergeBuiltinMcpServers(
    config.mcp.filter(server => server.engines.opencode.enabled),
    context.builtinMcpServers,
  )
  const mcpNames = uniqueSafeNames(enabledMcp.map(server => server.name))
  if (enabledMcp.length > 0) {
    const servers: Record<string, unknown> = {}
    for (const entry of renderOpencodeMcp(enabledMcp, mcpNames, env, secrets)) {
      servers[entry.name] = entry.config
    }
    json.mcp = { servers }
  }

  const skillCounts = renderDirectorySkills(files, config, 'opencode', blobs)
  if (skillCounts.userCount > 0 || skillCounts.systemCount > 0) {
    json.skills = { paths: [`${configDir}/skills`] }
  }

  const opencodeModel = resolved.defaultModel
  if (omoSlimEnabled) {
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

function resolveOpencodeExtraRuntime(ctx: PluginExtraRuntimeContext): Partial<EngineRuntime> {
  const omoSlimEnabled = ctx.config.opencode?.omoSlim?.enabled === true
  const hasPlugins = Boolean(omoSlimEnabled || ctx.config.opencode?.dcp?.enabled)
  return {
    sharedCacheDir: join(ctx.root, 'state', 'opencode-cache'),
    ...(ctx.resolvedProvider.mode === 'provider' && ctx.resolvedProvider.provider !== undefined
      ? { providerBaseUrl: resolveProviderBaseUrl(ctx.resolvedProvider.provider, 'opencode') }
      : {}),
    ...(hasPlugins ? { hasPlugins: true } : {}),
    ...(omoSlimEnabled ? { omoSlimEnabled: true } : {}),
  }
}

async function probeOpencodeAuth(home: string, env?: NodeJS.ProcessEnv): Promise<EngineAuthStatus> {
  const candidates = [
    ...(env?.XDG_DATA_HOME ? [join(env.XDG_DATA_HOME, 'opencode', 'auth.json')] : []),
    join(home, '.local', 'share', 'opencode', 'auth.json'),
  ]
  for (const path of candidates) {
    const auth = await readJsonObject(path)
    if (auth === null) continue
    const providers = Object.entries(auth)
      .filter(
        ([, val]) =>
          (isRecord(val) && Object.keys(val).length > 0) ||
          (typeof val === 'string' && val.length > 0),
      )
      .map(([name]) => name)
    if (providers.length === 0) continue
    return {
      loggedIn: true,
      account: providers.slice(0, 4).join(', ').slice(0, 120),
      source: 'host-auth-json',
    }
  }
  return { loggedIn: false }
}

export const opencodeBrokerPlugin: BrokerAgentPlugin<'opencode'> = {
  descriptor: OPENCODE_AGENT_PLUGIN,
  buildEnv: buildOpencodeEnv,
  renderConfig: renderOpencodeConfig,
  resolveExtraRuntime: resolveOpencodeExtraRuntime,
  probeLocalAuth: (home, env) => probeOpencodeAuth(home, env),
  createChatAdapter: () => createOpenCodeAdapter(),
}
