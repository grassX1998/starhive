import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  chatSendAnyBodySchema,
  chatSendV3BodySchema,
  type MissionLedger,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { writeChatMeta, type ChatMeta } from '../chat/log.js'
import { createChatOpDispatcher } from '../chat/managerParts/ops.js'
import type { ChatManagerOpsContext } from '../chat/managerParts/types.js'
import { writeMissionLedger } from '../chat/storage/missionStore.js'
import type { Logger } from '../log.js'
import { createBrokerMissionRunner } from './wireBroker.js'

const NOW = '2026-12-18T09:00:00.000Z'
const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

const tempDirs: string[] = []

async function makeRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-wire-broker-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

function makeMeta(chatId: string, overrides: Partial<ChatMeta> = {}): ChatMeta {
  return {
    chatId,
    engine: 'claude',
    cwd: '/repo/demo',
    mode: 'bypassPermissions',
    title: `Task ${chatId}`,
    kind: 'task',
    taskKind: 'execution',
    projectPath: '/repo/demo',
    workspace: { mode: 'inplace', rootPath: '/repo/demo', vcsKind: 'git-remote', readonly: true },
    createdAt: NOW,
    updatedAt: NOW,
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...overrides,
  }
}

function makeLedger(overrides: Partial<MissionLedger> = {}): MissionLedger {
  return {
    schemaVersion: 1,
    goal: '验证 v3 chat.send 载荷',
    phase: 'planning',
    milestones: [],
    stages: [
      {
        id: 's1',
        title: '阶段一',
        prompt: '执行阶段一任务',
        projectPath: '/repo/demo',
        dependsOn: [],
        status: 'pending',
        advanceOn: 'pr_merged',
        failureCount: 0,
        updatedAt: NOW,
      },
    ],
    budget: {
      maxAutoTurns: 8,
      autoTurnsUsed: 0,
      maxChildTasks: 8,
      childTasksCreated: 0,
      autoAdvanceEnabled: true,
    },
    updatedAt: NOW,
    ...overrides,
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() >= deadline) throw new Error('waitUntil timeout')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

describe('wireBroker chat.send v3 载荷契约与内部消息识别', () => {
  it('createStageTask（显式传 model）通过真实 chatSendAnyBodySchema/v3 校验', async () => {
    const root = await makeRoot()
    const missionId = 'missv3model1'
    const stageChatId = 'stgv3model01'
    await writeChatMeta(root, makeMeta(missionId, { taskKind: 'orchestrator' }))
    await writeMissionLedger(
      root,
      missionId,
      makeLedger({
        stages: [
          {
            id: 's1',
            title: '指定模型阶段',
            prompt: '请按方案修复',
            projectPath: '/repo/demo',
            model: 'claude-sonnet-4',
            dependsOn: [],
            status: 'pending',
            advanceOn: 'pr_merged',
            failureCount: 0,
            updatedAt: NOW,
          },
        ],
      }),
    )

    const dispatched: Array<{ op: string; body: unknown }> = []
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: unknown) => {
        dispatched.push({ op, body })
        if (op === 'task.create') {
          await writeChatMeta(root, makeMeta(stageChatId))
          return { chatId: stageChatId }
        }
        if (op === 'chat.send') {
          chatSendAnyBodySchema.parse(body)
          chatSendV3BodySchema.parse(body)
        }
        return {}
      }),
      invalidateChatSummary: vi.fn(),
    }

    const runner = createBrokerMissionRunner({
      brokerRoot: root,
      getChat: () => fakeChat as never,
      getGit: () => null,
      getHostAgent: () => null,
      getBotManager: () => null,
      logger: silentLogger,
    })

    await runner.startMission(missionId)

    const sendCall = dispatched.find(c => c.op === 'chat.send')
    expect(sendCall).toBeDefined()
    const parsed = chatSendV3BodySchema.parse(sendCall?.body)
    expect(parsed.chatId).toBe(stageChatId)
    expect(parsed.clientMessageId).toMatch(/^mission-msg-/)
    expect(parsed.input).toEqual({ kind: 'prompt', text: '# 指定模型阶段\n\n请按方案修复' })
    expect(parsed.clientProto).toBe(3)
    expect('text' in (sendCall?.body as Record<string, unknown>)).toBe(false)
    expect(dispatched.map(c => c.op)).toEqual(['task.create', 'chat.setConfig', 'chat.send'])
  })

  it('deliverToOwnerPlan 发送标准 v3 + delivery: queue 载荷且不降级给 HostAgent', async () => {
    const root = await makeRoot()
    const planChatId = 'planowner001'
    const missionId = 'missowner001'
    await writeChatMeta(root, makeMeta(planChatId, { taskIntent: 'plan' }))
    await writeChatMeta(root, makeMeta(missionId, { taskKind: 'orchestrator' }))
    await writeMissionLedger(
      root,
      missionId,
      makeLedger({
        phase: 'running',
        ownerPlanChatId: planChatId,
      }),
    )

    const sendBodies: unknown[] = []
    const publishControlEvent = vi.fn()
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: unknown) => {
        if (op === 'chat.send') {
          chatSendAnyBodySchema.parse(body)
          chatSendV3BodySchema.parse(body)
          sendBodies.push(body)
        }
        return {}
      }),
      invalidateChatSummary: vi.fn(),
    }

    const runner = createBrokerMissionRunner({
      brokerRoot: root,
      getChat: () => fakeChat as never,
      getGit: () => null,
      getHostAgent: () => ({ publishControlEvent }) as never,
      getBotManager: () => null,
      logger: silentLogger,
    })

    await runner.pauseMission(missionId, '人工核查暂停')
    await waitUntil(() => sendBodies.length > 0)

    const parsed = chatSendV3BodySchema.parse(sendBodies[0])
    expect(parsed.chatId).toBe(planChatId)
    expect(parsed.clientMessageId).toMatch(/^mission-notice-/)
    expect(parsed.delivery).toBe('queue')
    expect(parsed.input.kind).toBe('prompt')
    if (parsed.input.kind === 'prompt') {
      expect(parsed.input.text).toContain('人工核查暂停')
    }
    expect(parsed.clientProto).toBe(3)
    expect('text' in (sendBodies[0] as Record<string, unknown>)).toBe(false)
    expect(publishControlEvent).not.toHaveBeenCalled()
  })

  it('ops.handleSend 将 mission-notice- 识别为内部消息，不触发 onUserChatSend', async () => {
    const onUserChatSend = vi.fn()
    const meta = makeMeta('planops00001', { taskIntent: 'plan' })
    const requestHost = vi.fn(async () => ({}))
    const ctx = {
      requireMeta: vi.fn(async () => meta),
      ensureHost: vi.fn(async () => meta),
      runtimeFor: vi.fn(() => ({ hostCaps: [] })),
      requestHost,
      notifyChatsChanged: vi.fn(),
      onUserChatSend,
    } as unknown as ChatManagerOpsContext

    const { dispatch } = createChatOpDispatcher(ctx)

    await dispatch('chat.send', {
      chatId: meta.chatId,
      clientMessageId: 'mission-notice-abc123',
      input: { kind: 'prompt', text: 'Mission 阶段完成通知' },
      delivery: 'queue',
      clientProto: 3,
    })
    expect(onUserChatSend).not.toHaveBeenCalled()

    await dispatch('chat.send', {
      chatId: meta.chatId,
      clientMessageId: 'user-msg-001',
      input: { kind: 'prompt', text: '用户输入' },
      clientProto: 3,
    })
    expect(onUserChatSend).toHaveBeenCalledTimes(1)
    expect(onUserChatSend).toHaveBeenCalledWith(meta.chatId)
  })
})
