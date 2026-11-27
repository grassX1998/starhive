import { stat } from 'node:fs/promises'
import { join } from 'node:path'

import {
  AGY_AGENT_PLUGIN,
  resolveAgyMcpServers,
  type EffectiveAgentConfig,
  type EngineAuthStatus,
  type McpServer,
  type Subagent,
} from '@starhive/protocol'

import { safeName, uniqueSafeNames } from '../agentConfig/naming.js'
import { createAgyAdapter } from '../chat/adapters/agy.js'
import { collectMcpSecretEnv, pathExists, readJsonObject } from './shared/helpers.js'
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

async function hasNonEmptyFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path)
    return info.isFile() && info.size > 0
  } catch {
    return false
  }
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
  const hasOauthTokenFile =
    (await hasNonEmptyFile(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'))) ||
    (await hasNonEmptyFile(join(home, '.config', 'antigravity', 'antigravity-oauth-token')))
  if (hasOauthTokenFile) {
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
  // macOS 上 Antigravity 可能把 token 存在系统钥匙串；仅在存在真实使用留痕文件时判定本机已登录，
  // 避免未登录首次启动 agy 创建空目录 ~/.gemini/antigravity-cli 就误判为已登录。
  if (
    process.platform === 'darwin' &&
    ((await pathExists(join(home, '.gemini', 'antigravity-cli', 'history.jsonl'))) ||
      (await pathExists(join(home, '.config', 'antigravity'))))
  ) {
    return {
      loggedIn: true,
      account: '本机登录',
      source: 'host-oauth',
    }
  }
  return { loggedIn: false }
}

export const agyBrokerPlugin: BrokerAgentPlugin<'agy'> = {
  descriptor: AGY_AGENT_PLUGIN,
  buildEnv: buildAgyEnv,
  renderConfig: renderAgyConfig,
  renderRuntimeInstructions: renderAgyInstructions,
  probeLocalAuth: home => probeAgyAuth(home),
  createChatAdapter: () => createAgyAdapter(),
}
