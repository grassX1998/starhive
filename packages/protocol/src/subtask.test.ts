import { describe, expect, it } from 'vitest'

import {
  MAX_SUBTASK_DEPTH,
  STARHIVE_CROSS_TASK_SKILL_ID,
  SYSTEM_SKILLS,
  chatSummarySchema,
  hasSubtasksV1,
  isSubtaskSummary,
  isSubtasksV1OnlyOp,
  projectChatSummaryToV2,
  projectChatSummaryWithoutSubtasks,
  projectChatSummaryWithoutTasks,
  renderSystemSkillBrief,
  subtaskArchiveBodySchema,
  subtaskArchiveResponseSchema,
  subtaskDispatchBodySchema,
  subtaskDispatchResponseSchema,
  subtaskInterruptBodySchema,
  subtaskInterruptResponseSchema,
  validateSubtaskAncestry,
  type ChatSummary,
} from './index.js'

function makeBaseTaskSummary(): ChatSummary {
  return {
    chatId: 'parent000001',
    engine: 'claude',
    cwd: '/wt/starhive/t-parent',
    mode: 'default',
    title: '父任务',
    turnState: 'idle',
    pendingApprovals: 0,
    kind: 'task',
    projectPath: '/work/starhive',
    worktree: {
      path: '/wt/starhive/t-parent',
      branch: 'task/parent',
      baseBranch: 'main',
      managed: true,
    },
    subtasks: [
      {
        linkId: 'sub_001',
        target: { nodeId: 'dev-b', chatId: 'child0000001', projectPath: '/work/sdk' },
        relation: 'subtask',
        goal: '更新共享协议字段',
        idempotencyKey: 'idem-1',
        createdAt: '2026-11-25T00:00:00.000Z',
        snapshot: { title: '更新 SDK', branch: 'task/sdk-sync' },
      },
    ],
    createdAt: '2026-11-25T00:00:00.000Z',
    updatedAt: '2026-11-25T00:01:00.000Z',
    lastSeq: 3,
  }
}

describe('subtasks.v1 protocol', () => {
  it('feature negotiation requires chat.v3 + tasks.v1 + subtasks.v1', () => {
    expect(hasSubtasksV1(['subtasks.v1'])).toBe(false)
    expect(hasSubtasksV1(['tasks.v1', 'subtasks.v1'])).toBe(false)
    expect(hasSubtasksV1(['chat.v3', 'tasks.v1', 'subtasks.v1'])).toBe(true)
    expect(isSubtasksV1OnlyOp('subtask.create')).toBe(true)
    expect(isSubtasksV1OnlyOp('subtask.interrupt')).toBe(true)
    expect(isSubtasksV1OnlyOp('subtask.archive')).toBe(true)
    expect(isSubtasksV1OnlyOp('cluster.projects')).toBe(true)
    expect(isSubtasksV1OnlyOp('task.create')).toBe(false)
  })

  it('validates subtask dispatch delivery, interrupt, and archive schemas', () => {
    expect(
      subtaskDispatchBodySchema.safeParse({
        chatId: 'child0000001',
        parentNodeId: 'dev-a',
        parentChatId: 'parent000001',
        instruction: '请改用 camelCase',
        delivery: 'steer',
      }).success,
    ).toBe(true)
    expect(
      subtaskDispatchBodySchema.safeParse({
        chatId: 'child0000001',
        parentNodeId: 'dev-a',
        parentChatId: 'parent000001',
        instruction: 'invalid delivery',
        delivery: 'next',
      }).success,
    ).toBe(false)
    expect(
      subtaskDispatchResponseSchema.safeParse({
        dispatched: true,
        delivery: 'queue',
        queued: true,
      }).success,
    ).toBe(true)
    expect(
      subtaskInterruptBodySchema.safeParse({
        chatId: 'child0000001',
        parentNodeId: 'dev-a',
        parentChatId: 'parent000001',
      }).success,
    ).toBe(true)
    expect(
      subtaskInterruptResponseSchema.safeParse({
        interrupted: true,
        wasRunning: true,
        turnState: 'interrupted',
      }).success,
    ).toBe(true)
    expect(
      subtaskArchiveBodySchema.safeParse({
        chatId: 'child0000001',
        parentNodeId: 'dev-a',
        parentChatId: 'parent000001',
        force: true,
      }).success,
    ).toBe(true)
    expect(
      subtaskArchiveResponseSchema.safeParse({
        archived: true,
        reason: 'abandoned',
        cleanup: {
          worktreeRemoved: true,
          branchDeleted: true,
          terminalsKilled: 0,
          sharedByOthers: false,
        },
      }).success,
    ).toBe(true)
  })

  it('validates ChatSummary with parentTask/subtasks and projects them cleanly for older peers', () => {
    const parent = makeBaseTaskSummary()
    expect(chatSummarySchema.safeParse(parent).success).toBe(true)
    expect(isSubtaskSummary(parent)).toBe(false)

    const { subtasks: _removedSubtasks, ...parentWithoutSubtasks } = parent
    const child: ChatSummary = {
      ...parentWithoutSubtasks,
      chatId: 'child0000001',
      parentTask: {
        linkId: 'sub_001',
        parent: { nodeId: 'dev-a', chatId: 'parent000001', projectPath: '/work/starhive' },
        ancestors: [],
        depth: 1,
        relation: 'subtask',
        goal: '更新共享协议字段',
        idempotencyKey: 'idem-1',
        parentTitle: '父任务',
        createdAt: '2026-11-25T00:00:00.000Z',
      },
    }
    expect(chatSummarySchema.safeParse(child).success).toBe(true)
    expect(isSubtaskSummary(child)).toBe(true)

    const withoutSubtasks = projectChatSummaryWithoutSubtasks(child)
    expect(withoutSubtasks.parentTask).toBeUndefined()
    expect(withoutSubtasks.kind).toBe('task')

    const withoutTasks = projectChatSummaryWithoutTasks(parent)
    expect(withoutTasks.subtasks).toBeUndefined()
    expect(withoutTasks.kind).toBeUndefined()

    const v2 = projectChatSummaryToV2(child)
    expect(v2.parentTask).toBeUndefined()
    expect(v2.subtasks).toBeUndefined()
  })

  it('blocks cyclic project dispatch and excessive nesting depth without central DB', () => {
    const parent = { nodeId: 'dev-a', chatId: 'p1', projectPath: '/work/repo-a' }
    expect(
      validateSubtaskAncestry({
        parent,
        ancestors: [],
        depth: 1,
        targetNodeId: 'dev-b',
        targetProjectPath: '/work/repo-b',
      }),
    ).toEqual({ ok: true })

    // 目标命中父项目 -> 拒绝循环
    const cyclic = validateSubtaskAncestry({
      parent,
      ancestors: [],
      depth: 1,
      targetNodeId: 'dev-a',
      targetProjectPath: '/work/repo-a',
    })
    expect(cyclic.ok).toBe(false)

    // 深度超过上限 -> 拒绝递归
    const tooDeep = validateSubtaskAncestry({
      parent,
      ancestors: [],
      depth: MAX_SUBTASK_DEPTH + 1,
      targetNodeId: 'dev-b',
      targetProjectPath: '/work/repo-b',
    })
    expect(tooDeep.ok).toBe(false)
  })

  it('registers starhive-cross-task in SYSTEM_SKILLS with zero resident brief', () => {
    const skill = SYSTEM_SKILLS.find(item => item.id === STARHIVE_CROSS_TASK_SKILL_ID)
    expect(skill).toBeDefined()
    expect(skill!.body).toContain('stop_subtask')
    expect(skill!.body).toContain('archive_subtask')
    expect(skill!.body).toContain('starhive-tasks')
    expect(skill!.body).toContain('$STARHIVE_SUBTASK_PARENT')
    expect(renderSystemSkillBrief(skill!, 'claude')).toBe('')
    expect(renderSystemSkillBrief(skill!, 'agy')).toBe('')
  })

  it('registers subtask.archive in brokerOps and SUBTASK_NODE_OPS', async () => {
    const { brokerOps, SUBTASK_NODE_OPS, subtaskArchiveBodySchema, taskArchiveBodySchema } =
      await import('./index.js')
    expect(SUBTASK_NODE_OPS).toContain('subtask.archive')
    expect(brokerOps['subtask.archive'].direction).toBe('gateway->broker')
    expect(
      subtaskArchiveBodySchema.safeParse({
        chatId: 'child0000001',
        parentNodeId: 'dev-a',
        parentChatId: 'parent000001',
        force: true,
      }).success,
    ).toBe(true)
    expect(
      taskArchiveBodySchema.safeParse({
        chatId: 'parent000001',
        archiveSubtasks: false,
        forceSubtasks: true,
      }).success,
    ).toBe(true)
  })
})
