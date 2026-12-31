import type { ChatSummary, Project, TaskFindingSeverity } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { projectKey } from '../../state/projects'
import type { DeviceGroups } from '../../state/workspaceState'
import { makeDevice } from '../../test/fixtures'
import {
  buildAttentionNotification,
  mergeCategoryNotifications,
  notificationCategoryOf,
  pickNextAttentionItem,
} from '../../hooks/useAttentionNotifications'
import { collectPendingHostAttention } from '../../hooks/useWorkspaceViewModel'
import {
  countBadgeAttentionItems,
  selectSidebarTaskQueue,
  type InboxJoinRequestItem,
} from './taskQueue'

function makeProject(deviceId: string, path: string): Project {
  return { deviceId, path, addedAt: '2026-11-25T00:00:00.000Z' }
}

function makeChat(overrides: Partial<ChatSummary> & { chatId: string }): ChatSummary {
  return {
    engine: 'agy',
    cwd: '/work/starhive',
    mode: 'default',
    title: overrides.chatId,
    turnState: 'idle',
    pendingApprovals: 0,
    kind: 'task',
    worktree: {
      path: `/wt/${overrides.chatId}`,
      branch: `task/${overrides.chatId}`,
      baseBranch: 'main',
      managed: true,
    },
    createdAt: '2026-11-25T00:00:00Z',
    updatedAt: '2026-11-25T01:00:00Z',
    lastSeq: 1,
    ...overrides,
  }
}

describe('selectSidebarTaskQueue', () => {
  it('按 待处理(提问>CI失败) > 已完成(可回收优先) > 进行中(主>子) > 离线 排序，同组按更新时间倒序', () => {
    const d1 = makeDevice({ deviceId: 'd-1', hostname: 'hub-node', status: 'online' })
    const d2 = makeDevice({ deviceId: 'd-2', hostname: 'mac-air', status: 'offline' })
    const k1 = projectKey('d-1', '/home/a/starhive')
    const k2 = projectKey('d-2', '/Users/a/starhive')

    const groups: DeviceGroups[] = [
      {
        device: d1,
        groups: [{ key: k1, path: '/home/a/starhive', project: makeProject('d-1', '/home/a/starhive'), sessions: [] }],
        loose: [],
        suggestions: [],
      },
      {
        device: d2,
        groups: [{ key: k2, path: '/Users/a/starhive', project: makeProject('d-2', '/Users/a/starhive'), sessions: [] }],
        loose: [],
        suggestions: [],
      },
    ]

    const result = selectSidebarTaskQueue({
      groups,
      scope: 'tasks',
      projectChats: {
        [k1]: [
          makeChat({ chatId: 't-run-sub', turnState: 'idle', runningSubagents: 1, updatedAt: '2026-11-25T05:00:00Z' }),
          makeChat({ chatId: 't-run-main', turnState: 'running', updatedAt: '2026-11-25T04:00:00Z' }),
          makeChat({ chatId: 't-done-old', updatedAt: '2026-11-25T02:00:00Z' }),
          makeChat({ chatId: 't-done-new', updatedAt: '2026-11-25T03:00:00Z' }),
          makeChat({
            chatId: 't-merged',
            updatedAt: '2026-11-25T01:00:00Z',
            remoteStatus: {
              provider: 'github',
              host: 'github.com',
              ownerRepo: 'org/starhive',
              branch: 'task/t-merged',
              baseBranch: 'main',
              mergedIntoBase: true,
              ci: { state: 'passed', total: 2, passed: 2, failed: 0, pending: 0, checks: [] },
              syncedAt: '2026-11-25T01:00:00Z',
            },
          }),
          makeChat({
            chatId: 't-ci-fail',
            updatedAt: '2026-11-25T02:30:00Z',
            remoteStatus: {
              provider: 'github',
              host: 'github.com',
              ownerRepo: 'org/starhive',
              branch: 'task/t-ci-fail',
              baseBranch: 'main',
              pr: { number: 12, title: 'Fix CI', url: 'https://github.com/org/starhive/pull/12', state: 'open', draft: false },
              mergedIntoBase: false,
              ci: { state: 'failed', total: 2, passed: 1, failed: 1, pending: 0, checks: [] },
              syncedAt: '2026-11-25T02:30:00Z',
            },
          }),
          makeChat({ chatId: 't-wait', pendingApprovals: 1, updatedAt: '2026-11-25T01:30:00Z' }),
          makeChat({ chatId: 't-archived', archived: true, pendingApprovals: 2 }),
        ],
        [k2]: [makeChat({ chatId: 't-offline', pendingApprovals: 1, updatedAt: '2026-11-25T09:00:00Z' })],
      },
    })

    expect(result.items.map(item => item.chat.chatId)).toEqual([
      't-wait',
      't-ci-fail',
      't-merged',
      't-run-main',
      't-run-sub',
      't-done-new',
      't-done-old',
      't-offline',
    ])
    expect(result.attentionCount).toBe(2)
    expect(result.sections.map(sec => [sec.bucket, sec.items.length])).toEqual([
      ['attention', 2],
      ['finished', 1],
      ['running', 2],
      ['idle', 2],
      ['offline', 1],
    ])
    // 跨设备同名项目标记 duplicateProject
    expect(result.items.every(item => item.duplicateProject)).toBe(true)
  })

  it('仅 Task 模式下默认排除普通 Session，但待审批的普通 Session 会临时浮入待处理；含会话模式全部展示', () => {
    const d1 = makeDevice({ deviceId: 'd-1', hostname: 'hub-node', status: 'online' })
    const k1 = projectKey('d-1', '/home/a/demo-proxy')
    const groups: DeviceGroups[] = [
      {
        device: d1,
        groups: [{ key: k1, path: '/home/a/demo-proxy', project: makeProject('d-1', '/home/a/demo-proxy'), sessions: [] }],
        loose: [],
        suggestions: [],
      },
    ]
    const projectChats: Record<string, ChatSummary[]> = {
      [k1]: [
        makeChat({ chatId: 't-1', kind: 'task', updatedAt: '2026-11-25T01:00:00Z' }),
        {
          chatId: 's-idle',
          engine: 'agy',
          cwd: '/home/a/demo-proxy',
          mode: 'default',
          title: '普通已完成会话',
          kind: 'session',
          turnState: 'idle',
          pendingApprovals: 0,
          createdAt: '2026-11-25T00:00:00Z',
          updatedAt: '2026-11-25T02:00:00Z',
          lastSeq: 1,
        },
        {
          chatId: 's-wait',
          engine: 'agy',
          cwd: '/home/a/demo-proxy',
          mode: 'default',
          title: '提问中的普通会话',
          kind: 'session',
          turnState: 'idle',
          pendingApprovals: 1,
          createdAt: '2026-11-25T00:00:00Z',
          updatedAt: '2026-11-25T01:30:00Z',
          lastSeq: 2,
        },
      ],
    }

    const tasksOnly = selectSidebarTaskQueue({ groups, projectChats, scope: 'tasks' })
    expect(tasksOnly.items.map(item => item.chat.chatId)).toEqual(['s-wait', 't-1'])
    expect(tasksOnly.items[0]?.promotedSession).toBe(true)
    expect(tasksOnly.hasAnySession).toBe(true)

    const allScope = selectSidebarTaskQueue({ groups, projectChats, scope: 'all' })
    expect(allScope.items.map(item => item.chat.chatId)).toEqual(['s-wait', 's-idle', 't-1'])
    expect(allScope.items[0]?.promotedSession).toBe(false)
  })

  it('已完成分组按「已合并+未读 > 已合并 > 未读完成 > 已读完成」排序，且当前激活对话永不标未读', () => {
    const d1 = makeDevice({ deviceId: 'd-1', hostname: 'hub-node', status: 'online' })
    const k1 = projectKey('d-1', '/home/a/starhive')
    const groups: DeviceGroups[] = [
      {
        device: d1,
        groups: [{ key: k1, path: '/home/a/starhive', project: makeProject('d-1', '/home/a/starhive'), sessions: [] }],
        loose: [],
        suggestions: [],
      },
    ]
    const seenMap: Record<string, number> = {
      't-read-new': 10,
      't-unread-old': 2,
      't-active-unread': 2,
      't-merged-read': 10,
      't-merged-unread': 1,
    }
    const result = selectSidebarTaskQueue({
      groups,
      scope: 'tasks',
      activeChatKey: `${k1}\u0000t-active-unread`,
      readSeenSeq: chatId => seenMap[chatId] ?? null,
      projectChats: {
        [k1]: [
          makeChat({ chatId: 't-read-new', lastSeq: 10, updatedAt: '2026-11-25T05:00:00Z' }),
          makeChat({ chatId: 't-unread-old', lastSeq: 8, updatedAt: '2026-11-25T01:00:00Z' }),
          makeChat({ chatId: 't-active-unread', lastSeq: 9, updatedAt: '2026-11-25T04:00:00Z' }),
          makeChat({
            chatId: 't-merged-read',
            lastSeq: 10,
            updatedAt: '2026-11-25T03:00:00Z',
            remoteStatus: {
              provider: 'github',
              host: 'github.com',
              ownerRepo: 'org/starhive',
              branch: 'task/merged-read',
              baseBranch: 'main',
              mergedIntoBase: true,
              ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
              syncedAt: '2026-11-25T03:00:00Z',
            },
          }),
          makeChat({
            chatId: 't-merged-unread',
            lastSeq: 6,
            updatedAt: '2026-11-25T02:00:00Z',
            remoteStatus: {
              provider: 'github',
              host: 'github.com',
              ownerRepo: 'org/starhive',
              branch: 'task/merged-unread',
              baseBranch: 'main',
              mergedIntoBase: true,
              ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
              syncedAt: '2026-11-25T02:00:00Z',
            },
          }),
        ],
      },
    })

    expect(result.items.map(item => item.chat.chatId)).toEqual([
      't-merged-unread',
      't-merged-read',
      't-unread-old',
      't-read-new',
      't-active-unread',
    ])
    expect(result.items.filter(item => item.unread).map(item => item.chat.chatId)).toEqual([
      't-merged-unread',
      't-unread-old',
    ])
    expect(result.unreadCount).toBe(2)
  })

  it('主目录普通会话派发跨项目 Subtask 后，仅 Task 与含会话模式均聚合 subtaskRollup 并参与状态提升', () => {
    const d1 = makeDevice({ deviceId: 'd-1', hostname: 'dev-win', status: 'online' })
    const kSkills = projectKey('d-1', '/work/skills')
    const kTank = projectKey('d-1', '/work/tankgateway')
    const groups: DeviceGroups[] = [
      {
        device: d1,
        groups: [
          { key: kSkills, path: '/work/skills', project: makeProject('d-1', '/work/skills'), sessions: [] },
          { key: kTank, path: '/work/tankgateway', project: makeProject('d-1', '/work/tankgateway'), sessions: [] },
        ],
        loose: [],
        suggestions: [],
      },
    ]

    const mainSession: ChatSummary = {
      chatId: 's-skills',
      engine: 'agy',
      cwd: '/work/skills',
      mode: 'default',
      title: 'Create Sentry Skill',
      kind: 'session',
      turnState: 'idle',
      pendingApprovals: 0,
      createdAt: '2026-11-27T01:00:00Z',
      updatedAt: '2026-11-27T01:10:00Z',
      lastSeq: 5,
    }
    const childSubtask: ChatSummary = {
      chatId: 't-sub-tank',
      engine: 'agy',
      cwd: '/wt/tankgateway/t-sub-tank',
      mode: 'default',
      title: '新增 Webhook 接口',
      kind: 'task',
      projectPath: '/work/tankgateway',
      worktree: {
        path: '/wt/tankgateway/t-sub-tank',
        branch: 'task/7049f4e4',
        baseBranch: 'main',
        managed: true,
      },
      turnState: 'running',
      pendingApprovals: 0,
      parentTask: {
        linkId: 'sub_922322062d21',
        parent: { nodeId: 'd-1', chatId: 's-skills', projectPath: '/work/skills' },
        ancestors: [],
        depth: 1,
        relation: 'subtask',
        goal: '实现 webhook 接口',
        idempotencyKey: 'idem-tank',
        parentTitle: 'Create Sentry Skill',
        createdAt: '2026-11-27T01:05:00Z',
      },
      createdAt: '2026-11-27T01:05:00Z',
      updatedAt: '2026-11-27T01:12:00Z',
      lastSeq: 3,
    }

    const projectChats = {
      [kSkills]: [mainSession],
      [kTank]: [childSubtask],
    }

    // 即使在「仅 Task」模式，且父会话暂未落盘 subtasks 出边（仅靠入边反熵），也应纳入队列并聚合子任务
    const tasksOnly = selectSidebarTaskQueue({ groups, projectChats, scope: 'tasks' })
    expect(tasksOnly.items).toHaveLength(1)
    expect(tasksOnly.items[0]?.chat.chatId).toBe('s-skills')
    expect(tasksOnly.items[0]?.bucket).toBe('running')
    expect(tasksOnly.items[0]?.promotedSession).toBe(false)
    expect(tasksOnly.items[0]?.subtaskRollup?.total).toBe(1)
    expect(tasksOnly.items[0]?.subtaskRollup?.running).toBe(1)

    // 「含会话」模式同样聚合 subtaskRollup
    const allScope = selectSidebarTaskQueue({ groups, projectChats, scope: 'all' })
    expect(allScope.items).toHaveLength(1)
    expect(allScope.items[0]?.subtaskRollup?.total).toBe(1)
  })

  it('统一注意力收件箱按 Chat审批 > 入域SAS > 高危提案 > CI失败 > 中低风险提案 聚合排序', () => {
    const d1 = makeDevice({ deviceId: 'd-1', hostname: 'hub-node', status: 'online' })
    const k1 = projectKey('d-1', '/work/starhive')
    const groups: DeviceGroups[] = [
      {
        device: d1,
        groups: [{ key: k1, path: '/work/starhive', project: makeProject('d-1', '/work/starhive'), sessions: [] }],
        loose: [],
        suggestions: [],
      },
    ]

    const makeFindingPlan = (
      chatId: string,
      severity: TaskFindingSeverity,
      updatedAt: string,
    ): ChatSummary =>
      makeChat({
        chatId,
        kind: 'task',
        taskIntent: 'plan',
        title: `方案 ${chatId}`,
        updatedAt,
        findingMeta: {
          fingerprint: `security:check:${chatId}`,
          category: 'security',
          severity,
          occurrenceCount: 1,
        },
      })

    const joinReq: InboxJoinRequestItem = {
      requestId: 'req-1',
      deviceId: 'd-new',
      hostname: 'mac-pro',
      os: 'darwin',
      arch: 'arm64',
      deviceKind: 'client',
      sasCode: '482910',
      createdAt: Date.parse('2026-11-27T01:00:00Z'),
    }

    const result = selectSidebarTaskQueue({
      groups,
      scope: 'tasks',
      projectChats: {
        [k1]: [
          makeChat({
            chatId: 't-ci',
            updatedAt: '2026-11-27T02:00:00Z',
            remoteStatus: {
              provider: 'github',
              host: 'github.com',
              ownerRepo: 'org/starhive',
              branch: 'task/t-ci',
              baseBranch: 'main',
              pr: { number: 15, title: 'CI PR', url: 'https://github.com/org/starhive/pull/15', state: 'open', draft: false },
              mergedIntoBase: false,
              ci: { state: 'failed', total: 1, passed: 0, failed: 1, pending: 0, checks: [] },
              syncedAt: '2026-11-27T02:00:00Z',
            },
          }),
          makeChat({ chatId: 't-wait', pendingApprovals: 1, updatedAt: '2026-11-27T01:00:00Z' }),
          makeFindingPlan('p-med', 'medium', '2026-11-27T03:00:00Z'),
          makeFindingPlan('p-high', 'high', '2026-11-27T01:30:00Z'),
        ],
      },
      pendingJoinRequests: [joinReq],
    })

    expect(result.attentionCount).toBe(4)
    expect(result.unifiedAttention.map(entry => entry.id)).toEqual([
      `chat:${k1}\u0000t-wait`,
      'join:req-1',
      `plan_approval:${k1}\u0000p-high`,
      `chat:${k1}\u0000t-ci`,
      `plan_approval:${k1}\u0000p-med`,
    ])
  })

  it('分级降噪：medium 方案待审与 fixing_ci 降级静默，自动修复耗尽（paused）与高危方案待审计入红点与通知', () => {
    const dev = makeDevice({ deviceId: 'dev-1', hostname: 'alpha', status: 'online' })
    const k1 = projectKey('dev-1', '/work/starhive')
    const groups: DeviceGroups[] = [
      {
        device: dev,
        groups: [{ key: k1, path: '/work/starhive', project: makeProject('dev-1', '/work/starhive'), sessions: [] }],
        loose: [],
        suggestions: [],
      },
    ]
    const fixingCiChat = makeChat({
      chatId: 't-fixing-ci',
      title: '自动修复中 CI',
      updatedAt: '2026-11-27T01:00:00Z',
      remoteStatus: {
        provider: 'github',
        host: 'github.com',
        ownerRepo: 'org/repo',
        branch: 'task/fix',
        baseBranch: 'master',
        pr: { number: 21, title: 'Fix PR', url: 'https://github.com/org/repo/pull/21', state: 'open', draft: false },
        mergedIntoBase: false,
        ci: { state: 'failed', total: 2, passed: 1, failed: 1, pending: 0, checks: [] },
        delivery: {
          phase: 'fixing_ci',
          policy: {
            autoMerge: true,
            mergeMethod: 'squash',
            autoFixCi: true,
            autoResolveConflict: true,
            conflictStrategy: 'rebase',
            maxCiFixRounds: 3,
            maxConflictRounds: 2,
          },
          ciFixRounds: 1,
          conflictRounds: 0,
          updatedAt: '2026-11-27T01:00:00Z',
        },
        syncedAt: '2026-11-27T01:00:00Z',
      },
    })
    const exhaustedCiChat = makeChat({
      chatId: 't-exhausted-ci',
      title: '自动修复耗尽 CI',
      updatedAt: '2026-11-27T02:00:00Z',
      remoteStatus: {
        provider: 'github',
        host: 'github.com',
        ownerRepo: 'org/repo',
        branch: 'task/exhausted',
        baseBranch: 'master',
        pr: { number: 22, title: 'Exhausted PR', url: 'https://github.com/org/repo/pull/22', state: 'open', draft: false },
        mergedIntoBase: false,
        ci: { state: 'failed', total: 2, passed: 1, failed: 1, pending: 0, checks: [] },
        delivery: {
          phase: 'paused',
          policy: {
            autoMerge: true,
            mergeMethod: 'squash',
            autoFixCi: true,
            autoResolveConflict: true,
            conflictStrategy: 'rebase',
            maxCiFixRounds: 3,
            maxConflictRounds: 2,
          },
          ciFixRounds: 3,
          conflictRounds: 0,
          pausedReason: '已达最大自动修复轮次',
          updatedAt: '2026-11-27T02:00:00Z',
        },
        syncedAt: '2026-11-27T02:00:00Z',
      },
    })

    const medPlanChat = makeChat({
      chatId: 'p-med-quiet',
      kind: 'task',
      taskIntent: 'plan',
      title: '中风险巡检',
      updatedAt: '2026-11-27T01:00:00Z',
      findingMeta: {
        fingerprint: 'maint:check:med',
        category: 'maintenance',
        severity: 'medium',
        occurrenceCount: 1,
      },
    })
    const critPlanChat = makeChat({
      chatId: 'p-crit',
      kind: 'task',
      taskIntent: 'plan',
      title: '紧急告警',
      updatedAt: '2026-11-27T02:00:00Z',
      findingMeta: {
        fingerprint: 'incident:crash:crit',
        category: 'incident',
        severity: 'critical',
        occurrenceCount: 1,
      },
    })

    const res = selectSidebarTaskQueue({
      groups,
      scope: 'tasks',
      projectChats: { [k1]: [fixingCiChat, exhaustedCiChat, medPlanChat, critPlanChat] },
    })

    // 统一收件箱保留 4 条，但仅 critical 方案待审与自动修复耗尽的 CI 失败计入红点（共 2 条）
    expect(res.unifiedAttention).toHaveLength(4)
    expect(res.attentionCount).toBe(2)
    expect(countBadgeAttentionItems(res.unifiedAttention)).toBe(2)

    const byId = new Map(res.unifiedAttention.map(entry => [entry.id, entry]))
    expect(notificationCategoryOf(byId.get(`chat:${k1}\u0000t-fixing-ci`)!)).toBeNull()
    expect(buildAttentionNotification(byId.get(`chat:${k1}\u0000t-fixing-ci`)!)).toBeNull()
    expect(notificationCategoryOf(byId.get(`chat:${k1}\u0000t-exhausted-ci`)!)).toBe('chat:ci_failed')
    expect(buildAttentionNotification(byId.get(`chat:${k1}\u0000t-exhausted-ci`)!)).not.toBeNull()
    expect(notificationCategoryOf(byId.get(`plan_approval:${k1}\u0000p-med-quiet`)!)).toBeNull()
    expect(notificationCategoryOf(byId.get(`plan_approval:${k1}\u0000p-crit`)!)).toBe('plan_approval')
    expect(buildAttentionNotification(byId.get(`plan_approval:${k1}\u0000p-crit`)!)).toMatchObject({
      target: { kind: 'chat', projectKey: k1, chatId: 'p-crit' },
    })
  })

  it('聚合 Host/Bot 待确认，低危方案待审不计入角标计数，并合并同类通知负载', () => {
    const dev = makeDevice({ deviceId: 'dev-1', hostname: 'alpha', status: 'online' })
    const k1 = projectKey('dev-1', '/work/starhive')
    const res = selectSidebarTaskQueue({
      groups: [
        {
          device: dev,
          groups: [{ key: k1, path: '/work/starhive', project: makeProject('dev-1', '/work/starhive'), sessions: [] }],
          loose: [],
          suggestions: [],
        },
      ],
      scope: 'tasks',
      projectChats: {
        [k1]: [
          makeChat({
            chatId: 'p-low',
            kind: 'task',
            taskIntent: 'plan',
            title: '低危巡检',
            updatedAt: '2026-11-27T01:00:00Z',
            findingMeta: {
              fingerprint: 'maint:check:low',
              category: 'maintenance',
              severity: 'low',
              occurrenceCount: 1,
            },
          }),
        ],
      },
      pendingHostAttention: [
        {
          id: 'bot:scn-1',
          sourceKind: 'bot',
          targetId: 'scn-1',
          label: '发布管家',
          pendingDecisionsCount: 2,
          unconfirmedTasksCount: 0,
          updatedAtMs: 2000,
        },
      ],
    })
    expect(res.unifiedAttention).toHaveLength(2)
    expect(res.attentionCount).toBe(1)
    expect(countBadgeAttentionItems(res.unifiedAttention)).toBe(1)
    expect(notificationCategoryOf(res.unifiedAttention[0]!)).toBe('decision')
    expect(notificationCategoryOf(res.unifiedAttention[1]!)).toBeNull()
    expect(buildAttentionNotification(res.unifiedAttention[0]!)).toMatchObject({
      target: { kind: 'bot', botId: 'scn-1' },
    })

    const merged = mergeCategoryNotifications('decision', [
      { id: '1', title: '待审批 · 任务 A', body: 'repo-a' },
      { id: '2', title: '待审批 · 任务 B', body: 'repo-b' },
    ])
    expect(merged.title).toContain('新增 2 项')
    expect(merged.body).toContain('待审批 · 任务 A')
  })

  it('1 条审批同时出现在 chat、Host 与 Scenario Bot 时按 (deviceId, chatId, requestId) 与覆盖范围去重', () => {
    const dev = makeDevice({ deviceId: 'dev-1', hostname: 'alpha', status: 'online' })
    const k1 = projectKey('dev-1', '/work/starhive')
    const groups: DeviceGroups[] = [
      {
        device: dev,
        groups: [{ key: k1, path: '/work/starhive', project: makeProject('dev-1', '/work/starhive'), sessions: [] }],
        loose: [],
        suggestions: [],
      },
    ]

    // 1) 无明细坐标（仅 HostAgentSummary 计数）场景：同一审批不重复生成 Host/Bot 卡片
    const resByCount = selectSidebarTaskQueue({
      groups,
      scope: 'tasks',
      projectChats: {
        [k1]: [makeChat({ chatId: 'c-1', pendingApprovals: 1, updatedAt: '2026-11-27T02:00:00Z' })],
      },
      pendingHostAttention: [
        {
          id: 'host:dev-1:device',
          sourceKind: 'host',
          targetId: 'dev-1',
          hostDeviceId: 'dev-1',
          label: 'alpha',
          pendingDecisionsCount: 1,
          unconfirmedTasksCount: 0,
          updatedAtMs: 2000,
        },
        {
          id: 'host:dev-1:proj',
          sourceKind: 'host',
          targetId: 'dev-1',
          hostDeviceId: 'dev-1',
          projectKey: k1,
          label: 'starhive',
          pendingDecisionsCount: 1,
          unconfirmedTasksCount: 0,
          updatedAtMs: 2000,
        },
        {
          id: 'bot:scn-1',
          sourceKind: 'bot',
          targetId: 'scn-1',
          hostDeviceId: 'dev-1',
          label: '发布管家',
          pendingDecisionsCount: 1,
          unconfirmedTasksCount: 0,
          updatedAtMs: 2000,
        },
      ],
    })
    expect(resByCount.unifiedAttention).toHaveLength(1)
    expect(resByCount.unifiedAttention[0]?.kind).toBe('chat')
    expect(resByCount.attentionCount).toBe(1)
    expect(notificationCategoryOf(resByCount.unifiedAttention[0]!)).toBe('decision')

    // 2) 带 (deviceId, chatId, requestId) 精确坐标场景：已覆盖的 chat 审批剔除，跨 Host/Bot 重复决策仅计 1 次，未确认任务保留
    const resByCoords = selectSidebarTaskQueue({
      groups,
      scope: 'tasks',
      projectChats: {
        [k1]: [makeChat({ chatId: 'c-1', pendingApprovals: 1, updatedAt: '2026-11-27T02:00:00Z' })],
      },
      pendingHostAttention: [
        {
          id: 'host:dev-1:device',
          sourceKind: 'host',
          targetId: 'dev-1',
          hostDeviceId: 'dev-1',
          label: 'alpha',
          pendingDecisionsCount: 2,
          pendingDecisions: [
            { deviceId: 'dev-1', chatId: 'c-1', requestId: 'req-1' },
            { deviceId: 'dev-2', chatId: 'c-remote', requestId: 'req-r1' },
          ],
          unconfirmedTasksCount: 0,
          updatedAtMs: 2000,
        },
        {
          id: 'bot:scn-1',
          sourceKind: 'bot',
          targetId: 'scn-1',
          hostDeviceId: 'dev-1',
          label: '发布管家',
          pendingDecisionsCount: 2,
          pendingDecisions: [
            { deviceId: 'dev-1', chatId: 'c-1', requestId: 'req-1' },
            { deviceId: 'dev-2', chatId: 'c-remote', requestId: 'req-r1' },
          ],
          unconfirmedTasksCount: 1,
          updatedAtMs: 1900,
        },
      ],
    })
    expect(resByCoords.unifiedAttention.map(e => e.id)).toEqual([
      `chat:${k1}\u0000c-1`,
      'host_att:host:dev-1:device',
      'host_att:bot:scn-1',
    ])
    const hostEntry = resByCoords.unifiedAttention[1]
    expect(hostEntry?.kind === 'host_attention' && hostEntry.attention.pendingDecisionsCount).toBe(1)
    const botEntry = resByCoords.unifiedAttention[2]
    expect(botEntry?.kind === 'host_attention' && botEntry.attention.pendingDecisionsCount).toBe(0)
    expect(botEntry?.kind === 'host_attention' && botEntry.attention.unconfirmedTasksCount).toBe(1)
  })

  it('同一待拍板任务在 chat:waiting 与 Bot host_attention 中按归属去重，1 个待拍板 = 1 条 Inbox = 1 个角标', () => {
    const dev = makeDevice({ deviceId: 'dev-1', hostname: 'alpha', status: 'online' })
    const k1 = projectKey('dev-1', '/work/starhive')
    const proj = makeProject('dev-1', '/work/starhive')
    const groups: DeviceGroups[] = [
      { device: dev, groups: [{ key: k1, path: '/work/starhive', project: proj, sessions: [] }], loose: [], suggestions: [] },
    ]
    const hostAtt = collectPendingHostAttention({
      projects: [proj],
      bots: [
        {
          id: 'bot:scn-1',
          kind: 'scenario',
          name: '发布管家',
          description: '发布流程管家',
          personaPrompt: '',
          hostDeviceId: 'dev-1',
          attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
          createdAt: 1000,
          updatedAt: 2000,
        },
      ],
      botSummaries: {
        'bot:scn-1': {
          hostId: 'bot:scn-1',
          scope: { kind: 'device' },
          title: '发布管家',
          turnState: 'idle',
          modelSelection: {},
          activeTasksCount: 1,
          pendingDecisionsCount: 1,
          unconfirmedTasksCount: 1,
          enabledCronsCount: 0,
          compression: { estimatedTokens: 0, softBudgetTokens: 1, hardBudgetTokens: 2, compressedSpans: 0, prunedToolResults: 0, archiveDigestCount: 0, memoryBytes: 0 },
          lastSeq: 1,
          updatedAt: '2026-11-27T01:00:00Z',
        },
      },
    })

    const res = selectSidebarTaskQueue({
      groups,
      scope: 'tasks',
      projectChats: {
        [k1]: [makeChat({ chatId: 't-wait', pendingApprovals: 1, updatedAt: '2026-11-27T01:00:00Z' })],
      },
      pendingHostAttention: hostAtt,
    })

    // cluster bot 的待拍板被 chat:waiting 覆盖去重；剩余 1 项待确认汇报（非待拍板，不触发重复 OS 通知）
    expect(res.unifiedAttention.map(e => e.id)).toEqual([
      `chat:${k1}\u0000t-wait`,
      'host_att:bot:bot:scn-1',
    ])
    const keptBot = res.unifiedAttention[1]!
    expect(keptBot.kind).toBe('host_attention')
    if (keptBot.kind === 'host_attention') {
      expect(keptBot.attention.pendingDecisionsCount).toBe(0)
      expect(keptBot.attention.unconfirmedTasksCount).toBe(1)
    }
    expect(notificationCategoryOf(res.unifiedAttention[0]!)).toBe('decision')
    expect(notificationCategoryOf(keptBot)).toBeNull()
    expect(buildAttentionNotification(keptBot)).toBeNull()
  })

  it('Scenario Bot 通知负载使用 { kind: "bot", botId }，且 Alt+A 解决榜首后不跳过新榜首', () => {
    const dev = makeDevice({ deviceId: 'dev-1', hostname: 'alpha', status: 'online' })
    const res = selectSidebarTaskQueue({
      groups: [{ device: dev, groups: [], loose: [], suggestions: [] }],
      scope: 'tasks',
      pendingHostAttention: [
        {
          id: 'bot:scn-1',
          sourceKind: 'bot',
          targetId: 'scn-1',
          label: '发布管家',
          pendingDecisionsCount: 1,
          unconfirmedTasksCount: 0,
          updatedAtMs: 3000,
        },
        {
          id: 'bot:scn-2',
          sourceKind: 'bot',
          targetId: 'scn-2',
          label: '巡检管家',
          pendingDecisionsCount: 1,
          unconfirmedTasksCount: 0,
          updatedAtMs: 2000,
        },
        {
          id: 'bot:scn-3',
          sourceKind: 'bot',
          targetId: 'scn-3',
          label: '安全管家',
          pendingDecisionsCount: 1,
          unconfirmedTasksCount: 0,
          updatedAtMs: 1000,
        },
      ],
    })

    const [a, b, c] = res.unifiedAttention
    expect(buildAttentionNotification(a!)?.target).toEqual({ kind: 'bot', botId: 'scn-1' })

    // 首次跳转 -> A；若 A 正在激活，优先跳过 A 命中未激活最高优 B
    expect(pickNextAttentionItem([a!, b!, c!], null, null)?.id).toBe(a!.id)
    expect(pickNextAttentionItem([a!, b!, c!], null, a!.id)?.id).toBe(b!.id)
    // 访问 A 后解决 A（列表变为 [B, C]），下一次 Alt+A 命中新榜首 B 而非跳过到 C
    expect(pickNextAttentionItem([b!, c!], a!.id, null)?.id).toBe(b!.id)
    // 未解决时按 lastVisitedId 顺延循环：A -> B -> C -> A
    expect(pickNextAttentionItem([a!, b!, c!], a!.id, null)?.id).toBe(b!.id)
    expect(pickNextAttentionItem([a!, b!, c!], b!.id, null)?.id).toBe(c!.id)
    expect(pickNextAttentionItem([a!, b!, c!], c!.id, null)?.id).toBe(a!.id)
  })

  it('侧栏任务队列自动收拢归属活跃 Mission 的阶段子任务并聚合待处理态到父 Mission', () => {
    const dev = makeDevice({ deviceId: 'dev-1', hostname: 'alpha', status: 'online' })
    const k1 = projectKey('dev-1', '/work/starhive')
    const groups: DeviceGroups[] = [
      {
        device: dev,
        groups: [{ key: k1, path: '/work/starhive', project: makeProject('dev-1', '/work/starhive'), sessions: [] }],
        loose: [],
        suggestions: [],
      },
    ]
    const missionChat = makeChat({
      chatId: 'm-1',
      title: '多阶段发布',
      taskKind: 'orchestrator',
      missionProgress: {
        phase: 'running',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 1,
        autoAdvanceEnabled: true,
        doneStages: 0,
        totalStages: 2,
        runningStages: 1,
      },
      updatedAt: '2026-12-15T10:00:00.000Z',
    })
    const stageChild = makeChat({
      chatId: 's-1',
      title: '阶段 1',
      pendingApprovals: 1,
      orchestrator: {
        deviceId: 'dev-1',
        hostId: 'mission:m-1',
        parentTaskId: 'm-1',
        parentTaskTitle: '多阶段发布',
        milestoneId: 's1',
        boundAt: '2026-12-15T10:01:00.000Z',
      },
      updatedAt: '2026-12-15T10:01:00.000Z',
    })

    const res = selectSidebarTaskQueue({
      groups,
      scope: 'tasks',
      projectChats: { [k1]: [missionChat, stageChild] },
    })
    expect(res.items.map(i => i.chat.chatId)).toEqual(['m-1'])
    expect(res.items[0]?.bucket).toBe('attention')
    expect(res.items[0]?.attentionKind).toBe('subtask_attention')
    expect(res.items[0]?.subtaskRollup?.items.map(s => s.targetChatId)).toEqual(['s-1'])
  })

  it('空闲的 explore / plan 任务归入「待确认 / 方案待拍板」分区，与运行中和已完成未归档清晰隔离', () => {
    const d1 = makeDevice({ deviceId: 'dev-1', hostname: 'node-1', status: 'online' })
    const k1 = projectKey('dev-1', '/repo/app')
    const groups: DeviceGroups[] = [
      {
        device: d1,
        groups: [{ key: k1, path: '/repo/app', project: makeProject('dev-1', '/repo/app'), sessions: [] }],
        loose: [],
        suggestions: [],
      },
    ]
    const res = selectSidebarTaskQueue({
      groups,
      scope: 'tasks',
      projectChats: {
        [k1]: [
          makeChat({ chatId: 't-run', turnState: 'running', taskIntent: 'execute', updatedAt: '2026-12-15T10:03:00Z' }),
          makeChat({ chatId: 't-plan', turnState: 'idle', taskIntent: 'plan', recyclePolicy: 'manual', updatedAt: '2026-12-15T10:02:00Z' }),
          makeChat({ chatId: 't-explore', turnState: 'idle', taskIntent: 'explore', recyclePolicy: 'manual', updatedAt: '2026-12-15T10:01:00Z' }),
          makeChat({ chatId: 't-ops-done', turnState: 'idle', taskIntent: 'ops', updatedAt: '2026-12-15T10:00:30Z' }),
          makeChat({ chatId: 't-exec-idle', turnState: 'idle', taskIntent: 'execute', updatedAt: '2026-12-15T10:00:00Z' }),
        ],
      },
    })
    expect(res.sections.map(s => [s.bucket, s.label, s.items.map(i => i.chat.chatId)])).toEqual([
      ['review', '待确认 / 方案待拍板', ['t-plan', 't-explore']],
      ['finished', '已完成未归档', ['t-ops-done']],
      ['running', '运行中', ['t-run']],
      ['idle', '进行中 / 空闲', ['t-exec-idle']],
    ])
  })

  it('左侧栏与右侧面板语义对齐：无 PR 历史 CI 不误报，PR 关闭未合并与滞留入 attention，普通空闲/开放 PR 入 idle，终态可回收入 finished', () => {
    const d1 = makeDevice({ deviceId: 'dev-1', hostname: 'node-1', status: 'online' })
    const k1 = projectKey('dev-1', '/repo/app')
    const groups: DeviceGroups[] = [
      {
        device: d1,
        groups: [{ key: k1, path: '/repo/app', project: makeProject('dev-1', '/repo/app'), sessions: [] }],
        loose: [],
        suggestions: [],
      },
    ]
    const res = selectSidebarTaskQueue({
      groups,
      scope: 'tasks',
      projectChats: {
        [k1]: [
          makeChat({
            chatId: 't-nopr-ci',
            updatedAt: '2026-12-16T10:05:00Z',
            remoteStatus: {
              provider: 'github',
              host: 'github.com',
              ownerRepo: 'org/app',
              branch: 'task/nopr',
              baseBranch: 'main',
              mergedIntoBase: false,
              ci: { state: 'failed', total: 1, passed: 0, failed: 1, pending: 0, checks: [] },
              syncedAt: '2026-12-16T10:05:00Z',
            },
          }),
          makeChat({
            chatId: 't-open-pr',
            updatedAt: '2026-12-16T10:04:00Z',
            remoteStatus: {
              provider: 'github',
              host: 'github.com',
              ownerRepo: 'org/app',
              branch: 'task/open-pr',
              baseBranch: 'main',
              pr: { number: 48, title: 'Open PR', url: 'https://github.com/org/app/pull/48', state: 'open', draft: false },
              mergedIntoBase: false,
              ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
              syncedAt: '2026-12-16T10:04:00Z',
            },
          }),
          makeChat({
            chatId: 't-closed-unmerged',
            updatedAt: '2026-12-16T10:03:00Z',
            remoteStatus: {
              provider: 'github',
              host: 'github.com',
              ownerRepo: 'org/app',
              branch: 'task/closed',
              baseBranch: 'main',
              pr: { number: 49, title: 'Closed PR', url: 'https://github.com/org/app/pull/49', state: 'closed', draft: false },
              mergedIntoBase: false,
              ci: { state: 'none', total: 0, passed: 0, failed: 0, pending: 0, checks: [] },
              syncedAt: '2026-12-16T10:03:00Z',
            },
          }),
          makeChat({
            chatId: 't-stalled',
            taskIntent: 'ops',
            recycleStalled: true,
            updatedAt: '2026-12-16T10:02:00Z',
          }),
          makeChat({
            chatId: 't-auto-recycle',
            autoRecycleAt: '2026-12-16T11:00:00Z',
            updatedAt: '2026-12-16T10:01:00Z',
          }),
        ],
      },
    })
    expect(res.sections.map(s => [s.bucket, s.items.map(i => [i.chat.chatId, i.attentionKind])])).toEqual([
      [
        'attention',
        [
          ['t-closed-unmerged', 'pr_closed_unmerged'],
          ['t-stalled', 'recycle_stalled'],
        ],
      ],
      ['finished', [['t-auto-recycle', undefined]]],
      [
        'idle',
        [
          ['t-nopr-ci', undefined],
          ['t-open-pr', undefined],
        ],
      ],
    ])
  })

  it.each([
    { phase: 'planning' as const, planTurnState: 'running' as const, expectedBucket: 'running' as const, expectedKind: undefined },
    { phase: 'planning' as const, planTurnState: 'idle' as const, expectedBucket: 'idle' as const, expectedKind: undefined },
    { phase: 'paused' as const, planTurnState: 'idle' as const, expectedBucket: 'attention' as const, expectedKind: 'mission_attention' as const },
    { phase: 'waiting_decision' as const, planTurnState: 'idle' as const, expectedBucket: 'attention' as const, expectedKind: 'mission_attention' as const },
    { phase: 'running' as const, planTurnState: 'idle' as const, expectedBucket: 'running' as const, expectedKind: undefined },
    { phase: 'completed' as const, planTurnState: 'idle' as const, expectedBucket: 'finished' as const, expectedKind: undefined },
  ])(
    '方案 1 侧栏复合合并：Plan Task($planTurnState) + Mission($phase) 归入 $expectedBucket ($expectedKind)',
    ({ phase, planTurnState, expectedBucket, expectedKind }) => {
      const d1 = makeDevice({ deviceId: 'dev-1', hostname: 'node-1', status: 'online' })
      const k1 = projectKey('dev-1', '/repo/app')
      const groups: DeviceGroups[] = [
        {
          device: d1,
          groups: [{ key: k1, path: '/repo/app', project: makeProject('dev-1', '/repo/app'), sessions: [] }],
          loose: [],
          suggestions: [],
        },
      ]
      const planChat = makeChat({
        chatId: 'plan-1',
        title: '统一编排升级',
        taskIntent: 'plan',
        turnState: planTurnState,
        managedMissionId: 'miss-1',
        updatedAt: '2026-12-16T10:00:00Z',
      })
      const missionChat = makeChat({
        chatId: 'miss-1',
        title: 'Mission 4-Stage',
        taskKind: 'orchestrator',
        missionProgress: {
          phase,
          doneMilestones: 0,
          totalMilestones: 0,
          activeChildCount: 1,
          autoAdvanceEnabled: true,
          doneStages: phase === 'completed' ? 2 : 1,
          totalStages: 2,
          runningStages: phase === 'running' ? 1 : 0,
        },
        updatedAt: '2026-12-16T10:01:00Z',
      })
      const stageChild = makeChat({
        chatId: 'stage-1',
        title: 'S1 协议契约',
        orchestrator: {
          deviceId: 'dev-1',
          hostId: 'mission:miss-1',
          parentTaskId: 'miss-1',
          parentTaskTitle: 'Mission 4-Stage',
          milestoneId: 's1',
          boundAt: '2026-12-16T10:02:00Z',
        },
        updatedAt: '2026-12-16T10:02:00Z',
      })
      const res = selectSidebarTaskQueue({
        groups,
        scope: 'tasks',
        projectChats: { [k1]: [planChat, missionChat, stageChild] },
      })
      expect(res.items).toHaveLength(1)
      expect(res.items[0]?.chat.chatId).toBe('plan-1')
      expect(res.items[0]?.boundMission?.chatId).toBe('miss-1')
      expect(res.items[0]?.bucket).toBe(expectedBucket)
      expect(res.items[0]?.attentionKind).toBe(expectedKind)
      expect(res.items[0]?.subtaskRollup?.items.map(s => s.targetChatId)).toEqual(['stage-1'])
    },
  )

  it('mission_attention 不参与 Host 待拍板去重，仅真实 waiting 计入去重权重', () => {
    const d1 = makeDevice({ deviceId: 'dev-1', hostname: 'node-1', status: 'online' })
    const k1 = projectKey('dev-1', '/repo/app')
    const groups: DeviceGroups[] = [
      {
        device: d1,
        groups: [{ key: k1, path: '/repo/app', project: makeProject('dev-1', '/repo/app'), sessions: [] }],
        loose: [],
        suggestions: [],
      },
    ]
    const planChat = makeChat({
      chatId: 'plan-1',
      taskIntent: 'plan',
      managedMissionId: 'miss-1',
      pendingApprovals: 0,
      updatedAt: '2026-12-16T10:00:00Z',
    })
    const missionPaused = makeChat({
      chatId: 'miss-1',
      taskKind: 'orchestrator',
      pendingApprovals: 0,
      missionProgress: {
        phase: 'paused',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 0,
        autoAdvanceEnabled: true,
        doneStages: 0,
        totalStages: 2,
      },
      updatedAt: '2026-12-16T10:01:00Z',
    })
    const res = selectSidebarTaskQueue({
      groups,
      scope: 'tasks',
      projectChats: { [k1]: [planChat, missionPaused] },
      pendingHostAttention: [
        {
          id: 'host:dev-1',
          sourceKind: 'host',
          targetId: 'dev-1',
          label: 'node-1',
          pendingDecisionsCount: 1,
          unconfirmedTasksCount: 0,
          updatedAtMs: Date.parse('2026-12-16T10:02:00Z'),
        },
      ],
    })
    const hostEntry = res.unifiedAttention.find(e => e.kind === 'host_attention')
    expect(hostEntry?.kind === 'host_attention' ? hostEntry.attention.pendingDecisionsCount : 0).toBe(1)
  })

  it('非 Git copy 任务已回写主目录（appliedCopyAt）后归入已完成未归档分组并标记可回收', () => {
    const dev = makeDevice({ deviceId: 'dev-ng', hostname: 'ng-host', status: 'online' })
    const k1 = projectKey('dev-ng', '/tmp/nongit')
    const groups: DeviceGroups[] = [
      { device: dev, groups: [{ key: k1, path: '/tmp/nongit', project: makeProject('dev-ng', '/tmp/nongit'), sessions: [] }], loose: [], suggestions: [] },
    ]
    const copyApplied = makeChat({
      chatId: 't-copy-applied',
      kind: 'task',
      title: '副本已回写任务',
      cwd: '/tmp/copy-dir',
      projectPath: '/tmp/nongit',
      workspace: { mode: 'copy', rootPath: '/tmp/copy-dir', vcsKind: 'non-git', appliedCopyAt: '2026-12-16T10:00:00Z' },
    })
    const copyPending = makeChat({
      chatId: 't-copy-pending',
      kind: 'task',
      title: '副本待回写任务',
      cwd: '/tmp/copy-dir-2',
      projectPath: '/tmp/nongit',
      workspace: { mode: 'copy', rootPath: '/tmp/copy-dir-2', vcsKind: 'non-git' },
    })
    const res = selectSidebarTaskQueue({ groups, scope: 'tasks', projectChats: { [k1]: [copyApplied, copyPending] } })
    const appliedItem = res.items.find(i => i.chat.chatId === 't-copy-applied')
    const pendingItem = res.items.find(i => i.chat.chatId === 't-copy-pending')
    expect(appliedItem?.bucket).toBe('finished')
    expect(appliedItem?.merged).toBe(true)
    expect(pendingItem?.bucket).toBe('idle')
    expect(pendingItem?.merged).toBe(false)
  })

  it('侧栏任务队列复用 Protocol 折叠器支持跨项目 ownerPlanChatId 反向配对与 missionId 子任务收拢', () => {
    const dev = makeDevice({ deviceId: 'dev-1', hostname: 'node-1', status: 'online' })
    const kPlan = projectKey('dev-1', '/repo/plan-proj')
    const kMiss = projectKey('dev-1', '/repo/mission-proj')
    const groups: DeviceGroups[] = [
      {
        device: dev,
        groups: [
          { key: kPlan, path: '/repo/plan-proj', project: makeProject('dev-1', '/repo/plan-proj'), sessions: [] },
          { key: kMiss, path: '/repo/mission-proj', project: makeProject('dev-1', '/repo/mission-proj'), sessions: [] },
        ],
        loose: [],
        suggestions: [],
      },
    ]
    const planChat = makeChat({
      chatId: 'plan-xproj',
      title: '跨项目方案',
      taskIntent: 'plan',
      updatedAt: '2026-12-16T10:00:00Z',
    })
    const missionChat = makeChat({
      chatId: 'miss-xproj',
      title: '跨项目 Mission',
      taskKind: 'orchestrator',
      ownerPlanChatId: 'plan-xproj',
      missionProgress: {
        phase: 'running',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 1,
        autoAdvanceEnabled: true,
        doneStages: 0,
        totalStages: 2,
        runningStages: 1,
      },
      updatedAt: '2026-12-16T10:01:00Z',
    })
    const stageChild = makeChat({
      chatId: 'stage-by-mid',
      title: '阶段 1',
      missionId: 'miss-xproj',
      updatedAt: '2026-12-16T10:02:00Z',
    })
    const res = selectSidebarTaskQueue({
      groups,
      scope: 'tasks',
      projectChats: {
        [kPlan]: [planChat],
        [kMiss]: [missionChat, stageChild],
      },
    })
    expect(res.items).toHaveLength(1)
    expect(res.items[0]?.chat.chatId).toBe('plan-xproj')
    expect(res.items[0]?.boundMission?.chatId).toBe('miss-xproj')
    expect(res.items[0]?.bucket).toBe('running')
  })
})
