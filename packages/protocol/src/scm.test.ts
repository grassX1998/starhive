import { describe, expect, it } from 'vitest'
import {
  BROKER_FEATURES,
  hasScmV1,
  isScmV1OnlyOp,
  parseBrokerFrame,
  parseUiFrame,
  projectChatSummaryToV2,
  projectChatSummaryWithoutScm,
  projectChatSummaryWithoutTasks,
  scmAccountSummarySchema,
  type ChatSummary,
} from './index.js'

function reqFrame(op: string, body: unknown, id = 'r1'): string {
  return JSON.stringify({ t: 'req', id, op, body })
}

function makeChatSummary(withRemoteStatus = true): ChatSummary {
  return {
    chatId: 'abcdefgh1234',
    engine: 'claude',
    cwd: '/wt/repo/feat-1',
    mode: 'default',
    turnState: 'idle',
    pendingApprovals: 0,
    kind: 'task',
    projectPath: '/repo',
    worktree: {
      path: '/wt/repo/feat-1',
      branch: 'feat/1',
      baseBranch: 'main',
      managed: true,
    },
    ...(withRemoteStatus
      ? {
          remoteStatus: {
            provider: 'github' as const,
            host: 'github.com',
            ownerRepo: 'org/repo',
            branch: 'feat/1',
            baseBranch: 'main',
            pr: {
              number: 42,
              title: 'feat: parallel tasks',
              url: 'https://github.com/org/repo/pull/42',
              state: 'open' as const,
              draft: false,
            },
            ci: {
              state: 'passed' as const,
              total: 1,
              passed: 1,
              failed: 0,
              pending: 0,
              checks: [
                {
                  id: 'chk-1',
                  name: 'ci / test',
                  status: 'completed' as const,
                  conclusion: 'success' as const,
                },
              ],
            },
            mergedIntoBase: false,
            syncedAt: '2026-11-25T10:00:00.000Z',
          },
        }
      : {}),
    createdAt: '2026-11-25T09:00:00.000Z',
    updatedAt: '2026-11-25T10:00:00.000Z',
    lastSeq: 2,
  }
}

describe('scm.v1 protocol schemas & negotiation', () => {
  it('registers scm.v1 in BROKER_FEATURES and checks hasScmV1 / isScmV1OnlyOp', () => {
    expect(BROKER_FEATURES).toContain('scm.v1')
    expect(hasScmV1(['chat.v3'])).toBe(false)
    expect(hasScmV1(['scm.v1'])).toBe(true)

    expect(isScmV1OnlyOp('git.remoteInfo')).toBe(true)
    expect(isScmV1OnlyOp('git.fetch')).toBe(true)
    expect(isScmV1OnlyOp('git.push')).toBe(true)
    expect(isScmV1OnlyOp('scm.accountList')).toBe(true)
    expect(isScmV1OnlyOp('scm.accountPut')).toBe(true)
    expect(isScmV1OnlyOp('scm.accountDelete')).toBe(true)
    expect(isScmV1OnlyOp('scm.accountTest')).toBe(true)
    expect(isScmV1OnlyOp('scm.projectGet')).toBe(true)
    expect(isScmV1OnlyOp('scm.projectPut')).toBe(true)
    expect(isScmV1OnlyOp('scm.prCreate')).toBe(true)
    expect(isScmV1OnlyOp('task.refreshRemote')).toBe(true)
    expect(isScmV1OnlyOp('task.failedCheckLog')).toBe(true)
    expect(isScmV1OnlyOp('task.deliveryUpdate')).toBe(true)
    expect(isScmV1OnlyOp('task.remoteStatus')).toBe(true)
    expect(isScmV1OnlyOp('git.status')).toBe(false)
    expect(isScmV1OnlyOp('task.create')).toBe(false)
  })

  it('rejects raw token in strict ScmAccountSummary', () => {
    const valid = scmAccountSummarySchema.safeParse({
      accountId: 'scm_1',
      provider: 'github',
      name: 'Personal GitHub',
      host: 'github.com',
      apiBaseUrl: 'https://api.github.com',
      username: 'octocat',
      tokenSet: true,
      tokenHint: '••••abcd',
      proxyMode: 'auto',
      updatedAt: '2026-11-25T10:00:00.000Z',
    })
    expect(valid.success).toBe(true)

    const leaked = scmAccountSummarySchema.safeParse({
      accountId: 'scm_1',
      provider: 'github',
      name: 'Personal GitHub',
      host: 'github.com',
      apiBaseUrl: 'https://api.github.com',
      token: 'ghp_secret_value',
      tokenSet: true,
      proxyMode: 'auto',
      updatedAt: '2026-11-25T10:00:00.000Z',
    })
    expect(leaked.success).toBe(false)
  })

  it('validates broker and ui frames for git.remoteInfo / fetch / push and scm.* ops', () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['git.remoteInfo', { root: '/repo' }],
      ['git.fetch', { root: '/repo', remote: 'origin', ref: 'main' }],
      ['git.push', { root: '/repo', branch: 'feat/1', setUpstream: true }],
      ['scm.accountList', {}],
      [
        'scm.accountPut',
        {
          provider: 'gitlab',
          name: 'Work GitLab',
          host: 'git.example.com',
          apiBaseUrl: 'https://git.example.com/api/v4',
          token: 'glpat-secret',
          proxyMode: 'direct',
        },
      ],
      ['scm.accountDelete', { accountId: 'scm_1' }],
      ['scm.accountTest', { accountId: 'scm_1' }],
      ['scm.projectGet', { projectPath: '/repo' }],
      [
        'scm.projectPut',
        {
          projectPath: '/repo',
          config: {
            remoteName: 'origin',
            accountId: 'scm_1',
            preferHttpsWithToken: true,
            defaultBranch: 'main',
            worktreeInclude: ['.env', '.env.local'],
            setupCommand: 'pnpm install --frozen-lockfile',
            ciMonitorEnabled: true,
          },
        },
      ],
      [
        'scm.prCreate',
        {
          chatId: 'abcdefgh1234',
          title: 'Add PR',
          draft: false,
          autoMerge: true,
          mergeMethod: 'squash',
          autoFixCi: true,
          autoResolveConflict: true,
        },
      ],
      ['task.refreshRemote', { chatId: 'abcdefgh1234' }],
      ['task.failedCheckLog', { chatId: 'abcdefgh1234', checkId: 'chk_101' }],
      [
        'task.deliveryUpdate',
        {
          chatId: 'abcdefgh1234',
          action: 'configure',
          autoMerge: true,
          autoFixCi: true,
          autoResolveConflict: true,
        },
      ],
    ]

    for (const [op, body] of cases) {
      expect(parseBrokerFrame(reqFrame(op, body)).ok).toBe(true)
      expect(parseUiFrame(reqFrame(op, { deviceId: 'dev-1', ...body })).ok).toBe(true)
    }

    const remoteEvtBody = {
      chatId: 'abcdefgh1234',
      status: makeChatSummary(true).remoteStatus,
    }
    expect(
      parseBrokerFrame(JSON.stringify({ t: 'evt', op: 'task.remoteStatus', body: remoteEvtBody }))
        .ok,
    ).toBe(true)
    expect(
      parseUiFrame(
        JSON.stringify({
          t: 'evt',
          op: 'task.remoteStatus',
          body: { deviceId: 'dev-1', ...remoteEvtBody },
        }),
      ).ok,
    ).toBe(true)
  })

  it('strips remoteStatus in v2, non-tasks, and non-scm ChatSummary projections', () => {
    const summary = makeChatSummary(true)

    const noScm = projectChatSummaryWithoutScm(summary)
    expect(noScm).not.toHaveProperty('remoteStatus')
    expect(noScm.kind).toBe('task')

    const noTasks = projectChatSummaryWithoutTasks(summary)
    expect(noTasks).not.toHaveProperty('kind')
    expect(noTasks).not.toHaveProperty('remoteStatus')

    const v2 = projectChatSummaryToV2(summary)
    expect(v2).not.toHaveProperty('kind')
    expect(v2).not.toHaveProperty('remoteStatus')
  })
})
