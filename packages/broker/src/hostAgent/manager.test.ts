import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { BrokerEvtBody } from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import type { ChatManager } from '../chat/manager.js'
import { HostAgentManager } from './manager.js'
import { ProposalStore } from './proposalStore.js'
import { HostTaskBridge } from './taskBridge.js'
import type { LlmStreamResponse } from './types.js'

const tempDirs: string[] = []
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-host-r3-'))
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

describe('HostAgentManager integration (Round 3)', () => {
  it('manages Project & Device scopes, creates tasks, approves/rejects proposals with dedupe, and delegates', async () => {
    const root = makeRoot()
    const dispatchedOps: Array<{ op: string; body: unknown }> = []
    const events: BrokerEvtBody<'hostAgent.event'>[] = []

    const fakeChat: ChatManager = {
      start: async () => undefined,
      stop: async () => undefined,
      onAgentConfigApplied: () => undefined,
      hasRunningChatInCheckout: async () => false,
      syncWorktreeBranch: async () => undefined,
      dispatch: async (op, body) => {
        dispatchedOps.push({ op, body })
        if (op === 'task.create') {
          return {
            chatId: `task-${dispatchedOps.length}`,
            worktree: { path: '/tmp/wt', branch: 'task/auto', baseBranch: 'main' },
          }
        }
        return { ok: true }
      },
    }

    let callCount = 0
    const manager = new HostAgentManager({
      brokerRoot: root,
      hostname: 'dev-box',
      getChat: () => fakeChat,
      listManagedProjects: () => ['/workspace/app-a', '/workspace/app-b'],
      listLlmModels: () => [
        {
          providerId: 'magpie',
          providerName: 'magpie',
          model: 'group/main',
          protocol: 'anthropic-messages',
        },
      ],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: body => {
        events.push(body)
        return true
      },
      eventCoalesceWindowMs: 20,
      streamImpl: async (_route, req): Promise<LlmStreamResponse> => {
        callCount += 1
        const lastMsg = req.messages[req.messages.length - 1]
        const text = lastMsg?.role === 'user' ? lastMsg.content : ''
        // Project host creates a task on request
        if (text.includes('新建修复任务') && req.tools.some(t => t.name === 'create_task') && callCount === 1) {
          return {
            text: '好的，马上为你创建隔离 Worktree 任务。',
            toolCalls: [
              {
                callId: 'call_create_1',
                name: 'create_task',
                input: { title: '修复缓存击穿', prompt: '加互斥锁并补单测', engine: 'claude' },
                rawInputJson: '{"title":"修复缓存击穿","prompt":"加互斥锁并补单测","engine":"claude"}',
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 300, outputTokens: 30 },
          }
        }
        // Device host delegates to Project host
        if (text.includes('帮我让 app-a 汇报') && req.tools.some(t => t.name === 'delegate_to_project_host')) {
          return {
            text: '',
            toolCalls: [
              {
                callId: 'call_del_1',
                name: 'delegate_to_project_host',
                input: { projectPath: '/workspace/app-a', instruction: '汇报最新进展' },
                rawInputJson: '{"projectPath":"/workspace/app-a","instruction":"汇报最新进展"}',
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 200, outputTokens: 25 },
          }
        }
        return {
          text: `收到处理完成（step=${callCount}）`,
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 250, outputTokens: 20 },
        }
      },
    })

    // 1. 列出 1 个 Device + 2 个 Project Host Agent
    const listed = await manager.listAgents()
    expect(listed.agents).toHaveLength(3)
    expect(listed.agents[0]?.scope.kind).toBe('device')

    // 2. 通过 Project Host Agent 创建任务
    const projectScope = { kind: 'project' as const, projectPath: '/workspace/app-a' }
    const reply = await manager.sendUserMessageAndWait(projectScope, '新建修复任务')
    expect(reply.ok).toBe(true)
    expect(reply.text).toContain('收到处理完成')
    expect(dispatchedOps.some(item => item.op === 'task.create')).toBe(true)

    // 3. Proposal 创建、永久驳回去重、确认批准派发 Worktree Task
    const p1 = manager.createProposal({
      scope: projectScope,
      title: '清理未使用的旧路由',
      category: 'refactor',
      severity: 'low',
      fingerprint: 'refactor:unused-route',
      summary: '发现 2 个废弃端点',
      context: 'packages/api/old.ts 无任何引用',
      proposedPlan: '移除 old.ts 并删除路由注册',
      affectedFiles: ['packages/api/old.ts'],
    })
    expect(p1).not.toBeNull()
    // 相同指纹 pending 去重
    expect(
      manager.createProposal({
        scope: projectScope,
        title: '重复提案',
        category: 'refactor',
        severity: 'low',
        fingerprint: 'refactor:unused-route',
        summary: 'dup',
        context: 'dup',
        proposedPlan: 'dup',
        affectedFiles: [],
      }),
    ).toBeNull()

    // 驳回并永久去重
    await manager.rejectProposal({
      scope: projectScope,
      proposalId: p1!.id,
      reason: '旧客户端还要兼容一个季度',
      dismissPermanently: true,
    })
    expect(
      manager.createProposal({
        scope: projectScope,
        title: '第二天夜间再次提出',
        category: 'refactor',
        severity: 'low',
        fingerprint: 'refactor:unused-route',
        summary: 'dup2',
        context: 'dup2',
        proposedPlan: 'dup2',
        affectedFiles: [],
      }),
    ).toBeNull()

    // 创建高优 Bug 提案并确认派发执行
    const p2 = manager.createProposal({
      scope: projectScope,
      title: '修复并发写锁丢失',
      category: 'bug',
      severity: 'high',
      fingerprint: 'bug:lock-race',
      summary: '并发写入 meta.json 存在覆盖风险',
      context: 'store.ts L88 未串行化',
      proposedPlan: '引入 KeyedLock 串行写盘',
      affectedFiles: ['src/store.ts'],
      verificationPlan: '补充并发写单测',
      suggestedEngine: 'claude',
    })
    expect(p2).not.toBeNull()
    // 并发双击 approveProposal 只允许成功派发 1 次（防 TOCTOU 双建 Worktree）
    const [rA, rB] = await Promise.allSettled([
      manager.approveProposal({
        scope: projectScope,
        proposalId: p2!.id,
        userNote: '顺便把超时日志也补上',
      }),
      manager.approveProposal({
        scope: projectScope,
        proposalId: p2!.id,
        userNote: '并发双击',
      }),
    ])
    const fulfilled = [rA, rB].filter(r => r.status === 'fulfilled')
    const rejected = [rA, rB].filter(r => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    const approved = fulfilled[0]!.value
    expect(approved.proposal.status).toBe('dispatched')
    expect(approved.taskChatId).toMatch(/^task-/)
    const createBody = dispatchedOps[dispatchedOps.length - 1]?.body as {
      initialInput?: { text?: string }
    }
    expect(createBody.initialInput?.text).toContain('顺便把超时日志也补上')

    // 4. Device Host Agent 委派给 Project Host Agent
    const devReply = await manager.sendUserMessageAndWait(
      { kind: 'device' },
      '帮我让 app-a 汇报',
    )
    expect(devReply.ok).toBe(true)
    expect(devReply.text).toContain('收到处理完成')
    expect(events.some(e => e.event.type === 'proposals_changed')).toBe(true)

    manager.stop()
  })

  it('coalesces rapid control events and blocks mutation tools during background event turns', async () => {
    const root = makeRoot()
    const eventTurnTools: string[][] = []
    let batchCount = 0

    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => ['/workspace/app-a'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      eventCoalesceWindowMs: 30,
      streamImpl: async (_route, req) => {
        batchCount += 1
        eventTurnTools.push(req.tools.map(t => t.name))
        return {
          text: '已聚合汇报 2 条事件，等待你的确认。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 150, outputTokens: 15 },
        }
      },
    })

    const scope = { kind: 'project' as const, projectPath: '/workspace/app-a' }
    manager.publishControlEvent({
      scope,
      source: 'task.ci_failed',
      summary: 'CI 失败 #1',
      dedupeKey: 'ci:1',
      at: '2026-12-02T03:00:00.000Z',
    })
    manager.publishControlEvent({
      scope,
      source: 'task.ci_failed',
      summary: 'CI 失败 #1 重复',
      dedupeKey: 'ci:1',
      at: '2026-12-02T03:00:01.000Z',
    })
    manager.publishControlEvent({
      scope,
      source: 'task.decision_needed',
      summary: '任务 A 需要你拍板',
      dedupeKey: 'dec:1',
      at: '2026-12-02T03:00:02.000Z',
    })

    await new Promise(resolve => setTimeout(resolve, 120))
    expect(batchCount).toBe(1)
    expect(eventTurnTools[0]).not.toContain('create_task')
    expect(eventTurnTools[0]).not.toContain('approve_proposal')
    expect(eventTurnTools[0]).not.toContain('answer_task_decision')

    const hist = await manager.getHistory(scope)
    expect(hist.entries.some(e => e.kind === 'system_event' && e.summary.includes('任务 A 需要你拍板'))).toBe(true)
    expect(hist.entries.some(e => e.kind === 'assistant' && e.origin === 'event')).toBe(true)
    manager.stop()
  })

  it('suppresses spurious task.completed while awaiting question and populates full multi-question decisions', async () => {
    const root = makeRoot()
    const chatId = 't5giaq458m83'
    const chatDir = join(root, 'state', 'chats', chatId)
    mkdirSync(chatDir, { recursive: true })
    writeFileSync(
      join(chatDir, 'meta.json'),
      JSON.stringify({
        chatId,
        kind: 'task',
        engine: 'agy',
        mode: 'default',
        cwd: '/workspace/app-a',
        projectPath: '/workspace/app-a',
        title: '重新设计交互原型',
        createdAt: '2026-12-03T08:00:00.000Z',
        updatedAt: '2026-12-03T08:00:00.000Z',
      }),
    )
    const questionEvent = {
      type: 'question_req' as const,
      requestId: '0tlm22rj-1',
      ownerRef: 'main',
      questions: [
        {
          key: 'pr',
          question: '是否提交当前改动并创建 PR/MR?',
          multiSelect: false,
          allowOther: true,
          required: true,
          options: [
            { label: '提交并建 PR', value: 'yes' },
            { label: '暂不提交', value: 'no' },
          ],
        },
        {
          key: 'automerge',
          question: '是否开启自动合并?',
          multiSelect: false,
          allowOther: false,
          required: true,
          options: [
            { label: '开启', value: 'on' },
            { label: '关闭', value: 'off' },
          ],
        },
      ],
    }
    writeFileSync(
      join(chatDir, 'events.jsonl'),
      `${JSON.stringify({ seq: 1, at: '2026-12-03T08:00:01.000Z', event: questionEvent })}\n`,
    )

    const bridge = new HostTaskBridge({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => ['/workspace/app-a'],
      proposals: new ProposalStore(root),
      countEnabledCrons: () => 0,
    })

    // 1. question_req 正常产出 task.decision_needed，紧随其后的 turn_state: idle 被抑制
    const qCtrl = await bridge.translateChatEvent({
      chatId,
      seq: 1,
      event: questionEvent,
    })
    expect(qCtrl?.source).toBe('task.decision_needed')
    expect(qCtrl?.summary).toContain('共 2 题')

    const suppressedIdle = await bridge.translateChatEvent({
      chatId,
      seq: 2,
      event: { type: 'turn_state', state: 'idle' },
    })
    expect(suppressedIdle).toBeNull()

    // 2. buildStateBoard 完整投影多题结构
    const board = await bridge.buildStateBoard({ kind: 'project', projectPath: '/workspace/app-a' })
    expect(board.pendingDecisions).toHaveLength(1)
    expect(board.pendingDecisions[0]?.multiQuestion).toBe(true)
    expect(board.pendingDecisions[0]?.questions).toHaveLength(2)
    expect(board.pendingDecisions[0]?.questions?.[1]?.key).toBe('automerge')

    // 3. question_res 清理挂起状态并写入日志后，后续 turn_state: idle 正常发出 task.completed
    writeFileSync(
      join(chatDir, 'events.jsonl'),
      [
        JSON.stringify({ seq: 1, at: '2026-12-03T08:00:01.000Z', event: questionEvent }),
        JSON.stringify({
          seq: 2,
          at: '2026-12-03T08:00:03.000Z',
          event: { type: 'question_res', requestId: '0tlm22rj-1', status: 'answered', by: 'user' },
        }),
      ].join('\n') + '\n',
    )
    const resCtrl = await bridge.translateChatEvent({
      chatId,
      seq: 3,
      event: { type: 'question_res', requestId: '0tlm22rj-1', status: 'answered', by: 'user' },
    })
    expect(resCtrl).toBeNull()

    const doneCtrl = await bridge.translateChatEvent({
      chatId,
      seq: 4,
      event: { type: 'turn_state', state: 'idle' },
    })
    expect(doneCtrl?.source).toBe('task.completed')
    expect(doneCtrl?.summary).toContain('已完成本轮执行')
  })

  it('does not duplicate [source] prefix on single-event transcript entries', async () => {
    const root = makeRoot()
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => ['/workspace/app-a'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: false, reason: 'no route' }),
      publishEvent: () => true,
      eventCoalesceWindowMs: 10,
    })

    const scope = { kind: 'project' as const, projectPath: '/workspace/app-a' }
    manager.publishControlEvent({
      scope,
      source: 'task.completed',
      summary: '任务「Demo」(c1) 已完成本轮执行',
      at: '2026-12-03T08:00:00.000Z',
    })

    await new Promise(resolve => setTimeout(resolve, 60))
    const hist = await manager.getHistory(scope)
    const ev = hist.entries.find(e => e.kind === 'system_event')
    expect(ev?.kind).toBe('system_event')
    if (ev?.kind === 'system_event') {
      expect(ev.source).toBe('task.completed')
      expect(ev.summary).toBe('任务「Demo」(c1) 已完成本轮执行')
    }
    manager.stop()
  })

  it('paginates subscribeAgent to the latest 30 entries with hasMore and supports beforeSeq history', async () => {
    const root = makeRoot()
    const scope = { kind: 'project' as const, projectPath: '/workspace/app-a' }
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => ['/workspace/app-a'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      streamImpl: async () => ({
        text: 'ok',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 10, outputTokens: 2 },
      }),
    })

    for (let i = 0; i < 18; i += 1) {
      await manager.sendUserMessageAndWait(scope, `msg-${i}`)
    }
    // 18 轮用户 + 18 轮助手 = 36 条，首屏应仅返回尾部 30 条且 hasMore=true
    const sub = await manager.subscribeAgent(scope)
    expect(sub.entries.length).toBe(30)
    expect(sub.hasMore).toBe(true)
    const earliestSeq = sub.entries[0]!.seq
    expect(earliestSeq).toBe(7)

    const older = await manager.getHistory(scope, earliestSeq, 30)
    expect(older.entries.length).toBe(6)
    expect(older.entries[0]!.seq).toBe(1)
    expect(older.hasMore).toBe(false)

    // 增量 fromSeq 补拉返回空增量
    const incr = await manager.subscribeAgent(scope, sub.entries[sub.entries.length - 1]!.seq)
    expect(incr.entries.length).toBe(0)
    expect(incr.hasMore).toBe(false)

    manager.stop()
  })

  it('persists image attachments, streams reasoning, computes previewText, and syncs subtask approval_res to Project & Device hosts', async () => {
    const root = makeRoot()
    const imgDir = join(root, 'state', 'chat-images')
    mkdirSync(imgDir, { recursive: true })
    const imgPath = join(imgDir, 'sample.png')
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
      'hex',
    )
    writeFileSync(imgPath, pngBytes)

    // 预置一个归属于 /workspace/app-a 的任务 chat meta，以便 decisionSync 归属到项目 Host
    const chatId = 'task-sync-1'
    const chatDir = join(root, 'state', 'chats', chatId)
    mkdirSync(chatDir, { recursive: true })
    writeFileSync(
      join(chatDir, 'meta.json'),
      JSON.stringify({
        chatId,
        kind: 'task',
        engine: 'claude',
        mode: 'default',
        cwd: '/workspace/app-a/.worktrees/t1',
        projectPath: '/workspace/app-a',
        title: '修复部署脚本',
        createdAt: '2026-12-03T09:00:00.000Z',
        updatedAt: '2026-12-03T09:00:00.000Z',
      }),
    )

    const events: BrokerEvtBody<'hostAgent.event'>[] = []
    let capturedImages: ReadonlyArray<{ mimeType: string; base64Data: string }> | undefined
    let llmCalls = 0
    const manager = new HostAgentManager({
      brokerRoot: root,
      hostname: 'dev-box',
      getChat: () => null,
      listManagedProjects: () => ['/workspace/app-a'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: body => {
        events.push(body)
        return true
      },
      eventCoalesceWindowMs: 20,
      streamImpl: async (_route, req) => {
        llmCalls += 1
        const lastUser = [...req.messages].reverse().find(m => m.role === 'user')
        if (lastUser?.role === 'user') capturedImages = lastUser.images
        req.onReasoningDelta?.('先看报错截图')
        req.onTextDelta?.('已看到报错截图，马上处理')
        return {
          text: '已看到报错截图，马上处理',
          reasoning: '先看报错截图',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 120, outputTokens: 20 },
        }
      },
    })

    const scope = { kind: 'project' as const, projectPath: '/workspace/app-a' }
    await manager.sendUserMessageAndWait(scope, '帮我看看这个报错', undefined, [
      { kind: 'image', path: imgPath, mimeType: 'image/png' },
    ])

    expect(capturedImages).toHaveLength(1)
    expect(capturedImages?.[0]?.mimeType).toBe('image/png')
    expect(capturedImages?.[0]?.base64Data).toBe(pngBytes.toString('base64'))

    const sub = await manager.subscribeAgent(scope)
    const userEntry = sub.entries.find(e => e.kind === 'user')
    const assistantEntry = sub.entries.find(e => e.kind === 'assistant')
    expect(userEntry?.kind === 'user' && userEntry.attachments?.[0]?.path).toBe(imgPath)
    expect(assistantEntry?.kind === 'assistant' && assistantEntry.reasoning).toBe('先看报错截图')
    expect(sub.summary.previewText).toContain('已看到报错截图')
    expect(events.some(e => e.event.type === 'reasoning_delta')).toBe(true)

    // 模拟用户在 subtask 会话内直接完成审批（approval_res）：不触发 LLM，但立即广播 Project & Device 状态并记录已处理动态
    const beforeLlmCalls = llmCalls
    const beforeEvtCount = events.length
    manager.onChatEvent({
      chatId,
      seq: 20,
      event: {
        type: 'approval_res',
        requestId: '0tlm22rj-42',
        status: 'decided',
        decision: 'once',
        by: 'user',
      },
    })
    await new Promise(resolve => setTimeout(resolve, 60))

    expect(llmCalls).toBe(beforeLlmCalls)
    const newEvents = events.slice(beforeEvtCount)
    expect(
      newEvents.some(
        e => e.scope.kind === 'project' && e.event.type === 'state_board',
      ),
    ).toBe(true)
    expect(
      newEvents.some(
        e => e.scope.kind === 'device' && e.event.type === 'summary_updated',
      ),
    ).toBe(true)

    const hist = await manager.getHistory(scope)
    const resolvedEvt = hist.entries.find(
      e => e.kind === 'system_event' && e.source === 'task.decision_resolved',
    )
    expect(resolvedEvt?.kind === 'system_event').toBe(true)
    if (resolvedEvt?.kind === 'system_event') {
      expect(resolvedEvt.summary).toContain('修复部署脚本')
      expect(resolvedEvt.summary).toContain('允许本次')
    }

    manager.stop()
  })
})
