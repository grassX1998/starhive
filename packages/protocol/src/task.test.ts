import { describe, expect, it } from 'vitest'

import {
  ERROR_CODES,
  hasTasksV1,
  isTasksV1DiffBaseBody,
  isTasksV1OnlyOp,
  parseBrokerFrame,
  parseBrokerResponse,
  parseUiFrame,
  parseUiResponse,
  projectChatSummaryToV2,
  projectChatSummaryWithoutTasks,
  projectLegacyUiEventBody,
  type BrokerEvtOp,
  type BrokerReqOp,
  type ChatSummary,
  type UiEvtOp,
  type UiReqOp,
} from './index.js'
import {
  parseBrokerFrame as v1ParseBrokerFrame,
  parseUiFrame as v1ParseUiFrame,
} from './__fixtures__/v113ce0c/index.js'
import {
  chatListResponseSchema as v2ChatListResponseSchema,
  chatSubscribeResponseSchema as v2ChatSubscribeResponseSchema,
} from './__fixtures__/v2ce78432/chat.js'

const createdAt = '2026-11-25T00:00:00.000Z'

const reqFrame = (op: string, body: unknown, id: string | number = 1): unknown => ({
  t: 'req',
  id,
  op,
  body,
})
const evtFrame = (op: string, body: unknown): unknown => ({ t: 'evt', op, body })
const resFrame = (id: string | number, body: unknown): unknown => ({
  t: 'res',
  id,
  ok: true,
  body,
})
const withDevice = (body: unknown): Record<string, unknown> => ({
  deviceId: 'dev-1',
  ...(body as Record<string, unknown>),
})

interface ReqCase {
  op: BrokerReqOp
  body: unknown
  response: unknown
  invalid: unknown
  stripClientProtoForUi?: boolean
}

const taskReqCases: ReqCase[] = [
  {
    op: 'git.worktreeList',
    body: { root: '/home/user/repo' },
    response: {
      worktrees: [
        {
          path: '/home/user/repo',
          branch: 'main',
          headSha: 'abc1234',
          isMain: true,
          locked: false,
          prunable: false,
        },
        {
          path: '/home/user/.local/share/starhive/worktrees/repo/feat-123456',
          branch: 'feat/task',
          isMain: false,
          locked: false,
          prunable: false,
        },
      ],
    },
    invalid: { root: '' },
  },
  {
    op: 'git.worktreeCreate',
    body: {
      root: '/home/user/repo',
      baseRef: 'main',
      branch: 'feat/task-1',
      fetchRemote: true,
      copyPatterns: ['.env.local'],
    },
    response: {
      path: '/home/user/.local/share/starhive/worktrees/repo/feat-task-1',
      branch: 'feat/task-1',
      baseBranch: 'main',
      copiedFiles: ['.env.local'],
    },
    invalid: { root: '/home/user/repo', baseRef: '' },
  },
  {
    op: 'git.worktreeRemove',
    body: { root: '/home/user/repo', path: '/tmp/wt/1', force: true },
    response: {},
    invalid: { root: '/home/user/repo', path: '/tmp/wt/1', force: 'yes' },
  },
  {
    op: 'git.branchRename',
    body: { root: '/home/user/repo', oldBranch: 'feat/old', newBranch: 'feat/new' },
    response: { branch: 'feat/new' },
    invalid: { root: '/home/user/repo', oldBranch: '', newBranch: 'feat/new' },
  },
  {
    op: 'git.branchDelete',
    body: { root: '/home/user/repo', branch: 'feat/old', force: false },
    response: {},
    invalid: { root: '/home/user/repo', branch: '' },
  },
  {
    op: 'git.diffBranch',
    body: { root: '/home/user/repo', baseRef: 'main' },
    response: {
      baseRef: 'main',
      aheadCommits: [{ sha: 'deadbeef', subject: 'feat: worktree', at: createdAt }],
      files: [{ path: 'src/a.ts', status: 'modified', additions: 10, deletions: 2 }],
    },
    invalid: { root: '/home/user/repo', baseRef: '' },
  },
  {
    op: 'git.mergeCheck',
    body: { root: '/tmp/wt/1', branch: 'feat/task', baseRef: 'main' },
    response: {
      isAncestor: false,
      hasCommits: true,
      dirtyFiles: 1,
      unpushedCommits: 2,
      headSha: 'deadbeef',
    },
    invalid: { root: '/tmp/wt/1', branch: '', baseRef: 'main' },
  },
  {
    op: 'task.create',
    body: {
      opId: 'op-1',
      projectPath: '/home/user/repo',
      engine: 'claude',
      mode: 'bypassPermissions',
      baseRef: 'main',
      branch: 'feat/task',
      fetchRemote: false,
      setupCommand: 'pnpm install --frozen-lockfile',
      copyPatterns: ['.env'],
      initialInput: {
        clientMessageId: 'msg-1',
        text: 'hello worktree',
        mentions: [{ path: 'README.md', startLine: 1, endLine: 10 }],
      },
      clientProto: 3,
    },
    response: {
      chatId: 'a1b2c3d4e5f6',
      worktree: {
        path: '/home/user/wt/feat-task',
        branch: 'feat/task',
        baseBranch: 'main',
      },
    },
    invalid: {
      opId: 'op-1',
      projectPath: '/home/user/repo',
      engine: 'claude',
      mode: 'full-access',
      baseRef: 'main',
    },
    stripClientProtoForUi: true,
  },
  {
    op: 'task.cancelSetup',
    body: { opId: 'op-1' },
    response: { cancelled: true },
    invalid: { opId: '' },
  },
  {
    op: 'task.archive',
    body: { chatId: 'a1b2c3d4e5f6', force: true, clientProto: 3 },
    response: {
      archived: true,
      reason: 'abandoned',
      cleanup: {
        worktreeRemoved: true,
        branchDeleted: true,
        terminalsKilled: 1,
        sharedByOthers: false,
      },
    },
    invalid: { chatId: 'bad', force: true },
    stripClientProtoForUi: true,
  },
]

describe('tasks.v1 schemas & negotiation helpers', () => {
  it('contains TASK_NOT_MERGED and validates hasTasksV1', () => {
    expect(ERROR_CODES).toContain('TASK_NOT_MERGED')
    expect(hasTasksV1(['tasks.v1'])).toBe(false)
    expect(hasTasksV1(['chat.v3', 'tasks.v1'])).toBe(true)
    expect(isTasksV1OnlyOp('task.create')).toBe(true)
    expect(isTasksV1OnlyOp('task.setupProgress')).toBe(true)
    expect(isTasksV1OnlyOp('git.worktreeCreate')).toBe(true)
    expect(isTasksV1OnlyOp('git.status')).toBe(false)
    expect(isTasksV1DiffBaseBody({ root: '/r', path: 'a.ts', ref: 'HEAD' })).toBe(false)
    expect(isTasksV1DiffBaseBody({ root: '/r', path: 'a.ts', ref: 'MERGE_BASE', baseRef: 'main' })).toBe(
      true,
    )
  })

  it('validates task.archive blocked response and MERGE_BASE git.diffBase', () => {
    expect(
      parseBrokerResponse(
        'task.archive',
        JSON.stringify(
          resFrame(1, {
            archived: false,
            blocked: {
              reason: 'not_merged',
              branch: 'feat/task',
              baseBranch: 'main',
              dirtyFiles: 2,
              unpushedCommits: 1,
            },
          }),
        ),
      ).ok,
    ).toBe(true)
    expect(
      parseBrokerFrame(
        JSON.stringify(
          reqFrame('git.diffBase', {
            root: '/tmp/wt',
            path: 'src/a.ts',
            ref: 'MERGE_BASE',
            baseRef: 'main',
          }),
        ),
      ).ok,
    ).toBe(true)
    expect(
      parseUiFrame(
        JSON.stringify(
          reqFrame('git.diffBase', {
            deviceId: 'dev-1',
            root: '/tmp/wt',
            path: 'src/a.ts',
            ref: 'MERGE_BASE',
            baseRef: 'main',
          }),
        ),
      ).ok,
    ).toBe(true)
  })

  it('validates task.setupProgress broker and ui events', () => {
    const body = {
      opId: 'op-1',
      chatId: 'a1b2c3d4e5f6',
      phase: 'running',
      branch: 'feat/task',
      worktreePath: '/tmp/wt/1',
      stages: [
        { id: 'fetch', status: 'skipped' },
        { id: 'checkout', status: 'done' },
        { id: 'files', status: 'done', detail: '2 files copied' },
        { id: 'setup-script', status: 'running', tail: ['line1', 'line2'] },
        { id: 'agent', status: 'pending' },
      ],
    }
    expect(parseBrokerFrame(JSON.stringify(evtFrame('task.setupProgress', body))).ok).toBe(true)
    expect(parseUiFrame(JSON.stringify(evtFrame('task.setupProgress', withDevice(body)))).ok).toBe(true)
  })
})

describe.each(taskReqCases)('tasks.v1 req $op', testCase => {
  it('broker frame accepts valid and rejects invalid / extra fields', () => {
    expect(parseBrokerFrame(JSON.stringify(reqFrame(testCase.op, testCase.body))).ok).toBe(true)
    expect(parseBrokerResponse(testCase.op, JSON.stringify(resFrame(1, testCase.response))).ok).toBe(
      true,
    )
    expect(parseBrokerFrame(JSON.stringify(reqFrame(testCase.op, testCase.invalid))).ok).toBe(false)
    expect(
      parseBrokerFrame(
        JSON.stringify(reqFrame(testCase.op, { ...(testCase.body as object), __extra: true })),
      ).ok,
    ).toBe(false)
  })

  it('ui frame appends deviceId and omits clientProto when chat-scoped', () => {
    const uiOp = testCase.op as UiReqOp
    const raw = { ...(testCase.body as Record<string, unknown>) }
    if (testCase.stripClientProtoForUi) delete raw.clientProto
    expect(parseUiFrame(JSON.stringify(reqFrame(uiOp, withDevice(raw)))).ok).toBe(true)
    expect(parseUiResponse(uiOp, JSON.stringify(resFrame(1, testCase.response))).ok).toBe(true)
    if (testCase.stripClientProtoForUi) {
      expect(
        parseUiFrame(
          JSON.stringify(reqFrame(uiOp, withDevice({ ...raw, clientProto: 3 }))),
        ).ok,
      ).toBe(false)
    }
  })
})

describe('tasks.v1 legacy projections and fixture compatibility', () => {
  const taskSummary: ChatSummary = {
    chatId: 'a1b2c3d4e5f6',
    engine: 'claude',
    cwd: '/tmp/wt/repo/feat-task',
    mode: 'bypassPermissions',
    turnState: 'idle',
    pendingApprovals: 0,
    archived: false,
    kind: 'task',
    projectPath: '/home/user/repo',
    worktree: {
      path: '/tmp/wt/repo/feat-task',
      branch: 'feat/task',
      baseBranch: 'main',
      managed: true,
    },
    archiveReason: 'merged',
    createdAt,
    updatedAt: createdAt,
    lastSeq: 2,
  }

  it('projects Task fields out for v2 and non-tasks.v1 v3 peers', () => {
    const withoutTasks = projectChatSummaryWithoutTasks(taskSummary)
    expect('kind' in withoutTasks).toBe(false)
    expect('projectPath' in withoutTasks).toBe(false)
    expect('worktree' in withoutTasks).toBe(false)
    expect('archiveReason' in withoutTasks).toBe(false)
    expect(withoutTasks.archived).toBe(false)

    const v2Summary = projectChatSummaryToV2(taskSummary)
    expect('archived' in v2Summary).toBe(false)
    expect('kind' in v2Summary).toBe(false)
    expect(
      v2ChatListResponseSchema.safeParse({ chats: [v2Summary] }).success,
    ).toBe(true)
    expect(
      v2ChatSubscribeResponseSchema.safeParse({
        subscriptionId: 'sub-1',
        summary: v2Summary,
        replayTo: 2,
      }).success,
    ).toBe(true)
  })

  it('drops task.setupProgress for legacy UI connections', () => {
    expect(
      projectLegacyUiEventBody('task.setupProgress', {
        deviceId: 'dev-1',
        opId: 'op-1',
        phase: 'running',
        stages: [],
      }),
    ).toBeUndefined()
    const eventOp: BrokerEvtOp = 'task.setupProgress'
    expect(v1ParseBrokerFrame(JSON.stringify(evtFrame(eventOp, { opId: 'op-1' }))).ok).toBe(false)
    const uiEventOp: UiEvtOp = 'task.setupProgress'
    expect(v1ParseUiFrame(JSON.stringify(evtFrame(uiEventOp, { deviceId: 'dev-1' }))).ok).toBe(false)
  })

  it('accepts git.mergeCheck response without optional hasCommits field', () => {
    const legacyMergeCheck = {
      isAncestor: true,
      dirtyFiles: 0,
      unpushedCommits: 0,
      headSha: 'deadbeef',
    }
    expect(
      parseBrokerResponse('git.mergeCheck', JSON.stringify(resFrame(1, legacyMergeCheck))).ok,
    ).toBe(true)
    expect(
      parseUiResponse('git.mergeCheck', JSON.stringify(resFrame(1, legacyMergeCheck))).ok,
    ).toBe(true)
  })
})
