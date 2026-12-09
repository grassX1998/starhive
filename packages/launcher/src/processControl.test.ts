import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { execFileSyncMock } = vi.hoisted(() => ({
  execFileSyncMock: vi.fn(),
}))

vi.mock('node:child_process', () => ({
  execFileSync: execFileSyncMock,
}))

import {
  isOurChild,
  killGroup,
  matchesWindowsChildCommandLine,
  openChildStdio,
  readChildIdentity,
  resetProcessControlCacheForTests,
} from './processControl.js'

const origProcPlatform = process.env.STARHIVE_LAUNCHER_PROC_PLATFORM

beforeEach(() => {
  resetProcessControlCacheForTests()
  execFileSyncMock.mockReset()
})

afterEach(() => {
  if (origProcPlatform === undefined) {
    delete process.env.STARHIVE_LAUNCHER_PROC_PLATFORM
  } else {
    process.env.STARHIVE_LAUNCHER_PROC_PLATFORM = origProcPlatform
  }
})

describe('processControl Windows bootId 缓存、合并查询与路径边界校验', () => {
  it('Windows 首次采集身份合并为单次 PowerShell 查询并缓存 bootId，后续仅查进程启动时间', () => {
    process.env.STARHIVE_LAUNCHER_PROC_PLATFORM = 'win32'
    execFileSyncMock
      .mockReturnValueOnce('2026-12-01T00:00:00.0000000+08:00|2026-12-03T10:00:00.0000000+08:00\r\n')
      .mockReturnValueOnce('2026-12-03T10:05:00.0000000+08:00\r\n')

    const first = readChildIdentity(1234)
    expect(first).toEqual({
      bootId: '2026-12-01T00:00:00.0000000+08:00',
      pidStart: '2026-12-03T10:00:00.0000000+08:00',
    })
    expect(execFileSyncMock).toHaveBeenCalledTimes(1)
    expect(execFileSyncMock.mock.calls[0]?.[0]).toBe('powershell.exe')
    expect(String(execFileSyncMock.mock.calls[0]?.[1]?.[4])).toContain('Win32_OperatingSystem')
    expect(String(execFileSyncMock.mock.calls[0]?.[1]?.[4])).toContain('ProcessId = 1234')

    const second = readChildIdentity(5678)
    expect(second).toEqual({
      bootId: '2026-12-01T00:00:00.0000000+08:00',
      pidStart: '2026-12-03T10:05:00.0000000+08:00',
    })
    expect(execFileSyncMock).toHaveBeenCalledTimes(2)
    expect(String(execFileSyncMock.mock.calls[1]?.[1]?.[4])).not.toContain('Win32_OperatingSystem')
    expect(String(execFileSyncMock.mock.calls[1]?.[1]?.[4])).toContain('ProcessId = 5678')
  })

  it('matchesWindowsChildCommandLine 与 isOurChild 严格校验路径分隔符边界，避免兄弟目录前缀误杀', () => {
    const root = 'C:\\Users\\alice\\AppData\\Local\\starhive-broker2'
    expect(
      matchesWindowsChildCommandLine(
        `"${root}\\runtime\\node.exe" "${root}\\current\\main.mjs" run --root "${root}"`,
        root,
      ),
    ).toBe(true)
    expect(
      matchesWindowsChildCommandLine(
        `node.exe C:/Users/alice/AppData/Local/starhive-broker2/releases/0.30.0/main.mjs`,
        `${root}\\`,
      ),
    ).toBe(true)

    // 兄弟目录 starhive-broker2-backup / starhive-broker20 严禁误匹配
    expect(
      matchesWindowsChildCommandLine(
        `"${root}-backup\\runtime\\node.exe" "${root}-backup\\current\\main.mjs" run`,
        root,
      ),
    ).toBe(false)
    expect(
      matchesWindowsChildCommandLine(
        `"${root}0\\runtime\\node.exe" "${root}0\\current\\main.mjs"`,
        root,
      ),
    ).toBe(false)
    expect(
      matchesWindowsChildCommandLine(
        `"${root}\\runtime\\node.exe" "${root}\\current\\other.mjs"`,
        root,
      ),
    ).toBe(false)
    expect(
      matchesWindowsChildCommandLine(
        `"${root}\\runtime\\node.exe" "${root}\\current\\main.mjs.bak"`,
        root,
      ),
    ).toBe(false)

    process.env.STARHIVE_LAUNCHER_PROC_PLATFORM = 'win32'
    execFileSyncMock
      .mockReturnValueOnce(`"${root}\\runtime\\node.exe" "${root}\\current\\main.mjs"`)
      .mockReturnValueOnce(`"${root}-other\\runtime\\node.exe" "${root}-other\\current\\main.mjs"`)
    expect(isOurChild(100, root)).toBe(true)
    expect(isOurChild(101, root)).toBe(false)
  })

  it('Windows killGroup ignores SIGHUP, uses non-forced taskkill for SIGTERM, and forces /F only for SIGKILL', () => {
    process.env.STARHIVE_LAUNCHER_PROC_PLATFORM = 'win32'

    killGroup(4321, 'SIGHUP', execFileSyncMock)
    expect(execFileSyncMock).not.toHaveBeenCalled()

    killGroup(4321, 'SIGTERM', execFileSyncMock)
    expect(execFileSyncMock).toHaveBeenCalledTimes(1)
    expect(execFileSyncMock).toHaveBeenLastCalledWith(
      'taskkill',
      ['/PID', '4321', '/T'],
      expect.objectContaining({ stdio: 'ignore', windowsHide: true }),
    )

    killGroup(4321, 'SIGKILL', execFileSyncMock)
    expect(execFileSyncMock).toHaveBeenCalledTimes(2)
    expect(execFileSyncMock).toHaveBeenLastCalledWith(
      'taskkill',
      ['/PID', '4321', '/T', '/F'],
      expect.objectContaining({ stdio: 'ignore', windowsHide: true }),
    )
  })

  it('openChildStdio redirects stdout/stderr to state/broker.log on Windows and falls back to ignore on open error', () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'starhive-launcher-stdio-'))
    try {
      process.env.STARHIVE_LAUNCHER_PROC_PLATFORM = 'linux'
      const posix = openChildStdio(tmp)
      expect(posix.stdio).toEqual(['ignore', 'inherit', 'inherit', 'ipc'])
      posix.close()

      process.env.STARHIVE_LAUNCHER_PROC_PLATFORM = 'win32'
      const win = openChildStdio(tmp)
      expect(Array.isArray(win.stdio)).toBe(true)
      const tuple = win.stdio as unknown[]
      expect(tuple[0]).toBe('ignore')
      expect(typeof tuple[1]).toBe('number')
      expect(tuple[2]).toBe(tuple[1])
      expect(tuple[3]).toBe('ipc')
      expect(existsSync(path.join(tmp, 'state', 'broker.log'))).toBe(true)
      win.close()

      const blockedRoot = path.join(tmp, 'blocked')
      writeFileSync(blockedRoot, 'not-a-dir')
      const onError = vi.fn()
      const fallback = openChildStdio(blockedRoot, onError)
      expect(fallback.stdio).toEqual(['ignore', 'ignore', 'ignore', 'ipc'])
      expect(onError).toHaveBeenCalledTimes(1)
      fallback.close()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
