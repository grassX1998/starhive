import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  STARHIVE_BOT_ID,
  WORKSPACE_BOTS_REGISTRY_KEY,
  createGenesisStarhiveBot,
  hostBotIdForDevice,
  type BotDefinition,
  type BotRegistryRecord,
  type BrokerRequestFrame,
  type DelegationTaskGrant,
  type HostAgentStreamEvent,
} from '@starhive/protocol'

import { canAccessRemoteDeviceWorkspace } from '../hostAgent/deviceWorkspace.js'
import { LocalProjectsStore } from '../mesh/localProjects.js'
import { assertPeerRequestAuthorized } from '../mesh/peerAuthz.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { BotManager } from './manager.js'
import { WorkspaceBotRegistryService } from './registry.js'
import { BotUiProjectDataService } from './uiProjectData.js'
import { BotUiRpcHandler } from './uiRpc.js'
import { BotUiWatcher } from './uiWatcher.js'
import { BotUiWorkspace } from './uiWorkspace.js'

function createFakeWorkspace(input: {
  selfDeviceId: string
  role: 'root' | 'trusted' | 'untrusted'
  bots: Record<string, BotDefinition>
  trustedDeviceIds?: string[]
  members?: Array<{ deviceId: string; label?: string }>
}): WorkspaceRuntime {
  const configs = new Map<string, unknown>([
    [WORKSPACE_BOTS_REGISTRY_KEY, { version: 1, bots: input.bots } satisfies BotRegistryRecord],
  ])
  const trusted = new Set<string>(input.trustedDeviceIds ?? [input.selfDeviceId])
  const members = input.members ?? [{ deviceId: input.selfDeviceId, label: 'Self Host' }]
  return {
    deviceId: input.selfDeviceId,
    role: input.role,
    isTrusted: input.role === 'root' || input.role === 'trusted',
    isTrustedRole: (id: string) => trusted.has(id),
    getRoleOf: (id: string) => (trusted.has(id) ? 'trusted' : 'untrusted'),
    getConfig: <T>(key: string) => configs.get(key) as T | undefined,
    putConfig: async (key: string, val: unknown) => {
      configs.set(key, val)
    },
    getActiveMemberInfo: (id: string) => members.find(m => m.deviceId === id),
    listMembers: () => members.map(m => ({ deviceId: m.deviceId, label: m.label, revoked: false })),
  } as unknown as WorkspaceRuntime
}

async function waitFor(predicate: () => boolean, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('waitFor timed out')
}

describe('BotUiRpcHandler, BotManager ui.* routing, peerAuthz & BotUiWatcher', () => {
  let root: string
  let homeDir: string
  let projectDir: string
  let uiWorkspace: BotUiWorkspace
  let uiProjectData: BotUiProjectDataService
  let uiRpc: BotUiRpcHandler
  let uiWatcher: BotUiWatcher
  let botManager: BotManager
  let receivedEvents: Array<{ botId: string; event: HostAgentStreamEvent }>

  const selfDeviceId = 'dev-root'
  const untrustedDeviceId = 'dev-untrusted'
  const hostBotId = hostBotIdForDevice(selfDeviceId)
  const scenarioBot: BotDefinition = {
    id: 'bot:scn_ops',
    kind: 'scenario',
    name: 'Ops Bot',
    description: '',
    personaPrompt: '',
    hostDeviceId: selfDeviceId,
    scope: { mode: 'cluster' },
    attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
    createdAt: 1000,
    updatedAt: 1000,
  }
  const untrustedScenarioBot: BotDefinition = {
    id: 'bot:scn_edge',
    kind: 'scenario',
    name: 'Edge Bot',
    description: '',
    personaPrompt: '',
    hostDeviceId: untrustedDeviceId,
    scope: { mode: 'cluster' },
    attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
    createdAt: 1000,
    updatedAt: 1000,
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'starhive-ui-rpc-'))
    homeDir = join(root, 'home')
    projectDir = join(root, 'projects', 'web-app')
    mkdirSync(join(root, 'state'), { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, 'README.md'), '# Web App\n', 'utf8')

    const localProjects = new LocalProjectsStore(root)
    localProjects.add(projectDir)

    const fakeWs = createFakeWorkspace({
      selfDeviceId,
      role: 'root',
      bots: {
        [STARHIVE_BOT_ID]: createGenesisStarhiveBot(selfDeviceId, 1000),
        [scenarioBot.id]: scenarioBot,
        [untrustedScenarioBot.id]: untrustedScenarioBot,
      },
      trustedDeviceIds: [selfDeviceId],
      members: [
        { deviceId: selfDeviceId, label: 'Root Node' },
        { deviceId: untrustedDeviceId, label: 'Untrusted Edge' },
      ],
    })
    const registry = new WorkspaceBotRegistryService(fakeWs)
    receivedEvents = []

    uiWorkspace = new BotUiWorkspace({ brokerRoot: root, homeDir })
    uiProjectData = new BotUiProjectDataService({
      brokerRoot: root,
      selfDeviceId,
      localProjects,
      getTags: () => registry.readTagsRecord(),
      homeDir,
    })
    uiRpc = new BotUiRpcHandler({ workspace: uiWorkspace, projectData: uiProjectData })
    uiWatcher = new BotUiWatcher({
      brokerRoot: root,
      debounceMs: 30,
      publishBotEvent: (botId, event) => {
        receivedEvents.push({ botId, event })
        return true
      },
    })

    botManager = new BotManager({
      brokerRoot: root,
      selfDeviceId,
      hostname: 'Root Node',
      registry,
      getLocalTaskBridge: () => null,
      getPeerPool: () => null,
      uiRpc,
      uiWatcher,
    })
  })

  afterEach(() => {
    botManager.dispose()
    rmSync(root, { recursive: true, force: true })
  })

  it('routes all 8 ui.* actions via BotManager.dispatchBotRpc for starhive, scenario, and host bots', async () => {
    for (const botId of [STARHIVE_BOT_ID, scenarioBot.id, hostBotId]) {
      await uiWorkspace.writePagesManifest(botId, {
        schemaVersion: 1,
        pages: [{ id: 'status', title: '状态页', entry: 'index.html', order: 0 }],
      })
      const p1 = await uiWorkspace.writePageFiles(botId, 'status', {
        'index.html': `<h1>${botId}</h1>`,
      })
      await uiWorkspace.writeDataFile(botId, 'summary.json', JSON.stringify({ botId }))

      const listed = (await botManager.dispatchBotRpc(botId, 'ui.listPages', {})) as {
        pages: Array<{ id: string }>
      }
      expect(listed.pages.map(p => p.id)).toEqual(['status'])

      const bundle = (await botManager.dispatchBotRpc(botId, 'ui.readPageBundle', {
        pageId: 'status',
      })) as { bundle: { files: Array<{ path: string; content: string }> } }
      expect(bundle.bundle.files[0]?.content).toBe(`<h1>${botId}</h1>`)

      const data = (await botManager.dispatchBotRpc(botId, 'ui.readData', {
        key: 'summary.json',
      })) as { json: { botId: string } }
      expect(data.json.botId).toBe(botId)

      const files = (await botManager.dispatchBotRpc(botId, 'ui.listProjectFiles', {
        projectPath: projectDir,
      })) as { entries: Array<{ name: string }> }
      expect(files.entries.some(e => e.name === 'README.md')).toBe(true)

      const readme = (await botManager.dispatchBotRpc(botId, 'ui.readProjectFile', {
        projectPath: projectDir,
        filePath: 'README.md',
      })) as { content: string }
      expect(readme.content).toBe('# Web App\n')

      const hist = (await botManager.dispatchBotRpc(botId, 'ui.history', { limit: 10 })) as {
        entries: Array<{ commit: string }>
      }
      expect(hist.entries.length).toBeGreaterThanOrEqual(3)

      const rolled = (await botManager.dispatchBotRpc(botId, 'ui.rollback', {
        commit: p1.commit,
      })) as { targetCommit: string }
      expect(rolled.targetCommit).toBe(p1.commit)

      const deleted = (await botManager.dispatchBotRpc(botId, 'ui.deletePage', {
        pageId: 'status',
      })) as { deleted: boolean }
      expect(deleted.deleted).toBe(true)
    }

    // 非本机托管的 Bot 被 requireHostedBot 拒绝
    await expect(
      botManager.dispatchBotRpc(untrustedScenarioBot.id, 'ui.listPages', {}),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
  })

  it('physically blocks remote untrusted peer lateral calls to bot.rpc(ui.*) even with callerBotId or DelegationTaskGrant', () => {
    const fakeWs = createFakeWorkspace({
      selfDeviceId,
      role: 'root',
      bots: {
        [STARHIVE_BOT_ID]: createGenesisStarhiveBot(selfDeviceId, 1000),
        [untrustedScenarioBot.id]: untrustedScenarioBot,
      },
      trustedDeviceIds: [selfDeviceId],
    })

    const grant: DelegationTaskGrant = {
      delegationId: 'del-1',
      granteeDeviceId: untrustedDeviceId,
      granteeBotId: untrustedScenarioBot.id,
      scope: 'readonly',
      grantedAt: '2026-12-16T00:00:00.000Z',
      expiresAt: '2026-12-17T00:00:00.000Z',
    }

    const uiActions = [
      'ui.listPages',
      'ui.readPageBundle',
      'ui.readData',
      'ui.listProjectFiles',
      'ui.readProjectFile',
      'ui.history',
      'ui.rollback',
      'ui.deletePage',
    ] as const

    for (const action of uiActions) {
      // 无 callerBotId 的裸调用被拒
      const bareFrame: BrokerRequestFrame = {
        type: 'req',
        id: '1',
        op: 'bot.rpc',
        body: { botId: STARHIVE_BOT_ID, action, payload: {} },
      } as unknown as BrokerRequestFrame
      expect(() =>
        assertPeerRequestAuthorized({
          frame: bareFrame,
          peerDeviceId: untrustedDeviceId,
          selfDeviceId,
          workspace: fakeWs,
        }),
      ).toThrowError(/禁止|拒绝/)

      // 携带 callerBotId 且附带有效 DelegationTaskGrant 同样被拒
      const withCallerFrame: BrokerRequestFrame = {
        type: 'req',
        id: '2',
        op: 'bot.rpc',
        body: {
          botId: STARHIVE_BOT_ID,
          action,
          payload: { callerBotId: untrustedScenarioBot.id, chatId: 'chat-1' },
        },
      } as unknown as BrokerRequestFrame
      expect(() =>
        assertPeerRequestAuthorized({
          frame: withCallerFrame,
          peerDeviceId: untrustedDeviceId,
          selfDeviceId,
          workspace: fakeWs,
          resolveChatMeta: () => ({ delegationGrant: grant }),
          nowMs: () => Date.parse('2026-12-16T01:00:00.000Z'),
        }),
      ).toThrowError(/不允许调用 bot\.rpc/)

      // canAccessRemoteDeviceWorkspace 绝不放行 bot.rpc / ui.*
      expect(
        canAccessRemoteDeviceWorkspace({
          peerDeviceId: untrustedDeviceId,
          peerRole: 'untrusted',
          callerBotId: untrustedScenarioBot.id,
          op: action,
          delegationGrant: grant,
          nowMs: Date.parse('2026-12-16T01:00:00.000Z'),
        }),
      ).toBe(false)
    }
  })

  it('debounces ui/ and data/ changes via BotUiWatcher and fans out events for host and scenario bots', async () => {
    await uiWorkspace.ensureWorkspace(hostBotId)
    await uiWorkspace.ensureWorkspace(scenarioBot.id)
    uiWatcher.syncBots([hostBotId, scenarioBot.id])

    const hostWsDir = uiWorkspace.dirFor(hostBotId)
    mkdirSync(join(hostWsDir, 'ui', 'live-board'), { recursive: true })
    writeFileSync(join(hostWsDir, 'ui', 'live-board', 'index.html'), '<h1>v1</h1>', 'utf8')
    writeFileSync(join(hostWsDir, 'data', 'stats.json'), '{"ok":true}', 'utf8')

    await waitFor(
      () =>
        receivedEvents.some(e => e.botId === hostBotId && e.event.type === 'ui_pages_changed') &&
        receivedEvents.some(e => e.botId === hostBotId && e.event.type === 'ui_data_changed'),
    )

    const pagesEv = receivedEvents.find(
      e => e.botId === hostBotId && e.event.type === 'ui_pages_changed',
    )
    expect(pagesEv?.event.type).toBe('ui_pages_changed')

    const dataEv = receivedEvents.find(
      e => e.botId === hostBotId && e.event.type === 'ui_data_changed',
    )
    expect(dataEv?.event.type).toBe('ui_data_changed')
    if (dataEv?.event.type === 'ui_data_changed') {
      expect(dataEv.event.keys.some(k => k.includes('stats.json'))).toBe(true)
    }

    // dispose 后不再扇出新事件
    uiWatcher.dispose()
    const countAfterDispose = receivedEvents.length
    writeFileSync(join(hostWsDir, 'data', 'after.json'), '{"after":true}', 'utf8')
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(receivedEvents.length).toBe(countAfterDispose)
  })
})
