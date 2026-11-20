import { describe, expect, it } from 'vitest'

import {
  MAX_GIT_PATHS,
  gitBranchesResponseSchema,
  gitStatusResponseSchema,
  parseBrokerFrame,
  parseBrokerResponse,
  parseUiFrame,
  parseUiResponse,
  type BrokerReqOp,
  type UiReqOp,
} from './index.js'

interface ReqCase {
  op: BrokerReqOp
  body: unknown
  response: unknown
  invalid: unknown
}

const gitReqCases: ReqCase[] = [
  {
    op: 'git.status',
    body: { root: '/home/user/project' },
    response: {
      branch: 'main',
      ahead: 1,
      behind: 0,
      upstream: 'origin/main',
      changes: [
        { path: 'src/a.ts', index: 'modified', workingTree: 'modified', kind: 'modified' },
        { path: 'new.ts', index: 'unmodified', workingTree: 'untracked', kind: 'untracked' },
      ],
    },
    invalid: { root: '/home/user/project', ahead: -1 },
  },
  {
    op: 'git.diffBase',
    body: { root: '/home/user/project', path: 'src/a.ts', ref: 'HEAD', offset: 0, length: 4096 },
    response: { data: 'aGk=', eof: true, totalSize: 2 },
    invalid: { root: '/home/user/project', path: 'src/a.ts', ref: 'WORKTREE' },
  },
  {
    op: 'git.stage',
    body: { root: '/home/user/project', paths: ['src/a.ts'] },
    response: {},
    invalid: { root: '/home/user/project', paths: [] },
  },
  {
    op: 'git.unstage',
    body: { root: '/home/user/project', paths: ['src/a.ts'] },
    response: {},
    invalid: { root: '/home/user/project', paths: 'src/a.ts' },
  },
  {
    op: 'git.discard',
    body: { root: '/home/user/project', paths: ['src/a.ts'] },
    response: {},
    invalid: { root: '', paths: ['src/a.ts'] },
  },
  {
    op: 'git.commit',
    body: { root: '/home/user/project', message: 'fix: editor' },
    response: {},
    invalid: { root: '/home/user/project', message: '' },
  },
  {
    op: 'git.branches',
    body: { root: '/home/user/project' },
    response: {
      current: 'main',
      branches: [
        { name: 'main', current: true },
        { name: 'origin/main', current: false, remote: true },
      ],
    },
    invalid: { root: '/home/user/project', extra: true },
  },
  {
    op: 'git.checkout',
    body: { root: '/home/user/project', branch: 'feat/editor' },
    response: {},
    invalid: { root: '/home/user/project', branch: '' },
  },
]

const reqFrame = (op: string, body: unknown, id: string | number = 1): unknown => ({ t: 'req', id, op, body })
const resFrame = (id: string | number, body: unknown): unknown => ({ t: 'res', id, ok: true, body })
const withDevice = (body: unknown): Record<string, unknown> => ({
  deviceId: 'dev-1',
  ...(body as Record<string, unknown>),
})

describe.each(gitReqCases)('broker req $op', testCase => {
  it('接受合法请求与响应', () => {
    expect(parseBrokerFrame(JSON.stringify(reqFrame(testCase.op, testCase.body))).ok).toBe(true)
    expect(
      parseBrokerResponse(testCase.op, JSON.stringify(resFrame(9, testCase.response))).ok,
    ).toBe(true)
  })

  it('拒绝非法 body 与多余字段', () => {
    expect(parseBrokerFrame(JSON.stringify(reqFrame(testCase.op, testCase.invalid))).ok).toBe(false)
    expect(
      parseBrokerFrame(
        JSON.stringify(reqFrame(testCase.op, { ...(testCase.body as object), __extra: true })),
      ).ok,
    ).toBe(false)
  })
})

describe.each(gitReqCases)('ui req $op', testCase => {
  const uiOp = testCase.op as UiReqOp
  it('UI body 追加 deviceId，响应同构', () => {
    expect(parseUiFrame(JSON.stringify(reqFrame(uiOp, withDevice(testCase.body)))).ok).toBe(true)
    expect(parseUiResponse(uiOp, JSON.stringify(resFrame(9, testCase.response))).ok).toBe(true)
    expect(parseUiFrame(JSON.stringify(reqFrame(uiOp, testCase.body))).ok).toBe(false)
    expect(parseUiFrame(JSON.stringify(reqFrame(uiOp, withDevice(testCase.invalid)))).ok).toBe(false)
  })
})

describe('git 状态枚举与上限', () => {
  it('branch 可为 null（detached HEAD）', () => {
    expect(
      gitStatusResponseSchema.safeParse({ branch: null, ahead: 0, behind: 0, changes: [] }).success,
    ).toBe(true)
    expect(gitStatusResponseSchema.safeParse({ branch: '', ahead: 0, behind: 0, changes: [] }).success).toBe(
      false,
    )
  })

  it('非法状态字母被拒绝', () => {
    expect(
      gitStatusResponseSchema.safeParse({
        branch: 'main',
        ahead: 0,
        behind: 0,
        changes: [{ path: 'a.ts', index: 'M', workingTree: 'modified', kind: 'modified' }],
      }).success,
    ).toBe(false)
  })

  it('branches 响应结构', () => {
    expect(
      gitBranchesResponseSchema.safeParse({ current: null, branches: [{ name: 'main', current: false }] })
        .success,
    ).toBe(true)
  })

  it('批量路径上限', () => {
    const paths = Array.from({ length: MAX_GIT_PATHS }, (_, index) => `f${index}.ts`)
    expect(parseBrokerFrame(JSON.stringify(reqFrame('git.stage', { root: '/r', paths }))).ok).toBe(
      true,
    )
    expect(
      parseBrokerFrame(JSON.stringify(reqFrame('git.stage', { root: '/r', paths: [...paths, 'extra.ts'] })))
        .ok,
    ).toBe(false)
  })
})
