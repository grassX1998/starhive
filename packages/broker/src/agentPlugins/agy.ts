import { execFile } from 'node:child_process'
import { join } from 'node:path'

import {
  AGY_AGENT_PLUGIN,
  resolveAgyMcpServers,
  type EffectiveAgentConfig,
  type EngineAuthStatus,
  type McpServer,
  type Subagent,
} from '@starhive/protocol'

import {
  AGY_FORCE_FILE_STORAGE_ENV,
  AGY_MAC_KEYCHAIN_SERVICES,
  hasAgyOauthTokenFile,
  isMacLaunchdEnv,
} from '../shared/agyAuth.js'
import { safeName, uniqueSafeNames } from '../shared/naming.js'
import { createAgyAdapter } from '../chat/adapters/agy.js'
import { collectMcpSecretEnv, collectSkillEnv, readJsonObject } from './shared/helpers.js'
import {
  engineInstructionsFromBlobs,
  joinInstructions,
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

function agyAgentMarkdown(agent: Subagent, prompt: string): string {
  const lines = ['---', `name: ${agent.name}`, `description: ${agent.description}`]
  if (agent.model !== undefined) lines.push(`model: ${agent.model}`)
  if (agent.tools !== 'all') lines.push(`tools: ${agent.tools.join(', ')}`)
  lines.push('---', '', prompt, '')
  return lines.join('\n')
}

function buildAgySubagentInstructions(
  config: EffectiveAgentConfig,
  blobs: ReadonlyMap<string, Buffer>,
  configDir?: string,
): string {
  const enabledAgents = config.agents.filter(agent => agent.engines.agy?.enabled === true)
  if (enabledAgents.length === 0) return ''
  const agentNames = uniqueSafeNames(enabledAgents.map(agent => agent.name))
  const lines: string[] = [
    '## Starhive 自定义 Subagents',
    '以下子代理角色已在 Starhive Agent 配置中为当前会话启用。委派对应任务时，请先通过 `define_subagent` 按下列角色说明与工具限制定义，再通过 `invoke_subagent` 调用：',
  ]
  enabledAgents.forEach((agent, index) => {
    const safe = agentNames[index] ?? safeName(agent.name)
    const toolsText = agent.tools === 'all' ? '全部工具' : `仅允许工具：${agent.tools.join(', ')}`
    const prompt = textOf(agent.prompt, blobs).trim()
    const fileRef =
      configDir !== undefined && configDir.length > 0 ? `（规范文件：\`${configDir}/agents/${safe}.md\`）` : ''
    lines.push(`- **${agent.name}**${fileRef}：${agent.description}（${toolsText}）`)
    if (prompt.length > 0 && prompt.length <= 1500) {
      lines.push(`  - 系统提示：${prompt.replace(/\r?\n/g, ' ')}`)
    }
  })
  return lines.join('\n')
}

function buildAgyEnv(
  config: EffectiveAgentConfig,
  secrets: SecretValueLookup,
): { env: Record<string, string>; model?: string } {
  const env: Record<string, string> = {}
  collectMcpSecretEnv(resolveAgyMcpServers(config), secrets, env)
  collectSkillEnv(config.skills, 'agy', secrets, env)
  if (isMacLaunchdEnv() && process.env[AGY_FORCE_FILE_STORAGE_ENV] === undefined) {
    env[AGY_FORCE_FILE_STORAGE_ENV] = '1'
  }
  return { env }
}

/**
 * Antigravity 的统一指令合成：
 * 统一 AGENTS.md 管线（通用正文 + 设备追加 + `byEngine.agy.append` + 内置 Skills 引导 + 自定义 Subagents 注册表）。
 */
function renderAgyInstructions(
  config: EffectiveAgentConfig,
  blobs: ReadonlyMap<string, Buffer>,
  configDir?: string,
): string {
  const withSkills = withSystemSkillInstructions(
    engineInstructionsFromBlobs(config, 'agy', blobs),
    'agy',
    config,
  )
  const subagentsBlock = buildAgySubagentInstructions(config, blobs, configDir)
  return joinInstructions([withSkills, subagentsBlock])
}

/**
 * 渲染 Antigravity 隔离配置目录（`<rev>/agy/`）：
 * - `.agents/skills/<name>/SKILL.md`（用户自定义 Skills + 附件 + 已启用内置 Skills，通过 `--add-dir` 原生发现）
 * - `agents/<name>.md`（已启用的自定义 Subagents 规范文档）
 * - `AGENTS.md`（完整合成指令参考副本；运行期仍优先走 ACP `systemPrompt.append` 注入避免规则预算截断）
 */
function renderAgyConfig(context: RenderContext): RenderedEngine {
  const { config, blobs, secrets, configDir } = context
  const base = buildAgyEnv(config, secrets)
  const files: RenderedFile[] = []

  renderDirectorySkills(files, config, 'agy', blobs, '.agents/skills')

  const enabledAgents = config.agents.filter(agent => agent.engines.agy?.enabled === true)
  const agentNames = uniqueSafeNames(enabledAgents.map(agent => agent.name))
  enabledAgents.forEach((agent, index) => {
    const name = agentNames[index] ?? safeName(agent.name)
    files.push({
      path: `agents/${name}.md`,
      data: Buffer.from(agyAgentMarkdown(agent, textOf(agent.prompt, blobs)), 'utf8'),
      executable: false,
    })
  })

  const instructions = renderAgyInstructions(config, blobs, configDir)
  if (instructions.length > 0) {
    files.push({
      path: 'AGENTS.md',
      data: Buffer.from(`${instructions}\n`, 'utf8'),
      executable: false,
    })
  }

  return {
    engine: 'agy',
    files,
    env: { ...base.env },
  }
}

export interface ProbeAgyAuthDeps {
  platform?: NodeJS.Platform
  hasMacKeychain?: () => Promise<boolean>
}

function hasMacKeychainService(service: string): Promise<boolean> {
  return new Promise(resolve => {
    execFile(
      'security',
      ['find-generic-password', '-s', service],
      { timeout: 1500 },
      error => resolve(error === null),
    )
  })
}

async function hasMacAgyKeychain(): Promise<boolean> {
  if (process.platform !== 'darwin') return false
  for (const service of AGY_MAC_KEYCHAIN_SERVICES) {
    if (await hasMacKeychainService(service)) return true
  }
  return false
}

export async function probeAgyAuth(
  home: string,
  env?: NodeJS.ProcessEnv,
  deps: ProbeAgyAuthDeps = {},
): Promise<EngineAuthStatus> {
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
  if (await hasAgyOauthTokenFile(home)) {
    return {
      loggedIn: true,
      account: active ?? 'Google 订阅',
      source: 'host-oauth',
    }
  }
  if (active !== undefined) {
    return {
      loggedIn: true,
      account: active,
      source: 'host-oauth',
    }
  }
  const platform = deps.platform ?? process.platform
  const effectiveEnv = env ?? process.env
  // macOS 上 Antigravity 默认将 token 存入登录钥匙串；仅在非 LaunchDaemon 且当前进程会话
  // 真实可访问钥匙串时判定已登录（LaunchDaemon 位于 system 域无权访问用户登录钥匙串，
  // 不得仅凭 history.jsonl 误报已登录，需通过文件型凭据登录）。
  if (platform === 'darwin' && !isMacLaunchdEnv(effectiveEnv, platform)) {
    const checkKeychain = deps.hasMacKeychain ?? hasMacAgyKeychain
    if (await checkKeychain()) {
      return {
        loggedIn: true,
        account: '本机钥匙串',
        source: 'keychain',
      }
    }
  }
  return { loggedIn: false }
}

export const agyBrokerPlugin: BrokerAgentPlugin<'agy'> = {
  descriptor: AGY_AGENT_PLUGIN,
  buildEnv: buildAgyEnv,
  renderConfig: renderAgyConfig,
  renderRuntimeInstructions: renderAgyInstructions,
  probeLocalAuth: (home, env) => probeAgyAuth(home, env),
  createChatAdapter: () => createAgyAdapter(),
}
