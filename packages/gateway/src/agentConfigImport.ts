import { createHash } from 'node:crypto'

import type {
  AgentConfig,
  AgentConfigImportScope,
  AgentConfigImportSelection,
  AgentConfigValue,
  EngineUseMap,
  ImportKeyValue,
  ImportMcpServer,
  ImportScan,
  ImportSkill,
  ImportSubagent,
  McpServer,
  McpTransport,
  ModelService,
  Skill,
  Subagent,
} from '@starhive/protocol'

function allEnginesEnabled(): EngineUseMap {
  return {
    claude: { enabled: true },
    codex: { enabled: true },
    opencode: { enabled: true },
    agy: { enabled: true },
  }
}

function importSecretId(scopeKey: string, path: string): string {
  const digest = createHash('sha256').update(`${scopeKey}\u0000${path}`).digest('hex')
  return `imp-${digest.slice(0, 16)}`
}

function importValue(
  value: ImportKeyValue['value'],
  scopeKey: string,
  path: string,
): AgentConfigValue {
  if ('literal' in value) return { literal: value.literal }
  return { secret: { secretId: importSecretId(scopeKey, path) } }
}

function importKeyValues(
  values: ImportKeyValue[] | undefined,
  scopeKey: string,
  prefix: string,
): Record<string, AgentConfigValue> | undefined {
  if (values === undefined) return undefined
  const result: Record<string, AgentConfigValue> = {}
  for (const entry of values) {
    result[entry.key] = importValue(entry.value, scopeKey, `${prefix}:${entry.key}`)
  }
  return result
}

function importTransport(server: ImportMcpServer, scopeKey: string): McpTransport {
  const transport = server.transport
  if (transport.type === 'stdio') {
    const env = importKeyValues(transport.env, scopeKey, `${server.id}:env`)
    return {
      type: 'stdio',
      command: transport.command,
      ...(transport.args === undefined ? {} : { args: transport.args }),
      ...(transport.cwd === undefined ? {} : { cwd: transport.cwd }),
      ...(env === undefined ? {} : { env }),
    }
  }
  const headers = importKeyValues(transport.headers, scopeKey, `${server.id}:header`)
  return {
    type: transport.type,
    url: transport.url,
    ...(headers === undefined ? {} : { headers }),
  }
}

function toSkill(item: ImportSkill, onlyDevice?: string): Skill {
  return {
    id: item.id,
    name: item.name,
    description: item.description,
    body: item.body,
    files: item.files,
    engines: allEnginesEnabled(),
    ...(onlyDevice === undefined ? {} : { onlyDevice }),
  }
}

function toMcpServer(item: ImportMcpServer, scopeKey: string, onlyDevice?: string): McpServer {
  return {
    id: item.id,
    name: item.name,
    transport: importTransport(item, scopeKey),
    ...(item.startupTimeoutSec === undefined ? {} : { startupTimeoutSec: item.startupTimeoutSec }),
    ...(item.toolTimeoutSec === undefined ? {} : { toolTimeoutSec: item.toolTimeoutSec }),
    engines: allEnginesEnabled(),
    ...(onlyDevice === undefined ? {} : { onlyDevice }),
  }
}

function toSubagent(item: ImportSubagent, onlyDevice?: string): Subagent {
  return {
    id: item.id,
    name: item.name,
    description: item.description,
    prompt: item.prompt,
    ...(item.model === undefined ? {} : { model: item.model }),
    ...(item.modelByEngine === undefined ? {} : { modelByEngine: item.modelByEngine }),
    tools: item.tools,
    engines: allEnginesEnabled(),
    ...(onlyDevice === undefined ? {} : { onlyDevice }),
  }
}

function selectionMap(
  items: readonly { id: string; overwrite?: boolean }[] | undefined,
): Map<string, boolean> {
  const map = new Map<string, boolean>()
  for (const item of items ?? []) map.set(item.id, item.overwrite === true)
  return map
}

function upsertById<T extends { id: string }>(
  existing: readonly T[],
  incoming: readonly T[],
  overwrite: Map<string, boolean>,
): T[] {
  const result = [...existing]
  for (const item of incoming) {
    const index = result.findIndex(candidate => candidate.id === item.id)
    if (index === -1) {
      result.push(item)
      continue
    }
    if (overwrite.get(item.id) === true) result[index] = item
  }
  return result
}

export function applyImport(
  config: AgentConfig,
  scan: ImportScan,
  selection: AgentConfigImportSelection,
  scope: AgentConfigImportScope,
): AgentConfig {
  const scopeKey = typeof scope === 'string' ? 'global' : scope.deviceId
  const onlyDevice = typeof scope === 'string' ? undefined : scope.deviceId
  const next: AgentConfig = structuredClone(config)
  const overrides =
    onlyDevice === undefined ? undefined : (next.deviceOverrides[onlyDevice] ??= {})

  if (selection.model === true && scan.model !== undefined) {
    const fields: Partial<ModelService> = {}
    if (scan.model.name !== undefined) fields.name = scan.model.name
    if (scan.model.baseUrl !== undefined) fields.baseUrl = scan.model.baseUrl
    if (scan.model.defaultModels !== undefined) fields.defaultModels = scan.model.defaultModels
    if (scan.model.needsSecret) {
      fields.keySecret = {
        secretId: onlyDevice === undefined ? 'model' : importSecretId(onlyDevice, 'model'),
      }
    }
    if (overrides === undefined) {
      next.model = { ...next.model, ...fields }
    } else {
      overrides.model = {
        mode: 'custom',
        fields: { ...(overrides.model?.fields ?? {}), ...fields },
      }
    }
  }

  if (selection.instructions === true && scan.instructions !== undefined) {
    if (overrides === undefined) {
      next.instructions = scan.instructions
    } else {
      overrides.instructions = {
        mode: 'custom',
        fields: { text: scan.instructions.text, operation: 'replace' },
      }
    }
  }

  if (selection.skills !== undefined) {
    const overwrite = selectionMap(selection.skills)
    const incoming = scan.skills
      .filter(item => overwrite.has(item.id))
      .map(item => toSkill(item, onlyDevice))
    next.skills = upsertById(next.skills, incoming, overwrite)
  }
  if (selection.mcp !== undefined) {
    const overwrite = selectionMap(selection.mcp)
    const incoming = scan.mcp
      .filter(item => overwrite.has(item.id))
      .map(item => toMcpServer(item, scopeKey, onlyDevice))
    next.mcp = upsertById(next.mcp, incoming, overwrite)
  }
  if (selection.agents !== undefined) {
    const overwrite = selectionMap(selection.agents)
    const incoming = scan.agents
      .filter(item => overwrite.has(item.id))
      .map(item => toSubagent(item, onlyDevice))
    next.agents = upsertById(next.agents, incoming, overwrite)
  }

  return next
}
