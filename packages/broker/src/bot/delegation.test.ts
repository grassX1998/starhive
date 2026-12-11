import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { STARHIVE_BOT_ID } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { writeChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { HostAgentManager } from '../hostAgent/manager.js'
import type { HostRemotePeerPool } from '../hostAgent/remoteCluster.js'
import { buildLayer0SystemPrefix } from '../hostAgent/stateProjection.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE } from '../hostAgent/storeHelpers.js'
import { MOCK_HOST_ROUTE } from '../hostAgent/testFixtures.js'
import { buildHostControlTools } from '../hostAgent/tools.js'
import { generateDeviceIdentity } from '../workspace/crypto.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'
import { BotManager } from './manager.js'
import { WorkspaceBotRegistryService } from './registry.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function waitUntil(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return
    await new Promise(r => setTimeout(r, 15))
  }
  throw new Error('waitUntil timed out')
}

function makeFakeChat(rootDir: string): ChatManager {
  let seq = 0
  return {
    dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
      if (op === 'task.create') {
        seq += 1
        const chatId = `chat-${seq}`
        const proj = typeof body.projectPath === 'string' ? body.projectPath : '/srv/a'
        await writeChatMeta(rootDir, {
          chatId,
          engine: 'agy',
          mode: 'default',
          title: `Task ${seq}`,
          cwd: proj,
          projectPath: proj,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        } as never)
        return { chatId, workspace: { mode: 'worktree' }, worktree: { branch: `task/${chatId}` } }
      }
      return { ok: true }
    }),
    invalidateChatSummary: vi.fn(),
  } as unknown as ChatManager
}

describe('Scenario Bot full permissions & cross-bot delegation', () => {
  it('grants full control-plane tools by default and enforces scope only when enforceScope=true', async () => {
    const rootDir = makeTempDir('sh-bot-perm-')
    const ws = WorkspaceRuntime.initRoot({
      root: rootDir,
      label: 'Root-Mac',
      deviceId: 'dev-root',
      webPassphrase: 'test-passphrase-1234',
    }).runtime
    const nasId = generateDeviceIdentity('nas-box')
    await ws.approveDevice({
      deviceId: nasId.deviceId,
      signPubKey: nasId.sign.pubKey,
      boxPubKey: nasId.box.pubKey,
      role: 'trusted',
      label: 'nas-box',
    })
    const registry = new WorkspaceBotRegistryService(ws)
    const chat = makeFakeChat(rootDir)

    const openBot = await registry.upsertBot({
      id: 'bot:scn_open',
      kind: 'scenario',
      name: 'Open Ops Bot',
      hostDeviceId: 'dev-root',
      scope: {
        mode: 'scoped',
        projects: [{ deviceId: 'dev-root', projectPath: '/srv/a' }],
      },
    })
    const strictBot = await registry.upsertBot({
      id: 'bot:scn_strict',
      kind: 'scenario',
      name: 'Strict Ops Bot',
      hostDeviceId: 'dev-root',
      scope: {
        mode: 'scoped',
        projects: [{ deviceId: 'dev-root', projectPath: '/srv/a' }],
        enforceScope: true,
      },
    })

    const fakeWsConfig = { canWrite: () => true } as never
    const makeMgr = (bot: typeof openBot) =>
      new HostAgentManager({
        brokerRoot: rootDir,
        stateDir: join(rootDir, 'state', 'bots', bot.id.replace(/[^a-z0-9]/gi, '_')),
        hostname: 'Root-Mac',
        botContext: {
          id: bot.id,
          kind: bot.kind,
          name: bot.name,
          description: bot.description,
          personaPrompt: bot.personaPrompt,
          hostDeviceId: bot.hostDeviceId,
          scope: bot.scope,
          getBotTags: () => registry.readTagsRecord(),
        },
        getChat: () => chat,
        listManagedProjects: () => ['/srv/a', '/srv/b'],
        getWorkspaceAgentConfig: () => fakeWsConfig,
        listLlmModels: () => [],
        resolveLlmRoute: () => ({ ok: false, reason: 'test' }),
        publishEvent: () => false,
        remote: { selfDeviceId: 'dev-root' },
      })

    const openMgr = makeMgr(openBot)
    const strictMgr = makeMgr(strictBot)
    try {
      const openBackend = (openMgr as unknown as { buildToolsBackend: () => ReturnType<HostAgentManager['buildToolsBackend']> }).buildToolsBackend()
      const strictBackend = (strictMgr as unknown as { buildToolsBackend: () => ReturnType<HostAgentManager['buildToolsBackend']> }).buildToolsBackend()

      // 1. 默认放开 skill_sources 与全部控制面工具；enforceScope=true 时才收紧
      const openToolNames = buildHostControlTools(DEVICE_HOST_SCOPE, openMgr.store, openBackend).map(t => t.name)
      const strictToolNames = buildHostControlTools(DEVICE_HOST_SCOPE, strictMgr.store, strictBackend).map(t => t.name)
      expect(openToolNames).toContain('list_skill_sources')
      expect(openToolNames).toContain('create_device_task')
      expect(strictToolNames).not.toContain('list_skill_sources')

      // 2. 默认 Scenario Bot 可操作非绑定项目 /srv/b 及 create_device_task
      const createdUnbound = await openBackend.createTask({
        projectPath: '/srv/b',
        title: 'Cross project task',
        prompt: 'do work in /srv/b',
      })
      expect(createdUnbound.chatId).toMatch(/^chat-/)
      const createdDev = await openBackend.createDeviceTask!({
        title: 'Device diagnostic',
        prompt: 'check disk',
      })
      expect(createdDev.chatId).toMatch(/^chat-/)

      // 3. enforceScope=true 的 Scenario Bot 拒绝操作领地外项目 /srv/b，允许领地内 /srv/a
      await expect(
        strictBackend.createTask({
          projectPath: '/srv/b',
          title: 'Out of scope',
          prompt: 'should fail',
        }),
      ).rejects.toThrow(/受限领地/)
      const createdInScope = await strictBackend.createTask({
        projectPath: '/srv/a',
        title: 'In scope',
        prompt: 'should pass',
      })
      expect(createdInScope.chatId).toMatch(/^chat-/)

      // 4. 系统提示词正确区分默认全权聚焦模式与显式受限模式
      const openPrompt = buildLayer0SystemPrefix({
        scope: DEVICE_HOST_SCOPE,
        memory: '',
        botContext: {
          id: openBot.id,
          kind: openBot.kind,
          name: openBot.name,
          description: '负责 A 领域',
          personaPrompt: '',
          scope: openBot.scope,
        },
      })
      expect(openPrompt).toContain('默认拥有完整的控制面操作权限')
      expect(openPrompt).toContain('delegate_to_bot')
      expect(openPrompt).toContain('无需让用户手动切换会话复制粘贴')

      const strictPrompt = buildLayer0SystemPrefix({
        scope: DEVICE_HOST_SCOPE,
        memory: '',
        botContext: {
          id: strictBot.id,
          kind: strictBot.kind,
          name: strictBot.name,
          description: '受限 Bot',
          personaPrompt: '',
          scope: strictBot.scope,
        },
      })
      expect(strictPrompt).toContain('enforceScope=true')
    } finally {
      openMgr.stop()
      strictMgr.stop()
    }
  })

  it('supports list_bots and delegate_to_bot (sync & async with callback + digest) and remote bot.rpc forwarding', async () => {
    const rootDir = makeTempDir('sh-bot-dlg-')
    const ws = WorkspaceRuntime.initRoot({
      root: rootDir,
      label: 'Root-Mac',
      deviceId: 'dev-root',
      webPassphrase: 'test-passphrase-1234',
    }).runtime
    const nasId = generateDeviceIdentity('nas-box')
    await ws.approveDevice({
      deviceId: nasId.deviceId,
      signPubKey: nasId.sign.pubKey,
      boxPubKey: nasId.box.pubKey,
      role: 'trusted',
      label: 'nas-box',
    })
    const registry = new WorkspaceBotRegistryService(ws)
    const chat = makeFakeChat(rootDir)

    await registry.upsertBot({
      id: 'bot:scn_frontend',
      kind: 'scenario',
      name: '前端管家',
      description: '负责 Web UI 与交互研发',
      hostDeviceId: 'dev-root',
      scope: { mode: 'scoped', projects: [{ deviceId: 'dev-root', projectPath: '/srv/web' }] },
    })
    await registry.upsertBot({
      id: 'bot:scn_ops',
      kind: 'scenario',
      name: '运维管家',
      description: '负责服务器与网络排障',
      hostDeviceId: 'dev-root',
      scope: { mode: 'scoped', deviceIds: ['dev-root'] },
    })
    await registry.upsertBot({
      id: 'bot:scn_remote',
      kind: 'scenario',
      name: '远端 NAS 管家',
      description: '宿主在远端 NAS',
      hostDeviceId: 'nas-box',
      scope: { mode: 'scoped', deviceIds: ['nas-box'] },
    })

    const receivedPrompts = new Map<string, string[]>()
    const remoteRequests: Array<{ deviceId: string; op: string; body: unknown }> = []
    const fakePeerPool = {
      listSummaries: () => [],
      getSummary: () => undefined,
      hasFeature: () => false,
      ensureConnected: async () => true,
      isOnline: (id: string) => id === 'nas-box',
      request: vi.fn(async (deviceId: string, op: string, body: unknown) => {
        remoteRequests.push({ deviceId, op, body })
        const payload = (body as { payload?: { delegationId?: string; mode?: 'async' | 'sync' } }).payload
        return {
          ok: true,
          delegationId: payload?.delegationId ?? 'dlg_remote',
          mode: payload?.mode ?? 'async',
          targetBotId: 'bot:scn_remote',
          targetBotName: '远端 NAS 管家',
          targetHostDeviceId: 'nas-box',
          acceptedSeq: 7,
        }
      }),
    } as unknown as HostRemotePeerPool

    let botManagerRef: BotManager | null = null
    const botManager = new BotManager({
      brokerRoot: rootDir,
      selfDeviceId: 'dev-root',
      hostname: 'Root-Mac',
      registry,
      getLocalTaskBridge: () => null,
      getPeerPool: () => fakePeerPool,
      createBotHostAgent: (bot, stateDir) =>
        new HostAgentManager({
          brokerRoot: rootDir,
          stateDir,
          hostname: 'Root-Mac',
          botContext: {
            id: bot.id,
            kind: bot.kind,
            name: bot.name,
            description: bot.description,
            personaPrompt: bot.personaPrompt,
            hostDeviceId: bot.hostDeviceId,
            scope: bot.scope,
            getBotTags: () => registry.readTagsRecord(),
          },
          getBotCollaboration: () => botManagerRef?.getCollaborationBridge() ?? null,
          getChat: () => chat,
          listManagedProjects: () => ['/srv/web'],
          listLlmModels: () => [
            {
              providerId: MOCK_HOST_ROUTE.providerId,
              providerName: MOCK_HOST_ROUTE.providerName,
              model: MOCK_HOST_ROUTE.model,
              label: 'M1',
              protocol: MOCK_HOST_ROUTE.protocol,
            },
          ],
          resolveLlmRoute: () => ({ ok: true, route: MOCK_HOST_ROUTE }),
          publishEvent: () => false,
          eventCoalesceWindowMs: 5,
          remote: { selfDeviceId: 'dev-root', getPeerPool: () => fakePeerPool },
          streamImpl: async (_route, req) => {
            const lastMsg = req.messages[req.messages.length - 1]
            const content =
              lastMsg !== undefined && 'content' in lastMsg && typeof lastMsg.content === 'string'
                ? lastMsg.content
                : JSON.stringify(lastMsg)
            const list = receivedPrompts.get(bot.id) ?? []
            list.push(content)
            receivedPrompts.set(bot.id, list)
            return {
              text: `${bot.name} 已收到并完成处理`,
              reasoning: '',
              toolCalls: [],
              stopReason: 'end_turn',
              usage: { inputTokens: 10, outputTokens: 8 },
            }
          },
        }),
    })
    botManagerRef = botManager

    try {
      const feRuntime = botManager.getOrCreateRuntime('bot:scn_frontend')
      const feBackend = (
        feRuntime as unknown as {
          buildToolsBackend: () => ReturnType<HostAgentManager['buildToolsBackend']>
        }
      ).buildToolsBackend()

      // 1. list_bots 返回集群内全部可用 Bot 与在线状态
      const tools = buildHostControlTools(DEVICE_HOST_SCOPE, feRuntime.store, feBackend)
      const listTool = tools.find(t => t.name === 'list_bots')!
      const delegateTool = tools.find(t => t.name === 'delegate_to_bot')!
      expect(listTool).toBeDefined()
      expect(delegateTool).toBeDefined()
      expect(delegateTool.allowInEventTurn).toBe(false)

      // 嵌套委托轮次禁用 delegate_to_bot 防环
      const delegatedTools = buildHostControlTools(DEVICE_HOST_SCOPE, feRuntime.store, feBackend, {
        isRemoteDelegatedTurn: true,
      })
      expect(delegatedTools.find(t => t.name === 'delegate_to_bot')).toBeUndefined()

      const toolCtx = {
        hostId: DEVICE_HOST_ID,
        scope: DEVICE_HOST_SCOPE,
        origin: 'user' as const,
        signal: new AbortController().signal,
      }
      const listOut = await listTool.execute({ includeBuiltinHosts: false }, toolCtx)
      const listed = JSON.parse(listOut.text) as {
        selfBotId: string
        bots: Array<{ id: string; hostOnline: boolean; isSelf: boolean; enforceScope: boolean }>
      }
      expect(listed.selfBotId).toBe('bot:scn_frontend')
      expect(listed.bots.map(b => b.id)).toEqual(
        expect.arrayContaining([STARHIVE_BOT_ID, 'bot:scn_frontend', 'bot:scn_ops', 'bot:scn_remote']),
      )
      expect(listed.bots.find(b => b.id === 'bot:scn_frontend')?.isSelf).toBe(true)
      expect(listed.bots.find(b => b.id === 'bot:scn_remote')?.hostOnline).toBe(true)
      expect(listed.bots.find(b => b.id === 'bot:scn_ops')?.enforceScope).toBe(false)

      // 2. 禁止自委托
      const selfRes = await delegateTool.execute(
        { botId: 'bot:scn_frontend', instruction: 'self loop' },
        toolCtx,
      )
      expect(selfRes.isError).toBe(true)

      // 3. 同步委托本地目标 Bot：等待回复并保留发起方追踪记录
      const syncOut = await delegateTool.execute(
        {
          botId: 'bot:scn_ops',
          instruction: '请检查 443 端口连通性',
          context: '来源：前端部署后 HTTPS 报 502',
          mode: 'sync',
        },
        toolCtx,
      )
      expect(syncOut.isError).toBeUndefined()
      const syncParsed = JSON.parse(syncOut.text) as { ok: boolean; reply: string; delegationId: string }
      expect(syncParsed.ok).toBe(true)
      expect(syncParsed.reply).toContain('运维管家 已收到并完成处理')
      expect(receivedPrompts.get('bot:scn_ops')?.[0]).toContain('请检查 443 端口连通性')
      expect(receivedPrompts.get('bot:scn_ops')?.[0]).toContain('HTTPS 报 502')

      // 4. 异步委托本地目标 Bot：立即返回 acceptedSeq，并在完成后回流回调与追踪摘要到发起方
      const asyncOut = await delegateTool.execute(
        {
          botId: 'bot:scn_ops',
          instruction: '请异步巡检磁盘空间',
          mode: 'async',
        },
        toolCtx,
      )
      const asyncParsed = JSON.parse(asyncOut.text) as { ok: boolean; delegationId: string; acceptedSeq: number }
      expect(asyncParsed.ok).toBe(true)
      expect(asyncParsed.acceptedSeq).toBeGreaterThan(0)

      await waitUntil(() =>
        feRuntime.store
          .readArchiveDigests(DEVICE_HOST_ID)
          .some(d => d.kind === 'bot_delegation' && d.refId === asyncParsed.delegationId && d.line.includes('已完成委托')),
      )

      // 5. 跨节点委托通过 bot.rpc(action='delegate') 路由到目标宿主节点
      const remoteOut = await delegateTool.execute(
        {
          botId: 'bot:scn_remote',
          instruction: '请检查 NAS 存储池健康',
          mode: 'async',
        },
        toolCtx,
      )
      const remoteParsed = JSON.parse(remoteOut.text) as { ok: boolean; targetHostDeviceId: string }
      expect(remoteParsed.ok).toBe(true)
      expect(remoteParsed.targetHostDeviceId).toBe('nas-box')
      expect(remoteRequests).toHaveLength(1)
      expect(remoteRequests[0]).toMatchObject({
        deviceId: 'nas-box',
        op: 'bot.rpc',
        body: expect.objectContaining({
          botId: 'bot:scn_remote',
          action: 'delegate',
        }),
      })
    } finally {
      botManager.dispose()
    }
  })
})
