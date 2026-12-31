import { describe, expect, it } from 'vitest'

import { silentLogger } from '../log.js'
import { DeviceRuntime } from '../mesh/peerSession.js'
import { buildBrokerRequestedFeatures } from './helloAndHeartbeat.js'

describe('broker hostAgent.queue.v1 negotiation gates', () => {
  it('chat 能力下声明 hostAgent.queue.v1', () => {
    const features = buildBrokerRequestedFeatures({
      hasAgentConfig: false,
      hasEngines: false,
      hasChat: true,
      hasScm: false,
      hasUsage: false,
      hasRoot: false,
      hasWorkspace: false,
    })
    expect(features).toContain('hostAgent.queue.v1')
  })

  it('fanoutBotEvent 将 turn_retrying 扇出到所有活跃会话（不再受过期特性门控过滤）', () => {
    const runtime = new DeviceRuntime({
      deviceId: 'self',
      home: '/tmp',
      toolsEnv: {},
      logger: silentLogger,
      timeouts: {
        maxExecOutputBytes: 1024,
        execKillGraceMs: 100,
        execDefaultTimeoutMs: 1000,
        maxWsBufferedBytes: 1024,
        ptyBackpressurePollMs: 50,
      } as never,
      tmux: {} as never,
      git: {} as never,
      updater: {} as never,
      chat: null,
      scm: null,
      taskMonitor: null,
      engines: null,
      agentConfig: null,
      systemEngines: {} as never,
      projects: {} as never,
      localUsage: {} as never,
      chatSupported: false,
    } as never)
    const firstSent: unknown[] = []
    const secondSent: unknown[] = []
    runtime.createSession({
      peerDeviceId: 'peer-1',
      isLocal: false,
      negotiated: ['chat.v3', 'tasks.v1', 'hostAgent.v1'],
      sink: {
        sendEvent: (op, body) => {
          firstSent.push({ op, body })
          return true
        },
        sendBinary: () => true,
        bufferedAmount: () => 0,
      },
    })
    runtime.createSession({
      peerDeviceId: 'peer-2',
      isLocal: false,
      negotiated: ['chat.v3', 'tasks.v1', 'hostAgent.v1', 'hostAgent.retry.v1'],
      sink: {
        sendEvent: (op, body) => {
          secondSent.push({ op, body })
          return true
        },
        sendBinary: () => true,
        bufferedAmount: () => 0,
      },
    })
    runtime.fanoutBotEvent({
      botId: 'bot:starhive',
      event: {
        type: 'turn_retrying',
        attempt: 1,
        maxRetries: 2,
        delayMs: 1000,
        message: 'HTTP 503',
        discardChars: 0,
      },
    })
    expect(firstSent).toHaveLength(1)
    expect(secondSent).toHaveLength(1)
  })
})
