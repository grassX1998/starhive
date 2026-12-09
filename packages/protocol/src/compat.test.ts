import { describe, expect, it } from 'vitest'

import {
  buildBrokerHeartbeatBody,
  buildBrokerHelloBody,
  projectLegacyChatSubscribeResponse,
  projectLegacyDeviceSummary,
  projectLegacyResumeResponse,
  projectLegacyUiEventBody,
  type DeviceSummary,
  type ResumeResponse,
} from './index.js'
import {
  deviceCapsSchema as legacyDeviceCapsSchema,
  helloBodySchema as legacyHelloBodySchema,
  parseBrokerFrame as legacyParseBrokerFrame,
  parseUiFrame as legacyParseUiFrame,
  parseUiResponse as legacyParseUiResponse,
} from './__fixtures__/v113ce0c/index.js'

/**
 * Phase C W1.1 兼容约束：
 * 旧 gateway 对 broker 帧做 strict 解析，旧 Web 对 /ws/ui 帧做 strict 解析。
 * fixture 是从 git 113ce0c 原样复制的旧协议解析器；这里用新端实际构造的完整帧测试。
 */

const metrics = {
  cpuLoad: { load1: 0.1, load5: 0.2, load15: 0.3 },
  mem: { totalBytes: 1024, usedBytes: 512 },
  disk: { totalBytes: 2048, usedBytes: 1024 },
  uptimeSec: 3600,
}

const engines = {
  claude: { status: 'ready', activeVersion: '2.1.330' },
  codex: { status: 'missing' },
  opencode: { status: 'installing', targetVersion: '2.2.1', progress: 0.5 },
} as const

const at = '2026-11-21T00:00:00.000Z'

const brokerFrame = (op: string, body: unknown): string =>
  JSON.stringify({ t: 'req', id: 1, op, body })

const uiEventFrame = (op: string, body: unknown): string =>
  JSON.stringify({ t: 'evt', op, body })

const uiResponseFrame = (id: string | number, body: unknown): string =>
  JSON.stringify({ t: 'res', id, ok: true, body })

describe('旧解析器解析新 broker 完整帧', () => {
  it('未协商（无 features）时 hello/heartbeat 保持旧形状', () => {
    // 发送端与兼容测试共用 buildBrokerHelloBody/buildBrokerHeartbeatBody。
    const hello = buildBrokerHelloBody([], {
      protocol: 2,
      version: '0.1.0-abc12345',
      hostname: 'devbox',
      os: 'linux',
      arch: 'x64',
      home: '/home/user',
      tools: { codex: true, claude: true },
      caps: ['fs', 'git'],
      tailnet: null,
      update: { updateId: 'u1', phase: 'committed', result: 'succeeded' },
    })
    expect(hello).toEqual({
      protocol: 2,
      version: '0.1.0-abc12345',
      hostname: 'devbox',
      os: 'linux',
      arch: 'x64',
      home: '/home/user',
      tools: { codex: true, claude: true },
      caps: ['fs', 'git'],
      tailnet: null,
      update: { updateId: 'u1', phase: 'committed', result: 'succeeded' },
    })
    const helloResult = legacyParseBrokerFrame(brokerFrame('hello', hello))
    expect(helloResult.ok).toBe(true)
    if (helloResult.ok) expect(helloResult.frame).toEqual({ t: 'req', id: 1, op: 'hello', body: hello })

    const heartbeat = buildBrokerHeartbeatBody([], { metrics })
    expect(heartbeat).toEqual({ metrics })
    expect(legacyParseBrokerFrame(brokerFrame('heartbeat', heartbeat)).ok).toBe(true)
  })

  it('已协商时 hello 带 chat cap 与 engines；旧 caps 枚举含 chat，但旧 hello 因 engines 拒绝（故必须门控）', () => {
    const hello = buildBrokerHelloBody(['chat.v2', 'engines.v1'], {
      protocol: 2,
      version: '0.1.0-abc12345',
      hostname: 'devbox',
      os: 'linux',
      arch: 'x64',
      caps: ['fs', 'git'],
      engines,
    })
    expect(hello.caps).toEqual(['fs', 'git', 'chat'])
    expect(hello.engines).toEqual(engines)
    // 旧 caps 枚举本来就含 chat，因此 caps 本身不是阻断项。
    expect(legacyDeviceCapsSchema.safeParse(['fs', 'git', 'chat']).success).toBe(true)
    // 旧 hello body 是 strict 且没有 engines：已协商帧会被旧 gateway 拒绝，
    // 这正是 broker 必须先拿到升级头才发 engines 的原因。
    expect(legacyHelloBodySchema.safeParse(hello).success).toBe(false)
    expect(legacyParseBrokerFrame(brokerFrame('hello', hello)).ok).toBe(false)
    // 去掉 engines 后旧解析器立即接受，证明差异只来自 engines 字段。
    const projected = { ...hello, engines: undefined }
    expect(legacyParseBrokerFrame(brokerFrame('hello', projected)).ok).toBe(true)

    // 已协商的 heartbeat 带 engines，旧 gateway 同样拒绝。
    const heartbeat = buildBrokerHeartbeatBody(['engines.v1'], { metrics, engines })
    expect(legacyParseBrokerFrame(brokerFrame('heartbeat', heartbeat)).ok).toBe(false)
  })
})

describe('旧解析器解析 UI 旧形状投影', () => {
  const device: DeviceSummary = {
    deviceId: 'dev-1',
    hostname: 'devbox',
    os: 'linux',
    arch: 'x64',
    version: '0.1.0-abc12345',
    protocol: 2,
    status: 'online',
    lastSeenAt: at,
    metrics,
    caps: ['fs', 'git', 'chat'],
    engines,
  }

  it('device.status 去掉 engines 后旧 Web 可解析', () => {
    const projected = projectLegacyUiEventBody('device.status', { device })
    expect(projected).toEqual({ device: projectLegacyDeviceSummary(device) })
    expect(legacyParseUiFrame(uiEventFrame('device.status', projected)).ok).toBe(true)
  })

  it('resume 响应的 devices/chats 投影成旧形状后可解析', () => {
    const response: ResumeResponse = {
      devices: [device],
      updates: [],
      terminals: [],
      chats: [
        {
          deviceId: 'dev-1',
          chatId: 'a1b2c3d4e5f6',
          subscriptionId: 'sub-1',
          summary: {
            chatId: 'a1b2c3d4e5f6',
            engine: 'claude',
            cwd: '/home/user/project',
            mode: 'bypassPermissions',
            turnState: 'idle',
            pendingApprovals: 0,
            createdAt: at,
            updatedAt: at,
            lastSeq: 0,
          },
          replayTo: 0,
        },
      ],
    }
    const projected = projectLegacyResumeResponse(response)
    expect(projected.chats).toEqual([{ deviceId: 'dev-1', chatId: 'a1b2c3d4e5f6' }])
    expect('engines' in projected.devices[0]!).toBe(false)
    expect(legacyParseUiResponse('resume', uiResponseFrame(1, projected)).ok).toBe(true)
  })

  it('chat.subscribe 回执投影为旧空对象；新事件不发给旧连接', () => {
    const projected = projectLegacyChatSubscribeResponse()
    expect(projected).toEqual({})
    expect(legacyParseUiResponse('chat.subscribe', uiResponseFrame(1, projected)).ok).toBe(true)

    expect(projectLegacyUiEventBody('chats.changed', { deviceId: 'dev-1' })).toBeUndefined()
    expect(projectLegacyUiEventBody('engines.status', { deviceId: 'dev-1', engines })).toBeUndefined()
    expect(projectLegacyUiEventBody('agentConfig.changed', { rev: 4 })).toBeUndefined()
    expect(
      projectLegacyUiEventBody('hostAgent.event', {
        deviceId: 'dev-1',
        event: { type: 'status', status: 'idle' },
      }),
    ).toBeUndefined()
    // B2：带 subscriptionId 的 v2 chat.event 对未协商窗口必须丢弃，不能透传。
    const event = {
      deviceId: 'dev-1',
      chatId: 'a1b2c3d4e5f6',
      seq: 1,
      event: { type: 'text_delta', text: 'x' },
      subscriptionId: 'sub-1',
    }
    expect(projectLegacyUiEventBody('chat.event', event)).toBeNull()
    expect(legacyParseUiFrame(uiEventFrame('chat.event', event)).ok).toBe(false)
    expect(
      legacyParseUiFrame(uiEventFrame('chats.changed', { deviceId: 'dev-1' })).ok,
    ).toBe(false)
  })
})
