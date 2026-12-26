import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_ENGINE,
  ENGINE_NAMES,
  STARHIVE_BOT_ID,
  WORKSPACE_BOTS_REGISTRY_KEY,
  botDefinitionSchema,
  botSetDefaultEngineBodySchema,
  botUpsertInputSchema,
  createGenesisStarhiveBot,
  type DeviceSummary,
  type EngineName,
  type EngineStatusMap,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { WorkspaceBotRegistryService } from '../bot/registry.js'
import type { ChatManager } from '../chat/manager.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { assertTargetDeviceEngineReady } from './engineGuard.js'
import { buildLayer0SystemPrefix } from './stateProjection.js'
import { HostTaskBridge } from './taskBridge.js'
import { buildBotUiTools, type HostBotUiBridge } from './toolsBotUi.js'
import { buildScopedControlTools } from './toolsScoped.js'
import type { HostToolsBackend } from './toolsShared.js'

const ALT_ENGINE: EngineName =
  ENGINE_NAMES.find(name => name !== DEFAULT_ENGINE) ?? DEFAULT_ENGINE

function makeEngineStatusMap(
  overrides: Partial<Record<EngineName, { status: 'ready' | 'missing' | 'failed'; activeVersion?: string }>>,
): EngineStatusMap {
  const map: Record<string, { status: 'ready' | 'missing' | 'failed'; activeVersion?: string }> = {}
  for (const name of ENGINE_NAMES) {
    map[name] = overrides[name] ?? { status: 'ready', activeVersion: '1.0.0' }
  }
  return map as unknown as EngineStatusMap
}

function makeFakeWorkspace(options?: { canWrite?: boolean; role?: 'root' | 'member' }): {
  workspace: WorkspaceRuntime
  store: Map<string, unknown>
} {
  const store = new Map<string, unknown>()
  const canWrite = options?.canWrite ?? true
  const role = options?.role ?? 'root'
  const workspace = {
    deviceId: 'dev-root',
    role,
    canWrite,
    isMember: (id: string) => id === 'dev-root',
    listMembers: () => [{ deviceId: 'dev-root', role: 'root', revoked: false }],
    getActiveMemberInfo: (id: string) =>
      id === 'dev-root' ? { deviceId: 'dev-root', role: 'root', revoked: false } : undefined,
    getConfig: (key: string) => store.get(key),
    putConfig: async (key: string, val: unknown) => {
      store.set(key, val)
    },
  } as unknown as WorkspaceRuntime
  return { workspace, store }
}

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Bot defaultEngine full-chain', () => {
  it('validates schema & persists defaultEngine for starhive and scenario bots via NS2 registry', async () => {
    expect(
      botDefinitionSchema.parse({
        ...createGenesisStarhiveBot('dev-root', 1000),
        defaultEngine: ALT_ENGINE,
      }).defaultEngine,
    ).toBe(ALT_ENGINE)
    expect(
      botUpsertInputSchema.parse({ name: 'Ops', hostDeviceId: 'dev-root', defaultEngine: null })
        .defaultEngine,
    ).toBeNull()
    expect(
      botSetDefaultEngineBodySchema.parse({ botId: STARHIVE_BOT_ID, defaultEngine: ALT_ENGINE }),
    ).toEqual({ botId: STARHIVE_BOT_ID, defaultEngine: ALT_ENGINE })

    const { workspace, store } = makeFakeWorkspace()
    const registry = new WorkspaceBotRegistryService(workspace, { now: () => 2000 })
    await registry.ensureGenesisStarhiveBot()

    const updatedStarhive = await registry.setDefaultEngine(STARHIVE_BOT_ID, ALT_ENGINE)
    expect(updatedStarhive.defaultEngine).toBe(ALT_ENGINE)
    expect(registry.getBot(STARHIVE_BOT_ID)?.defaultEngine).toBe(ALT_ENGINE)

    const cleared = await registry.setDefaultEngine(STARHIVE_BOT_ID, null)
    expect(cleared.defaultEngine).toBeUndefined()

    const scn = await registry.upsertBot({
      kind: 'scenario',
      name: 'Scenario Bot',
      hostDeviceId: 'dev-root',
      defaultEngine: ALT_ENGINE,
    })
    expect(scn.defaultEngine).toBe(ALT_ENGINE)
    expect(store.has(WORKSPACE_BOTS_REGISTRY_KEY)).toBe(true)

    const ro = makeFakeWorkspace({ canWrite: false })
    const roRegistry = new WorkspaceBotRegistryService(ro.workspace)
    await expect(roRegistry.setDefaultEngine(STARHIVE_BOT_ID, ALT_ENGINE)).rejects.toThrow(/无权/)
  })

  it('dynamically injects bot defaultEngine into tool schemas and Layer 0 system prompt', () => {
    const backend = {
      listManagedProjects: () => ['/repo/a'],
      getDefaultEngine: () => ALT_ENGINE,
      botUi: {} as HostBotUiBridge,
    } as unknown as HostToolsBackend

    const scoped = buildScopedControlTools({ kind: 'device' }, backend)
    const createTaskDesc = (
      scoped.find(t => t.name === 'create_task')!.inputSchema.properties as Record<
        string,
        { description?: string }
      >
    ).engine?.description
    const createDevDesc = (
      scoped.find(t => t.name === 'create_device_task')!.inputSchema.properties as Record<
        string,
        { description?: string }
      >
    ).engine?.description
    const botUiTools = buildBotUiTools(backend)
    const createUiDesc = (
      botUiTools.find(t => t.name === 'create_bot_ui_task')!.inputSchema.properties as Record<
        string,
        { description?: string }
      >
    ).engine?.description

    for (const desc of [createTaskDesc, createDevDesc, createUiDesc]) {
      expect(desc).toContain(ALT_ENGINE)
      expect(desc).toContain('省略时自动使用当前 Bot 默认引擎')
    }

    const prefix = buildLayer0SystemPrefix({
      scope: { kind: 'device' },
      botContext: {
        id: STARHIVE_BOT_ID,
        kind: 'starhive',
        name: 'Starhive',
        description: '',
        personaPrompt: '',
        getDefaultEngine: () => ALT_ENGINE,
      },
    })
    expect(prefix).toContain(`当前 Bot 默认执行引擎：${ALT_ENGINE}`)
  })

  it('resolves bot defaultEngine deterministically and fail-fasts when target engine is missing/failed', async () => {
    const missingSummary: DeviceSummary = {
      deviceId: 'dev-1',
      hostname: 'node-alpha',
      status: 'online',
      version: '0.1.0',
      os: 'linux',
      arch: 'x64',
      lastSeenAt: null,
      engines: makeEngineStatusMap({ [ALT_ENGINE]: { status: 'missing' } }),
    }
    expect(() => assertTargetDeviceEngineReady(missingSummary, ALT_ENGINE)).toThrow(
      new RegExp(`node-alpha.*${ALT_ENGINE}.*missing.*已就绪.*${DEFAULT_ENGINE}`),
    )

    const failedSummary: DeviceSummary = {
      deviceId: 'dev-1',
      hostname: 'node-beta',
      status: 'online',
      version: '0.1.0',
      os: 'linux',
      arch: 'x64',
      lastSeenAt: null,
      engines: makeEngineStatusMap({ [ALT_ENGINE]: { status: 'failed' } }),
    }
    expect(() => assertTargetDeviceEngineReady(failedSummary, ALT_ENGINE)).toThrow(/failed/)

    const readySummary: DeviceSummary = {
      deviceId: 'dev-1',
      hostname: 'node-ok',
      status: 'online',
      version: '0.1.0',
      os: 'linux',
      arch: 'x64',
      lastSeenAt: null,
      engines: makeEngineStatusMap({}),
    }
    expect(() => assertTargetDeviceEngineReady(readySummary, ALT_ENGINE)).not.toThrow()

    const root = mkdtempSync(join(tmpdir(), 'starhive-default-eng-'))
    tempDirs.push(root)
    const dispatch = vi.fn(async () => ({ chatId: 'chat-1', workspace: { mode: 'inplace' } }))
    const bridge = new HostTaskBridge({
      brokerRoot: root,
      getChat: () => ({ dispatch }) as unknown as ChatManager,
      listManagedProjects: () => [root],
      countEnabledCrons: () => 0,
      getDefaultEngine: () => ALT_ENGINE,
      getSelfDeviceSummary: () => readySummary,
    })

    await bridge.createTask({ projectPath: root, title: 'T1', prompt: 'P1' })
    expect(dispatch).toHaveBeenCalledWith(
      'task.create',
      expect.objectContaining({ engine: ALT_ENGINE }),
    )

    const failingBridge = new HostTaskBridge({
      brokerRoot: root,
      getChat: () => ({ dispatch }) as unknown as ChatManager,
      listManagedProjects: () => [root],
      countEnabledCrons: () => 0,
      getDefaultEngine: () => ALT_ENGINE,
      getSelfDeviceSummary: () => missingSummary,
    })
    await expect(
      failingBridge.createTask({ projectPath: root, title: 'T2', prompt: 'P2' }),
    ).rejects.toThrow(new RegExp(`node-alpha.*${ALT_ENGINE}.*missing`))
  })
})
