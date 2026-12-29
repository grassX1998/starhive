import { describe, expect, it } from 'vitest'

import {
  agentConfigSchema,
  buildBrokerHeartbeatBody,
  buildBrokerHelloBody,
  CHAT_ENGINE_MODES,
  engineCompat,
  ENGINE_COMPAT_REASONS,
  hasEnginesV2,
  resolveAgentConfig,
  resolveAgyMcpServers,
  validateAgentConfig,
  type AgentConfig,
  type EngineStatusMap,
  type McpServer,
} from './index.js'

const at = '2026-11-22T00:00:00.000Z'

const metrics = {
  cpuLoad: { load1: 0.1, load5: 0.2, load15: 0.3 },
  mem: { totalBytes: 1024, usedBytes: 512 },
  disk: { totalBytes: 2048, usedBytes: 1024 },
  uptimeSec: 3600,
}

const managedEngines = {
  codex: { status: 'missing' },
} as const satisfies EngineStatusMap

const enginesWithAgy: EngineStatusMap = {
  ...managedEngines,
  agy: { status: 'ready', activeVersion: '1.5.14' },
}

describe('引擎集合与模式（A1/A6）', () => {
  it('agy 模式原生同名 + 适配层 bypassPermissions（默认），不公布 auto', () => {
    expect(CHAT_ENGINE_MODES.agy).toEqual({
      modes: ['default', 'accept-edits', 'plan', 'bypassPermissions'],
      default: 'bypassPermissions',
    })
  })

  it('engines.v2 只在同时协商 engines.v1 时生效', () => {
    expect(hasEnginesV2(['engines.v1', 'engines.v2'])).toBe(true)
    expect(hasEnginesV2(new Set(['engines.v2']))).toBe(false)
    expect(hasEnginesV2(['engines.v1'])).toBe(false)
  })
})

describe('broker 引擎特性协商', () => {
  it('hello/heartbeat 协商 engines.v1 时直通最新引擎状态与 tools', () => {
    const data = {
      protocol: 2,
      version: '0.1.0-abc12345',
      hostname: 'devbox',
      os: 'linux',
      arch: 'x64',
      tools: { codex: true, agy: true },
      engines: enginesWithAgy,
    }
    const v2 = buildBrokerHelloBody(['chat.v2', 'engines.v1', 'engines.v2'], data)
    expect(v2.engines?.agy).toEqual({ status: 'ready', activeVersion: '1.5.14' })
    expect(v2.tools?.agy).toBe(true)

    expect(buildBrokerHelloBody(['engines.v2'], data).engines).toBeUndefined()

    expect(
      buildBrokerHeartbeatBody(['engines.v1', 'engines.v2'], { metrics, engines: enginesWithAgy })
        .engines?.agy,
    ).toBeDefined()
  })
})

const allItemEngines = {
  agy: { enabled: true },
  codex: { enabled: true },
  dsh: { enabled: true },
}

const mcpStdio: McpServer = {
  id: 'fs',
  name: 'fs',
  transport: { type: 'stdio', command: 'mcp-fs' },
  engines: allItemEngines,
}

const mcpSse: McpServer = {
  id: 'sse-demo',
  name: 'sse-demo',
  transport: { type: 'sse', url: 'https://mcp.example/sse' },
  engines: { agy: { enabled: false }, codex: { enabled: false }, dsh: { enabled: false } },
}

const mcpHttpOff: McpServer = {
  id: 'off',
  name: 'off',
  transport: { type: 'http', url: 'https://mcp.example/http' },
  engines: {
    agy: { enabled: false },
    codex: { enabled: false },
    dsh: { enabled: false },
  },
}

function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    rev: 7,
    updatedAt: at,
    engines: {
      agy: { enabled: true, authMode: 'subscription' },
      codex: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'main' },
      dsh: { enabled: true, authMode: 'provider', providerId: 'magpie' },
    },
    providers: [
      {
        id: 'magpie',
        name: 'magpie',
        baseUrl: 'http://10.0.0.1:3425',
        keySecret: { secretId: 'magpie-key' },
        models: [{ id: 'main' }],
      },
    ],
    instructions: { text: '全局指令' },
    skills: [],
    mcp: [mcpStdio, mcpSse, mcpHttpOff],
    deviceOverrides: {
      'dev-1': {
        'engine:agy': { mode: 'custom', fields: { enabled: false } },
        'mcp:fs': { mode: 'custom', fields: { engines: { codex: { enabled: false } } } },
      },
    },
    ...overrides,
  }
}

describe('统一 engines.{agy,codex,dsh} 对称配置', () => {
  it('解析器：按设备覆盖 engine:agy 生效，且 agy 仅允许 subscription', () => {
    const config = makeConfig()
    expect(validateAgentConfig(config)).toEqual({ ok: true })
    expect(resolveAgentConfig(config, 'dev-1').engines.agy.enabled).toBe(false)
    expect(resolveAgentConfig(config, 'dev-2').engines.agy.enabled).toBe(true)

    const invalidAgy = {
      ...config,
      engines: {
        ...config.engines,
        agy: { enabled: true, authMode: 'provider', providerId: 'magpie' },
      },
    }
    expect(agentConfigSchema.safeParse(invalidAgy).success).toBe(false)
  })

  it('engineCompat：agy 不支持 SSE MCP；支持 Skills', () => {
    expect(engineCompat('mcp', mcpSse, 'agy')).toEqual({
      level: 'off',
      reasons: [ENGINE_COMPAT_REASONS.agyMcpSse],
    })
    expect(ENGINE_COMPAT_REASONS.agyMcpSse).toBe('agy.mcp.sse-unsupported')
    expect(engineCompat('mcp', mcpStdio, 'agy').level).toBe('full')
    expect(
      engineCompat(
        'skill',
        { id: 's', name: 's', description: '', body: '', files: [], engines: allItemEngines },
        'agy',
      ),
    ).toEqual({ level: 'full', reasons: [] })
  })

  it('agy 的 MCP 集合：显式独立开关优先，缺省时派生规则', () => {
    const effective = resolveAgentConfig(makeConfig(), 'dev-2')
    expect(resolveAgyMcpServers(effective).map(item => item.id)).toEqual(['fs'])

    const explicitConfig = makeConfig({
      mcp: [
        { ...mcpStdio, engines: { ...allItemEngines, agy: { enabled: false } } },
        {
          id: 'agy-only',
          name: 'Agy Only',
          transport: { type: 'http', url: 'https://example.invalid/mcp' },
          engines: {
            codex: { enabled: false },
            dsh: { enabled: false },
            agy: { enabled: true },
          },
        },
      ],
    })
    const explicitEffective = resolveAgentConfig(explicitConfig, 'dev-2')
    expect(resolveAgyMcpServers(explicitEffective).map(item => item.id)).toEqual(['agy-only'])
  })
})
