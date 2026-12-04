import { describe, expect, it } from 'vitest'

import {
  BROKER_FEATURES,
  HOST_AGENT_REMOTE_READ_OPS,
  HOST_AGENT_REMOTE_WRITE_OPS,
  HOST_AGENT_V1_OPS,
  HOST_AGENT_V2_OPS,
  brokerOps,
  cronJobUpsertInputSchema,
  hasHostAgentV1,
  hasHostAgentV2,
  hostAgentScopeSchema,
  hostProposalSchema,
  isHostAgentRemoteOp,
  isHostAgentRemoteWriteOp,
  isHostAgentV1OnlyOp,
  parseBrokerFrame,
  parseUiFrame,
  uiOps,
} from './index.js'

describe('hostAgent.v1 protocol', () => {
  it('registers hostAgent.v1 in BROKER_FEATURES and gates hasHostAgentV1 on tasks.v1', () => {
    expect(BROKER_FEATURES).toContain('hostAgent.v1')
    expect(hasHostAgentV1(['hostAgent.v1'])).toBe(false)
    expect(hasHostAgentV1(['chat.v3', 'tasks.v1', 'hostAgent.v1'])).toBe(true)
  })

  it('registers all hostAgent ops symmetrically on brokerOps and uiOps', () => {
    for (const op of HOST_AGENT_V1_OPS) {
      expect(isHostAgentV1OnlyOp(op)).toBe(true)
      expect(brokerOps[op].direction).toBe('gateway->broker')
      expect(uiOps[op].direction).toBe('browser->gateway')
    }
    expect(isHostAgentV1OnlyOp('hostAgent.event')).toBe(true)
    expect(brokerOps['hostAgent.event'].direction).toBe('broker->gateway')
    expect(uiOps['hostAgent.event'].direction).toBe('gateway->browser')
  })

  it('parses broker and ui hostAgent.send frames strictly', () => {
    const brokerRaw = JSON.stringify({
      t: 'req',
      id: 'req-1',
      op: 'hostAgent.send',
      body: {
        scope: { kind: 'project', projectPath: '/workspace/demo' },
        text: '总结一下当前卡住的任务',
      },
    })
    const parsedBroker = parseBrokerFrame(brokerRaw)
    expect(parsedBroker.ok).toBe(true)

    const uiRaw = JSON.stringify({
      t: 'req',
      id: 'req-2',
      op: 'hostAgent.send',
      body: {
        deviceId: 'dev-1',
        scope: { kind: 'device' },
        text: '列出所有活跃项目状态',
      },
    })
    const parsedUi = parseUiFrame(uiRaw)
    expect(parsedUi.ok).toBe(true)

    const invalidScope = hostAgentScopeSchema.safeParse({
      kind: 'project',
      projectPath: '/workspace/demo',
      extra: true,
    })
    expect(invalidScope.success).toBe(false)
  })

  it('validates cronJobUpsertInputSchema and hostProposalSchema', () => {
    const job = cronJobUpsertInputSchema.parse({
      scope: { kind: 'project', projectPath: '/workspace/demo' },
      name: '每日架构与 Bug 巡检',
      trigger: { kind: 'schedule', expr: '0 3 * * *', timezone: 'Asia/Shanghai' },
      gate: { requireGitChangesSinceLastRun: true },
      action: {
        mode: 'proposal',
        engine: 'claude',
        promptTemplate: '检查过去 24 小时变更是否存在架构问题或边界 Bug',
      },
    })
    expect(job.enabled).toBe(true)
    expect(job.action.mode).toBe('proposal')

    const proposal = hostProposalSchema.parse({
      id: 'prop-1',
      hostId: 'project:abc123',
      scope: { kind: 'project', projectPath: '/workspace/demo' },
      status: 'pending',
      title: '修复鉴权缓存并发竞态',
      category: 'bug',
      severity: 'high',
      fingerprint: 'bug:auth-cache-race:src/auth.ts',
      summary: '高并发刷新时可能双写 token 缓存',
      context: '在 src/auth.ts L42-L68 中存在先读后写未加锁路径',
      proposedPlan: '引入 KeyedLock 保护单 key 刷新',
      affectedFiles: ['src/auth.ts'],
      verificationPlan: '新增并发刷新单测',
      suggestedEngine: 'claude',
      createdAt: '2026-12-02T03:10:00.000Z',
      updatedAt: '2026-12-02T03:10:00.000Z',
    })
    expect(proposal.status).toBe('pending')
  })

  it('gates hostAgent.v2 on hostAgent.v1 + mesh.v1 and registers all remote ops', () => {
    expect(BROKER_FEATURES).toContain('hostAgent.v2')
    expect(hasHostAgentV2(['chat.v3', 'tasks.v1', 'hostAgent.v1', 'hostAgent.v2'])).toBe(false)
    expect(hasHostAgentV2(['chat.v3', 'tasks.v1', 'mesh.v1', 'hostAgent.v1', 'hostAgent.v2'])).toBe(true)
    for (const op of HOST_AGENT_V2_OPS) {
      expect(isHostAgentRemoteOp(op)).toBe(true)
      expect(brokerOps[op].direction).toBe('gateway->broker')
    }
    for (const op of HOST_AGENT_REMOTE_READ_OPS) {
      expect(isHostAgentRemoteWriteOp(op)).toBe(false)
    }
    for (const op of HOST_AGENT_REMOTE_WRITE_OPS) {
      expect(isHostAgentRemoteWriteOp(op)).toBe(true)
    }
    const sendWithQuotes = parseUiFrame(
      JSON.stringify({
        t: 'req',
        id: 'req-q1',
        op: 'hostAgent.send',
        body: {
          deviceId: 'dev-a',
          scope: { kind: 'device' },
          text: '帮我看下这个远端阻塞任务',
          quotes: [
            {
              kind: 'decision',
              deviceId: 'dev-b',
              deviceHostname: 'VM-0-5-ubuntu',
              chatId: 'c1234567890a',
              requestId: 'req-99',
              title: '补齐单测',
            },
          ],
        },
      }),
    )
    expect(sendWithQuotes.ok).toBe(true)
  })
})
