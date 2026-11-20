import { describe, expect, it } from 'vitest'

import {
  mapStatusChar,
  parseBranchLine,
  parseBranches,
  parseStatus,
  toChangeKind,
} from './parser.js'

describe('parseStatus', () => {
  it('解析分支/ahead/behind/upstream 与全部变更类型（含重命名、复制、冲突、中文空格路径）', () => {
    const output = [
      '## main...origin/main [ahead 1, behind 2]',
      ' M src/a.ts',
      'A  new file.ts',
      'R  renamed.ts',
      'orig.ts',
      'C  copied.ts',
      'src.ts',
      '?? 中文 文件.txt',
      'UU conflicted.ts',
      'T  type.ts',
      '!! ignored.log',
      '',
    ].join('\0')

    const parsed = parseStatus(output)
    expect(parsed.branch).toBe('main')
    expect(parsed.ahead).toBe(1)
    expect(parsed.behind).toBe(2)
    expect(parsed.upstream).toBe('origin/main')
    expect(parsed.changes).toEqual([
      { path: 'src/a.ts', index: 'unmodified', workingTree: 'modified', kind: 'modified' },
      { path: 'new file.ts', index: 'added', workingTree: 'unmodified', kind: 'added' },
      {
        path: 'renamed.ts',
        origPath: 'orig.ts',
        index: 'renamed',
        workingTree: 'unmodified',
        kind: 'renamed',
      },
      {
        path: 'copied.ts',
        origPath: 'src.ts',
        index: 'copied',
        workingTree: 'unmodified',
        kind: 'copied',
      },
      {
        path: '中文 文件.txt',
        index: 'untracked',
        workingTree: 'untracked',
        kind: 'untracked',
      },
      {
        path: 'conflicted.ts',
        index: 'conflicted',
        workingTree: 'conflicted',
        kind: 'conflicted',
      },
      { path: 'type.ts', index: 'typeChanged', workingTree: 'unmodified', kind: 'typeChanged' },
    ])
  })

  it('detached HEAD 时 branch 为 null', () => {
    const parsed = parseStatus('## HEAD (no branch)\0')
    expect(parsed).toMatchObject({ branch: null, ahead: 0, behind: 0, changes: [] })
  })

  it('空仓库（No commits yet）仍给出分支名', () => {
    expect(parseBranchLine('No commits yet on main')).toMatchObject({ branch: 'main' })
    expect(parseBranchLine('Initial commit on trunk')).toMatchObject({ branch: 'trunk' })
  })

  it('无 upstream / upstream gone / 只 ahead', () => {
    expect(parseBranchLine('dev')).toEqual({ branch: 'dev', ahead: 0, behind: 0 })
    expect(parseBranchLine('main...origin/main [gone]')).toEqual({
      branch: 'main',
      ahead: 0,
      behind: 0,
      upstream: 'origin/main',
    })
    expect(parseBranchLine('main...origin/main [ahead 3]')).toEqual({
      branch: 'main',
      ahead: 3,
      behind: 0,
      upstream: 'origin/main',
    })
  })

  it('删除/工作区状态与冲突组合都映射正确', () => {
    const parsed = parseStatus(['## main', ' D gone.ts', 'AD added-then-deleted.ts', 'DD both.ts', ''].join('\0'))
    expect(parsed.changes).toEqual([
      { path: 'gone.ts', index: 'unmodified', workingTree: 'deleted', kind: 'deleted' },
      { path: 'added-then-deleted.ts', index: 'added', workingTree: 'deleted', kind: 'deleted' },
      { path: 'both.ts', index: 'conflicted', workingTree: 'conflicted', kind: 'conflicted' },
    ])
  })
})

describe('状态字符映射', () => {
  it.each([
    [' ', 'unmodified'],
    ['M', 'modified'],
    ['A', 'added'],
    ['D', 'deleted'],
    ['R', 'renamed'],
    ['C', 'copied'],
    ['T', 'typeChanged'],
    ['U', 'conflicted'],
    ['?', 'untracked'],
    ['!', 'ignored'],
  ] as const)('%s → %s', (char, expected) => {
    expect(mapStatusChar(char)).toBe(expected)
  })

  it('toChangeKind 优先冲突与 index 重命名，忽略 unmodified/ignored', () => {
    expect(toChangeKind('conflicted', 'modified')).toBe('conflicted')
    expect(toChangeKind('renamed', 'modified')).toBe('renamed')
    expect(toChangeKind('unmodified', 'untracked')).toBe('untracked')
    expect(toChangeKind('unmodified', 'unmodified')).toBeNull()
    expect(toChangeKind('ignored', 'ignored')).toBeNull()
  })
})

describe('parseBranches', () => {
  it('解析本地/远端分支，标出 current 并跳过 origin/HEAD', () => {
    const output = [
      '*\0main\0refs/heads/main',
      ' \0feat/中文 分支\0refs/heads/feat/中文 分支',
      ' \0origin/main\0refs/remotes/origin/main',
      ' \0origin/HEAD\0refs/remotes/origin/HEAD',
      '',
    ].join('\n')

    const parsed = parseBranches(output)
    expect(parsed.current).toBe('main')
    expect(parsed.branches).toEqual([
      { name: 'main', current: true },
      { name: 'feat/中文 分支', current: false },
      { name: 'origin/main', current: false, remote: true },
    ])
  })

  it('detached HEAD 时 current 为 null', () => {
    const parsed = parseBranches(' \0main\0refs/heads/main\n \0origin/main\0refs/remotes/origin/main\n')
    expect(parsed.current).toBeNull()
  })
})
