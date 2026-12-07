import { describe, expect, it } from 'vitest'

import {
  agentConfigSchema,
  buildAgentConfigApplyFrame,
  buildBrokerHeartbeatBody,
  buildBrokerHelloBody,
  CHAT_ENGINE_MODES,
  defaultChatModeFor,
  engineCompat,
  ENGINE_COMPAT_REASONS,
  hasEnginesV2,
  isSystemEngineEnabled,
  preserveSystemEnginesOnLegacyPut,
  projectAgentConfigGetResponseWithoutSystemEngines,
  projectAgentConfigWithoutModels,
  projectAgentConfigWithoutSystemEngines,
  projectAgentConfigWithoutV3,
  projectAgentConfigWithoutV4,
  projectAgentConfigWithoutV5,
  projectAgentConfigWithoutV6,
  projectAgentConfigWithoutV7,
  projectChatListResponseWithoutSystemEngines,
  projectDeviceEnginesResponseWithoutSystemEngines,
  projectDeviceSummaryWithoutSystemEngines,
  projectDeviceToolsWithoutSystemEngines,
  projectEffectiveAgentConfigForNegotiated,
  projectEffectiveAgentConfigWithoutSystemEngines,
  projectEnginesForNegotiated,
  projectLegacyDeviceSummary,
  projectResumeResponseWithoutSystemEngines,
  projectSessionsWithoutSystemEngines,
  projectUiEnginesStatusBodyWithoutSystemEngines,
  pruneSystemEngineDevices,
  resolveAgentConfig,
  resolveAgyMcpServers,
  resolveSystemEngineEnabled,
  validateAgentConfig,
  type AgentConfig,
  type AgentConfigGetResponse,
  type ChatListResponse,
  type ChatSummary,
  type DeviceSummary,
  type EngineStatusMap,
  type McpServer,
  type ResumeResponse,
} from './index.js'
import {
  agentConfigGetResponseSchema as oldAgentConfigGetResponseSchema,
  agentConfigSchema as oldAgentConfigSchema,
  deviceEnginesResponseSchema as oldDeviceEnginesResponseSchema,
  deviceListResponseSchema as oldDeviceListResponseSchema,
  parseBrokerFrame as oldParseBrokerFrame,
  parseBrokerResponse as oldParseBrokerResponse,
  parseUiFrame as oldParseUiFrame,
  parseUiResponse as oldParseUiResponse,
} from './__fixtures__/v271c0c5/index.js'
import {
  lenientParseAgentConfig as oldLenientParseAgentConfig,
  mergePreservedFields as oldMergePreservedFields,
} from './__fixtures__/v271c0c5/gatewayAgentConfig.js'

/**
 * engines.v2（A4）兼容约束：未协商 engines.v2 的线上端（271c0c5：chat.v3 + engines.v1 的 Web、
 * 旧 broker、旧 gateway）对 agy 一无所知。这里用新端实际构造的完整帧，证明投影后可被
 * 271c0c5 的旧解析器原样接受；并验证 gateway 回滚时 agent-config.json 往返不丢 systemEngines。
 */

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

const device: DeviceSummary = {
  deviceId: 'dev-1',
  hostname: 'devbox',
  os: 'linux',
  arch: 'x64',
  version: '0.1.0-abc12345',
  protocol: 2,
  status: 'online',
  lastSeenAt: at,
  caps: ['fs', 'git', 'chat'],
  engines: enginesWithAgy,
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

const brokerReq = (op: string, body: unknown): string =>
  JSON.stringify({ t: 'req', id: 1, op, body })
const brokerEvt = (op: string, body: unknown): string => JSON.stringify({ t: 'evt', op, body })
const brokerRes = (body: unknown): string => JSON.stringify({ t: 'res', id: 1, ok: true, body })
const uiEvt = (op: string, body: unknown): string => JSON.stringify({ t: 'evt', op, body })
const uiRes = (body: unknown): string => JSON.stringify({ t: 'res', id: 'r1', ok: true, body })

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

  it('旧解析器确实不认识 agy（投影是必要的）', () => {
    expect(oldDeviceListResponseSchema.safeParse({ devices: [device] }).success).toBe(false)
    expect(
      oldParseBrokerResponse(
        'chat.list',
        brokerRes({ chats: [summary('aaaaaaaaaaaa', 'agy')] }),
      ).ok,
    ).toBe(false)
  })
})

describe('broker → 未协商 engines.v2 的 gateway', () => {
  it('hello/heartbeat 只在协商 engines.v2 时带 agy；未协商时旧解析器可接受', () => {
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
    expect(oldParseBrokerFrame(brokerReq('hello', v1)).ok).toBe(true)

    const v2 = buildBrokerHelloBody(['chat.v2', 'engines.v1', 'engines.v2'], data)
    expect(v2.engines?.agy).toEqual({ status: 'ready', activeVersion: '1.5.14' })
    expect(v2.tools?.agy).toBe(true)
    expect(oldParseBrokerFrame(brokerReq('hello', v2)).ok).toBe(false)

    // engines.v2 单独协商（缺 engines.v1）不生效：连 engines 都不报。
    expect(buildBrokerHelloBody(['engines.v2'], data).engines).toBeUndefined()

    const heartbeat = buildBrokerHeartbeatBody(['engines.v1'], { metrics, engines: enginesWithAgy })
    expect(heartbeat.engines).toEqual(managedEngines)
    expect(oldParseBrokerFrame(brokerReq('heartbeat', heartbeat)).ok).toBe(true)
    expect(
      buildBrokerHeartbeatBody(['engines.v1', 'engines.v2'], { metrics, engines: enginesWithAgy })
        .engines?.agy,
    ).toBeDefined()
  })

  it('engines.status 与 chat.list 投影后可被旧解析器接受', () => {
    const status = { engines: projectEnginesForNegotiated(['engines.v1'], enginesWithAgy) }
    expect(oldParseBrokerFrame(brokerEvt('engines.status', status)).ok).toBe(true)

    const list: ChatListResponse = {
      chats: [summary('aaaaaaaaaaaa', 'claude'), summary('bbbbbbbbbbbb', 'agy')],
      nextCursor: 'c1',
    }
    const projected = projectChatListResponseWithoutSystemEngines(list)
    expect(projected.chats.map(chat => chat.chatId)).toEqual(['aaaaaaaaaaaa'])
    expect(projected.nextCursor).toBe('c1')
    expect(list.chats).toHaveLength(2)
    expect(oldParseBrokerResponse('chat.list', brokerRes(projected)).ok).toBe(true)
  })
})

describe('gateway → 未协商 engines.v2 的 Web（WS 与 REST）', () => {
  it('device.status / engines.status 去掉 agy', () => {
    const projectedDevice = projectDeviceSummaryWithoutSystemEngines(device)
    expect(projectedDevice.engines).toEqual(managedEngines)
    expect(device.engines?.agy).toBeDefined()
    expect(oldParseUiFrame(uiEvt('device.status', { device: projectedDevice })).ok).toBe(true)
    expect(oldParseUiFrame(uiEvt('device.status', { device })).ok).toBe(false)

    const status = projectUiEnginesStatusBodyWithoutSystemEngines({
      deviceId: 'dev-1',
      engines: enginesWithAgy,
    })
    expect(oldParseUiFrame(uiEvt('engines.status', status)).ok).toBe(true)
  })

  it('resume：设备去 agy，agy 对话列入 failedChats{PROTOCOL_UNSUPPORTED}', () => {
    const response: ResumeResponse = {
      devices: [device],
      updates: [],
      terminals: [],
      chats: [
        {
          deviceId: 'dev-1',
          chatId: 'aaaaaaaaaaaa',
          subscriptionId: 'sub-1',
          summary: summary('aaaaaaaaaaaa', 'claude'),
          replayTo: 3,
        },
        {
          deviceId: 'dev-1',
          chatId: 'bbbbbbbbbbbb',
          subscriptionId: 'sub-2',
          summary: summary('bbbbbbbbbbbb', 'agy'),
          replayTo: 3,
        },
      ],
    }
    const projected = projectResumeResponseWithoutSystemEngines(response)
    expect(projected.chats?.map(chat => chat.chatId)).toEqual(['aaaaaaaaaaaa'])
    expect(projected.failedChats).toEqual([
      {
        deviceId: 'dev-1',
        chatId: 'bbbbbbbbbbbb',
        error: { code: 'PROTOCOL_UNSUPPORTED', message: expect.any(String) },
      },
    ])
    expect(oldParseUiResponse('resume', uiRes(projected)).ok).toBe(true)
    expect(oldParseUiResponse('resume', uiRes(response)).ok).toBe(false)
  })

  it('chat.list 响应过滤 agy 对话', () => {
    const projected = projectChatListResponseWithoutSystemEngines({
      chats: [summary('aaaaaaaaaaaa', 'opencode'), summary('bbbbbbbbbbbb', 'agy')],
    })
    expect(oldParseUiResponse('chat.list', uiRes(projected)).ok).toBe(true)
  })

  it('REST：GET /api/devices 与 GET /api/devices/:id/engines 与 session.list 去掉 agy', () => {
    const deviceWithTools: DeviceSummary = {
      ...device,
      tools: { codex: true, claude: true, opencode: true, agy: true },
    }
    const devices = { devices: [deviceWithTools].map(projectDeviceSummaryWithoutSystemEngines) }
    expect(devices.devices[0]?.tools).toEqual({ codex: true, claude: true, opencode: true })
    expect(oldDeviceListResponseSchema.safeParse(devices).success).toBe(true)
    expect(projectLegacyDeviceSummary(deviceWithTools).tools).toEqual({
      codex: true,
      claude: true,
      opencode: true,
    })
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
    expect(oldParseBrokerResponse('session.list', brokerRes({ sessions })).ok).toBe(true)

    const engines = projectDeviceEnginesResponseWithoutSystemEngines({
      policy: 'auto',
      engines: enginesWithAgy,
    })
    expect(oldDeviceEnginesResponseSchema.safeParse(engines).success).toBe(true)
    expect(
      oldDeviceEnginesResponseSchema.safeParse({ policy: 'auto', engines: enginesWithAgy }).success,
    ).toBe(false)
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
  id: 'legacy',
  name: 'legacy',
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

  it('agy 支持按条目独立开关且兼容旧配置缺省 agy 键', () => {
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

  it('agy 的 MCP 集合：显式独立开关优先，缺省时兼容派生规则', () => {
    const effective = resolveAgentConfig(makeConfig(), 'dev-1')
    // fs 在 dev-1 上 codex 被覆盖关闭，但 claude/opencode 仍启用；legacy 是 SSE；off 全关。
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

  it('PUT 保留磁盘 systemEngines 并删掉已不存在的设备键', () => {
    const stored = makeConfig()
    const incoming = makeConfig({ rev: 8, systemEngines: undefined })
    const merged = preserveSystemEnginesOnLegacyPut(incoming, stored, ['dev-1', 'dev-2'])
    expect(merged.systemEngines).toEqual({ agy: { enabled: true, devices: { 'dev-1': { enabled: false } } } })
    expect(merged.rev).toBe(8)
    // 旧页面带来的值（不可能出现，但防御）不覆盖磁盘。
    const forged = preserveSystemEnginesOnLegacyPut(
      makeConfig({ systemEngines: { agy: { enabled: false } } }),
      makeConfig({ systemEngines: undefined }),
      [],
    )
    expect('systemEngines' in forged).toBe(false)
    expect(
      pruneSystemEngineDevices({ agy: { enabled: false, devices: { gone: { enabled: true } } } }, []),
    ).toEqual({ agy: { enabled: false } })
  })
})

describe('Agent 配置投影可被旧解析器接受', () => {
  it('GET /api/agent-config 去掉 systemEngines', () => {
    const response: AgentConfigGetResponse = {
      config: makeConfig(),
      secrets: {},
      devices: {},
    }
    const projected = projectAgentConfigGetResponseWithoutSystemEngines(response)
    expect('systemEngines' in projected.config).toBe(false)
    expect(response.config.systemEngines).toBeDefined()
    expect(oldAgentConfigGetResponseSchema.safeParse(projected).success).toBe(true)
    expect(oldAgentConfigGetResponseSchema.safeParse(response).success).toBe(false)
  })

  it('agentConfig.apply：未协商 broker 收到的有效配置不带 systemEngines', () => {
    const effective = resolveAgentConfig(makeConfig(), 'dev-1')
    expect(effective.systemEngines).toBeDefined()
    const blobify = (text: string) => ({ blob: 'a'.repeat(64), size: text.length })
    const built = buildAgentConfigApplyFrame({
      id: 1,
      body: {
        deliveryId: 'd1',
        config: projectEffectiveAgentConfigWithoutSystemEngines(effective),
        secrets: {},
      },
      blobify,
    })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect('systemEngines' in built.frame.body.config).toBe(false)
    expect(oldParseBrokerFrame(JSON.stringify(built.frame)).ok).toBe(true)

    const unprojected = buildAgentConfigApplyFrame({
      id: 1,
      body: { deliveryId: 'd1', config: effective, secrets: {} },
      blobify,
    })
    expect(unprojected.ok).toBe(true)
    if (unprojected.ok) expect(oldParseBrokerFrame(JSON.stringify(unprojected.frame)).ok).toBe(false)
  })
})

describe('gateway 回滚往返（新写 → 旧读/存 → 新读）', () => {
  it('不丢 systemEngines、不退化为空配置', () => {
    const written = makeConfig()
    const raw = JSON.parse(JSON.stringify(written)) as Record<string, unknown>

    // 旧 gateway 读：严格解析失败 → 兼容读者剥离顶层未知键。
    expect(oldAgentConfigSchema.safeParse(raw).success).toBe(false)
    const oldView = oldLenientParseAgentConfig(raw)
    expect(oldView).toBeDefined()
    if (oldView === undefined) return
    expect(oldView.mcp).toHaveLength(3)
    expect(oldView.deviceOverrides['dev-1']).toBeDefined()
    expect('systemEngines' in oldView).toBe(false)

    // 旧页面在旧 gateway 上编辑并保存：写回合并保留未知顶层键。
    const edited = { ...oldView, rev: oldView.rev + 1, instructions: { text: '改过的指令' } }
    const saved = JSON.parse(JSON.stringify(oldMergePreservedFields(edited, raw))) as unknown

    // 新 gateway 读：严格通过，systemEngines 原样保留，旧页面的编辑也在。
    const reread = agentConfigSchema.safeParse(saved)
    expect(reread.success).toBe(true)
    if (!reread.success) return
    expect(reread.data.systemEngines).toEqual(written.systemEngines)
    expect(reread.data.rev).toBe(8)
    expect(reread.data.instructions).toEqual({ text: '改过的指令' })
    expect(reread.data.model.models).toEqual(written.model.models)
    expect(reread.data.mcp).toEqual(written.mcp)
  })

  it('v7 完整配置（含 engines.agy / v3~v7 字段）经兼容投影后可被 v271c0c5 旧端严格解析', () => {
    const fullV7 = makeConfig({
      engines: { ...allEngines, agy: { enabled: true } },
      instructions: {
        text: 'base',
        byEngine: { claude: { append: 'c' }, agy: { append: 'a' } },
      },
      skills: [
        {
          id: 's1',
          name: 'S1',
          description: 'desc',
          body: 'body',
          files: [],
          engines: { ...allEngines, agy: { enabled: false } },
          source: { sourceId: 'src1', relDir: 'skills/s1' },
        },
      ],
      providers: [
        {
          id: 'p1',
          name: 'P1',
          baseUrl: 'https://api.example.com',
          keySecret: { secretId: 'k1' },
          proxyMode: 'direct',
        },
      ],
      engineAuth: { claude: { mode: 'provider', providerId: 'p1', defaultModel: 'claude-4' } },
      opencode: { permissionMode: 'auto' },
      builtinSkills: { 'starhive-plan': { enabled: false } },
      engineAutoUpdate: { enabled: true },
      hostAgent: { defaultModel: { providerId: 'p1', model: 'claude-4' } },
      deviceOverrides: {
        'dev-1': {
          'engineAuth:claude': { mode: 'custom', fields: { mode: 'subscription' } },
          'builtinSkill:starhive-plan': { mode: 'off' },
          'skill:s1': {
            mode: 'custom',
            fields: { engines: { codex: { enabled: false }, agy: { enabled: true } } },
          },
        },
      },
    })

    // 未投影的 v7 配置必然被 v271c0c5 拒绝
    expect(oldAgentConfigSchema.safeParse(fullV7).success).toBe(false)

    // 经完整 Web 投影链（仅保留 v1+v2）后，v271c0c5 严格 schema 必须通过
    let projected = projectAgentConfigWithoutSystemEngines(fullV7)
    projected = projectAgentConfigWithoutV3(projected)
    projected = projectAgentConfigWithoutV4(projected)
    projected = projectAgentConfigWithoutV5(projected)
    projected = projectAgentConfigWithoutV6(projected)
    projected = projectAgentConfigWithoutV7(projected)
    expect(oldAgentConfigSchema.safeParse(projected).success).toBe(true)

    // 经 projectAgentConfigWithoutModels 后亦通过
    expect(oldAgentConfigSchema.safeParse(projectAgentConfigWithoutModels(projected)).success).toBe(
      true,
    )

    // Broker 侧 apply 帧经 projectEffectiveAgentConfigForNegotiated 投影后可被 v271c0c5 旧 broker 严格解析
    const effective = projectEffectiveAgentConfigForNegotiated(
      resolveAgentConfig(fullV7, 'dev-1'),
      ['agentConfig.v1', 'agentConfig.v2'],
    )
    const frame = buildAgentConfigApplyFrame({
      id: 'apply-v7-to-old',
      body: { deliveryId: 'd1', config: effective, secrets: {} },
      blobify: () => ({ blob: 'a'.repeat(64), size: 1 }),
    })
    expect(frame.ok).toBe(true)
    if (frame.ok) {
      expect(oldParseBrokerFrame(JSON.stringify(frame.frame)).ok).toBe(true)
    }
  })
})
