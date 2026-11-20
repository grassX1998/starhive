import type { Project, SessionInfo } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import {
  groupSessions,
  MAX_PROJECT_SUGGESTIONS,
  normalizeProjectPath,
  parseProjectKey,
  projectForCwd,
  projectKey,
  reassignAfterRemoval,
  visibleShells,
  type NormalizeProjectPathResult,
} from './projects'

const HOME = '/home/u'

function at(seconds: number): string {
  return new Date(Date.UTC(2026, 10, 20, 0, 0, seconds)).toISOString()
}

function makeProject(deviceId: string, path: string, addedAt = at(0)): Project {
  return { deviceId, path, addedAt }
}

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    name: 'shell-1',
    kind: 'shell',
    cwd: `${HOME}/projects/starhive`,
    createdAt: at(1),
    pid: 100,
    attachedClients: 0,
    ...overrides,
  }
}

describe('normalizeProjectPath', () => {
  const cases: Array<{
    name: string
    input: string
    home?: string | null
    expected: NormalizeProjectPathResult
  }> = [
    { name: '根目录保持 /', input: '/', expected: { status: 'ok', path: '/' } },
    {
      name: '普通绝对路径原样返回',
      input: '/home/u/projects/starhive',
      expected: { status: 'ok', path: '/home/u/projects/starhive' },
    },
    {
      name: '去掉尾斜杠',
      input: '/home/u/projects/starhive/',
      expected: { status: 'ok', path: '/home/u/projects/starhive' },
    },
    {
      name: '合并重复斜杠',
      input: '//home///u//projects/',
      expected: { status: 'ok', path: '/home/u/projects' },
    },
    {
      name: '去掉 . 段与尾斜杠',
      input: '/home/./u/./projects/.',
      expected: { status: 'ok', path: '/home/u/projects' },
    },
    { name: '纯斜杠归一为 /', input: '///', expected: { status: 'ok', path: '/' } },
    {
      name: '保留大小写',
      input: '/Home/u/Projects/starhive',
      expected: { status: 'ok', path: '/Home/u/Projects/starhive' },
    },
    {
      name: '展开 ~',
      input: '~',
      home: HOME,
      expected: { status: 'ok', path: HOME },
    },
    {
      name: '展开 ~/ 前缀',
      input: '~/work/data/',
      home: HOME,
      expected: { status: 'ok', path: `${HOME}/work/data` },
    },
    {
      name: 'home 自身带重复斜杠与尾斜杠也能展开',
      input: '~/work',
      home: `${HOME}//`,
      expected: { status: 'ok', path: `${HOME}/work` },
    },
    {
      name: '缺 home 时延后（~）',
      input: '~',
      expected: { status: 'deferred', reason: 'home_unknown' },
    },
    {
      name: '缺 home 时延后（~/…）',
      input: '~/work',
      expected: { status: 'deferred', reason: 'home_unknown' },
    },
    {
      name: '缺 home 不影响绝对路径',
      input: '/srv/data',
      expected: { status: 'ok', path: '/srv/data' },
    },
    {
      name: 'home 非绝对视为未知',
      input: '~/work',
      home: 'home/u',
      expected: { status: 'deferred', reason: 'home_unknown' },
    },
    {
      name: 'home 含 .. 视为不可信',
      input: '~/work',
      home: '/home/../etc',
      expected: { status: 'deferred', reason: 'home_unknown' },
    },
    {
      name: '拒绝 ~user',
      input: '~u/work',
      home: HOME,
      expected: { status: 'invalid', reason: 'user_home' },
    },
    {
      name: '拒绝裸 ~user',
      input: '~u',
      home: HOME,
      expected: { status: 'invalid', reason: 'user_home' },
    },
    {
      name: '拒绝相对路径',
      input: 'projects/starhive',
      expected: { status: 'invalid', reason: 'relative' },
    },
    {
      name: '拒绝空路径',
      input: '',
      expected: { status: 'invalid', reason: 'empty' },
    },
    {
      name: '拒绝 NUL',
      input: '/srv/a\0b',
      expected: { status: 'invalid', reason: 'nul' },
    },
    {
      name: '拒绝 .. 段（中段）',
      input: '/srv/a/../b',
      expected: { status: 'invalid', reason: 'parent_segment' },
    },
    {
      name: '拒绝 .. 段（末尾）',
      input: '/srv/a/..',
      expected: { status: 'invalid', reason: 'parent_segment' },
    },
    {
      name: '展开后的 home 内出现 .. 也拒绝',
      input: '~/../etc',
      home: HOME,
      expected: { status: 'invalid', reason: 'parent_segment' },
    },
  ]

  it.each(cases)('$name', ({ input, home, expected }) => {
    expect(normalizeProjectPath(input, home)).toEqual(expected)
  })
})

describe('projectKey / parseProjectKey', () => {
  const pairs: Array<[string, string]> = [
    ['d-1', '/home/u/projects/starhive'],
    ['d:1/2', '/srv/a b/中文/🎉/colon:percent%'],
    ['device\u0000x', '/nul/\u0000/path'],
    ['9', '/root'],
  ]

  it.each(pairs)('设备 %s 的路径可逆', (deviceId, path) => {
    expect(parseProjectKey(projectKey(deviceId, path))).toEqual({ deviceId, path })
  })

  it('不同组合不会产生相同键', () => {
    expect(projectKey('a', '/b/c')).not.toBe(projectKey('a/b', '/c'))
    expect(projectKey('a', '/b')).not.toBe(projectKey('a', 'b'))
  })

  const invalidKeys = ['', 'abc:/x', ':x', '3:abc', '2:/x', 'x:1:/y']
  it.each(invalidKeys)('结构不成立的键返回 undefined：%s', key => {
    expect(parseProjectKey(key)).toBeUndefined()
  })
})

describe('projectForCwd', () => {
  it('根项目匹配所有路径', () => {
    const projects = [makeProject('d-1', '/')]
    expect(projectForCwd(projects, 'd-1', '/srv/any/where')?.path).toBe('/')
    expect(projectForCwd(projects, 'd-1', '/')?.path).toBe('/')
  })

  it('嵌套项目取最深匹配', () => {
    const projects = [makeProject('d-1', '/repo'), makeProject('d-1', '/repo/pkg')]
    expect(projectForCwd(projects, 'd-1', '/repo/pkg/src/index.ts')?.path).toBe('/repo/pkg')
    expect(projectForCwd(projects, 'd-1', '/repo/src')?.path).toBe('/repo')
  })

  it('按完整目录段匹配：/a/bc 不属于 /a/b', () => {
    const projects = [makeProject('d-1', '/a/b')]
    expect(projectForCwd(projects, 'd-1', '/a/bc')).toBeUndefined()
    expect(projectForCwd(projects, 'd-1', '/a/b/c')).toBeDefined()
  })

  it('不匹配其他设备的项目', () => {
    const projects = [makeProject('d-2', '/repo')]
    expect(projectForCwd(projects, 'd-1', '/repo/src')).toBeUndefined()
  })

  it('cwd 用 home 展开后匹配', () => {
    const projects = [makeProject('d-1', `${HOME}/work/app`)]
    expect(projectForCwd(projects, 'd-1', '~/work/app', HOME)?.path).toBe(`${HOME}/work/app`)
  })

  it('缺 home 时 ~ cwd 无归属，绝对 cwd 照常匹配', () => {
    const projects = [makeProject('d-1', '/srv/app')]
    expect(projectForCwd(projects, 'd-1', '~/srv/app')).toBeUndefined()
    expect(projectForCwd(projects, 'd-1', '/srv/app/x')?.path).toBe('/srv/app')
  })

  it('cwd 异常返回无归属（即使存在根项目）', () => {
    const projects = [makeProject('d-1', '/')]
    expect(projectForCwd(projects, 'd-1', '/a/../b')).toBeUndefined()
    expect(projectForCwd(projects, 'd-1', 'relative')).toBeUndefined()
  })

  it('忽略无法规范化的项目路径', () => {
    const projects = [makeProject('d-1', '/bad/../path'), makeProject('d-1', '/srv')]
    expect(projectForCwd(projects, 'd-1', '/srv/x')?.path).toBe('/srv')
  })
})

describe('groupSessions', () => {
  const device = { deviceId: 'd-1', home: HOME }

  it('按项目归属、排序并保留空项目', () => {
    const projects = [
      makeProject('d-1', '/repo/pkg'),
      makeProject('d-1', '/repo'),
      makeProject('d-1', '/empty'),
      makeProject('d-2', '/other-device'),
    ]
    const sessions = [
      makeSession({ name: 'b', cwd: '/repo/pkg/src', createdAt: at(3) }),
      makeSession({ name: 'a', cwd: '/repo/pkg', createdAt: at(2) }),
      makeSession({ name: 'root', cwd: '/repo/README.md', createdAt: at(1) }),
    ]

    const result = groupSessions(sessions, projects, device)
    expect(result.groups.map(group => group.path)).toEqual(['/empty', '/repo', '/repo/pkg'])
    expect(result.groups.map(group => group.sessions.map(session => session.name))).toEqual([
      [],
      ['root'],
      ['a', 'b'],
    ])
    expect(result.groups[2]?.key).toBe(projectKey('d-1', '/repo/pkg'))
    expect(result.loose).toEqual([])
  })

  it('cwd 漂移到项目子目录仍归属，漂到外部变其他会话', () => {
    const projects = [makeProject('d-1', '/repo/pkg')]
    const inside = makeSession({ name: 'inside', cwd: '/repo/pkg/deep/dir' })
    const drifted = makeSession({ name: 'drifted', cwd: '/repo/pkg-sibling' })

    const result = groupSessions([inside, drifted], projects, device)
    expect(result.groups[0]?.sessions.map(session => session.name)).toEqual(['inside'])
    expect(result.loose.map(session => session.name)).toEqual(['drifted'])
  })

  it('异常 cwd 进入其他会话且不生成建议', () => {
    const projects = [makeProject('d-1', '/repo')]
    const sessions = [
      makeSession({ name: 'relative', cwd: 'not/absolute' }),
      makeSession({ name: 'parent', cwd: '/repo/../etc' }),
      makeSession({ name: 'tilde-no-home', cwd: '~/work' }),
    ]

    const result = groupSessions(sessions, projects, { deviceId: 'd-1' })
    expect(result.groups[0]?.sessions).toEqual([])
    expect(result.loose.map(session => session.name)).toEqual(['parent', 'relative', 'tilde-no-home'])
    expect(result.suggestions).toEqual([])
  })

  it('按 cwd 聚合未归属会话，排除 home 与异常 cwd，最多 3 条', () => {
    const projects = [makeProject('d-1', '/repo')]
    const sessions = [
      makeSession({ name: 'a1', cwd: '/srv/a' }),
      makeSession({ name: 'a2', cwd: '/srv/a' }),
      makeSession({ name: 'a3', cwd: '/srv//a/' }),
      makeSession({ name: 'b1', cwd: '/srv/b' }),
      makeSession({ name: 'b2', cwd: '/srv/b' }),
      makeSession({ name: 'c1', cwd: '/srv/c' }),
      makeSession({ name: 'c2', cwd: '/srv/c' }),
      makeSession({ name: 'd1', cwd: '/srv/d' }),
      makeSession({ name: 'at-home', cwd: HOME }),
      makeSession({ name: 'owned', cwd: '/repo/src' }),
      makeSession({ name: 'broken', cwd: '/srv/../x' }),
    ]

    const result = groupSessions(sessions, projects, device)
    expect(MAX_PROJECT_SUGGESTIONS).toBe(3)
    expect(result.suggestions).toEqual([
      { deviceId: 'd-1', path: '/srv/a', sessionCount: 3 },
      { deviceId: 'd-1', path: '/srv/b', sessionCount: 2 },
      { deviceId: 'd-1', path: '/srv/c', sessionCount: 2 },
    ])
  })

  it('~ 形式的 cwd 用可信 home 展开并参与归属', () => {
    const projects = [makeProject('d-1', `${HOME}/work/app`)]
    const session = makeSession({ cwd: '~/work/app' })

    const result = groupSessions([session], projects, device)
    expect(result.groups[0]?.sessions).toHaveLength(1)
    expect(result.loose).toEqual([])
  })
})

describe('reassignAfterRemoval', () => {
  const device = { deviceId: 'd-1', home: HOME }
  const parent = makeProject('d-1', '/repo')
  const child = makeProject('d-1', '/repo/pkg')
  const session = makeSession({ name: 'nested', cwd: '/repo/pkg/src' })

  it('移除子项目后会话进入父项目', () => {
    expect(reassignAfterRemoval([session], [parent, child], device).groups[1]?.sessions).toHaveLength(1)

    const result = reassignAfterRemoval([session], [parent], device)
    expect(result.groups).toHaveLength(1)
    expect(result.groups[0]?.path).toBe('/repo')
    expect(result.groups[0]?.sessions.map(item => item.name)).toEqual(['nested'])
    expect(result.loose).toEqual([])
  })

  it('移除全部项目后会话回到其他会话', () => {
    const result = reassignAfterRemoval([session], [], device)
    expect(result.groups).toEqual([])
    expect(result.loose.map(item => item.name)).toEqual(['nested'])
  })
})

describe('visibleShells', () => {
  const alpha = makeSession({ name: 'alpha', createdAt: at(1) })
  const beta = makeSession({ name: 'beta', createdAt: at(2) })

  it('默认显示全部归属会话，激活第一个', () => {
    const result = visibleShells([alpha, beta])
    expect(result.visible.map(session => session.name)).toEqual(['alpha', 'beta'])
    expect(result.active?.name).toBe('alpha')
  })

  it('遵守 activeShell', () => {
    const result = visibleShells([alpha, beta], {
      activeShell: { name: 'beta', createdAt: beta.createdAt },
    })
    expect(result.active?.name).toBe('beta')
  })

  it('activeShell 失效时回退到第一个可见项', () => {
    const result = visibleShells([alpha, beta], {
      hiddenShells: [{ name: 'alpha', createdAt: alpha.createdAt }],
      activeShell: { name: 'gone', createdAt: at(9) },
    })
    expect(result.visible.map(session => session.name)).toEqual(['beta'])
    expect(result.active?.name).toBe('beta')
  })

  it('被隐藏的旧会话同名重建后重新可见', () => {
    const oldAlpha = makeSession({ name: 'alpha', createdAt: at(1) })
    const rebuiltAlpha = makeSession({ name: 'alpha', createdAt: at(5) })
    const result = visibleShells([rebuiltAlpha], {
      hiddenShells: [{ name: 'alpha', createdAt: oldAlpha.createdAt }],
      activeShell: { name: 'alpha', createdAt: oldAlpha.createdAt },
    })
    expect(result.visible.map(session => session.name)).toEqual(['alpha'])
    expect(result.active?.createdAt).toBe(rebuiltAlpha.createdAt)
  })

  it('全部隐藏时没有可见项与激活项', () => {
    const result = visibleShells([alpha], {
      hiddenShells: [{ name: 'alpha', createdAt: alpha.createdAt }],
      activeShell: { name: 'alpha', createdAt: alpha.createdAt },
    })
    expect(result.visible).toEqual([])
    expect(result.active).toBeUndefined()
  })
})
