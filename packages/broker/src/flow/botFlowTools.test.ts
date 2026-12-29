import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  STARHIVE_BOT_ID,
  botDefinitionSchema,
  createGenesisStarhiveBot,
  scenarioFlowSchema,
  type BotDefinition,
  type ScenarioFlow,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { executeBotFlowTool, type BotFlowToolContext } from './botFlowTools.js'
import type { ScenarioFlowEngine } from './engine.js'
import { ScenarioFlowStore } from './store.js'

const tempDirs: string[] = []

function makeTempStore(): ScenarioFlowStore {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-bot-flow-tools-test-'))
  tempDirs.push(dir)
  return new ScenarioFlowStore({
    brokerRoot: dir,
    getBotStateDir: botId => join(dir, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
  })
}

function makeScenarioBot(id: string, hostDeviceId: string): BotDefinition {
  const now = Date.now()
  return botDefinitionSchema.parse({
    id,
    kind: 'scenario',
    name: `Bot ${id}`,
    hostDeviceId,
    createdAt: now,
    updatedAt: now,
  })
}

const sampleFlowArgs = {
  name: '每日全量巡检',
  enabled: true,
  trigger: { kind: 'schedule', expr: '0 3 * * *' },
  steps: [
    {
      id: 's1',
      kind: 'bot_synthesize',
      promptTemplate: '汇总巡检结果',
      outputSchema: 'report',
    },
  ],
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('executeBotFlowTool upsert_flow remote forwarding', () => {
  const selfDeviceId = 'dev-local'
  const starhiveBot = createGenesisStarhiveBot(selfDeviceId)
  const localScenarioBot = makeScenarioBot('bot:scn_local', selfDeviceId)
  const remoteScenarioBot = makeScenarioBot('bot:scn_remote', 'dev-remote')
  const dummyEngine = {} as ScenarioFlowEngine

  function createCtx(
    store: ScenarioFlowStore,
    overrides: Partial<BotFlowToolContext> = {},
  ): BotFlowToolContext {
    return {
      botId: STARHIVE_BOT_ID,
      botKind: 'starhive',
      isTrustedNode: true,
      store,
      engine: dummyEngine,
      selfDeviceId,
      listAllBots: () => [starhiveBot, localScenarioBot, remoteScenarioBot],
      ...overrides,
    }
  }

  it('forwards upsert_flow to remote host via dispatchRemoteFlowRpc without polluting local store', async () => {
    const store = makeTempStore()
    const remoteSavedFlow: ScenarioFlow = scenarioFlowSchema.parse({
      id: 'flow_remote_1',
      botId: remoteScenarioBot.id,
      name: sampleFlowArgs.name,
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 3 * * *', timezone: 'UTC' },
      steps: [
        {
          id: 's1',
          kind: 'bot_synthesize',
          promptTemplate: '汇总巡检结果',
          outputSchema: 'report',
        },
      ],
      createdBy: 'bot_conversation',
      updatedAt: Date.now(),
    })

    const dispatchRemoteFlowRpc = vi.fn().mockResolvedValue({ flow: remoteSavedFlow })
    const res = (await executeBotFlowTool(
      createCtx(store, { dispatchRemoteFlowRpc }),
      'upsert_flow',
      { targetBotId: remoteScenarioBot.id, ...sampleFlowArgs },
    )) as { ok: boolean; botId?: string; flow?: ScenarioFlow; remoteSynced?: boolean }

    expect(res).toEqual({
      ok: true,
      botId: remoteScenarioBot.id,
      flow: remoteSavedFlow,
      remoteSynced: true,
    })
    expect(dispatchRemoteFlowRpc).toHaveBeenCalledTimes(1)
    expect(dispatchRemoteFlowRpc).toHaveBeenCalledWith(
      remoteScenarioBot,
      'flow.upsert',
      expect.objectContaining({
        flow: expect.objectContaining({
          name: sampleFlowArgs.name,
          createdBy: 'bot_conversation',
        }),
      }),
    )
    expect(store.listFlows(remoteScenarioBot.id)).toHaveLength(0)
  })

  it('propagates remote RPC error and does not fall back to local store', async () => {
    const store = makeTempStore()
    const dispatchRemoteFlowRpc = vi.fn().mockRejectedValue(new Error('remote host offline'))

    const res = (await executeBotFlowTool(
      createCtx(store, { dispatchRemoteFlowRpc }),
      'upsert_flow',
      { targetBotId: remoteScenarioBot.id, ...sampleFlowArgs },
    )) as { ok: boolean; error?: string }

    expect(res).toEqual({ ok: false, error: 'remote host offline' })
    expect(dispatchRemoteFlowRpc).toHaveBeenCalledTimes(1)
    expect(store.listFlows(remoteScenarioBot.id)).toHaveLength(0)
  })

  it('returns error when remote host response omits flow and does not write local store', async () => {
    const store = makeTempStore()
    const dispatchRemoteFlowRpc = vi.fn().mockResolvedValue({})

    const res = (await executeBotFlowTool(
      createCtx(store, { dispatchRemoteFlowRpc }),
      'upsert_flow',
      { targetBotId: remoteScenarioBot.id, ...sampleFlowArgs },
    )) as { ok: boolean; error?: string }

    expect(res.ok).toBe(false)
    expect(res.error).toContain(remoteScenarioBot.hostDeviceId)
    expect(store.listFlows(remoteScenarioBot.id)).toHaveLength(0)
  })

  it('fails closed when target bot is remote but dispatchRemoteFlowRpc is missing', async () => {
    const store = makeTempStore()

    const res = (await executeBotFlowTool(
      createCtx(store, { dispatchRemoteFlowRpc: undefined }),
      'upsert_flow',
      { targetBotId: remoteScenarioBot.id, ...sampleFlowArgs },
    )) as { ok: boolean; error?: string }

    expect(res.ok).toBe(false)
    expect(res.error).toContain(remoteScenarioBot.id)
    expect(res.error).toContain(remoteScenarioBot.hostDeviceId)
    expect(store.listFlows(remoteScenarioBot.id)).toHaveLength(0)
  })

  it('writes directly to local store for local bots without calling dispatchRemoteFlowRpc', async () => {
    const store = makeTempStore()
    const dispatchRemoteFlowRpc = vi.fn()

    const res = (await executeBotFlowTool(
      createCtx(store, { dispatchRemoteFlowRpc }),
      'upsert_flow',
      { targetBotId: localScenarioBot.id, ...sampleFlowArgs },
    )) as { ok: boolean; botId?: string; flow?: ScenarioFlow; remoteSynced?: boolean }

    expect(res.ok).toBe(true)
    expect(res.botId).toBe(localScenarioBot.id)
    expect(res.remoteSynced).toBeUndefined()
    expect(res.flow?.name).toBe(sampleFlowArgs.name)
    expect(dispatchRemoteFlowRpc).not.toHaveBeenCalled()
    expect(store.listFlows(localScenarioBot.id)).toHaveLength(1)
  })
})
