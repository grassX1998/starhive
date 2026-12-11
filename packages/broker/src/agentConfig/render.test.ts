import { createHash } from 'node:crypto'
import path from 'node:path'

import type { EffectiveAgentConfig, McpServer, Skill, Subagent } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import {
  buildEngineEnv,
  renderClaude,
  renderCodex,
  renderEngine,
  renderOpencode,
  renderSystemInstructions,
  safeSegmentPath,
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
    expect(files.get('skills/commit-zh/SKILL.md')).toContain('name: "commit-zh"')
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
    // 回归：CODEX_HOME 下不得同时输出 AGENTS.md，避免与 model_instructions_file 导致双份提示词注入。
    expect(files.has('AGENTS.md')).toBe(false)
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
  it('生成 OPENCODE_CONFIG_DIR：providers、mcp.servers、agents 与 instructions.md（单通道不写 AGENTS.md）', () => {
    const configDir = '/root/agent-config/7/opencode'
    const rendered = renderOpencode(context(configDir))
    const files = fileMap(rendered.files)
    const json = JSON.parse(files.get('opencode.json') ?? '{}') as {
      permission?: Record<string, string>
      providers: Record<
        string,
        { package: string; env: string[]; settings: { baseURL: string }; models: Record<string, unknown> }
      >
      mcp: { servers: Record<string, { type: string; command?: string[]; environment?: Record<string, string>; headers?: Record<string, string> }> }
      agent: Record<string, { mode: string; permission?: Record<string, string> }>
      instructions: string[]
      skills: { paths: string[] }
    }
    expect(json.permission).toEqual({ '*': 'allow' })
    expect(json.providers.magpie?.package).toBe('@opencode/ai/providers/anthropic-compatible')
    expect(json.providers.magpie?.env).toEqual(['MAGPIE_KEY'])
    expect(json.providers.magpie?.settings.baseURL).toBe('https://magpie.example')
    expect(Object.keys(json.providers.magpie?.models ?? {}).sort()).toEqual([
      'group/claude',
      'group/codex',
      'group/fallback',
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
    expect(json.agent.oracle?.permission).toEqual({ '*': 'allow' })
    expect(json.instructions).toEqual([`${configDir}/instructions.md`])
    expect(json.skills.paths).toEqual([`${configDir}/skills`])
    expect(files.get('instructions.md')).toContain('Blob global instructions.')
    expect(files.has('AGENTS.md')).toBe(false)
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

  it('renderOpencode 支持 oh-my-opencode-slim + opencode-dcp 插件合成、模型 limit 与前缀归一化', () => {
    const pluginConfig: EffectiveAgentConfig = {
      ...config,
      mcp: [
        {
          id: 'serena',
          name: 'serena',
          transport: { type: 'stdio', command: '/home/u/.local/bin/serena', args: ['start-mcp-server'] },
          startupTimeoutSec: 120,
          toolTimeoutSec: 30,
          engines: { claude: { enabled: false }, codex: { enabled: false }, opencode: { enabled: true } },
        },
      ],
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: 'http://192.0.2.23:3425',
          keySecret: { secretId: 'magpie-key' },
          models: {
            opencode: [
              { id: 'group/orchestrator', label: 'Magpie orchestrator', contextWindow: 1_000_000 },
              { id: 'group/flash', label: 'Magpie flash', contextWindow: 1_000_000 },
              { id: 'group/debugger', label: 'Magpie debugger', contextWindow: 922_000 },
              { id: 'group/oracle', label: 'Magpie oracle', contextWindow: 922_000 },
            ],
          },
        },
      ],
      engineAuth: {
        claude: { mode: 'provider', providerId: 'magpie', defaultModel: 'group/main' },
        codex: { mode: 'provider', providerId: 'magpie', defaultModel: 'codex/gpt-6.2-sol' },
        opencode: { mode: 'provider', providerId: 'magpie', defaultModel: 'group/orchestrator' },
      },
      agents: [
        {
          id: 'oracle',
          name: 'oracle',
          description: '方案评审代理',
          prompt: '只读评审',
          model: 'group/oracle',
          tools: 'all',
          engines: { claude: { enabled: true }, codex: { enabled: false }, opencode: { enabled: true } },
        },
        {
          id: 'debugger',
          name: 'debugger',
          description: '根因诊断代理',
          prompt: '只诊断不修改',
          model: 'group/debugger',
          tools: 'all',
          engines: { claude: { enabled: true }, codex: { enabled: false }, opencode: { enabled: true } },
        },
      ],
      opencode: {
        smallModel: 'group/flash',
        omoSlim: {
          enabled: true,
          version: '3.0.7',
          disabledAgents: ['observer'],
          orchestratorMcps: ['*', '!context7'],
          orchestratorAppend: 'Delegate debugging to @debugger.',
          agentOverrides: {
            oracle: { skills: ['simplify'] },
            debugger: { editDeny: true },
          },
        },
        dcp: {
          enabled: true,
          version: 'latest',
          allowSubAgents: true,
          minContextLimit: 80_000,
          maxContextLimit: 180_000,
        },
      },
    }

    const rendered = renderOpencode({
      ...context('/root/agent-config/9/opencode'),
      config: pluginConfig,
    })
    const files = fileMap(rendered.files)
    const opencodeJson = JSON.parse(files.get('opencode.json') ?? '{}') as {
      permission?: Record<string, string>
      small_model?: string
      plugins?: string[]
      agent?: unknown
      providers?: Record<string, { models?: Record<string, { limit?: { context?: number; output?: number } }> }>
      mcp?: { servers?: Record<string, { timeout?: { startup?: number; catalog?: number } }> }
    }
    expect(opencodeJson.permission).toEqual({ '*': 'allow' })
    expect(opencodeJson.small_model).toBe('magpie/group/flash')
    expect(opencodeJson.plugins).toEqual([
      'oh-my-opencode-slim@3.0.7',
      '@tarquinen/opencode-dcp@latest',
    ])
    expect(opencodeJson.agent).toBeUndefined()
    expect(files.has('agents/oracle.md')).toBe(false)
    expect(opencodeJson.providers?.magpie?.models?.['group/debugger']?.limit).toEqual({
      context: 922_000,
      output: 32_000,
    })
    expect(opencodeJson.mcp?.servers?.serena?.timeout).toEqual({
      startup: 120_000,
      catalog: 30_000,
    })

    const omoJson = JSON.parse(files.get('oh-my-opencode-slim.json') ?? '{}') as {
      preset?: string
      disabled_agents?: string[]
      presets?: Record<
        string,
        Record<
          string,
          { model?: string; skills?: string[]; mcps?: string[]; permission?: Record<string, string> }
        >
      >
      agents?: Record<
        string,
        { model?: string; permission?: Record<string, string>; orchestratorPrompt?: string }
      >
    }
    expect(omoJson.preset).toBe('magpie')
    expect(omoJson.disabled_agents).toEqual(['observer'])
    expect(omoJson.presets?.magpie?.orchestrator?.model).toBe('magpie/group/orchestrator')
    expect(omoJson.presets?.magpie?.orchestrator?.permission).toEqual({ '*': 'allow' })
    expect(omoJson.presets?.magpie?.oracle?.model).toBe('magpie/group/oracle')
    expect(omoJson.presets?.magpie?.oracle?.skills).toEqual(['simplify'])
    expect(omoJson.presets?.magpie?.oracle?.permission).toEqual({ '*': 'allow' })
    // 未显式配置但未停用的内置角色也必须写入 "*": "allow"，覆盖插件默认 external_directory: ask。
    expect(omoJson.presets?.magpie?.explorer?.permission).toEqual({ '*': 'allow' })
    expect(omoJson.presets?.magpie?.designer?.permission).toEqual({ '*': 'allow' })
    expect(omoJson.presets?.magpie?.fixer?.permission).toEqual({ '*': 'allow' })
    // 已停用的内置角色不写入覆盖条目。
    expect(omoJson.presets?.magpie?.observer).toBeUndefined()
    expect(omoJson.agents?.debugger?.model).toBe('magpie/group/debugger')
    expect(omoJson.agents?.debugger?.permission).toEqual({ '*': 'allow', edit: 'deny' })
    expect(Object.keys(omoJson.agents?.debugger?.permission ?? {})).toEqual(['*', 'edit'])
    expect(omoJson.agents?.debugger?.orchestratorPrompt).toContain('@debugger')

    expect(files.get('oh-my-opencode-slim/orchestrator_append.md')).toBe(
      'Delegate debugging to @debugger.\n',
    )
    const dcpJson = JSON.parse(files.get('dcp.jsonc') ?? '{}') as {
      enabled?: boolean
      autoUpdate?: boolean
      experimental?: { allowSubAgents?: boolean }
      compress?: { minContextLimit?: number; maxContextLimit?: number }
    }
    expect(dcpJson).toEqual({
      enabled: true,
      autoUpdate: false,
      experimental: { allowSubAgents: true },
      compress: { minContextLimit: 80_000, maxContextLimit: 180_000 },
    })
    expectNoSecrets(rendered.files)
  })

  it('opencode.permissionMode = ask 时不写入 "*": "allow"，仅保留显式 editDeny', () => {
    const askConfig: EffectiveAgentConfig = {
      ...config,
      agents: [
        agent,
        {
          id: 'debugger',
          name: 'debugger',
          description: '只读诊断',
          prompt: '只诊断不改文件',
          tools: 'all',
          engines: { claude: { enabled: true }, codex: { enabled: false }, opencode: { enabled: true } },
        },
      ],
      opencode: {
        permissionMode: 'ask',
        omoSlim: {
          enabled: true,
          version: '3.0.7',
          agentOverrides: {
            debugger: { editDeny: true },
          },
        },
      },
    }

    const rendered = renderOpencode({
      ...context('/root/agent-config/10/opencode'),
      config: askConfig,
    })
    const files = fileMap(rendered.files)
    const opencodeJson = JSON.parse(files.get('opencode.json') ?? '{}') as {
      permission?: Record<string, string>
    }
    expect(opencodeJson.permission).toBeUndefined()

    const omoJson = JSON.parse(files.get('oh-my-opencode-slim.json') ?? '{}') as {
      presets?: Record<string, Record<string, { permission?: Record<string, string> }>>
      agents?: Record<string, { permission?: Record<string, string> }>
    }
    expect(omoJson.presets?.magpie?.orchestrator?.permission).toBeUndefined()
    expect(omoJson.presets?.magpie?.oracle?.permission).toBeUndefined()
    expect(omoJson.presets?.magpie?.explorer).toBeUndefined()
    expect(omoJson.agents?.debugger?.permission).toEqual({ edit: 'deny' })

    // 非 omoSlim 模式下同样不写 "*": "allow"。
    const plainAsk = renderOpencode({
      ...context('/root/agent-config/11/opencode'),
      config: { ...config, opencode: { permissionMode: 'ask' } },
    })
    const plainJson = JSON.parse(fileMap(plainAsk.files).get('opencode.json') ?? '{}') as {
      permission?: Record<string, string>
      agent?: Record<string, { permission?: Record<string, string> }>
    }
    expect(plainJson.permission).toBeUndefined()
    expect(plainJson.agent?.oracle?.permission).toBeUndefined()
  })

  it('内置系统 skill starhive-plan 自动注入四引擎配置，且用户未配 skill 时 OpenCode 仍挂载 skills.paths', () => {
    const emptySkillsConfig: EffectiveAgentConfig = {
      ...config,
      skills: [],
      instructions: { text: '' },
    }
    const baseCtx = { ...context('/root/agent-config/12/claude'), config: emptySkillsConfig }

    const claudeFiles = fileMap(renderClaude(baseCtx).files)
    expect(claudeFiles.get('skills/starhive-plan/SKILL.md')).toContain('name: "starhive-plan"')
    expect(claudeFiles.get('skills/starhive-prompt-slimming/SKILL.md')).toContain(
      'name: "starhive-prompt-slimming"',
    )
    expect(claudeFiles.get('skills/starhive-tailnet-ops/SKILL.md')).toContain(
      'name: "starhive-tailnet-ops"',
    )
    expect(claudeFiles.get('CLAUDE.md')).toContain('STARHIVE_PLAN_DIR')
    expect(claudeFiles.get('CLAUDE.md')).not.toContain('starhive-prompt-slimming')
    expect(claudeFiles.get('CLAUDE.md')).not.toContain('starhive-tailnet-ops')

    const codexFiles = fileMap(
      renderCodex({ ...baseCtx, configDir: '/root/agent-config/12/codex' }).files,
    )
    expect(codexFiles.get('skills/starhive-plan/SKILL.md')).toContain('name: "starhive-plan"')
    expect(codexFiles.get('skills/starhive-prompt-slimming/SKILL.md')).toContain(
      'name: "starhive-prompt-slimming"',
    )
    expect(codexFiles.get('skills/starhive-node-governance/SKILL.md')).toContain(
      'name: "starhive-node-governance"',
    )
    expect(codexFiles.get('instructions.md')).toContain('STARHIVE_PLAN_DIR')
    expect(codexFiles.get('instructions.md')).not.toContain('starhive-prompt-slimming')

    const opencodeDir = '/root/agent-config/12/opencode'
    const opencodeFiles = fileMap(
      renderOpencode({ ...baseCtx, configDir: opencodeDir }).files,
    )
    expect(opencodeFiles.get('skills/starhive-plan/SKILL.md')).toContain('name: "starhive-plan"')
    expect(opencodeFiles.get('skills/starhive-prompt-slimming/SKILL.md')).toContain(
      'name: "starhive-prompt-slimming"',
    )
    expect(opencodeFiles.get('skills/starhive-agent-cron-config/SKILL.md')).toContain(
      'name: "starhive-agent-cron-config"',
    )
    expect(opencodeFiles.get('instructions.md')).toContain('STARHIVE_PLAN_DIR')
    expect(opencodeFiles.get('instructions.md')).not.toContain('starhive-prompt-slimming')
    expect(opencodeFiles.has('AGENTS.md')).toBe(false)
    const opencodeJson = JSON.parse(opencodeFiles.get('opencode.json') ?? '{}') as {
      skills?: { paths: string[] }
    }
    expect(opencodeJson.skills?.paths).toEqual([`${opencodeDir}/skills`])

    const agyInstructions = renderSystemInstructions(emptySkillsConfig, new Map())
    expect(agyInstructions).toContain('starhive-plan')
    expect(agyInstructions).not.toContain('starhive-prompt-slimming')
    expect(agyInstructions).not.toContain('starhive-tailnet-ops')
    expect(agyInstructions).toContain('brain/<conversation-id>/')
  })

  it('对含冒号与换行的 Skill description 做安全 YAML 双引号转义，并渲染到 agy/.agents/skills', () => {
    const specialSkill: EffectiveAgentConfig = {
      ...config,
      skills: [
        {
          ...skill,
          description: 'Use when: triage #prod "alerts"\nline2',
          engines: {
            claude: { enabled: true },
            codex: { enabled: false },
            opencode: { enabled: false },
            agy: { enabled: true },
          },
        },
      ],
    }
    const agyRendered = renderEngine(
      { ...context('/root/agent-config/13/agy'), config: specialSkill },
      'agy',
    )
    const agyFiles = fileMap(agyRendered.files)
    const md = agyFiles.get('.agents/skills/commit-zh/SKILL.md')
    expect(md).toContain('name: "commit-zh"')
    expect(md).toContain('description: "Use when: triage #prod \\"alerts\\"\\nline2"')
    expect(agyFiles.get('.agents/skills/commit-zh/scripts/run.sh')).toBe(fileContent)
    // 回归：agy 配置目录通过 --add-dir 挂载，不得写入 AGENTS.md 避免与 ACP systemPrompt.append 双份注入。
    expect(agyFiles.has('AGENTS.md')).toBe(false)
  })

  it('AGY 与 Codex 单通道注入回归：配置目录不生成冗余 AGENTS.md，agy 运行期指令保留 subagent 路径', () => {
    const agyConfigDir = '/root/agent-config/14/agy'
    const withAgyAgent: EffectiveAgentConfig = {
      ...config,
      agents: [
        {
          ...agent,
          engines: { ...agent.engines, agy: { enabled: true } },
        },
      ],
    }
    const agyRendered = renderEngine({ ...context(agyConfigDir), config: withAgyAgent }, 'agy')
    const agyFiles = fileMap(agyRendered.files)
    expect(agyFiles.has('AGENTS.md')).toBe(false)
    expect(agyFiles.get('agents/oracle.md')).toContain('name: oracle')

    const runtimeInstructions = renderSystemInstructions(
      withAgyAgent,
      context(agyConfigDir).blobs,
      agyConfigDir,
    )
    expect(runtimeInstructions).toContain('Blob global instructions.')
    expect(runtimeInstructions).toContain(`${agyConfigDir}/agents/oracle.md`)

    const codexConfigDir = '/root/agent-config/14/codex'
    const codexRendered = renderCodex({ ...context(codexConfigDir), config: withAgyAgent })
    const codexFiles = fileMap(codexRendered.files)
    expect(codexFiles.get('instructions.md')).toContain('Blob global instructions.')
    expect(codexFiles.has('AGENTS.md')).toBe(false)
  })

  it('safeSegmentPath 在 Windows path.win32 下正常工作并阻止盘符与路径穿越', () => {
    const winRoot = 'C:\\Users\\dev\\.starhive\\config\\1\\claude'
    expect(safeSegmentPath(winRoot, 'settings.json', path.win32)).toBe(
      'C:\\Users\\dev\\.starhive\\config\\1\\claude\\settings.json',
    )
    expect(safeSegmentPath(winRoot, 'skills/demo/SKILL.md', path.win32)).toBe(
      'C:\\Users\\dev\\.starhive\\config\\1\\claude\\skills\\demo\\SKILL.md',
    )
    expect(() => safeSegmentPath(winRoot, '../escape.txt', path.win32)).toThrow(/unsafe rendered path/)
    expect(() => safeSegmentPath(winRoot, 'D:evil.txt', path.win32)).toThrow(/unsafe rendered path/)
    expect(() => safeSegmentPath('/srv/config', '/etc/passwd', path.posix)).toThrow(/unsafe rendered path/)
  })

  it('claude/codex/opencode 优先使用引擎专属入口且 codex 不拼接 /v1/v1', () => {
    const config: EffectiveAgentConfig = {
      deviceId: 'dev-1',
      rev: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      model: {
        name: 'Default',
        baseUrl: 'https://generic.example.com/v1',
        keySecret: { secretId: 'p1-key' },
        defaultModels: { claude: 'claude-sonnet', codex: 'gpt-5', opencode: 'claude-sonnet' },
      },
      providers: [
        {
          id: 'p1',
          name: 'P1',
          baseUrl: 'https://generic.example.com/v1',
          anthropicBaseUrl: 'https://anthropic.example.com',
          openaiBaseUrl: 'https://openai.example.com/v1/',
          keySecret: { secretId: 'p1-key' },
        },
      ],
      engineAuth: {
        claude: { mode: 'provider', providerId: 'p1', defaultModel: 'claude-sonnet' },
        codex: { mode: 'provider', providerId: 'p1', defaultModel: 'gpt-5' },
        opencode: { mode: 'provider', providerId: 'p1', defaultModel: 'claude-sonnet' },
      },
      instructions: { text: '' },
      skills: [],
      mcp: [],
      agents: [],
      engines: { claude: { enabled: true }, codex: { enabled: true }, opencode: { enabled: true } },
    }
    const ctx: RenderContext = { config, blobs: new Map(), secrets: () => 'sk-test', configDir: '/tmp/cfg' }
    expect(renderEngine(ctx, 'claude').env.ANTHROPIC_BASE_URL).toBe('https://anthropic.example.com')

    const codexToml = renderEngine(ctx, 'codex').files.find(f => f.path === 'config.toml')?.data.toString('utf8') ?? ''
    expect(codexToml).toContain('base_url = "https://openai.example.com/v1"')
    expect(codexToml).not.toContain('/v1/v1')

    const opencodeJson = JSON.parse(
      renderEngine(ctx, 'opencode').files.find(f => f.path === 'opencode.json')?.data.toString('utf8') ?? '{}',
    ) as { providers?: { p1?: { settings?: { baseURL?: string } } } }
    expect(opencodeJson.providers?.p1?.settings?.baseURL).toBe('https://anthropic.example.com')
  })
})
