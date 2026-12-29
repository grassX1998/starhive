import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { BotRpcAction } from '@starhive/protocol'

import type { ScenarioFlowEngine } from '../flow/engine.js'
import type { ScenarioFlowStore } from '../flow/store.js'
import type { HostAgentManager } from '../hostAgent/manager.js'
import { DEVICE_HOST_SCOPE } from '../hostAgent/storeHelpers.js'
import { BrokerRequestError } from '../shared/errors.js'
import { BotTelemetryRpcHandler } from '../telemetry/botTelemetryRpc.js'
import { FindingDedupeStore } from '../telemetry/findingDedupeStore.js'
import { TelemetryFindingInboxStore } from '../telemetry/findingInboxStore.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'
import { BotManager } from './manager.js'
import { WorkspaceBotRegistryService } from './registry.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

async function createBotManagerFixture() {
  const rootDir = mkdtempSync(join(tmpdir(), 'starhive-bot-rpc-val-'))
  tempDirs.push(rootDir)
  const { runtime: ws } = await WorkspaceRuntime.initRoot({
    root: rootDir,
    deviceId: 'dev-root',
    label: 'root-box',
    webPassphrase: 'test-passphrase-1234',
  })

  const dispatched: Array<{ op: string; body: Record<string, unknown> }> = []
  const fakeRuntime = {
    dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
      dispatched.push({ op, body })
      return { ok: true }
    }),
    stop: vi.fn(),
  }

  const fakeFlowStore = {
    listFlows: vi.fn(() => []),
    listRecentRuns: vi.fn(() => []),
    getFlow: vi.fn(() => undefined),
    upsertFlow: vi.fn(async (_botId: string, input: unknown) => ({ id: 'f1', ...(input as object) })),
    toggleFlow: vi.fn(async () => ({ id: 'f1', enabled: true })),
    deleteFlow: vi.fn(async () => true),
  } as unknown as ScenarioFlowStore

  const fakeFlowEngine = {
    startFlowNow: vi.fn(() => ({ run: { runId: 'r1' }, accepted: true })),
    stop: vi.fn(),
  } as unknown as ScenarioFlowEngine

  const telemetryRpc = new BotTelemetryRpcHandler({
    brokerRoot: rootDir,
    inboxStore: new TelemetryFindingInboxStore(rootDir),
    dedupeStore: new FindingDedupeStore(rootDir),
    resolveLocalBotTarget: () => null,
  })

  const manager = new BotManager({
    brokerRoot: rootDir,
    selfDeviceId: 'dev-root',
    hostname: 'root-box',
    registry: new WorkspaceBotRegistryService(ws),
    getLocalTaskBridge: () => null,
    getPeerPool: () => null,
    createBotHostAgent: () => fakeRuntime as unknown as HostAgentManager,
    flowStore: fakeFlowStore,
    flowEngine: fakeFlowEngine,
  })
  manager.attachTelemetryRuntime(telemetryRpc)

  return { manager, dispatched, fakeFlowStore }
}

describe('bot.rpc declarative validation & scope protection', () => {
  it('prevents malicious payload.scope from overwriting DEVICE_HOST_SCOPE and rejects non-object payloads with BAD_REQUEST', async () => {
    const { manager, dispatched } = await createBotManagerFixture()

    await manager.dispatchBotRpc('bot:starhive', 'get', {
      scope: { kind: 'project', projectPath: '/etc/shadow' },
    })
    await manager.dispatchBotRpc('bot:starhive', 'send', {
      scope: 'malicious-string',
      text: 'hello',
    })
    await manager.dispatchBotRpc('bot:starhive', 'triggers.list', {
      scope: null,
      status: 'active',
    })

    expect(dispatched).toEqual([
      { op: 'hostAgent.get', body: { scope: DEVICE_HOST_SCOPE } },
      { op: 'hostAgent.send', body: { scope: DEVICE_HOST_SCOPE, text: 'hello' } },
      { op: 'hostAgent.triggers.list', body: { scope: DEVICE_HOST_SCOPE, status: 'active' } },
    ])

    // 传入 null / 数组 / 原始值不会抛 TypeError，而是稳定返回 BAD_REQUEST
    for (const badPayload of [null, 'raw-string', 42, ['array']]) {
      await expect(
        manager.dispatchBotRpc('bot:starhive', 'get', badPayload as unknown as Record<string, unknown>),
      ).rejects.toSatisfy(
        err => err instanceof BrokerRequestError && err.code === 'BAD_REQUEST',
      )
    }
  })

  it.each<[BotRpcAction, Record<string, unknown>]>([
    ['send', { text: '' }],
    ['send', { text: 123 }],
    ['configure', { memory: 12345 }],
    ['history', { limit: 0 }],
    ['queueEdit', { op: 'invalid', clientMessageId: 'm1', version: 1 }],
    ['confirmations.dismiss', { chatId: '' }],
    ['cron.toggle', { jobId: 'j1', enabled: 'yes' }],
    ['cron.toggle', { scope: { kind: 'project', projectPath: '/evil' }, jobId: 'j1', enabled: true }],
    ['cron.upsert', { job: { name: '' } }],
    ['triggers.list', { limit: 999 }],
    ['flow.upsert', { flow: { name: 'missing-steps' } }],
    ['flow.upsert', { name: '' }],
    ['flow.get', { flowId: '' }],
    ['flow.toggle', { flowId: 'f1', enabled: 'true' }],
    ['flow.delete', {}],
    ['flow.runNow', { flowId: 123 }],
    ['flow.runs', { limit: -1 }],
    ['telemetry.list', { includePromoted: 'yes' }],
    ['telemetry.promoteToPlan', { fingerprint: '' }],
    ['telemetry.dismiss', {}],
  ])('returns BAD_REQUEST (400) for invalid %s payload instead of 500 ZodError', async (action, payload) => {
    const { manager, dispatched } = await createBotManagerFixture()

    await expect(manager.dispatchBotRpc('bot:starhive', action, payload)).rejects.toSatisfy(
      err => err instanceof BrokerRequestError && err.code === 'BAD_REQUEST',
    )
    expect(dispatched).toHaveLength(0)
  })

  it('keeps valid frontend/MCP payloads compatible (unsubscribe empty body & flow.upsert wrapped/unwrapped)', async () => {
    const { manager, dispatched, fakeFlowStore } = await createBotManagerFixture()

    await manager.dispatchBotRpc('bot:starhive', 'unsubscribe', {})
    expect(dispatched).toEqual([{ op: 'hostAgent.unsubscribe', body: {} }])

    const validFlow = {
      name: '每日巡检',
      trigger: { kind: 'schedule', expr: '0 9 * * *' },
      steps: [
        {
          id: 's1',
          kind: 'bot_synthesize',
          promptTemplate: '总结巡检结果',
        },
      ],
    }
    await manager.dispatchBotRpc('bot:starhive', 'flow.upsert', { flow: validFlow })
    await manager.dispatchBotRpc('bot:starhive', 'flow.upsert', validFlow)
    expect(fakeFlowStore.upsertFlow).toHaveBeenCalledTimes(2)
  })
})
