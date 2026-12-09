import { describe, expect, it } from 'vitest'

import {
  BROKER_FEATURES,
  HANDSHAKE_ONLY_FEATURES,
  HOST_AGENT_REMOTE_V1_OPS,
  HOST_AGENT_V1_OPS,
  brokerOps,
  cronJobUpsertInputSchema,
  hasHostAgentProjectVcsV1,
  hasHostAgentRemoteV1,
  hasHostAgentRetryV1,
  hasHostAgentV1,
  hasHostAgentV2,
  hostAgentScopeSchema,
  hostAgentTaskDigestSchema,
  hostProposalSchema,
  isHostAgentRemoteOp,
  isHostAgentRemoteWriteOp,
  isHostAgentV1OnlyOp,
  parseBrokerFrame,
  parseBrokerResponse,
  parseUiFrame,
  parseUiResponse,
  presenceSafeFeatures,
  projectHostAgentEventWithoutProjectVcsV1,
  projectHostAgentEventWithoutRemoteV1,
  projectHostAgentEventWithoutV2,
  projectHostAgentRpcResultWithoutProjectVcsV1,
  projectHostAgentRpcResultWithoutRemoteV1,
  projectHostAgentRpcResultWithoutV2,
  projectHostAgentStateBoardWithoutProjectVcsV1,
  projectHostAgentStateBoardWithoutRemoteV1,
  projectHostAgentStateBoardWithoutV2,
  projectHostAgentTaskDigestWithoutV2,
  projectLegacyUiEventBody,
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

  it('P3-1: projectLegacyUiEventBody drops hostAgent.event for unnegotiated legacy clients', () => {
    expect(
      projectLegacyUiEventBody('hostAgent.event', {
        deviceId: 'dev-1',
        hostId: 'device:self',
        scope: { kind: 'device' },
        event: { type: 'text_delta', delta: 'hello' },
      }),
    ).toBeUndefined()
  })

  it('validates hostAgent.send image attachments, reasoning_delta, and summary previewText', () => {
    // 1. 纯图片（空文案）允许发送
    const imageOnlyBroker = parseBrokerFrame(
      JSON.stringify({
        t: 'req',
        id: 'req-img-1',
        op: 'hostAgent.send',
        body: {
          scope: { kind: 'project', projectPath: '/workspace/demo' },
          text: '',
          attachments: [
            {
              kind: 'image',
              path: '/tmp/shot.png',
              mimeType: 'image/png',
            },
          ],
        },
      }),
    )
    expect(imageOnlyBroker.ok).toBe(true)

    const imageOnlyUi = parseUiFrame(
      JSON.stringify({
        t: 'req',
        id: 'req-img-2',
        op: 'hostAgent.send',
        body: {
          deviceId: 'dev-1',
          scope: { kind: 'device' },
          text: '   ',
          attachments: [
            {
              kind: 'image',
              path: '/tmp/shot.png',
              mimeType: 'image/png',
            },
          ],
        },
      }),
    )
    expect(imageOnlyUi.ok).toBe(true)

    // 2. 空文案且无图片拒绝
    const emptyBoth = parseBrokerFrame(
      JSON.stringify({
        t: 'req',
        id: 'req-empty',
        op: 'hostAgent.send',
        body: {
          scope: { kind: 'device' },
          text: '   ',
        },
      }),
    )
    expect(emptyBoth.ok).toBe(false)

    // 3. reasoning_delta 与 summary_updated.previewText 均合法
    const reasoningEvt = parseBrokerFrame(
      JSON.stringify({
        t: 'evt',
        op: 'hostAgent.event',
        body: {
          hostId: 'project:demo',
          scope: { kind: 'project', projectPath: '/workspace/demo' },
          event: { type: 'reasoning_delta', delta: '先排查 CI 失败原因' },
        },
      }),
    )
    expect(reasoningEvt.ok).toBe(true)

    const summaryEvt = parseBrokerFrame(
      JSON.stringify({
        t: 'evt',
        op: 'hostAgent.event',
        body: {
          hostId: 'project:demo',
          scope: { kind: 'project', projectPath: '/workspace/demo' },
          event: {
            type: 'summary_updated',
            summary: {
              hostId: 'project:demo',
              scope: { kind: 'project', projectPath: '/workspace/demo' },
              title: 'demo Host Agent',
              turnState: 'idle',
              modelSelection: {},
              lastSeq: 5,
              pendingDecisionsCount: 1,
              pendingProposalsCount: 0,
              activeTasksCount: 1,
              enabledCronsCount: 0,
              compression: {
                estimatedTokens: 0,
                softBudgetTokens: 80000,
                hardBudgetTokens: 120000,
                compressedSpans: 0,
                prunedToolResults: 0,
                archiveDigestCount: 0,
                memoryBytes: 0,
              },
              previewText: '等待你确认权限审批',
              updatedAt: '2026-12-03T10:00:00.000Z',
            },
          },
        },
      }),
    )
    expect(summaryEvt.ok).toBe(true)
  })

  it('registers hostAgent.v2 and strips v2 digest fields for legacy v1 peers', () => {
    expect(BROKER_FEATURES).toContain('hostAgent.v2')
    expect(hasHostAgentV2(['hostAgent.v2'])).toBe(false)
    expect(hasHostAgentV2(['chat.v3', 'tasks.v1', 'hostAgent.v1'])).toBe(false)
    expect(hasHostAgentV2(['chat.v3', 'tasks.v1', 'hostAgent.v1', 'hostAgent.v2'])).toBe(true)

    const digestV2 = hostAgentTaskDigestSchema.parse({
      chatId: 'task-1',
      title: '自动合并与子任务',
      engine: 'claude',
      projectPath: '/workspace/demo',
      turnState: 'idle',
      runningSubagents: 2,
      runningBgTasks: 1,
      prNumber: 88,
      prState: 'open',
      prDraft: false,
      ciState: 'running',
      deliveryPhase: 'watching',
      autoMerge: true,
      autoMergeLocal: true,
      autoMergeLocalStrategy: 'squash',
      updatedAt: '2026-12-04T06:00:00.000Z',
    })
    expect(digestV2.runningSubagents).toBe(2)
    expect(digestV2.autoMerge).toBe(true)
    expect(digestV2.autoMergeLocal).toBe(true)
    expect(digestV2.autoMergeLocalStrategy).toBe('squash')

    const strippedDigest = projectHostAgentTaskDigestWithoutV2(digestV2)
    expect('runningSubagents' in strippedDigest).toBe(false)
    expect('runningBgTasks' in strippedDigest).toBe(false)
    expect('prDraft' in strippedDigest).toBe(false)
    expect('autoMerge' in strippedDigest).toBe(false)
    expect('autoMergeLocal' in strippedDigest).toBe(false)
    expect('autoMergeLocalStrategy' in strippedDigest).toBe(false)
    expect(strippedDigest.prNumber).toBe(88)
    expect(strippedDigest.deliveryPhase).toBe('watching')
    // 无 v2 字段时原样返回避免冗余拷贝
    expect(projectHostAgentTaskDigestWithoutV2(strippedDigest)).toBe(strippedDigest)

    const board = {
      generatedAt: '2026-12-04T06:00:00.000Z',
      scope: { kind: 'device' as const },
      activeTasks: [digestV2],
      pendingDecisions: [],
      pendingProposalsCount: 0,
      enabledCronsCount: 0,
    }
    const strippedBoard = projectHostAgentStateBoardWithoutV2(board)
    expect(strippedBoard.activeTasks[0]).toEqual(strippedDigest)

    const evtBody = {
      hostId: 'device:self',
      scope: { kind: 'device' as const },
      event: { type: 'state_board' as const, board },
    }
    const strippedEvt = projectHostAgentEventWithoutV2(evtBody)
    expect(strippedEvt.event.type === 'state_board' && strippedEvt.event.board.activeTasks[0]).toEqual(
      strippedDigest,
    )

    const getRes = projectHostAgentRpcResultWithoutV2('hostAgent.get', { board, memory: '' }) as {
      board: typeof board
    }
    expect(getRes.board.activeTasks[0]).toEqual(strippedDigest)

    const subRes = projectHostAgentRpcResultWithoutV2('hostAgent.subscribe', {
      hostId: 'device:self',
      board,
      entries: [],
    }) as { board: typeof board }
    expect(subRes.board.activeTasks[0]).toEqual(strippedDigest)
  })
})

describe('hostAgent.retry.v1 protocol', () => {
  it('turn_retrying 事件与 hostAgent.retry 请求可被解析；特性依赖 hostAgent.v1', () => {
    expect(hasHostAgentRetryV1(['hostAgent.retry.v1'])).toBe(false)
    expect(hasHostAgentRetryV1(['hostAgent.v1', 'hostAgent.retry.v1'])).toBe(true)
    expect(isHostAgentV1OnlyOp('hostAgent.retry')).toBe(true)
    const evt = parseBrokerFrame(
      JSON.stringify({
        t: 'evt',
        op: 'hostAgent.event',
        body: {
          hostId: 'device',
          scope: { kind: 'device' },
          event: { type: 'turn_retrying', attempt: 1, maxRetries: 2, delayMs: 1500, message: 'HTTP 503', discardChars: 0 },
        },
      }),
    )
    expect(evt.ok).toBe(true)
    const req = parseUiFrame(
      JSON.stringify({ t: 'req', id: '1', op: 'hostAgent.retry', body: { deviceId: 'd1', scope: { kind: 'device' } } }),
    )
    expect(req.ok).toBe(true)
  })

  it('握手专用特性不写入签名 presence：旧端封闭枚举仍可解析新设备的特性集合', () => {
    const legacyEnum = new Set<string>(BROKER_FEATURES.filter(f => !HANDSHAKE_ONLY_FEATURES.includes(f)))
    const presence = presenceSafeFeatures([...BROKER_FEATURES])
    expect(presence).not.toContain('hostAgent.retry.v1')
    expect(presence).not.toContain('hostAgent.v2')
    expect(presence).not.toContain('hostAgent.remote.v1')
    expect(presence.every(feature => legacyEnum.has(feature))).toBe(true)
  })
})

describe('hostAgent.remote.v1 protocol', () => {
  it('registers hostAgent.remote.v1 ops and enforces read/write separation helpers', () => {
    expect(BROKER_FEATURES).toContain('hostAgent.remote.v1')
    expect(hasHostAgentRemoteV1(['hostAgent.remote.v1'])).toBe(false)
    expect(hasHostAgentRemoteV1(['chat.v3', 'tasks.v1', 'hostAgent.v1', 'hostAgent.remote.v1'])).toBe(true)
    for (const op of HOST_AGENT_REMOTE_V1_OPS) {
      expect(isHostAgentRemoteOp(op)).toBe(true)
      expect(brokerOps[op].direction).toBe('gateway->broker')
    }
    expect(isHostAgentRemoteWriteOp('hostAgent.remote.board')).toBe(false)
    expect(isHostAgentRemoteWriteOp('hostAgent.remote.taskDetail')).toBe(false)
    expect(isHostAgentRemoteWriteOp('hostAgent.remote.taskCreate')).toBe(true)
    expect(isHostAgentRemoteWriteOp('hostAgent.remote.delegate')).toBe(true)

    const createFrame = parseBrokerFrame(
      JSON.stringify({
        t: 'req',
        id: 'rem-1',
        op: 'hostAgent.remote.taskCreate',
        body: {
          projectPath: '/workspace/api',
          title: '跨设备修复',
          prompt: '修复健康检查',
          idempotencyKey: 'idem-1',
        },
      }),
    )
    expect(createFrame.ok).toBe(true)
  })

  it('strips remote fields from state board for peers without hostAgent.remote.v1', () => {
    const board = {
      generatedAt: '2026-12-04T06:00:00.000Z',
      scope: { kind: 'device' as const },
      activeTasks: [
        {
          chatId: 'rem-t1',
          title: '远端任务',
          engine: 'claude' as const,
          projectPath: '/workspace/api',
          turnState: 'running',
          deviceId: 'dev-b',
          deviceHostname: 'VM-0-5-ubuntu',
          isRemote: true,
          orchestrator: {
            deviceId: 'dev-a',
            hostId: 'device:self',
            hostname: 'macbook-pro',
            boundAt: '2026-12-04T05:59:00.000Z',
          },
          updatedAt: '2026-12-04T06:00:00.000Z',
        },
      ],
      pendingDecisions: [
        {
          chatId: 'rem-t1',
          taskTitle: '远端任务',
          projectPath: '/workspace/api',
          kind: 'approval' as const,
          requestId: 'abcd1234-1',
          summary: '允许执行命令',
          deviceId: 'dev-b',
          deviceHostname: 'VM-0-5-ubuntu',
          isRemote: true,
          createdAt: '2026-12-04T06:00:00.000Z',
        },
      ],
      pendingProposalsCount: 0,
      enabledCronsCount: 0,
      clusterDevices: [
        {
          deviceId: 'dev-b',
          hostname: 'VM-0-5-ubuntu',
          isSelf: false,
          online: true,
          role: 'trusted' as const,
          supportsRemoteHost: true,
          canDispatch: true,
          managedProjectsCount: 1,
          activeTasksCount: 1,
          blockedDecisionsCount: 1,
        },
      ],
    }
    const stripped = projectHostAgentStateBoardWithoutRemoteV1(board)
    expect('clusterDevices' in stripped).toBe(false)
    expect('deviceId' in stripped.activeTasks[0]!).toBe(false)
    expect('orchestrator' in stripped.activeTasks[0]!).toBe(false)
    expect('deviceId' in stripped.pendingDecisions[0]!).toBe(false)

    const evtRes = projectHostAgentEventWithoutRemoteV1({
      hostId: 'device:self',
      scope: { kind: 'device' },
      event: { type: 'state_board', board },
    })
    expect(evtRes.event.type === 'state_board' && 'clusterDevices' in evtRes.event.board).toBe(false)

    const rpcRes = projectHostAgentRpcResultWithoutRemoteV1('hostAgent.get', {
      board,
      memory: '',
    }) as { board: typeof board }
    expect('clusterDevices' in rpcRes.board).toBe(false)
  })
})

describe('hostAgent.projectVcs.v1 & forward compatibility', () => {
  it('registers hostAgent.projectVcs.v1 as handshake-only and strips projectVcs fields for legacy 0.62.2 peers', () => {
    expect(BROKER_FEATURES).toContain('hostAgent.projectVcs.v1')
    expect(HANDSHAKE_ONLY_FEATURES).toContain('hostAgent.projectVcs.v1')
    expect(presenceSafeFeatures([...BROKER_FEATURES])).not.toContain('hostAgent.projectVcs.v1')
    expect(hasHostAgentProjectVcsV1(['hostAgent.projectVcs.v1'])).toBe(false)
    expect(
      hasHostAgentProjectVcsV1(['chat.v3', 'tasks.v1', 'hostAgent.v1', 'hostAgent.v2']),
    ).toBe(false)
    expect(
      hasHostAgentProjectVcsV1(['chat.v3', 'tasks.v1', 'hostAgent.v1', 'hostAgent.projectVcs.v1']),
    ).toBe(true)

    const board = {
      generatedAt: '2026-12-09T03:00:00.000Z',
      scope: { kind: 'device' as const },
      activeTasks: [
        {
          chatId: 't-1',
          title: 'v2 task',
          engine: 'claude' as const,
          projectPath: '/workspace/demo',
          turnState: 'idle',
          autoMerge: true,
          updatedAt: '2026-12-09T03:00:00.000Z',
        },
      ],
      pendingDecisions: [],
      pendingProposalsCount: 0,
      enabledCronsCount: 0,
      projectOverviews: [
        {
          projectPath: '/workspace/demo',
          hostId: 'project:/workspace/demo',
          activeTasks: 1,
          blockedDecisions: 0,
          pendingProposals: 0,
          enabledCrons: 0,
          vcsKind: 'git-remote' as const,
          remoteProvider: 'github' as const,
          remoteRepo: 'org/demo',
          scmBound: true,
        },
      ],
    }

    const strippedBoard = projectHostAgentStateBoardWithoutProjectVcsV1(board)
    expect(strippedBoard.activeTasks[0]?.autoMerge).toBe(true)
    const strippedProj = strippedBoard.projectOverviews?.[0]
    expect(strippedProj).toBeDefined()
    expect('vcsKind' in strippedProj!).toBe(false)
    expect('remoteProvider' in strippedProj!).toBe(false)
    expect('remoteRepo' in strippedProj!).toBe(false)
    expect('scmBound' in strippedProj!).toBe(false)
    expect(projectHostAgentStateBoardWithoutProjectVcsV1(strippedBoard)).toBe(strippedBoard)

    for (const op of ['hostAgent.get', 'hostAgent.subscribe', 'hostAgent.remote.board'] as const) {
      const rpcProjected = projectHostAgentRpcResultWithoutProjectVcsV1(op, {
        board,
        managedProjects: ['/workspace/demo'],
      }) as { board: typeof board }
      expect('vcsKind' in (rpcProjected.board.projectOverviews?.[0] ?? {})).toBe(false)
      expect(rpcProjected.board.activeTasks[0]?.autoMerge).toBe(true)
    }

    const evtProjected = projectHostAgentEventWithoutProjectVcsV1({
      hostId: 'device:self',
      scope: { kind: 'device' },
      event: { type: 'state_board', board },
    })
    expect(
      evtProjected.event.type === 'state_board' &&
        'vcsKind' in (evtProjected.event.board.projectOverviews?.[0] ?? {}),
    ).toBe(false)
  })

  it('strips future unknown keys in hostAgent responses/events while keeping sensitive ScmAccountSummary strict', () => {
    const boardWithFutureField = {
      generatedAt: '2026-12-09T03:00:00.000Z',
      scope: { kind: 'device' },
      activeTasks: [],
      pendingDecisions: [],
      pendingProposalsCount: 0,
      enabledCronsCount: 0,
      projectOverviews: [
        {
          projectPath: '/workspace/demo',
          hostId: 'project:/workspace/demo',
          activeTasks: 0,
          blockedDecisions: 0,
          pendingProposals: 0,
          enabledCrons: 0,
          vcsKind: 'git-local',
          futureProjectFlag: true,
        },
      ],
      futureBoardFlag: 'v99',
    }
    const getResPayload = JSON.stringify({
      t: 'res',
      id: 1,
      ok: true,
      body: {
        summary: {
          hostId: 'device:self',
          scope: { kind: 'device' },
          title: 'Device Host',
          turnState: 'idle',
          modelSelection: {},
          activeTasksCount: 0,
          pendingDecisionsCount: 0,
          pendingProposalsCount: 0,
          enabledCronsCount: 0,
          compression: {
            estimatedTokens: 0,
            softBudgetTokens: 64_000,
            hardBudgetTokens: 128_000,
            compressedSpans: 0,
            prunedToolResults: 0,
            archiveDigestCount: 0,
            memoryBytes: 0,
          },
          lastSeq: 0,
          updatedAt: '2026-12-09T03:00:00.000Z',
        },
        board: boardWithFutureField,
        memory: '',
        models: [],
        futureTopLevel: 123,
      },
    })
    const brokerParsed = parseBrokerResponse('hostAgent.get', getResPayload)
    expect(brokerParsed.ok).toBe(true)
    if (brokerParsed.ok && brokerParsed.frame.ok) {
      expect('futureTopLevel' in brokerParsed.frame.body).toBe(false)
      expect('futureProjectFlag' in (brokerParsed.frame.body.board.projectOverviews?.[0] ?? {})).toBe(false)
    }
    const uiParsed = parseUiResponse('hostAgent.get', getResPayload)
    expect(uiParsed.ok).toBe(true)

    const remoteBoardParsed = parseBrokerResponse(
      'hostAgent.remote.board',
      JSON.stringify({
        t: 'res',
        id: 2,
        ok: true,
        body: {
          deviceId: 'dev-nas',
          hostname: 'nas',
          board: boardWithFutureField,
          managedProjects: ['/workspace/demo'],
          futureRemoteFlag: true,
        },
      }),
    )
    expect(remoteBoardParsed.ok).toBe(true)

    // 敏感响应 DTO（ScmAccountSummary）仍严格拒绝未声明字段（防止 token 泄漏）
    const leakedScmRes = parseBrokerResponse(
      'scm.accountList',
      JSON.stringify({
        t: 'res',
        id: 3,
        ok: true,
        body: {
          accounts: [
            {
              accountId: 'scm_1',
              provider: 'github',
              name: 'GH',
              host: 'github.com',
              apiBaseUrl: 'https://api.github.com',
              tokenSet: true,
              proxyMode: 'auto',
              updatedAt: '2026-12-09T03:00:00.000Z',
              token: 'ghp_secret_leaked',
            },
          ],
        },
      }),
    )
    expect(leakedScmRes.ok).toBe(false)
  })
})
