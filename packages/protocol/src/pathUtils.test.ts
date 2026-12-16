import { describe, expect, it } from 'vitest'

import {
  areProjectPathsEqual,
  crossPlatformBasename,
  isAbsolutePath,
  isPosixAbsolutePath,
  isWindowsAbsolutePath,
  isWindowsPath,
  isWindowsUncPath,
  normalizeBotProjectPath,
  normalizeCrossPlatformPath,
  projectDisplayName,
} from './index.js'

describe('pathUtils cross-platform helpers', () => {
  it.each([
    ['C:\\Users\\alice\\qmt-diag', true, false, true, false, true],
    ['C:/Users/alice/qmt-diag', true, false, true, false, true],
    ['\\\\server\\share\\repo', false, true, true, false, true],
    ['\\\\server\\share', false, true, true, false, true],
    ['/home/user/repo', false, false, false, true, true],
    ['/', false, false, false, true, true],
    ['relative/repo', false, false, false, false, false],
    ['./repo', false, false, false, false, false],
  ])(
    'classifies path %s accurately',
    (input, winDrive, winUnc, winAny, posixAbs, anyAbs) => {
      expect(isWindowsAbsolutePath(input)).toBe(winDrive)
      expect(isWindowsUncPath(input)).toBe(winUnc)
      expect(isWindowsPath(input)).toBe(winAny)
      expect(isPosixAbsolutePath(input)).toBe(posixAbs)
      expect(isAbsolutePath(input)).toBe(anyAbs)
    },
  )

  it.each([
    ['C:\\Users\\alice\\qmt-diag', 'C:\\Users\\alice\\qmt-diag', 'qmt-diag', 'qmt-diag'],
    ['C:\\Users\\alice\\qmt-diag\\', 'C:\\Users\\alice\\qmt-diag', 'qmt-diag', 'qmt-diag'],
    ['C:/Users/alice/qmt-diag/', 'C:\\Users\\alice\\qmt-diag', 'qmt-diag', 'qmt-diag'],
    ['C:\\Users\\alice\\a\\..\\qmt-diag', 'C:\\Users\\alice\\qmt-diag', 'qmt-diag', 'qmt-diag'],
    ['C:\\', 'C:\\', '', 'C:\\'],
    ['C:/', 'C:\\', '', 'C:\\'],
    ['\\\\server\\share\\repo', '\\\\server\\share\\repo', 'repo', 'repo'],
    ['\\\\server\\share\\repo\\', '\\\\server\\share\\repo', 'repo', 'repo'],
    ['\\\\server\\share\\a\\..\\repo', '\\\\server\\share\\repo', 'repo', 'repo'],
    ['\\\\server\\share\\', '\\\\server\\share', 'share', 'share'],
    ['/home/user/repo', '/home/user/repo', 'repo', 'repo'],
    ['/home/user/repo/', '/home/user/repo', 'repo', 'repo'],
    ['/home/user/a/../repo/', '/home/user/repo', 'repo', 'repo'],
    ['/', '/', '', '/'],
  ])(
    'normalizes %s without prepending host CWD and extracts basename',
    (raw, expectedNorm, expectedBase, expectedDisplay) => {
      expect(normalizeCrossPlatformPath(raw)).toBe(expectedNorm)
      expect(crossPlatformBasename(raw)).toBe(expectedBase)
      expect(projectDisplayName(raw)).toBe(expectedDisplay)
    },
  )

  it.each([
    ['C:\\Users\\alice\\qmt-diag', 'C:/Users/alice/qmt-diag/', true],
    ['C:\\Users\\alice\\qmt-diag', 'c:\\users\\alice\\qmt-diag', true],
    ['\\\\server\\share\\repo', '\\\\SERVER\\share\\repo\\', true],
    ['/home/user/repo', '/home/user/repo/', true],
    ['/home/user/repo', '/home/user/Repo', false],
    ['C:\\Users\\alice\\qmt-diag\\..\\other', 'C:\\Users\\alice\\qmt-diag', false],
  ])('compares %s and %s => %s', (a, b, expected) => {
    expect(areProjectPathsEqual(a, b)).toBe(expected)
  })

  it('preserves UNC prefix distinctly from POSIX paths in normalizeBotProjectPath', () => {
    expect(normalizeBotProjectPath('\\\\server\\share\\repo\\')).toBe('//server/share/repo')
    expect(normalizeBotProjectPath('/server/share/repo/')).toBe('/server/share/repo')
    expect(normalizeBotProjectPath('\\\\server\\share\\repo')).not.toBe(
      normalizeBotProjectPath('/server/share/repo'),
    )
  })
})
