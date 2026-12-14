import { describe, expect, it } from 'vitest'

import {
  agentConfigSchema,
  buildBrokerHeartbeatBody,
  buildBrokerHelloBody,
  CHAT_ENGINE_MODES,
  defaultChatModeFor,
  engineCompat,
  ENGINE_COMPAT_REASONS,
  hasEnginesV2,
  isSystemEngineEnabled,
  projectChatListResponseWithoutSystemEngines,
  projectDeviceToolsWithoutSystemEngines,
  projectEnginesForNegotiated,
  projectSessionsWithoutSystemEngines,
  pruneSystemEngineDevices,
  resolveAgentConfig,
  resolveAgyMcpServers,
  resolveSystemEngineEnabled,
  validateAgentConfig,
  type AgentConfig,
  type ChatListResponse,
  type ChatSummary,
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
  claude: { status: 'ready', activeVersion: '2.1.330' },
  codex: { status: 'missing' },
  opencode: { status: 'installing', targetVersion: '2.2.1', progress: 0.5 },
} as const satisfies EngineStatusMap

const enginesWithAgy: EngineStatusMap = {
  ...managedEngines,
  agy: { status: 'ready', activeVersion: '1.5.14' },
}

const summary = (chatId: string, engine: ChatSummary['engine']): ChatSummary => ({
  chatId,
  engine,
  cwd: '/home/user/project',
  mode: defaultChatModeFor(engine),
  turnState: 'idle',
  pendingApprovals: 0,
  createdAt: at,
  updatedAt: at,
  lastSeq: 3,
})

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
  it('hello/heartbeat 只在协商 engines.v2 时带 agy', () => {
    const data = {
      protocol: 2,
      version: '0.1.0-abc12345',
      hostname: 'devbox',
      os: 'linux',
      arch: 'x64',
      tools: { codex: true, claude: true, opencode: true, agy: true },
      engines: enginesWithAgy,
    }
    const v1 = buildBrokerHelloBody(['chat.v2', 'chat.v3', 'engines.v1'], data)
    expect(v1.engines).toEqual(managedEngines)
    expect(v1.tools).toEqual({ codex: true, claude: true, opencode: true })

    const v2 = buildBrokerHelloBody(['chat.v2', 'engines.v1', 'engines.v2'], data)
    expect(v2.engines?.agy).toEqual({ status: 'ready', activeVersion: '1.5.14' })
    expect(v2.tools?.agy).toBe(true)

    expect(buildBrokerHelloBody(['engines.v2'], data).engines).toBeUndefined()

    const heartbeat = buildBrokerHeartbeatBody(['engines.v1'], { metrics, engines: enginesWithAgy })
    expect(heartbeat.engines).toEqual(managedEngines)
    expect(
      buildBrokerHeartbeatBody(['engines.v1', 'engines.v2'], { metrics, engines: enginesWithAgy })
        .engines?.agy,
    ).toBeDefined()
  })

  it('engines.status / chat.list / tools / sessions 过滤系统引擎', () => {
    expect(projectEnginesForNegotiated(['engines.v1'], enginesWithAgy)).toEqual(managedEngines)

    const list: ChatListResponse = {
      chats: [summary('aaaaaaaaaaaa', 'claude'), summary('bbbbbbbbbbbb', 'agy')],
      nextCursor: 'c1',
    }
    const projected = projectChatListResponseWithoutSystemEngines(list)
    expect(projected.chats.map(chat => chat.chatId)).toEqual(['aaaaaaaaaaaa'])
    expect(projected.nextCursor).toBe('c1')
    expect(list.chats).toHaveLength(2)

    expect(projectDeviceToolsWithoutSystemEngines({ codex: true, claude: false, agy: true })).toEqual({
      codex: true,
      claude: false,
    })

    const sessions = projectSessionsWithoutSystemEngines([
      {
        name: 'agy-abc123-def456',
        kind: 'agy',
        cwd: '/home/user/project',
        createdAt: at,
        pid: 123,
        attachedClients: 0,
      },
      {
        name: 'claude-abc123-def456',
        kind: 'claude',
        cwd: '/home/user/project',
        createdAt: at,
        pid: 124,
        attachedClients: 0,
      },
    ])
    expect(sessions.map(s => s.kind)).toEqual(['shell', 'claude'])
  })
})

const allEngines = {
  claude: { enabled: true },
  codex: { enabled: true },
  opencode: { enabled: true },
}

const mcpStdio: McpServer = {
  id: 'fs',
  name: 'fs',
  transport: { type: 'stdio', command: 'mcp-fs' },
  engines: allEngines,
}

const mcpSse: McpServer = {
  id: 'sse-demo',
  name: 'sse-demo',
  transport: { type: 'sse', url: 'https://mcp.example/sse' },
  engines: { ...allEngines, codex: { enabled: false }, opencode: { enabled: false } },
}

const mcpHttpOff: McpServer = {
  id: 'off',
  name: 'off',
  transport: { type: 'http', url: 'https://mcp.example/http' },
  engines: {
    claude: { enabled: false },
    codex: { enabled: false },
    opencode: { enabled: false },
  },
}

function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    rev: 7,
    updatedAt: at,
    model: {
      name: 'magpie',
      baseUrl: 'http://10.0.0.1:3425',
      keySecret: { secretId: 'magpie-key' },
      defaultModels: { claude: 'main' },
      models: { claude: [{ id: 'main' }] },
    },
    instructions: { text: '全局指令', byEngine: { claude: { append: 'Claude 追加' } } },
    skills: [],
    mcp: [mcpStdio, mcpSse, mcpHttpOff],
    agents: [],
    engines: allEngines,
    deviceOverrides: {
      'dev-1': { 'mcp:fs': { mode: 'custom', fields: { engines: { codex: { enabled: false } } } } },
    },
    systemEngines: {
      agy: { enabled: true, devices: { 'dev-1': { enabled: false }, 'dev-gone': { enabled: true } } },
    },
    ...overrides,
  }
}

describe('Agent 配置 systemEngines（A3）', () => {
  it('解析器：设备覆盖 → 全局 enabled → 缺省启用', () => {
    const config = makeConfig()
    expect(validateAgentConfig(config)).toEqual({ ok: true })
    expect(resolveSystemEngineEnabled(config, 'agy', 'dev-1')).toBe(false)
    expect(resolveSystemEngineEnabled(config, 'agy', 'dev-2')).toBe(true)
    const globalOff = makeConfig({ systemEngines: { agy: { enabled: false } } })
    expect(resolveSystemEngineEnabled(globalOff, 'agy', 'dev-2')).toBe(false)
    expect(resolveSystemEngineEnabled(makeConfig({ systemEngines: undefined }), 'agy', 'x')).toBe(
      true,
    )

    expect(resolveAgentConfig(config, 'dev-1').systemEngines).toEqual({ agy: { enabled: false } })
    expect(resolveAgentConfig(config, 'dev-2').systemEngines).toEqual({ agy: { enabled: true } })
    const unset = resolveAgentConfig(makeConfig({ systemEngines: undefined }), 'dev-1')
    expect('systemEngines' in unset).toBe(false)
    expect(isSystemEngineEnabled(unset, 'agy')).toBe(true)
  })

  it('agy 支持按条目独立开关且兼容配置缺省 agy 键', () => {
    expect(
      agentConfigSchema.safeParse(makeConfig({ engines: { ...allEngines, agy: { enabled: true } } }))
        .success,
    ).toBe(true)
    const effective = resolveAgentConfig(makeConfig(), 'dev-2')
    for (const item of effective.mcp) expect(Object.keys(item.engines)).toEqual(['claude', 'codex', 'opencode'])
  })

  it('engineCompat：agy 不支持 SSE MCP；支持 Skills 与 Subagents', () => {
    expect(engineCompat('mcp', mcpSse, 'agy')).toEqual({
      level: 'off',
      reasons: [ENGINE_COMPAT_REASONS.agyMcpSse],
    })
    expect(ENGINE_COMPAT_REASONS.agyMcpSse).toBe('agy.mcp.sse-unsupported')
    expect(engineCompat('mcp', mcpStdio, 'agy').level).toBe('full')
    expect(
      engineCompat(
        'skill',
        { id: 's', name: 's', description: '', body: '', files: [], engines: allEngines },
        'agy',
      ),
    ).toEqual({ level: 'full', reasons: [] })
    expect(
      engineCompat(
        'agent',
        { id: 'a', name: 'a', description: '', prompt: '', tools: 'all', engines: allEngines },
        'agy',
      ),
    ).toEqual({ level: 'full', reasons: [] })
  })

  it('agy 的 MCP 集合：显式独立开关优先，缺省时派生规则', () => {
    const effective = resolveAgentConfig(makeConfig(), 'dev-1')
    expect(resolveAgyMcpServers(effective).map(item => item.id)).toEqual(['fs'])

    const explicitConfig = makeConfig({
      mcp: [
        { ...mcpStdio, engines: { ...allEngines, agy: { enabled: false } } },
        {
          id: 'agy-only',
          name: 'Agy Only',
          transport: { type: 'http', url: 'https://example.invalid/mcp' },
          engines: {
            claude: { enabled: false },
            codex: { enabled: false },
            opencode: { enabled: false },
            agy: { enabled: true },
          },
        },
      ],
    })
    const explicitEffective = resolveAgentConfig(explicitConfig, 'dev-2')
    expect(resolveAgyMcpServers(explicitEffective).map(item => item.id)).toEqual(['agy-only'])
  })

  it('pruneSystemEngineDevices 删掉已不存在的设备键', () => {
    expect(
      pruneSystemEngineDevices({ agy: { enabled: false, devices: { gone: { enabled: true } } } }, []),
    ).toEqual({ agy: { enabled: false } })
  })
})
