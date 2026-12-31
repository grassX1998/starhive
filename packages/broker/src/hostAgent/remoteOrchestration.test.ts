import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  BROKER_FEATURES,
  STARHIVE_BOT_ID,
  parseBrokerFrame,
  taskCreateBodySchema,
  type BrokerEvtBody,
  type BrokerFeature,
  type BrokerReqBody,
  type BrokerReqOp,
  type BrokerResBody,
  type DeviceSummary,
  type HostAgentStreamEvent,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { readChatMeta, writeChatMeta, type ChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { resolveTaskCreateGovernance } from '../chat/managerParts/taskGovernance.js'
import { silentLogger } from '../log.js'
import { PeerPoolEventHub, type PeerPoolEventListener } from '../mesh/peerPoolEvents.js'
import { UNTRUSTED_DATA_NOTICE } from '../shared/untrustedFence.js'
import { HostAgentManager } from './manager.js'
import { processDeviceEventBatch } from './managerHelpers.js'
import { HostOwnerGuard } from './ownerGuard.js'
import type { HostRemotePeerPool } from './remoteCluster.js'
import type { LlmStreamRequest, LlmStreamResponse, PeerEffectiveRole } from './types.js'

const tempDirs: string[] = []
function makeRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const MOCK_ROUTE: ResolvedHostLlmRoute = {
  providerId: 'magpie',
  providerName: 'magpie',
  model: 'group/main',
  protocol: 'anthropic-messages',
  endpointUrl: 'https://magpie.example/v1/messages',
  apiKey: 'sk-test-magpie',
}

function makeFakeChat(root: string, ops: Array<{ op: string; body: unknown }>): ChatManager {
  let seq = 0
  return {
    start: async () => undefined,
    stop: async () => undefined,
    onAgentConfigApplied: () => undefined,
    hasRunningChatInCheckout: async () => false,
    syncWorktreeBranch: async () => undefined,
    invalidateChatSummary: () => undefined,
    dispatch: async (op, body) => {
      ops.push({ op, body })
      if (op === 'task.create') {
        seq += 1
        const chatId = `rem00000000${seq}`.slice(0, 12)
        const b = body as { projectPath: string; engine: 'agy' | 'codex' | 'dsh'; branch?: string }
        const now = new Date().toISOString()
        const meta: ChatMeta = {
          chatId,
          engine: b.engine,
          cwd: b.projectPath,
          projectPath: b.projectPath,
          kind: 'task',
          mode: 'default',
          title: '远端测试任务',
          worktree: {
            path: join(b.projectPath, '.wt'),
            branch: b.branch ?? `task/${chatId}`,
            baseBranch: 'main',
            managed: true,
          },
          createdAt: now,
          updatedAt: now,
          configRev: 1,
          baseSeq: 0,
          hostInstances: [],
          pendingNativeConfirms: [],
        }
        await writeChatMeta(root, meta)
        return { chatId, worktree: meta.worktree }
      }
      if (op === 'task.archive') {
        const { chatId } = body as { chatId: string }
        const existing = await readChatMeta(root, chatId)
        if (existing !== null) {
          await writeChatMeta(root, { ...existing, archived: true, closedAt: new Date().toISOString() })
        }
        return { archived: true }
      }
      return { ok: true }
    },
  }
}

function createInMemoryPeerPool(input: {
  selfDeviceId: string
  selfRole: PeerEffectiveRole
  peers: Map<
    string,
    {
      summary: DeviceSummary
      manager: HostAgentManager
      features?: BrokerFeature[]
    }
  >
}): {
  pool: HostRemotePeerPool
  hub: PeerPoolEventHub
  keepAlives: Set<string>
  setPeerOnline: (deviceId: string, online: boolean) => void
} {
  const hub = new PeerPoolEventHub()
  const keepAlives = new Set<string>()
  const onlineMap = new Map<string, boolean>()
  for (const id of input.peers.keys()) onlineMap.set(id, true)

  const pool: HostRemotePeerPool = {
    listSummaries: () =>
      [...input.peers.entries()].map(([id, p]) => ({
        ...p.summary,
        status: onlineMap.get(id) === true ? 'online' : 'offline',
      })),
    getSummary: id => {
      const p = input.peers.get(id)
      if (p === undefined) return undefined
      return { ...p.summary, status: onlineMap.get(id) === true ? 'online' : 'offline' }
    },
    isOnline: id => onlineMap.get(id) === true,
    hasFeature: (id, feature) => {
      const p = input.peers.get(id)
      if (p === undefined || onlineMap.get(id) !== true) return false
      return (p.features ?? [...BROKER_FEATURES]).includes(feature)
    },
    ensureConnected: async id => onlineMap.get(id) === true,
    request: async <T extends BrokerReqOp>(
      deviceId: string,
      op: T,
      body: BrokerReqBody<T>,
    ): Promise<BrokerResBody<T>> => {
      const p = input.peers.get(deviceId)
      if (p === undefined || onlineMap.get(deviceId) !== true) {
        throw new Error(`peer ${deviceId} offline`)
      }
      const res = await p.manager.dispatch(op, body as Record<string, unknown>, {
        peer: { deviceId: input.selfDeviceId, role: input.selfRole, isLocal: false },
        negotiated: p.features ?? [...BROKER_FEATURES],
      })
      return res as BrokerResBody<T>
    },
    addEventListener: (listener: PeerPoolEventListener) => hub.add(listener),
    acquireKeepAlive: reason => {
      keepAlives.add(reason)
    },
    releaseKeepAlive: reason => {
      keepAlives.delete(reason)
    },
  }

  return {
    pool,
    hub,
    keepAlives,
    setPeerOnline: (deviceId, online) => {
      onlineMap.set(deviceId, online)
      if (online) hub.emit('onPeerConnected', deviceId)
      else hub.emit('onPeerDisconnected', deviceId, 1)
    },
  }
}

describe('HostAgent cross-device orchestration (hostAgent.remote.v1)', () => {
  it('supports list_devices, list_projects, remote create_task with Owner Binding, confirmation state, and event relay', async () => {
    const rootA = makeRoot('starhive-ha-node-a-')
    const rootB = makeRoot('starhive-ha-node-b-')
    const opsB: Array<{ op: string; body: unknown }> = []
    const chatB = makeFakeChat(rootB, opsB)

    let nodeAInboundOnline = true
    const nodeBTurns: Array<{ origin: string; payload: string }> = []
    const managerB = new HostAgentManager({
      brokerRoot: rootB,
      hostname: 'VM-0-5-ubuntu',
      getChat: () => chatB,
      listManagedProjects: () => ['/srv/api'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      eventCoalesceWindowMs: 10,
      logger: silentLogger,
      remote: {
        selfDeviceId: 'dev-b',
        getSelfHostname: () => 'VM-0-5-ubuntu',
        hasInboundPeer: id => id === 'dev-a' && nodeAInboundOnline,
        ownerOfflineGraceMs: 50,
      },
      streamImpl: async (_route, req): Promise<LlmStreamResponse> => {
        const last = req.messages[req.messages.length - 1]
        nodeBTurns.push({
          origin: 'turn',
          payload: last?.role === 'user' ? last.content : '',
        })
        return {
          text: 'NODE_B_REPLIED',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 10, outputTokens: 5 },
        }
      },
    })

    const peerMap = new Map([
      [
        'dev-b',
        {
          summary: {
            deviceId: 'dev-b',
            hostname: 'VM-0-5-ubuntu',
            os: 'linux',
            arch: 'x64',
            version: '0.35.0',
            status: 'online' as const,
            lastSeenAt: new Date().toISOString(),
          },
          manager: managerB,
        },
      ],
    ])
    const wiredPool = createInMemoryPeerPool({
      selfDeviceId: 'dev-a',
      selfRole: 'root',
      peers: peerMap,
    })

    const nodeATurns: Array<{ text: string; prompt: string }> = []
    let callStep = 0
    const managerA = new HostAgentManager({
      brokerRoot: rootA,
      hostname: 'MacBook-Pro',
      getChat: () => null,
      listManagedProjects: () => ['/local/web'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      eventCoalesceWindowMs: 10,
      logger: silentLogger,
      remote: {
        selfDeviceId: 'dev-a',
        getSelfHostname: () => 'MacBook-Pro',
        getSelfRole: () => 'root',
        getPeerRole: () => 'member',
        getPeerPool: () => wiredPool.pool,
      },
      streamImpl: async (_route, req: LlmStreamRequest): Promise<LlmStreamResponse> => {
        callStep += 1
        const tail = req.messages[req.messages.length - 1]
        const tailText = tail?.role === 'user' ? tail.content : ''
        if (callStep === 1) {
          return {
            text: '',
            toolCalls: [
              {
                callId: 'c-dev',
                name: 'list_devices',
                input: {},
                rawInputJson: '{}',
              },
              {
                callId: 'c-proj',
                name: 'list_projects',
                input: { deviceId: 'dev-b' },
                rawInputJson: '{"deviceId":"dev-b"}',
              },
              {
                callId: 'c-create',
                name: 'create_task',
                input: {
                  deviceId: 'dev-b',
                  projectPath: '/srv/api',
                  title: '修复跨设备鉴权',
                  prompt: '补齐单测并验证',
                  engine: 'agy',
                  idempotencyKey: 'idem-001',
                },
                rawInputJson: '{}',
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 30, outputTokens: 20 },
          }
        }
        if (callStep === 2) {
          const toolResults = req.messages[req.messages.length - 1]
          const createOut =
            toolResults?.role === 'user_tool_results'
              ? toolResults.results.find(r => r.name === 'create_task')?.content ?? ''
              : ''
          const parsed = JSON.parse(createOut) as { chatId: string }
          return {
            text: '',
            toolCalls: [
              {
                callId: 'c-conf',
                name: 'set_task_confirmation_state',
                input: {
                  deviceId: 'dev-b',
                  chatId: parsed.chatId,
                  state: 'awaiting_confirmation',
                  category: 'review_result',
                  summary: '等待用户验收接口变更',
                },
                rawInputJson: '{}',
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 20, outputTokens: 10 },
          }
        }
        nodeATurns.push({ text: 'DONE', prompt: tailText })
        return {
          text: '已在 VM-0-5-ubuntu 派发任务并设为待验收',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 20, outputTokens: 15 },
        }
      },
    })

    const res = await managerA.sendUserMessageAndWait(
      { kind: 'device' },
      '在 VM-0-5-ubuntu 的 /srv/api 上创建任务修复鉴权',
    )
    expect(res.ok).toBe(true)

    // 1. 验证目标节点 meta 原子写入了不可伪造的 orchestrator，且待确认状态已落盘
    const createdChatId = 'rem000000001'
    const metaB = await readChatMeta(rootB, createdChatId)
    expect(metaB?.orchestrator?.deviceId).toBe('dev-a')
    expect(metaB?.orchestrator?.hostname).toBe('MacBook-Pro')
    expect(managerB.confirmations.getByChatId(createdChatId)?.state).toBe('pending')

    // 2. 验证发起方追踪账本生效且持有 keep-alive，状态板融合了集群设备、远端任务与远端待确认
    expect(wiredPool.keepAlives.has('host-remote-tracker')).toBe(true)
    const agentA = await managerA.getAgent({ kind: 'device' })
    expect(agentA.board.clusterDevices?.some(d => d.deviceId === 'dev-b')).toBe(true)
    const remoteDigest = agentA.board.activeTasks.find(t => t.chatId === createdChatId)
    expect(remoteDigest?.isRemote).toBe(true)
    expect(remoteDigest?.deviceId).toBe('dev-b')
    expect(remoteDigest?.deviceHostname).toBe('VM-0-5-ubuntu')
    const remoteConf = agentA.board.pendingTaskConfirmations?.find(
      c => c.taskRef.chatId === createdChatId,
    )
    expect(remoteConf?.state).toBe('pending')
    expect(remoteConf?.taskRef.deviceId).toBe('dev-b')
    expect(remoteConf?.taskRef.deviceHostname).toBe('VM-0-5-ubuntu')

    // 3. Owner Binding：远端任务触发 question_req 时，Node B 本地 Host 抑制 LLM 唤醒，仅 Node A 自动唤醒
    const questionEvent: BrokerEvtBody<'chat.event'> = {
      chatId: createdChatId,
      seq: 5,
      event: {
        type: 'question_req',
        requestId: 'q-99',
        ownerRef: 'main',
        questions: [
          {
            key: 'mode',
            question: '是否开启严格校验？',
            multiSelect: false,
            allowOther: true,
            required: true,
            options: [{ label: '是', value: 'yes' }],
          },
        ],
      },
    }
    managerB.onChatEvent(questionEvent)
    wiredPool.hub.emit('onChatEvent', 'dev-b', questionEvent)
    await vi.waitFor(
      () => {
        expect(
          nodeATurns.some(t => t.prompt.includes('VM-0-5-ubuntu') && t.prompt.includes('q-99')),
        ).toBe(true)
      },
      { timeout: 2_000, interval: 10 },
    )
    expect(nodeBTurns.length).toBe(0)

    // 4. 后台 event Turn 严禁 force=true 强制归档远端任务（即使由 Owner 发起亦硬拒绝）
    await expect(
      managerB.remote.rpcHandler.dispatch(
        'hostAgent.remote.taskArchive',
        { chatId: createdChatId, force: true, origin: 'event' },
        { peer: { deviceId: 'dev-a', role: 'root', isLocal: false }, negotiated: BROKER_FEATURES },
      ),
    ).rejects.toThrow(/不允许强制归档远端任务/)

    // 本机内部直接误用 force=true + origin='event' 仍受 OWNED_BY_REMOTE_HOST 兜底拦截
    const directForceArchive = await managerB.getTaskBridge().archiveTask(
      createdChatId,
      { kind: 'device' },
      true,
      'event',
    )
    expect(directForceArchive.ok).toBe(false)
    expect(directForceArchive.reason).toMatch(/OWNED_BY_REMOTE_HOST/)

    // 5. Owner 离线超时后，目标节点对阻塞事件自动降级接管唤醒
    managerA.stop()
    nodeAInboundOnline = false
    await new Promise(resolve => setTimeout(resolve, 80))
    const errorEvent: BrokerEvtBody<'chat.event'> = {
      chatId: createdChatId,
      seq: 6,
      event: { type: 'error', kind: 'engine', message: '构建失败' },
    }
    managerB.onChatEvent(errorEvent)
    await vi.waitFor(
      () => {
        expect(nodeBTurns.length).toBe(1)
      },
      { timeout: 2_000, interval: 10 },
    )
    expect(nodeBTurns[0]!.payload).toContain('降级接管提醒')

    // 6. 满足合并门禁的安全归档（force=false, origin='event'）：Owner 与受信任节点均可安全回收，不再误报 OWNED_BY_REMOTE_HOST
    const ownerSafeArchive = await managerB.remote.rpcHandler.dispatch(
      'hostAgent.remote.taskArchive',
      { chatId: createdChatId, force: false, origin: 'event', callerBotId: 'bot:scn_ops' },
      { peer: { deviceId: 'dev-a', role: 'root', isLocal: false }, negotiated: BROKER_FEATURES },
    )
    expect((ownerSafeArchive as { ok: boolean; reason?: string }).ok).toBe(true)

    const peerSafeArchive = await managerB.remote.rpcHandler.dispatch(
      'hostAgent.remote.taskArchive',
      { chatId: createdChatId, force: false, origin: 'event' },
      { peer: { deviceId: 'dev-c', role: 'member', isLocal: false }, negotiated: BROKER_FEATURES },
    )
    expect((peerSafeArchive as { ok: boolean; reason?: string }).ok).toBe(true)

    managerB.stop()
  })

  it('enforces untrusted read/write isolation and remote delegation cycle/depth limits', async () => {
    const rootB = makeRoot('starhive-ha-sec-b-')
    const opsB: Array<{ op: string; body: unknown }> = []
    const chatB = makeFakeChat(rootB, opsB)
    const delegatedRequests: LlmStreamRequest[] = []
    const managerB = new HostAgentManager({
      brokerRoot: rootB,
      hostname: 'Node-B',
      getChat: () => chatB,
      listManagedProjects: () => ['/srv/app'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      logger: silentLogger,
      remote: {
        selfDeviceId: 'dev-b',
        getSelfHostname: () => 'Node-B',
        isAuthorizedBotCaller: () => true,
      },
      streamImpl: async (_route, req) => {
        delegatedRequests.push(req)
        return {
          text: 'DELEGATED_OK',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 10, outputTokens: 5 },
        }
      },
    })

    // revoked 禁止任意读/写操作
    await expect(
      managerB.dispatch(
        'hostAgent.remote.board',
        {},
        { peer: { deviceId: 'dev-revoked', role: 'revoked', isLocal: false }, negotiated: BROKER_FEATURES },
      ),
    ).rejects.toThrow(/已吊销|未授权/)

    await expect(
      managerB.dispatch(
        'hostAgent.remote.taskCreate',
        { projectPath: '/srv/app', title: 't', prompt: 'p' },
        { peer: { deviceId: 'dev-revoked', role: 'revoked', isLocal: false }, negotiated: BROKER_FEATURES },
      ),
    ).rejects.toThrow(/已吊销|未授权/)

    // 活跃 member 平权放行 board 读取
    await expect(
      managerB.dispatch(
        'hostAgent.remote.board',
        {},
        { peer: { deviceId: 'dev-member', role: 'member', isLocal: false }, negotiated: BROKER_FEATURES },
      ),
    ).resolves.toMatchObject({ deviceId: 'dev-b' })

    // 未托管项目白名单硬拦截
    await expect(
      managerB.dispatch(
        'hostAgent.remote.taskCreate',
        { projectPath: '/etc', title: 'bad', prompt: 'bad' },
        { peer: { deviceId: 'dev-a', role: 'root', isLocal: false }, negotiated: BROKER_FEATURES },
      ),
    ).rejects.toThrow(/托管项目白名单/)

    managerB.stop()
  })

  it('parses and forwards sourceTrust/taintSources across hostAgent.remote.taskCreate and triggers untrusted fence', async () => {
    const rootB = makeRoot('starhive-ha-taint-b-')
    const opsB: Array<{ op: string; body: unknown }> = []
    const chatB = makeFakeChat(rootB, opsB)
    const managerB = new HostAgentManager({
      brokerRoot: rootB,
      hostname: 'Node-B',
      getChat: () => chatB,
      listManagedProjects: () => ['/srv/app'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      logger: silentLogger,
      remote: {
        selfDeviceId: 'dev-b',
        getSelfHostname: () => 'Node-B',
      },
      streamImpl: async () => ({
        text: 'OK',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1 },
      }),
    })

    const createSpy = vi.spyOn(managerB.getTaskBridge(), 'createTask')

    // 1. untrusted + taintSources 经 parseBrokerFrame -> HostRemoteRpcHandler -> taskBridge.createTask -> task.create 全链路闭环
    const untrustedFrame = parseBrokerFrame(
      JSON.stringify({
        t: 'req',
        id: 'rem-taint-1',
        op: 'hostAgent.remote.taskCreate',
        body: {
          projectPath: '/srv/app',
          title: '外部 Webhook 告警分析',
          prompt: '请分析外部告警',
          workspaceMode: 'worktree',
          taskIntent: 'execute',
          sourceTrust: 'untrusted',
          taintSources: ['webhook'],
        },
      }),
    )
    expect(untrustedFrame.ok).toBe(true)
    if (!untrustedFrame.ok || untrustedFrame.frame.t !== 'req') {
      throw new Error('expected valid hostAgent.remote.taskCreate frame')
    }

    await managerB.remote.rpcHandler.dispatch(
      untrustedFrame.frame.op,
      untrustedFrame.frame.body as Record<string, unknown>,
      { peer: { deviceId: 'dev-a', role: 'root', isLocal: false }, negotiated: BROKER_FEATURES },
    )

    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: '/srv/app',
        sourceTrust: 'untrusted',
        taintSources: ['webhook'],
      }),
    )

    const untrustedTaskCreateCall = opsB.find(o => o.op === 'task.create')
    expect(untrustedTaskCreateCall).toBeDefined()
    const parsedUntrustedBody = taskCreateBodySchema.parse(untrustedTaskCreateCall!.body)
    expect(parsedUntrustedBody.sourceTrust).toBe('untrusted')
    expect(parsedUntrustedBody.taintSources).toEqual(['webhook'])

    const untrustedGov = resolveTaskCreateGovernance(parsedUntrustedBody)
    expect(untrustedGov.isTainted).toBe(true)
    expect(untrustedGov.effectiveIntent).toBe('plan')
    expect(untrustedGov.effectiveReadonly).toBe(true)
    expect(untrustedGov.requestedMode).toBe('inplace')
    expect(untrustedGov.triggerOrigin).toBe('external')
    expect(untrustedGov.allowAutoMergeLocal).toBe(false)
    expect(untrustedGov.governanceMeta.sourceTrust).toBe('untrusted')
    expect(untrustedGov.governanceMeta.taintSources).toEqual(['webhook'])

    // 2. trusted 来源正常透传且不误触发 untrusted 围栏
    const trustedFrame = parseBrokerFrame(
      JSON.stringify({
        t: 'req',
        id: 'rem-taint-2',
        op: 'hostAgent.remote.taskCreate',
        body: {
          projectPath: '/srv/app',
          title: '受信任巡检修复',
          prompt: '执行修复',
          workspaceMode: 'worktree',
          taskIntent: 'execute',
          sourceTrust: 'trusted',
        },
      }),
    )
    expect(trustedFrame.ok).toBe(true)
    if (!trustedFrame.ok || trustedFrame.frame.t !== 'req') {
      throw new Error('expected valid trusted hostAgent.remote.taskCreate frame')
    }

    await managerB.remote.rpcHandler.dispatch(
      trustedFrame.frame.op,
      trustedFrame.frame.body as Record<string, unknown>,
      { peer: { deviceId: 'dev-a', role: 'root', isLocal: false }, negotiated: BROKER_FEATURES },
    )

    const taskCreateCalls = opsB.filter(o => o.op === 'task.create')
    expect(taskCreateCalls).toHaveLength(2)
    const parsedTrustedBody = taskCreateBodySchema.parse(taskCreateCalls[1]!.body)
    expect(parsedTrustedBody.sourceTrust).toBe('trusted')
    expect(parsedTrustedBody.taintSources).toBeUndefined()

    const trustedGov = resolveTaskCreateGovernance(parsedTrustedBody)
    expect(trustedGov.isTainted).toBe(false)
    expect(trustedGov.effectiveIntent).toBe('execute')
    expect(trustedGov.effectiveReadonly).toBe(false)
    expect(trustedGov.requestedMode).toBe('worktree')

    managerB.stop()
  })

  it('prevents remote Scenario Bot failover takeover, avoids writing suppressedOnly events to transcript, and drops non-owned local events', async () => {
    // 1. HostOwnerGuard：归属远端 Scenario Bot 的任务即使 Owner 离线超时，也绝不触发本机降级接管唤醒
    const guard = new HostOwnerGuard({
      selfDeviceId: 'dev-local',
      hasActivePeer: () => false,
      graceMs: 1_000,
      now: () => new Date('2026-12-28T10:10:00.000Z'),
    })
    const remoteBotOrch = {
      deviceId: 'dev-remote',
      hostId: 'bot:scn_personal_assistant',
      botId: 'bot:scn_personal_assistant',
      botName: 'Personal Assistant',
      boundAt: '2026-12-28T10:00:00.000Z',
    }
    for (const source of ['task.error', 'task.decision_needed', 'task.delivery_paused', 'task.stalled'] as const) {
      expect(guard.shouldSuppressLocalWakeup(remoteBotOrch, source)).toEqual({
        suppress: true,
        failoverTakeover: false,
      })
    }

    // 2. processDeviceEventBatch(suppressedOnly = true)：仅刷新状态板与摘要，不落盘 system_event 且不广播 entry_appended
    const emitted: HostAgentStreamEvent[] = []
    const appendTranscriptEntry = vi.fn()
    const runEventTurn = vi.fn(async () => undefined)
    const emptyBoard = {
      scope: { kind: 'device' as const },
      activeTasks: [],
      pendingDecisions: [],
      pendingProposalsCount: 0,
      enabledCronsCount: 0,
      updatedAt: '2026-12-28T10:10:00.000Z',
    }
    const outcome = await processDeviceEventBatch(
      {
        store: { appendTranscriptEntry } as never,
        confirmations: {} as never,
        taskBridge: { invalidateStateBoardCache: vi.fn(), buildStateBoard: async () => emptyBoard } as never,
        resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
        now: () => new Date('2026-12-28T10:10:00.000Z'),
        emit: (_id, _scope, ev) => emitted.push(ev),
        buildSummary: async () => ({
          hostId: 'device:self',
          scope: { kind: 'device' },
          title: 'Starhive',
          modelSelection: {},
          turnState: 'idle',
          activeTasksCount: 0,
          runningTasksCount: 0,
          pendingDecisionsCount: 0,
          unconfirmedTasksCount: 0,
          enabledCronsCount: 0,
          singleHostMode: true,
          compression: {
            estimatedTokens: 0,
            softBudgetTokens: 10_000,
            hardBudgetTokens: 20_000,
            compressedSpans: 0,
            prunedToolResults: 0,
            archiveDigestCount: 0,
            memoryBytes: 0,
          },
          lastSeq: 0,
          updatedAt: '2026-12-28T10:10:00.000Z',
        }),
        ensureMeta: () => ({ hostId: 'device:self', scope: { kind: 'device' }, title: 'Starhive', lastSeq: 0, updatedAt: '2026-12-28T10:10:00.000Z', compression: { totalTokens: 0, memoryBytes: 0, summaryCount: 0 } }) as never,
        addPendingSeq: vi.fn(),
        runEventTurn,
      },
      {
        hostId: 'device:self',
        scope: { kind: 'device' },
        events: [{
          scope: { kind: 'device' },
          source: 'task.completed',
          summary: '远端 Scenario Bot 任务完成',
          chatId: 'rem-pa-1',
          orchestrator: remoteBotOrch,
          at: '2026-12-28T10:10:00.000Z',
        }],
      },
      true,
    )
    expect(outcome).toEqual({ wokeTurn: false, autoArchivedCount: 0 })
    expect(appendTranscriptEntry).not.toHaveBeenCalled()
    expect(runEventTurn).not.toHaveBeenCalled()
    expect(emitted.map(e => e.type)).toEqual(['state_board', 'summary_updated'])

    // 3. HostAgentManager 防御性归属双保险：bot:starhive 即使被直接投递活跃 Scenario Bot 的本地事件也会静默丢弃
    const root = makeRoot('starhive-ha-guard-')
    const ops: Array<{ op: string; body: unknown }> = []
    const chat = makeFakeChat(root, ops)
    const starhiveEvents: HostAgentStreamEvent[] = []
    let llmCalls = 0
    const starhiveMgr = new HostAgentManager({
      brokerRoot: root,
      hostname: 'Node-Local',
      getChat: () => chat,
      listManagedProjects: () => ['/srv/app'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: body => { starhiveEvents.push(body.event); return true },
      eventCoalesceWindowMs: 5,
      botContext: {
        id: STARHIVE_BOT_ID,
        kind: 'starhive',
        name: 'Starhive',
        description: 'main',
        personaPrompt: 'main',
        hostDeviceId: 'dev-local',
      },
      listActiveScenarioBotIds: () => new Set(['bot:scn_personal_assistant']),
      remote: { selfDeviceId: 'dev-local', getSelfHostname: () => 'Node-Local' },
      streamImpl: async () => {
        llmCalls += 1
        return { text: 'OK', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
      },
    })
    try {
      await writeChatMeta(root, {
        chatId: 'pa-local-1',
        engine: 'agy',
        cwd: '/srv/app',
        projectPath: '/srv/app',
        kind: 'task',
        mode: 'default',
        title: 'PA Task',
        orchestrator: remoteBotOrch,
        createdAt: '2026-12-28T10:00:00.000Z',
        updatedAt: '2026-12-28T10:00:00.000Z',
        configRev: 1,
        baseSeq: 0,
        hostInstances: [],
        pendingNativeConfirms: [],
      })
      starhiveMgr.onChatEvent({ chatId: 'pa-local-1', seq: 1, event: { type: 'turn_state', state: 'idle' } })
      await new Promise(r => setTimeout(r, 80))
      expect(llmCalls).toBe(0)
      expect(starhiveEvents.filter(e => e.type === 'entry_appended')).toHaveLength(0)
      expect(starhiveMgr.store.readAllTranscript('device:self')).toHaveLength(0)
    } finally {
      starhiveMgr.stop()
    }
  })
})
