import { join } from 'node:path'

import {
  AGY_AGENT_PLUGIN,
  resolveAgyMcpServers,
  type EffectiveAgentConfig,
  type EngineAuthStatus,
  type McpServer,
} from '@starhive/protocol'

import { safeName, uniqueSafeNames } from '../agentConfig/naming.js'
import { createAgyAdapter } from '../chat/adapters/agy.js'
import { collectMcpSecretEnv, pathExists, readJsonObject } from './shared/helpers.js'
import {
  engineInstructionsFromBlobs,
  withSystemSkillInstructions,
} from './shared/instructionsAndSkills.js'
import type { BrokerAgentPlugin, SecretValueLookup } from './types.js'

/** ACP `mcpServers` 条目（与 chat/contracts 的 `AcpMcpServer` 同形）。 */
export type AcpMcpServerEntry =
  | { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
  | { type: 'http'; name: string; url: string; headers: Array<{ name: string; value: string }> }

export function buildAcpMcpServers(
  servers: readonly McpServer[],
  secrets: SecretValueLookup,
): AcpMcpServerEntry[] {
  const names = uniqueSafeNames(servers.map(server => server.name))
  const result: AcpMcpServerEntry[] = []
  servers.forEach((server, index) => {
    const name = names[index] ?? safeName(server.id)
    const transport = server.transport
    const pairs = (
      values: Record<string, { literal: string } | { secret: { secretId: string } }> | undefined,
    ) => {
      const entries: Array<{ name: string; value: string }> = []
      for (const [key, value] of Object.entries(values ?? {})) {
        const resolved = 'literal' in value ? value.literal : secrets(value.secret.secretId)
        if (resolved !== undefined) entries.push({ name: key, value: resolved })
      }
      return entries
    }
    if (transport.type === 'stdio') {
      result.push({
        name,
        command: transport.command,
        args: [...(transport.args ?? [])],
        env: pairs(transport.env),
      })
    } else if (transport.type === 'http') {
      result.push({ type: 'http', name, url: transport.url, headers: pairs(transport.headers) })
    }
  })
  return result
}

function buildAgyEnv(
  config: EffectiveAgentConfig,
  secrets: SecretValueLookup,
): { env: Record<string, string>; model?: string } {
  const env: Record<string, string> = {}
  collectMcpSecretEnv(resolveAgyMcpServers(config), secrets, env)
  return { env }
}

/**
 * Antigravity 的统一指令合成：
 * 同样走统一 AGENTS.md 管线（通用正文 + 设备追加 + `byEngine.agy.append` + 已启用内置 Skills 内联引导）。
 */
function renderAgyInstructions(
  config: EffectiveAgentConfig,
  blobs: ReadonlyMap<string, Buffer>,
): string {
  return withSystemSkillInstructions(engineInstructionsFromBlobs(config, 'agy', blobs), 'agy', config)
}

async function probeAgyAuth(home: string): Promise<EngineAuthStatus> {
  const oauth = await readJsonObject(join(home, '.gemini', 'oauth_creds.json'))
  const accounts = await readJsonObject(join(home, '.gemini', 'google_accounts.json'))
  const active =
    accounts !== null && typeof accounts.active === 'string' && accounts.active.trim().length > 0
      ? accounts.active.trim().slice(0, 120)
      : undefined
  if (oauth !== null && Object.keys(oauth).length > 0) {
    return {
      loggedIn: true,
      account: active ?? 'Google 订阅',
      source: 'host-oauth',
    }
  }
  const hasAgyState =
    active !== undefined ||
    (await pathExists(join(home, '.gemini', 'antigravity-cli'))) ||
    (await pathExists(join(home, '.config', 'antigravity')))
  if (hasAgyState) {
    return {
      loggedIn: true,
      account: active ?? '本机登录',
      source: 'host-oauth',
    }
  }
  return { loggedIn: false }
}

export const agyBrokerPlugin: BrokerAgentPlugin<'agy'> = {
  descriptor: AGY_AGENT_PLUGIN,
  buildEnv: buildAgyEnv,
  renderRuntimeInstructions: renderAgyInstructions,
  probeLocalAuth: home => probeAgyAuth(home),
  createChatAdapter: () => createAgyAdapter(),
}
