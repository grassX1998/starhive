import { createHash } from 'node:crypto'
import path from 'node:path'

import type { EffectiveAgentConfig, McpServer, Skill, Subagent } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import {
  buildEngineEnv,
  renderCodex,
  renderEngine,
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
    codex: { enabled: true },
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
    codex: { enabled: true },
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
    codex: { enabled: true },
  },
}

const agent: Subagent = {
  id: 'agent-1',
  name: 'oracle',
  description: 'Review agent',
  prompt: agentPrompt,
  model: 'group/fallback',
  tools: ['read', 'grep'],
  engines: {
    codex: { enabled: true },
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
      codex: 'group/codex',
    },
  },
  instructions: {
    text: { blob: sha256(instructionsBlobText), size: Buffer.byteLength(instructionsBlobText) },
    byEngine: { codex: { append: 'Codex only.' } },
  },
  engines: {
    codex: { enabled: true },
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

describe('render multi-engine config & helpers', () => {
  it('buildEngineEnv 只返回变量名与内存值', () => {
    const { env, model } = buildEngineEnv(config, 'codex', secretId =>
      secretId === 'magpie-key' ? MAGPIE_SECRET : undefined,
    )
    expect(model).toBe('group/codex')
    expect(env.MAGPIE_API_KEY).toBe(MAGPIE_SECRET)
    expect(JSON.stringify(env)).not.toContain(secretEnvName('wolai-token'))
  })

  it('多 Provider 与官方订阅模式：Codex 切换新 Provider，dsh 切为官方订阅不注入代理 env', () => {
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
        codex: { mode: 'provider', providerId: 'alt', defaultModel: 'gpt-5-alt' },
        dsh: { mode: 'subscription' },
      },
    }
    const secretsLookup = (secretId: string): string | undefined => {
      if (secretId === 'magpie-key') return MAGPIE_SECRET
      if (secretId === 'alt-key') return 'SENTINEL-ALT'
      if (secretId === 'wolai-token') return MCP_SECRET
      if (secretId === 'remote-token') return MCP_SECRET
      return undefined
    }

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
  })

  it('内置系统 skill starhive-plan 自动注入引擎配置', () => {
    const emptySkillsConfig: EffectiveAgentConfig = {
      ...config,
      skills: [],
      instructions: { text: '' },
    }
    const baseCtx = { ...context('/root/agent-config/12/codex'), config: emptySkillsConfig }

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
            codex: { enabled: false },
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

  it('codex 优先使用引擎专属入口且不拼接 /v1/v1', () => {
    const config: EffectiveAgentConfig = {
      deviceId: 'dev-1',
      rev: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      model: {
        name: 'Default',
        baseUrl: 'https://generic.example.com/v1',
        keySecret: { secretId: 'p1-key' },
        defaultModels: { codex: 'gpt-5' },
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
        codex: { mode: 'provider', providerId: 'p1', defaultModel: 'gpt-5' },
      },
      instructions: { text: '' },
      skills: [],
      mcp: [],
      agents: [],
      engines: { codex: { enabled: true } },
    }
    const ctx: RenderContext = { config, blobs: new Map(), secrets: () => 'sk-test', configDir: '/tmp/cfg' }

    const codexToml = renderEngine(ctx, 'codex').files.find(f => f.path === 'config.toml')?.data.toString('utf8') ?? ''
    expect(codexToml).toContain('base_url = "https://openai.example.com/v1"')
    expect(codexToml).not.toContain('/v1/v1')
  })
})
