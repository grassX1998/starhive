import { describe, expect, it } from 'vitest'

import {
  CREATABLE_SESSION_KINDS,
  DEVICE_CAPS,
  ERROR_CODES,
  PROTOCOL_MIN_SUPPORTED,
  PROTOCOL_VERSION,
  SESSION_KINDS,
  creatableSessionKindSchema,
  deviceCapsSchema,
  deviceHasCap,
  deviceSummarySchema,
  deviceToolsSchema,
  helloBodySchema,
  hostAgentDeviceOverviewSchema,
  metricsSchema,
  parseBrokerFrame,
  protocolErrorSchema,
  sessionInfoSchema,
  isBotUiWorkspacePath,
  isHiddenDeviceWorkspacePath,
  isHiddenSystemWorkspacePath,
  sha256HexSchema,
} from './index.js'

const helloV1 = {
  protocol: 1,
  version: '0.1.0-abc12345',
  hostname: 'devbox',
  os: 'linux',
  arch: 'x64',
  home: '/home/user',
  tools: { codex: true },
}

describe('协议版本与常量', () => {
  it('v2：gateway 仍接受 v1 broker', () => {
    expect(PROTOCOL_VERSION).toBe(2)
    expect(PROTOCOL_MIN_SUPPORTED).toBe(1)
    expect(PROTOCOL_MIN_SUPPORTED).toBeLessThanOrEqual(PROTOCOL_VERSION)
  })
})

describe('能力协商 caps', () => {
  it('DEVICE_CAPS 为 fs/git/chat/tailnet-admin', () => {
    expect(DEVICE_CAPS).toEqual(['fs', 'git', 'chat', 'tailnet-admin'])
  })

  it('接受全部能力与省略 caps 的 hello', () => {
    expect(helloBodySchema.safeParse({ ...helloV1, caps: [...DEVICE_CAPS] }).success).toBe(true)
    expect(helloBodySchema.safeParse(helloV1).success).toBe(true)
    expect(parseBrokerFrame(JSON.stringify({ t: 'req', id: 1, op: 'hello', body: helloV1 })).ok).toBe(
      true,
    )
  })

  it('拒绝未知能力与多余字段', () => {
    expect(helloBodySchema.safeParse({ ...helloV1, caps: ['fs', 'shell'] }).success).toBe(false)
    expect(helloBodySchema.safeParse({ ...helloV1, caps: ['fs'], extra: true }).success).toBe(false)
    expect(deviceCapsSchema.safeParse(['fs', 'fs', 'git', 'chat']).success).toBe(false)
    expect(deviceCapsSchema.safeParse(['fs', 'fs']).success).toBe(false)
  })

  it('deviceHasCap：缺 caps（旧 broker）视为不支持', () => {
    expect(deviceHasCap(['fs', 'git'], 'fs')).toBe(true)
    expect(deviceHasCap(['fs'], 'chat')).toBe(false)
    expect(deviceHasCap(undefined, 'fs')).toBe(false)
  })

  it('DeviceSummary.caps 可选且可省略', () => {
    const base = {
      deviceId: 'dev-1',
      hostname: 'devbox',
      os: 'linux',
      arch: 'x64',
      version: '0.1.0-abc12345',
      status: 'online',
      lastSeenAt: null,
    }
    expect(deviceSummarySchema.safeParse(base).success).toBe(true)
    expect(deviceSummarySchema.safeParse({ ...base, caps: ['fs', 'git', 'chat'] }).success).toBe(
      true,
    )
    expect(deviceSummarySchema.safeParse({ ...base, caps: ['nope'] }).success).toBe(false)
  })
})

describe('设备工具与会话类型（3 天滚动升级容错）', () => {
  it('解析旧 broker 的 {codex,claude,opencode,omo} 时静默剥离已下线键', () => {
    const parsed = deviceToolsSchema.safeParse({
      codex: false,
      claude: true,
      opencode: true,
      omo: true,
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data).toEqual({ codex: false })
    }
  })

  it('接受 agy / dsh 并静默剥离未知旧键', () => {
    const parsed = deviceToolsSchema.safeParse({
      codex: true,
      opencode: false,
      omo: false,
      agy: true,
      dsh: true,
      claude: true,
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data).toEqual({ codex: true, agy: true, dsh: true })
    }
  })

  it('SESSION_KINDS 与 CREATABLE_SESSION_KINDS 仅含 shell/codex/agy，不含已下线引擎', () => {
    expect(SESSION_KINDS).toEqual(['shell', 'codex', 'agy'])
    expect(CREATABLE_SESSION_KINDS).toEqual(['shell', 'codex', 'agy'])
    for (const kind of ['shell', 'agy', 'codex']) {
      expect(creatableSessionKindSchema.safeParse(kind).success).toBe(true)
    }
    expect(creatableSessionKindSchema.safeParse('claude').success).toBe(false)
    expect(creatableSessionKindSchema.safeParse('opencode').success).toBe(false)
    expect(creatableSessionKindSchema.safeParse('omo').success).toBe(false)
    expect(creatableSessionKindSchema.safeParse('gemini').success).toBe(false)
  })

  it('会话信息接受 agy/codex/shell，旧节点 claude/opencode/omo 归一为 shell，拒绝其他未知类型', () => {
    const session = {
      name: 'agy-abc123-def456',
      kind: 'agy',
      cwd: '/home/user/project',
      createdAt: '2026-11-20T03:00:00.000Z',
      pid: 4242,
      attachedClients: 0,
    }
    expect(sessionInfoSchema.safeParse(session).success).toBe(true)
    for (const retired of ['claude', 'opencode', 'omo']) {
      const legacy = sessionInfoSchema.safeParse({ ...session, name: `${retired}-abc123-def456`, kind: retired })
      expect(legacy.success).toBe(true)
      if (legacy.success) expect(legacy.data.kind).toBe('shell')
    }
    expect(sessionInfoSchema.safeParse({ ...session, kind: 'gemini' }).success).toBe(false)
  })
})

describe('错误码与 sha256', () => {
  it('ERROR_CODES 含 UNSUPPORTED_BY_DEVICE 且可用于错误体', () => {
    expect(ERROR_CODES).toContain('UNSUPPORTED_BY_DEVICE')
    expect(
      protocolErrorSchema.safeParse({
        code: 'UNSUPPORTED_BY_DEVICE',
        message: 'device does not support fs',
      }).success,
    ).toBe(true)
  })

  it('sha256HexSchema 只接受 64 位小写十六进制', () => {
    expect(sha256HexSchema.safeParse('a'.repeat(64)).success).toBe(true)
    expect(sha256HexSchema.safeParse('A'.repeat(64)).success).toBe(false)
    expect(sha256HexSchema.safeParse('a'.repeat(63)).success).toBe(false)
  })

  it.each([
    ['/home/u/.starhive/bot-workspaces/bot_scn_a-1234', '/home/u/.starhive', true],
    ['/home/u/.starhive/bot-workspaces/bot_scn_a-1234/ui/app.js', '/home/u/.starhive', true],
    ['C:\\Users\\alice\\.starhive\\bot-workspaces\\bot_host_1-abcd\\', 'C:\\Users\\alice\\.starhive', true],
    ['/any/root/bot-workspaces/bot_starhive-9999', undefined, true],
    ['/home/u/.starhive/bot-workspaces', '/home/u/.starhive', false],
    ['/home/u/.starhive/bot-workspaces/../state/secrets', '/home/u/.starhive', false],
    ['/home/u/.starhive/bot-workspaces/bot_a/./x', '/home/u/.starhive', false],
    ['/home/u/.starhive/bot-workspaces/bot_a\0x', '/home/u/.starhive', false],
    ['/home/u/projects/my-bot-workspaces/app', '/home/u/.starhive', false],
  ])('isBotUiWorkspacePath(%s, %s) -> %s', (rawPath, brokerRoot, expected) => {
    expect(isBotUiWorkspacePath(rawPath, brokerRoot)).toBe(expected)
  })

  it('isHiddenSystemWorkspacePath combines device-workspace and bot-workspaces', () => {
    const root = '/home/u/.starhive'
    expect(isHiddenDeviceWorkspacePath(`${root}/state/device-workspace`, root)).toBe(true)
    expect(isHiddenSystemWorkspacePath(`${root}/state/device-workspace`, root)).toBe(true)
    expect(isHiddenSystemWorkspacePath(`${root}/bot-workspaces/bot_scn_a-1234`, root)).toBe(true)
    expect(isHiddenSystemWorkspacePath('/home/u/workspace/app', root)).toBe(false)
  })
})

describe('metricsSchema 与跨平台扩展字段兼容', () => {
  const baseMetrics = {
    cpuLoad: { load1: 0.5, load5: 0.4, load15: 0.3 },
    mem: { totalBytes: 16 * 1024 ** 3, usedBytes: 8 * 1024 ** 3 },
    disk: { totalBytes: 500 * 1024 ** 3, usedBytes: 200 * 1024 ** 3 },
    uptimeSec: 7200,
  }

  it('向后兼容旧节点仅上报基础字段', () => {
    expect(metricsSchema.safeParse(baseMetrics).success).toBe(true)
  })

  it('接受新增可选字段 cpuPercent / cpuCores / sampledAt / disks，并拒绝越界值', () => {
    const extended = {
      ...baseMetrics,
      cpuPercent: 37.5,
      cpuCores: 8,
      sampledAt: '2026-12-22T08:00:00.000Z',
      disks: [
        { mount: '/', totalBytes: 500 * 1024 ** 3, usedBytes: 200 * 1024 ** 3 },
        { mount: '/data', totalBytes: 1000 * 1024 ** 3, usedBytes: 400 * 1024 ** 3 },
      ],
    }
    expect(metricsSchema.safeParse(extended).success).toBe(true)
    expect(
      parseBrokerFrame(JSON.stringify({ t: 'evt', op: 'metrics.update', body: { metrics: extended } }))
        .ok,
    ).toBe(true)
    expect(metricsSchema.safeParse({ ...baseMetrics, cpuPercent: 101 }).success).toBe(false)
    expect(metricsSchema.safeParse({ ...baseMetrics, cpuPercent: -1 }).success).toBe(false)
    expect(metricsSchema.safeParse({ ...baseMetrics, cpuCores: 0 }).success).toBe(false)
    expect(
      metricsSchema.safeParse({
        ...baseMetrics,
        disks: Array.from({ length: 9 }, (_, i) => ({
          mount: `/mnt/${i}`,
          totalBytes: 100,
          usedBytes: 50,
        })),
      }).success,
    ).toBe(false)
  })

  it('HostAgentDeviceOverview 可选透出 tailnet、metrics 与 terminalReady，并保持 hello/heartbeat 向后兼容', () => {
    const overview = {
      deviceId: 'dev-1',
      hostname: 'node-1',
      isSelf: true,
      online: true,
      role: 'root' as const,
      tailnet: { ip: '100.64.0.10', name: 'node-1.tailnet.local' },
      metrics: { ...baseMetrics, cpuPercent: 12.3, cpuCores: 4 },
      supportsRemoteHost: true,
      canDispatch: true,
      terminalReady: false,
      managedProjectsCount: 2,
      activeTasksCount: 1,
      blockedDecisionsCount: 0,
    }
    expect(hostAgentDeviceOverviewSchema.safeParse(overview).success).toBe(true)
    const { terminalReady: _omit, ...legacyOverview } = overview
    expect(hostAgentDeviceOverviewSchema.safeParse(legacyOverview).success).toBe(true)
    expect(helloBodySchema.safeParse({ ...helloV1, terminalReady: true }).success).toBe(true)
    expect(helloBodySchema.safeParse({ ...helloV1, terminalReady: 'yes' }).success).toBe(false)
    expect(
      parseBrokerFrame(
        JSON.stringify({ t: 'req', id: 2, op: 'heartbeat', body: { metrics: baseMetrics, terminalReady: false } }),
      ).ok,
    ).toBe(true)
    expect(
      parseBrokerFrame(
        JSON.stringify({ t: 'evt', op: 'metrics.update', body: { metrics: baseMetrics, terminalReady: true } }),
      ).ok,
    ).toBe(true)
    expect(
      deviceSummarySchema.safeParse({
        deviceId: 'dev-1',
        hostname: 'win-box',
        os: 'win32',
        arch: 'x64',
        version: '0.203.0',
        status: 'online',
        lastSeenAt: null,
        terminalReady: false,
      }).success,
    ).toBe(true)
  })
})
