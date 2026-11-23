import { createHash } from 'node:crypto'

import type { EffectiveAgentConfig, McpServer, Skill, Subagent } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import {
  buildEngineEnv,
  renderClaude,
  renderCodex,
  renderOpencode,
  secretEnvName,
  type RenderContext,
} from './render.js'

const MAGPIE_SECRET = 'SENTINEL-MAGPIE'
const MCP_SECRET = 'SENTINEL-MCP'

function sha256(data: string): string {
  return createHash('sha256').update(data, 'utf8').digest('hex')
}

const skillBody = `# commit-zh\n\nUse the helper.\n`
const fileContent = '#!/bin/sh\necho helper\n'
const agentPrompt = 'You are the oracle.\n'
const instructionsBlobText = 'Blob global instructions.\n'

const skill: Skill = {
  id: 'skill-1',
  name: 'commit-zh',
  description: 'Chinese commits',
  body: skillBody,
  files: [
    {
      path: 'scripts/run.sh',
      size: Buffer.byteLength(fileContent),
      sha256: sha256(fileContent),
      executable: true,
    },
  ],
  engines: {
    claude: { enabled: true },
    codex: { enabled: true },
    opencode: { enabled: true },
  },
}

const stdioMcp: McpServer = {
  id: 'mcp-stdio',
  name: 'wolai',
  transport: {
    type: 'stdio',
    command: '/usr/bin/node',
    args: ['server.mjs'],
    cwd: '/opt/wolai',
    env: {
      WOLAI_BASE: { literal: 'https://wolai.example' },
      WOLAI_TOKEN: { secret: { secretId: 'wolai-token' } },
    },
  },
  engines: {
    claude: { enabled: true },
    codex: { enabled: true },
    opencode: { enabled: true },
  },
}

const httpMcp: McpServer = {
  id: 'mcp-http',
  name: 'remote',
  transport: {
    type: 'http',
    url: 'https://remote.example/mcp',
    headers: {
      Authorization: { secret: { secretId: 'remote-token' } },
      'X-Trace': { literal: 'trace' },
    },
  },
  startupTimeoutSec: 30,
  engines: {
    claude: { enabled: true },
    codex: { enabled: true },
    opencode: { enabled: true },
  },
}

const agent: Subagent = {
  id: 'agent-1',
  name: 'oracle',
  description: 'Review agent',
  prompt: agentPrompt,
  model: 'group/fallback',
  modelByEngine: { claude: 'group/claude-review' },
  tools: ['read', 'grep'],
  engines: {
    claude: { enabled: true },
    codex: { enabled: true },
    opencode: { enabled: true },
  },
}

const config: EffectiveAgentConfig = {
  rev: 7,
  updatedAt: '2026-11-21T00:00:00.000Z',
  deviceId: 'device-1',
  model: {
    name: 'magpie',
    baseUrl: 'https://magpie.example',
    keySecret: { secretId: 'magpie-key' },
    defaultModels: {
      claude: 'group/claude',
      codex: 'group/codex',
      opencode: 'group/opencode',
    },
  },
  instructions: {
    text: { blob: sha256(instructionsBlobText), size: Buffer.byteLength(instructionsBlobText) },
    byEngine: { claude: { append: 'Claude only.' } },
  },
  engines: {
    claude: { enabled: true },
    codex: { enabled: true },
    opencode: { enabled: true },
  },
  skills: [skill],
  mcp: [stdioMcp, httpMcp],
  agents: [agent],
}

function context(engineDir: string): RenderContext {
  return {
    config,
    configDir: engineDir,
    blobs: new Map([
      [sha256(instructionsBlobText), Buffer.from(instructionsBlobText, 'utf8')],
      [sha256(fileContent), Buffer.from(fileContent, 'utf8')],
    ]),
    secrets: secretId => {
      if (secretId === 'magpie-key') return MAGPIE_SECRET
      if (secretId === 'wolai-token') return MCP_SECRET
      if (secretId === 'remote-token') return MCP_SECRET
      return undefined
    },
  }
}

function fileMap(files: { path: string; data: Buffer }[]): Map<string, string> {
  return new Map(files.map(file => [file.path, file.data.toString('utf8')]))
}

function expectNoSecrets(files: { data: Buffer }[]): void {
  for (const file of files) {
    const text = file.data.toString('utf8')
    expect(text).not.toContain(MAGPIE_SECRET)
    expect(text).not.toContain(MCP_SECRET)
  }
}

describe('render Claude config', () => {
  it('生成 CLAUDE_CONFIG_DIR 目录布局，密钥只用变量名引用', () => {
    const rendered = renderClaude(context('/root/agent-config/7/claude'))
    const files = fileMap(rendered.files)
    expect(files.get('CLAUDE.md')).toContain('Blob global instructions.')
    expect(files.get('CLAUDE.md')).toContain('Claude only.')
    expect(files.get('skills/commit-zh/SKILL.md')).toContain('name: commit-zh')
    expect(files.get('skills/commit-zh/scripts/run.sh')).toBe(fileContent)
    expect(files.get('agents/oracle.md')).toContain('name: oracle')
    expect(files.get('agents/oracle.md')).toContain('model: group/claude-review')
    expect(files.get('agents/oracle.md')).toContain('tools: read, grep')
    const mcp = JSON.parse(files.get('mcp.json') ?? '{}') as {
      mcpServers: Record<string, { env?: Record<string, string>; headers?: Record<string, string> }>
    }
    expect(mcp.mcpServers.wolai?.env?.WOLAI_BASE).toBe('https://wolai.example')
    expect(mcp.mcpServers.wolai?.env?.WOLAI_TOKEN).toBe(`\${${secretEnvName('wolai-token')}}`)
    expect(mcp.mcpServers.remote?.headers?.Authorization).toBe(
      `\${${secretEnvName('remote-token')}}`,
    )
    expect(rendered.env.ANTHROPIC_BASE_URL).toBe('https://magpie.example')
    expect(rendered.env.ANTHROPIC_AUTH_TOKEN).toBe(MAGPIE_SECRET)
    expect(rendered.env.ANTHROPIC_MODEL).toBe('group/claude')
    expect(rendered.env[secretEnvName('wolai-token')]).toBe(MCP_SECRET)
    expect(rendered.model).toBe('group/claude')
    expectNoSecrets(rendered.files)
  })
})

describe('render Codex config', () => {
  it('生成 CODEX_HOME：provider、全局指令、模型目录、MCP 与子代理', () => {
    const configDir = '/root/agent-config/7/codex'
    const rendered = renderCodex(context(configDir))
    const files = fileMap(rendered.files)
    const toml = files.get('config.toml') ?? ''
    expect(toml).toContain('model = "group/codex"')
    expect(toml).toContain('model_provider = "magpie"')
    expect(toml).toContain('base_url = "https://magpie.example/v1"')
    expect(toml).toContain('env_key = "MAGPIE_API_KEY"')
    expect(toml).toContain('wire_api = "responses"')
    expect(toml).toContain('requires_openai_auth = false')
    expect(toml).toContain('request_max_retries = 1')
    expect(toml).toContain('stream_max_retries = 1')
    expect(toml).toContain('approvals_reviewer = "user"')
    expect(toml).toContain('[shell_environment_policy]')
    expect(toml).toContain('inherit = "core"')
    expect(toml).toContain('ignore_default_excludes = false')
    expect(toml).toContain(`model_instructions_file = ${JSON.stringify(`${configDir}/instructions.md`)}`)
    expect(toml).toContain(`model_catalog_json = ${JSON.stringify(`${configDir}/model-catalog.json`)}`)
    expect(toml).toContain('[mcp_servers."wolai"]')
    expect(toml).toContain(`env_vars = ["${secretEnvName('wolai-token')}"]`)
    expect(toml).toContain(`bearer_token_env_var = "${secretEnvName('remote-token')}"`)
    expect(toml).toContain('http_headers = { "X-Trace" = "trace" }')
    expect(files.get('instructions.md')).toContain('Blob global instructions.')
    expect(files.get('AGENTS.md')).toContain('Blob global instructions.')
    // 模型目录由 Codex 适配器启动时用锁定版本的 `codex debug models` 生成，渲染阶段不写手工条目。
    expect(files.has('model-catalog.json')).toBe(false)
    expect(files.get('agents/oracle.toml')).toContain('developer_instructions = "You are the oracle.')
    expect(rendered.env.MAGPIE_API_KEY).toBe(MAGPIE_SECRET)
    expect(rendered.env[secretEnvName('wolai-token')]).toBe(MCP_SECRET)
    expect(rendered.model).toBe('group/codex')
    expectNoSecrets(rendered.files)
  })
})

describe('render OpenCode config', () => {
  it('生成 OPENCODE_CONFIG_DIR：providers、mcp.servers、agents 与 AGENTS.md', () => {
    const configDir = '/root/agent-config/7/opencode'
    const rendered = renderOpencode(context(configDir))
    const files = fileMap(rendered.files)
    const json = JSON.parse(files.get('opencode.json') ?? '{}') as {
      providers: Record<
        string,
        { package: string; env: string[]; settings: { baseURL: string }; models: Record<string, unknown> }
      >
      mcp: { servers: Record<string, { type: string; command?: string[]; environment?: Record<string, string>; headers?: Record<string, string> }> }
      agent: Record<string, { mode: string }>
      instructions: string[]
      skills: { paths: string[] }
    }
    expect(json.providers.magpie?.package).toBe('@opencode/ai/providers/anthropic-compatible')
    expect(json.providers.magpie?.env).toEqual(['MAGPIE_KEY'])
    expect(json.providers.magpie?.settings.baseURL).toBe('https://magpie.example')
    expect(Object.keys(json.providers.magpie?.models ?? {}).sort()).toEqual([
      'group/claude',
      'group/codex',
      'group/opencode',
    ])
    expect(json.mcp.servers.wolai?.type).toBe('local')
    expect(json.mcp.servers.wolai?.command).toEqual(['/usr/bin/node', 'server.mjs'])
    expect(json.mcp.servers.wolai?.environment?.WOLAI_TOKEN).toBe(
      `{env:${secretEnvName('wolai-token')}}`,
    )
    expect(json.mcp.servers.remote?.type).toBe('remote')
    expect(json.mcp.servers.remote?.headers?.Authorization).toBe(
      `{env:${secretEnvName('remote-token')}}`,
    )
    expect(json.agent.oracle?.mode).toBe('subagent')
    expect(json.instructions).toEqual([`${configDir}/AGENTS.md`])
    expect(json.skills.paths).toEqual([`${configDir}/skills`])
    expect(files.get('AGENTS.md')).toContain('Blob global instructions.')
    expect(files.get('agents/oracle.md')).toContain('mode: subagent')
    expect(rendered.env.MAGPIE_KEY).toBe(MAGPIE_SECRET)
    expect(rendered.model).toBe('group/opencode')
    expectNoSecrets(rendered.files)
  })

  it('buildEngineEnv 只返回变量名与内存值', () => {
    const { env, model } = buildEngineEnv(config, 'codex', secretId =>
      secretId === 'magpie-key' ? MAGPIE_SECRET : undefined,
    )
    expect(model).toBe('group/codex')
    expect(env.MAGPIE_API_KEY).toBe(MAGPIE_SECRET)
    expect(JSON.stringify(env)).not.toContain(secretEnvName('wolai-token'))
  })

  it('多 Provider 与官方订阅模式：Codex 切换新 Provider，Claude 切为官方订阅不注入代理 env', () => {
    const multiConfig: EffectiveAgentConfig = {
      ...config,
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: 'https://magpie.example',
          keySecret: { secretId: 'magpie-key' },
        },
        {
          id: 'alt',
          name: 'Alt Proxy',
          baseUrl: 'https://alt.example',
          keySecret: { secretId: 'alt-key' },
          models: {
            codex: [{ id: 'gpt-5-alt', label: 'GPT-5 Alt' }],
          },
        },
      ],
      engineAuth: {
        claude: { mode: 'subscription', defaultModel: 'claude-sonnet-4-6' },
        codex: { mode: 'provider', providerId: 'alt', defaultModel: 'gpt-5-alt' },
        opencode: { mode: 'subscription' },
      },
    }
    const secretsLookup = (secretId: string): string | undefined => {
      if (secretId === 'magpie-key') return MAGPIE_SECRET
      if (secretId === 'alt-key') return 'SENTINEL-ALT'
      if (secretId === 'wolai-token') return MCP_SECRET
      if (secretId === 'remote-token') return MCP_SECRET
      return undefined
    }

    const claudeRendered = renderClaude({
      ...context('/root/agent-config/8/claude'),
      config: multiConfig,
      secrets: secretsLookup,
    })
    expect(claudeRendered.env.ANTHROPIC_BASE_URL).toBeUndefined()
    expect(claudeRendered.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
    expect(claudeRendered.env[secretEnvName('wolai-token')]).toBe(MCP_SECRET)
    expect(claudeRendered.model).toBe('claude-sonnet-4-6')

    const codexRendered = renderCodex({
      ...context('/root/agent-config/8/codex'),
      config: multiConfig,
      secrets: secretsLookup,
    })
    const codexToml = fileMap(codexRendered.files).get('config.toml') ?? ''
    expect(codexToml).toContain('model = "gpt-5-alt"')
    expect(codexToml).toContain('model_provider = "alt"')
    expect(codexToml).toContain('[model_providers.alt]')
    expect(codexToml).toContain('env_key = "STARHIVE_PROVIDER_KEY_ALT"')
    expect(codexRendered.env.STARHIVE_PROVIDER_KEY_ALT).toBe('SENTINEL-ALT')

    const opencodeRendered = renderOpencode({
      ...context('/root/agent-config/8/opencode'),
      config: multiConfig,
      secrets: secretsLookup,
    })
    const opencodeJson = JSON.parse(fileMap(opencodeRendered.files).get('opencode.json') ?? '{}') as {
      providers?: unknown
    }
    expect(opencodeJson.providers).toBeUndefined()
    expect(opencodeRendered.env.MAGPIE_KEY).toBeUndefined()
  })
})
