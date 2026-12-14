import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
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
  captureChildIdentity,
  inspectWindowsChildOwnership,
  installStdioErrorGuards,
  isOurChild,
  killGroup,
  matchesWindowsChildCommandLine,
  openChildStdio,
  readChildIdentity,
  resetProcessControlCacheForTests,
  WINDOWS_BROKER_LOG_FILE,
} from './processControl.js'
import { childPidFilePath, killStaleChild } from './staleChild.js'
import { atomicWriteFile, renameWithWinRetrySync } from './txn.js'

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

  it('openChildStdio redirects stdout/stderr to state/broker-task.log on Windows, rotates best-effort, and falls back to ignore on error', () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'starhive-launcher-stdio-'))
    try {
      process.env.STARHIVE_LAUNCHER_PROC_PLATFORM = 'linux'
      const posix = openChildStdio(tmp)
      expect(posix.stdio).toEqual(['ignore', 'inherit', 'inherit', 'ipc'])
      posix.close()

      process.env.STARHIVE_LAUNCHER_PROC_PLATFORM = 'win32'
      const logPath = path.join(tmp, 'state', WINDOWS_BROKER_LOG_FILE)
      const win = openChildStdio(tmp)
      expect(Array.isArray(win.stdio)).toBe(true)
      const tuple = win.stdio as unknown[]
      expect(tuple[0]).toBe('ignore')
      expect(typeof tuple[1]).toBe('number')
      expect(tuple[2]).toBe(tuple[1])
      expect(tuple[3]).toBe('ipc')
      expect(existsSync(logPath)).toBe(true)
      win.close()
      win.close() // 幂等关闭

      // 超阈值时轮转至 .1
      writeFileSync(logPath, '0123456789abcdef')
      const rotated = openChildStdio(tmp, undefined, { rotateBytes: 8 })
      expect(existsSync(`${logPath}.1`)).toBe(true)
      expect(readFileSync(`${logPath}.1`, 'utf8')).toBe('0123456789abcdef')
      expect(readFileSync(logPath, 'utf8')).toBe('')
      rotated.close()

      // 轮转因 EBUSY 失败时安全忽略并继续追加打开
      writeFileSync(logPath, 'keep-existing-content')
      const locked = openChildStdio(tmp, undefined, {
        rotateBytes: 4,
        renameSyncImpl: () => {
          throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
        },
      })
      expect(typeof (locked.stdio as unknown[])[1]).toBe('number')
      expect(readFileSync(logPath, 'utf8')).toBe('keep-existing-content')
      locked.close()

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

  it('installStdioErrorGuards absorbs invalid-handle EPIPE/EBADF errors on stdout and stderr', () => {
    const fakeStdout = new EventEmitter() as unknown as NodeJS.WriteStream
    const fakeStderr = new EventEmitter() as unknown as NodeJS.WriteStream
    installStdioErrorGuards(fakeStdout, fakeStderr)
    expect(() => fakeStdout.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }))).not.toThrow()
    expect(() => fakeStderr.emit('error', Object.assign(new Error('bad fd'), { code: 'EBADF' }))).not.toThrow()
  })

  it('Windows captureChildIdentity caps retries at 2 and inspectWindowsChildOwnership distinguishes ours/not_ours/unknown', () => {
    process.env.STARHIVE_LAUNCHER_PROC_PLATFORM = 'win32'
    execFileSyncMock.mockImplementation(() => {
      throw new Error('ETIMEDOUT')
    })
    expect(captureChildIdentity(9999)).toBeNull()
    expect(execFileSyncMock).toHaveBeenCalledTimes(2)

    execFileSyncMock.mockReset()
    const root = 'C:\\Users\\alice\\AppData\\Local\\starhive-broker2'
    execFileSyncMock
      .mockReturnValueOnce(`"${root}\\runtime\\node.exe" "${root}\\current\\main.mjs" run`)
      .mockReturnValueOnce('"C:\\Windows\\System32\\svchost.exe" -k netsvcs')
      .mockImplementationOnce(() => {
        throw new Error('timeout')
      })
    expect(inspectWindowsChildOwnership(100, root)).toBe('ours')
    expect(inspectWindowsChildOwnership(101, root)).toBe('not_ours')
    expect(inspectWindowsChildOwnership(102, root)).toBe('unknown')
  })

  it('Windows killStaleChild falls back to command line when CIM identity times out and skips reused PID', async () => {
    process.env.STARHIVE_LAUNCHER_PROC_PLATFORM = 'win32'
    const tmp = mkdtempSync(path.join(tmpdir(), 'starhive-stale-win-'))
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      mkdirSync(path.join(tmp, 'state'), { recursive: true })
      const pidFile = childPidFilePath(tmp)
      writeFileSync(
        pidFile,
        JSON.stringify({ pid: 43210, gen: 3, bootId: 'boot-1', pidStart: 'start-1' }),
      )
      // 第 1 次 readChildIdentity 超时失败，第 2 次 inspectWindowsChildOwnership 读到其他进程命令行（PID 已复用）
      execFileSyncMock
        .mockImplementationOnce(() => {
          throw new Error('CIM timeout')
        })
        .mockReturnValueOnce('"C:\\Windows\\System32\\notepad.exe"')

      const events: Array<{ event: string; fields?: Record<string, unknown> }> = []
      await killStaleChild({
        root: tmp,
        termGraceMs: 500,
        isShuttingDown: () => false,
        log: (event, fields) => events.push({ event, ...(fields !== undefined ? { fields } : {}) }),
        warn: () => undefined,
      })

      expect(events.some(e => e.event === 'stale_child_skipped' && e.fields?.reason === 'not_our_child_fallback')).toBe(true)
      expect(existsSync(pidFile)).toBe(false)
    } finally {
      killSpy.mockRestore()
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('renameWithWinRetrySync & atomicWriteFile retry transient EPERM/EBUSY on win32 only', () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'starhive-win-retry-'))
    try {
      const target = path.join(tmp, 'update-txn.json')
      let attempts = 0
      atomicWriteFile(target, '{"ok":true}\n', {
        platform: 'win32',
        renameSyncImpl: (from, to) => {
          attempts += 1
          if (attempts <= 2) {
            const err = Object.assign(new Error('busy'), { code: attempts === 1 ? 'EPERM' : 'EBUSY' })
            throw err
          }
          renameSync(from, to)
        },
      })
      expect(attempts).toBe(3)
      expect(readFileSync(target, 'utf8')).toBe('{"ok":true}\n')

      // POSIX 下遇到 EPERM 不重试
      let posixAttempts = 0
      expect(() =>
        renameWithWinRetrySync('a', 'b', 'linux', () => {
          posixAttempts += 1
          throw Object.assign(new Error('eperm'), { code: 'EPERM' })
        }),
      ).toThrow('eperm')
      expect(posixAttempts).toBe(1)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
